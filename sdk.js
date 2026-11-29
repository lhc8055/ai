/**
 * awu-sdk.js v2 —— 把四个免费 AI 接进任意网站，并自动按需求分流
 *
 *  <script src="https://一.fun/ai/sdk.js"></script>
 *  <script>
 *    // 一个入口搞定全部：自动判断要图、要聊天、要长文还是无审查
 *    const r = await AwuAI.ask('画一只戴耳机的柴犬', {
 *      onDelta: t => out.textContent = t,
 *      onImage: url => img.src = url,
 *      onStatus: s => tip.textContent = s      // '排队中' / '生成图片' / '云端限速等待 27s'
 *    });
 *    console.log(r.route, r.text, r.imageUrl);
 *  </script>
 *
 * 路由规则（可被 force 覆盖）：
 *   'image'       → ① 图片生成（直连 pollinations）
 *   'chat'        → ② OVO（直连 pollinations，默认）
 *   'agnes'       → ④ 啊呜（长文/复杂/要质量）
 *   'uncensored'  → ③ 无审查（明确要求不限制，或含相应关键词）
 *
 * 稳定性：内置请求队列（默认最小间隔 2.5s，避免撞上游 ratelimit）、
 *        多后端自动切换（Supabase → Cloudflare Worker）、402 按 Retry-After 等待重试。
 */
(function (global) {
  'use strict';

  var BACKENDS = [
    'https://jsrxbpysgaywdhnntqnl.supabase.co/functions/v1/awu-api',
    'https://awu-api.3552453862.workers.dev'
  ];
  var MIN_GAP = 2500;          // 队列最小间隔（ms）
  var sleep = function (ms) { return new Promise(function (r) { setTimeout(r, ms); }); };

  function store(k, v) {
    try {
      if (v === undefined) return localStorage.getItem(k);
      localStorage.setItem(k, v);
    } catch (e) {}
    return v;
  }

  function uid() {
    var v = store('awu_uid');
    if (!v) {
      v = (global.crypto && crypto.randomUUID) ? crypto.randomUUID()
        : 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, function (c) {
            var r = Math.random() * 16 | 0;
            return (c === 'x' ? r : (r & 0x3 | 0x8)).toString(16);
          });
      store('awu_uid', v);
    }
    return v;
  }

  /* ---------------- 队列：把所有出站请求串起来，保持最小间隔 ---------------- */
  var qChain = Promise.resolve();
  var lastAt = 0;
  function enqueue(fn, gap) {
    gap = gap == null ? MIN_GAP : gap;
    var run = qChain.then(async function () {
      var wait = lastAt + gap - Date.now();
      if (wait > 0) await sleep(wait);
      try { return await fn(); }
      finally { lastAt = Date.now(); }
    });
    // 队列里某一环失败不能卡死后面的
    qChain = run.catch(function () {});
    return run;
  }

  /* ---------------- 网络 ---------------- */
  function req(url, opt, ms) {
    opt = opt || {};
    ms = ms || 60000;
    var ac = new AbortController();
    var t = setTimeout(function () { ac.abort(); }, ms);
    // 支持外部取消（对冲失败的那一路要能被掐掉）
    if (opt.extSignal) {
      if (opt.extSignal.aborted) ac.abort();
      else opt.extSignal.addEventListener('abort', function () { ac.abort(); }, { once: true });
    }
    opt.signal = ac.signal;
    return fetch(url, opt).then(function (r) { clearTimeout(t); return r; },
      function (e) {
        clearTimeout(t);
        var m = (e && e.name === 'AbortError') ? '超时 ' + (ms / 1000) + 's' : (e && e.message) || String(e);
        if (/Failed to fetch|Load failed|NetworkError/i.test(m))
          m = '网络不可达（域名被墙 / DNS 污染 / CORS 被拒）';
        throw new Error(m);
      });
  }

  async function retry402(resp, run, opt) {
    if (resp.status !== 402 || (opt && opt.noRetry)) return resp;
    var wait = Number(resp.headers.get('Retry-After') || 0), msg = '';
    try {
      var j = await resp.json();
      msg = (j.error && (j.error.message || j.error.code)) || j.detail || '';
      wait = wait || Number(j.retry_after || 45);
    } catch (e) {}
    if (!wait) wait = 45;
    if (opt && opt.onStatus) opt.onStatus('云端限速，等待 ' + wait + 's 后重试');
    await sleep(wait * 1000 + 500);
    return run();
  }

  async function readStream(resp, onObj) {
    var reader = resp.body.getReader(), dec = new TextDecoder(), buf = '';
    for (;;) {
      var r = await reader.read();
      if (r.done) break;
      buf += dec.decode(r.value, { stream: true });
      var parts = buf.split('\n\n');
      buf = parts.pop();
      for (var i = 0; i < parts.length; i++) {
        var lines = parts[i].split('\n');
        for (var k = 0; k < lines.length; k++) {
          var l = lines[k].trim();
          if (l.indexOf('data:') !== 0) continue;
          var data = l.slice(5).trim();
          if (!data || data === '[DONE]') continue;
          try { onObj(JSON.parse(data)); } catch (e) {}
        }
      }
    }
  }

  /**
   * 对冲请求：第一路立刻发；若 2.5s 还没拿到响应头，就并行发第二路，
   * 谁先回来用谁，另一路直接 abort。用来把「等满 45 秒」变成「几秒内拿到」。
   */
  function raceRoads(roads, hedgeMs) {
    return new Promise(function (resolve, reject) {
      var settled = false, pending = roads.length, lastErr = null;
      var timers = [], ctrls = [];
      function end(winIdx, res) {
        if (settled) return;
        settled = true;
        timers.forEach(clearTimeout);
        // 只掐掉输的那一路，胜出的必须留着读流
        ctrls.forEach(function (c, i) { if (i !== winIdx) { try { c.abort(); } catch (e) {} } });
        resolve({ res: res, idx: winIdx });
      }
      function fail(err) {
        lastErr = err;
        if (--pending <= 0 && !settled) { settled = true; timers.forEach(clearTimeout); reject(lastErr); }
      }
      // 总闸：到点还没人成功就放弃，交给上层兜底，避免干等几十秒
      var DEADLINE = 8000;
      var deadlineTm = setTimeout(function () {
        if (settled) return;
        settled = true;
        timers.forEach(clearTimeout);
        ctrls.forEach(function (c) { try { c.abort(); } catch (e) {} });
        reject(new Error('timeout'));
      }, DEADLINE);
      timers.push(deadlineTm);

      roads.forEach(function (road, i) {
        var ctrl = new AbortController();
        ctrls.push(ctrl);
        var launch = function () {
          if (settled) return;
          road(ctrl.signal).then(function (res) {
            if (!res.ok) { fail(new Error('HTTP ' + res.status)); return; }
            end(i, res);
          }).catch(fail);
        };
        if (i === 0) launch();
        else timers.push(setTimeout(launch, hedgeMs * i));
      });
    });
  }

  /** 依次尝试各后端，网络错误/5xx 就换下一个 */
  async function backendCall(buildReq) {
    var errs = [];
    for (var i = 0; i < BACKENDS.length; i++) {
      try {
        var r = await buildReq(BACKENDS[i]);
        if (r.status >= 500) { errs.push(BACKENDS[i] + ' → ' + r.status); continue; }
        return { resp: r, base: BACKENDS[i] };
      } catch (e) { errs.push(BACKENDS[i] + ' → ' + e.message); }
    }
    throw new Error('所有后端都不可用：' + errs.join(' | '));
  }

  /* ---------------- 通道冷却（被打限就别再白等） ---------------- */
  var COOL = { poll: 0, agnes: 0 };          // 到期时间戳
  function cooling(k) { return Date.now() < COOL[k]; }
  function cool(k, ms) { COOL[k] = Date.now() + ms; }

  /* ---------------- 答案缓存 + 并发去重 ---------------- */
  var IMG_CACHE = new Map();   // 图片 blob URL 缓存（同一 prompt 直接复用）
  var CACHE = new Map();          // key -> {text, imageUrl, at}
  var INFLIGHT = new Map();       // key -> Promise
  var CACHE_TTL = 10 * 60 * 1000; // 10 分钟
  var CACHE_MAX = 80;

  function ckey(route, text) { return route + '|' + String(text).trim(); }
  function cacheGet(k) {
    var v = CACHE.get(k);
    if (!v) return null;
    if (Date.now() - v.at > CACHE_TTL) { CACHE.delete(k); return null; }
    return v;
  }
  function cacheSet(k, val) {
    if (CACHE.size >= CACHE_MAX) {
      var first = CACHE.keys().next();
      if (!first.done) CACHE.delete(first.value);
    }
    CACHE.set(k, Object.assign({ at: Date.now() }, val));
  }

  /* ---------------- 意图识别 ---------------- */
  var IMG_VERB = /(画|绘制|绘图|生成|做|来|出|整|弄|design|draw|paint|generate)/i;
  var IMG_NOUN = /(图|照片|壁纸|海报|头像|封面|logo|图标|插画|表情包|image|picture|photo|wallpaper|poster|avatar|icon)/i;
  // 以「画/绘制」开头，或「画+量词」，都算要图（"帮我画一只柴犬"这种没有"图"字）
  var IMG_PURE = /^(帮我|请|给我|麻烦你?|能不能|可以)?\s*(画|绘制|绘图|draw|paint)/i;
  var IMG_MEASURE = /(画|绘制|draw|paint).{0,4}(一?[只张幅个条朵头位]|猫|狗|人|风景|动漫|女孩|男孩|鱼|鸟|花|车|机器人)/i;
  var UNCENSORED = /(无审查|不限制|别过滤|不要过滤|不受限|无过滤|解除限制|不用审核|可以随便说|uncensored|no filter)/i;
  var DEEP = /(详细|深入|分析|论证|推理|写代码|代码实现|方案|步骤|对比|报告|总结|翻译全|长篇|论文|讲解)/i;

  function detect(text, opt) {
    if (opt && opt.force) return opt.force;
    var t = String(text || '');
    if (IMG_PURE.test(t) || IMG_MEASURE.test(t) || (IMG_VERB.test(t) && IMG_NOUN.test(t))) return 'image';
    if (UNCENSORED.test(t)) return 'uncensored';
    if (t.length > 100 || DEEP.test(t)) return 'agnes';
    return 'chat';
  }

  /* ---------------- 四个能力 ---------------- */
  var AwuAI = {
    VERSION: '2.0.0',
    PRESETS: { supabase: BACKENDS[0], worker: BACKENDS[1] },

    uid: uid,
    detect: detect,

    /** 设置/读取后端（默认按 BACKENDS 顺序自动切换） */
    backend: function (url) {
      if (url) { BACKENDS = [url.replace(/\/$/, '')]; return AwuAI; }
      return BACKENDS[0];
    },
    backends: function (list) { if (list) BACKENDS = list.slice(); return BACKENDS.slice(); },
    gap: function (ms) { if (ms != null) MIN_GAP = ms; return MIN_GAP; },

    /* ---------- ① 图片（三路并行：直连 / 机房 / 智谱 CogView） ---------- */
    image: async function (prompt, opt) {
      opt = opt || {};
      var w = opt.width || 1024, h = opt.height || 1024;
      var cacheKey = 'img|' + prompt + '|' + w + 'x' + h;
      var hitUrl = IMG_CACHE.get(cacheKey);
      if (hitUrl) return hitUrl;

      var en = prompt;
      try {
        var tr = await req('https://api.mymemory.translated.net/get?q=' +
          encodeURIComponent(prompt) + '&langpair=zh|en', {}, 12000).then(function (r) { return r.json(); });
        en = (tr && tr.responseData && tr.responseData.translatedText) || prompt;
      } catch (e) {}

      var seed = opt.seed != null ? opt.seed : Date.now() % 2147483647;
      var direct = 'https://image.pollinations.ai/prompt/' + encodeURIComponent(en) +
        '?width=' + w + '&height=' + h + '&seed=' + seed;
      var beQs = '?q=' + encodeURIComponent(en) + '&w=' + w + '&h=' + h + '&seed=' + seed;
      var glmQs = '?q=' + encodeURIComponent(en) + '&w=' + w + '&h=' + h;

      var roads = [
        function (signal) { return req(direct, { extSignal: signal }, 20000); },
        function (signal) { return req(BACKENDS[0] + '/image' + beQs, { extSignal: signal }, 20000); },
        function (signal) { return req(BACKENDS[0] + '/img' + glmQs, { extSignal: signal }, 20000); }
      ];

      var got = null;
      try { got = await raceRoads(roads, opt.hedge != null ? opt.hedge : 1500); } catch (e) {}
      if (got) {
        var r = got.res;
        var ct = (r.headers.get('content-type') || '');
        if (ct.indexOf('json') >= 0) {
          var jj = await r.json();
          if (jj && jj.url) {
            if (IMG_CACHE.size > 30) IMG_CACHE.clear();
            IMG_CACHE.set(cacheKey, jj.url);
            return jj.url;
          }
        } else {
          var blobUrl = URL.createObjectURL(await r.blob());
          if (IMG_CACHE.size > 30) IMG_CACHE.clear();
          IMG_CACHE.set(cacheKey, blobUrl);
          return blobUrl;
        }
      }

      // 全挂：按 Retry-After 再等一次（最多 45 秒）后重试智谱
      if (!opt.noRetry) {
        if (opt.onStatus) opt.onStatus('出图通道都在缓，等一下再试');
        await sleep(8000);
        try {
          var via = await backendCall(function (b) {
            return req(b + '/img' + glmQs, {}, 75000);
          });
          if (via.resp.ok) {
            var j2 = await via.resp.json();
            if (j2 && j2.url) { IMG_CACHE.set(cacheKey, j2.url); return j2.url; }
          }
        } catch (e2) {}
      }
      throw new Error('画图通道都在忙，稍后再来');
    },

    /* ---------- 生图调度：日日新优先，大尺度/失败回落免费池，硬性 18 秒 ---------- */
    imageSmart: async function (text, opt) {
      opt = opt || {};
      var BUDGET = opt.timeout || 25000;   // 生图最长等 25 秒（日日新约 8~12 秒）
      var adult = /(裸|裸露|色情|成人|露点|内衣|性感|大尺度|情色|nsfw|nude|naked|porn|hentai|bikini|lingerie)/i.test(text);
      var prompt = String(text)
        .replace(/^(帮我|请|给我|麻烦你?|能不能|可以)?\s*(画|绘制|绘图|生成|做|来|出|整)\s*(一?张|一?幅|一?个|一?只)?\s*/i, '')
        .replace(/(图片|图|画)$/, '').trim() || String(text);

      var flow = async function () {
        if (!adult) {
          try {
            var got = await backendCall(function (b) {
              return req(b + '/img', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json', 'X-Awu-Uid': uid() },
                body: JSON.stringify({ prompt: prompt, size: opt.size, style: opt.style })
              }, 30000);
            });
            var r = got.resp, j = null;
            try { j = await r.json(); } catch (e) {}
            if (j && j.ok && j.url) {
              return { url: j.url, temp: true, note: j.note || '这张图是临时链接，喜欢就长按保存～', provider: j.provider || 'sensenova', prompt: j.prompt };
            }
            if (j && j.error === 'blocked') {
              return { blocked: true, message: j.message || '这个画面我这边画不出来哦，换个描述我再试试～' };
            }
          } catch (e) {}
        }
        try {
          var u = await AwuAI.image(prompt, { width: opt.width, height: opt.height, noRetry: true });
          return { url: u, temp: false, provider: adult ? 'free-adult' : 'pollinations' };
        } catch (e2) {
          return { failed: true, message: '生图暂时出错了，稍后再试试～' };
        }
      };

      var timeoutP = new Promise(function (res) {
        setTimeout(function () {
          res({ failed: true, timedOut: true, message: '生图暂时出错了，稍后再试试～' });
        }, BUDGET);
      });

      try { return await Promise.race([flow(), timeoutP]); }
      catch (e) { return { failed: true, message: '生图暂时出错了，稍后再试试～' }; }
    },

    /* ---------- ② OVO（三路并行：直连 / 机房 / 无审查通道） ---------- */
    chat: async function (text, opt) {
      opt = opt || {};
      var msgs = [];
      if (opt.system) msgs.push({ role: 'system', content: opt.system });
      if (opt.history && opt.history.length) msgs = msgs.concat(opt.history.slice(-6));
      msgs.push({ role: 'user', content: text });

      var payload = JSON.stringify({
        model: opt.model || 'openai',
        messages: msgs,
        stream: true,
        temperature: opt.temperature != null ? opt.temperature : 0.85,
        max_tokens: opt.max_tokens || 420,
        seed: Math.floor(Math.random() * 2147483647)
      });
      var H = { 'Content-Type': 'application/json' };
      var ntPayload = JSON.stringify({
        user_input: (opt.personaPrefix || '') + text,
        uid: uid(),
        persona: 'concise',
        model: 'C',
        chat_id: opt.chatId || store('awu_chat') || ''
      });

      /* 四路并行，谁先出响应头用谁：
         0) pollinations 直连（免费快，单 IP 45 秒 1 条）
         1) 啊呜 agnes（最快 1.7~2.5s，但只有 3 把 key）
         2) pollinations 走机房（另一个 IP）
         3) 无审查通道（吞吐大，约 15 条/分钟，慢一点） */
      var agnesPayload = JSON.stringify({
        messages: msgs, uid: uid(), model: 'agnes-2.5-flash',
        stream: true, temperature: 0.7, max_tokens: Math.min(420, opt.max_tokens || 420)
      });

      /* 第 0 路：智谱 GLM（走后端转发，约 3 秒，最稳）——客服/问答首选 */
      var glmPayload = JSON.stringify({
        messages: msgs,
        model: opt.glmModel || 'glm-4.7-flash',
        stream: true,
        temperature: opt.glmTemperature != null ? opt.glmTemperature : 0.6,
        max_tokens: Math.min(700, opt.max_tokens || 700)
      });

      var roads = [], kinds = [];
      var chain = opt.chain !== false;

      if (!cooling('poll') || !chain) {
        kinds.push('openai');
        roads.push(function (signal) {
          return req('https://text.pollinations.ai/openai',
            { method: 'POST', headers: H, body: payload, extSignal: signal }, 45000);
        });
      }
      /* 免费接口优先；GLM 排在第 3 手（约 1.5s 后对冲），永远兜得住 */
      if (chain) {
        kinds.push('openai');
        roads.push(function (signal) {
          return req(BACKENDS[0] + '/glm',
            { method: 'POST', headers: H, body: glmPayload, extSignal: signal }, 30000);
        });
      }

      if (chain && !cooling('agnes')) {
        kinds.push('openai');
        roads.push(function (signal) {
          return req(BACKENDS[0] + '/agnes',
            { method: 'POST', headers: Object.assign({ 'X-Awu-Uid': uid() }, H), body: agnesPayload, extSignal: signal }, 45000);
        });
      }
      if (!cooling('poll') || !chain) {
        kinds.push('openai');
        roads.push(function (signal) {
          return req(BACKENDS[0] + '/chat',
            { method: 'POST', headers: Object.assign({ 'X-Awu-Uid': uid() }, H), body: payload, extSignal: signal }, 45000);
        });
      }
      if (chain) {
        kinds.push('notrack');
        roads.push(function (signal) {
          return req(BACKENDS[0] + '/notrack',
            { method: 'POST', headers: Object.assign({ 'X-Awu-Uid': uid() }, H), body: ntPayload, extSignal: signal }, 60000);
        });
      }
      if (!roads.length) throw new Error('问答通道都忙，稍后再来');

      // 第 1 路立刻发；第 2 路 1.2s 后补发；第 3 路（无审查通道）2.4s 后补发
      var got = null;
      try {
        got = await raceRoads(roads, 1200);
      } catch (e) {
        var m = String(e.message || '');
        var st = (m.match(/HTTP\s*(\d+)/) || [])[1] || 0;
        if (st === 402) cool('poll', 45000);
        else if (st === 429) { cool('poll', 4000); cool('agnes', 20000); }
        /* 全都没响应 → 静默改用智谱再顶一次（用户看不到任何切换提示） */
        try {
          var g2 = await req(BACKENDS[0] + '/glm',
            { method: 'POST', headers: H, body: glmPayload }, 60000);
          if (g2.ok) {
            got = { res: g2, idx: kinds.indexOf('openai') };
          }
        } catch (e5) {}
        if (!got) throw new Error('问答通道都忙，稍后再来');
      }

      var kind = kinds[got.idx] || 'openai';
      var r = got.res;
      if (r.status === 429) throw new Error('排队中，稍等一会');
      if (!r.ok) throw new Error('问答通道都在忙，稍后再来');

      var out = '';
      if (kind === 'notrack') {
        var err = '';
        await readStream(r, function (d) {
          if (d.type === 'delta' && d.chunk) { out += d.chunk; if (opt.onDelta) opt.onDelta(d.chunk, out); }
          else if (d.type === 'message' && d.content) { out = d.content; if (opt.onDelta) opt.onDelta('', out); }
          else if (d.type === 'chat_meta' && d.chat_id) store('awu_chat', d.chat_id);
          else if (d.type === 'error') err = d.content || d.code || '出错';
        });
        if (!out && err) throw new Error(err);
      } else {
        await readStream(r, function (ev) {
          var c = ev.choices && ev.choices[0] && ev.choices[0].delta && ev.choices[0].delta.content;
          if (c) { out += c; if (opt.onDelta) opt.onDelta(c, out); }
        });
      }
      if (opt.onDone) opt.onDone(out);
      return out;
    },

    /* ---------- ④ 啊呜 ---------- */
    agnes: async function (text, opt) {
      opt = opt || {};
      var msgs = [];
      if (opt.system) msgs.push({ role: 'system', content: opt.system });
      if (opt.history && opt.history.length) msgs = msgs.concat(opt.history);
      if (opt.imageDataUrl) {
        msgs.push({ role: 'user', content: [
          { type: 'text', text: text || '请描述这张图片' },
          { type: 'image_url', image_url: { url: opt.imageDataUrl } }] });
      } else {
        msgs.push({ role: 'user', content: text });
      }

      var payload = JSON.stringify({
        messages: msgs,
        uid: uid(),
        model: opt.model || 'agnes-2.5-flash',
        stream: true,
        temperature: opt.temperature != null ? opt.temperature : 0.7,
        max_tokens: opt.max_tokens || 2048
      });

      var got = await backendCall(function (b) {
        return req(b + '/agnes', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-Awu-Uid': uid() },
          body: payload
        }, 60000);
      });
      var r = got.resp;
      if (r.status === 429) {
        var body429 = '';
        try { body429 = await r.text(); } catch (e) {}
        var busy = /busy|排队|retry_after/i.test(body429);
        var wait = Number(r.headers.get('Retry-After') || 0) || 60;
        throw new Error(busy ? ('排队中，约 ' + wait + 's 后轮到你') : '今日额度已用完，明天再来');
      }
      if (!r.ok) throw new Error('HTTP ' + r.status + ' ' + (await r.text()).slice(0, 160));

      var out = '';
      await readStream(r, function (ev) {
        var c = ev.choices && ev.choices[0] && ev.choices[0].delta && ev.choices[0].delta.content;
        if (c) { out += c; if (opt.onDelta) opt.onDelta(c, out); }
      });
      if (opt.onDone) opt.onDone(out);
      return out;
    },

    /* ---------- ③ 无审查 ---------- */
    notrack: async function (text, opt) {
      opt = opt || {};
      var payload = JSON.stringify({
        user_input: text,
        uid: uid(),
        persona: opt.persona || 'detailed',
        model: opt.model || 'C',
        chat_id: opt.chatId || store('awu_chat') || ''
      });
      var got = await backendCall(function (b) {
        return req(b + '/notrack', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-Awu-Uid': uid() },
          body: payload
        }, 60000);
      });
      var r = got.resp;
      var nu = r.headers.get('X-Awu-Uid');
      if (nu) store('awu_uid', nu);
      if (r.status === 429) {
        var b2 = '';
        try { b2 = await r.text(); } catch (e) {}
        var busy2 = /busy|排队|retry_after/i.test(b2);
        var w2 = Number(r.headers.get('Retry-After') || 0) || 60;
        throw new Error(busy2 ? ('排队中，约 ' + w2 + 's 后轮到你') : '今日额度已用完，明天再来');
      }
      if (!r.ok) throw new Error('HTTP ' + r.status + ' ' + (await r.text()).slice(0, 160));

      var out = '', err = '', cid = '';
      await readStream(r, function (d) {
        if (d.type === 'chat_meta' && d.chat_id) { cid = d.chat_id; store('awu_chat', cid); }
        else if (d.type === 'delta' && d.chunk) { out += d.chunk; if (opt.onDelta) opt.onDelta(d.chunk, out); }
        else if (d.type === 'message' && d.content) { out = d.content; if (opt.onDelta) opt.onDelta('', out); }
        else if (d.type === 'error') err = (d.code === 'ratelimit') ? '上游限速，歇 3 秒再来' : (d.content || '出错');
      });
      if (err && opt.onError) opt.onError(err);
      if (opt.onDone) opt.onDone(out, cid);
      return out;
    },

    /* ---------- 统一入口：自动分流 ---------- */
    ask: async function (text, opt) {
      opt = opt || {};
      var route = detect(text, opt);
      var status = opt.onStatus || function () {};
      var key = ckey(route, text);

      // ① 命中缓存：立刻回，不碰网络
      var cached = cacheGet(key);
      if (cached && opt.noCache !== true) {

        if (cached.imageUrl && opt.onImage) opt.onImage(cached.imageUrl);
        if (cached.text && opt.onDelta) opt.onDelta(cached.text, cached.text);
        return { route: route, text: cached.text || '', imageUrl: cached.imageUrl || '', cached: true };
      }

      // ② 同一句话正在跑：复用同一个请求，不重复打接口
      if (INFLIGHT.has(key)) {

        return INFLIGHT.get(key);
      }

      var task = (async function () {

      // 无审查 / 啊呜 走后端，走队列；直连的两条不需要排队（各自有 IP 配额）
        var out = { route: route, text: '', imageUrl: '' };
        if (route === 'image') {
          var smart = await AwuAI.imageSmart(text, opt);
          if (smart.blocked || smart.failed) {
            out.text = smart.message || '这个画面我这边画不出来哦';
            return out;
          }
          out.imageUrl = smart.url;
          out.imageNote = smart.note || '';
          out.provider = smart.provider || '';
          if (opt.onImage) opt.onImage(smart.url, out.imageNote);
          cacheSet(key, { imageUrl: smart.url });
          return out;
        }
        if (route === 'uncensored') {
          out.text = await enqueue(function () { return AwuAI.notrack(text, opt); });
          cacheSet(key, { text: out.text });
          return out;
        }
        if (route === 'agnes') {
          out.text = await enqueue(function () { return AwuAI.agnes(text, opt); });
          cacheSet(key, { text: out.text });
          return out;
        }
        out.text = await AwuAI.chat(text, opt);
        cacheSet(key, { text: out.text });
        return out;
      })();

      INFLIGHT.set(key, task);
      try { return await task; }
      finally { INFLIGHT.delete(key); }
    },

    /** 看当前通道冷却情况（调试用） */
    cooldowns: function () {
      return { poll: Math.max(0, Math.round((COOL.poll - Date.now()) / 1000)), agnes: Math.max(0, Math.round((COOL.agnes - Date.now()) / 1000)) };
    },
    /** 清空本地答案缓存（比如后台改了 faq） */
    clearCache: function () { CACHE.clear(); return 'cache cleared'; },

    /* ---------- 运维 ---------- */
    health: async function () {
      var out = [];
      for (var i = 0; i < BACKENDS.length; i++) {
        var t0 = Date.now();
        try {
          var r = await req(BACKENDS[i] + '/', {}, 30000);
          out.push({ backend: BACKENDS[i], ok: r.ok, status: r.status, ms: Date.now() - t0 });
        } catch (e) {
          out.push({ backend: BACKENDS[i], ok: false, error: e.message });
        }
      }
      return out;
    },
    usage: async function () {
      var got = await backendCall(function (b) { return req(b + '/usage?uid=' + uid(), {}, 30000); });
      return got.resp.json();
    }
  };

  if (typeof module !== 'undefined' && module.exports) module.exports = AwuAI;
  global.AwuAI = AwuAI;
})(typeof window !== 'undefined' ? window : globalThis);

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

    /* ---------- ① 图片 ---------- */
    image: async function (prompt, opt) {
      opt = opt || {};
      var en = prompt;
      try {
        var t = await req('https://api.mymemory.translated.net/get?q=' +
          encodeURIComponent(prompt) + '&langpair=zh|en', {}, 15000).then(function (r) { return r.json(); });
        en = (t && t.responseData && t.responseData.translatedText) || prompt;
      } catch (e) {}

      var seed = opt.seed != null ? opt.seed : Date.now() % 2147483647;
      var w = opt.width || 768, h = opt.height || 768;
      var qs = 'width=' + w + '&height=' + h + '&seed=' + seed;
      var direct = 'https://image.pollinations.ai/prompt/' + encodeURIComponent(en) + '?' + qs;

      // 策略：先走访客自己的 IP（配额独立、最宽松）；
      // 只有"网络层失败 / 5xx"才转后端机房出口；402 就老实按 Retry-After 倒计时，
      // 因为机房出口是共享 IP，比家用 IP 更容易先被限。
      var direct = 'https://image.pollinations.ai/prompt/' + encodeURIComponent(en) + '?' + qs;

      var runDirect = function () { return req(direct, {}, 90000); };
      var runBackend = async function () {
        var got = await backendCall(function (b) {
          return req(b + '/image?q=' + encodeURIComponent(en) + '&w=' + w + '&h=' + h + '&seed=' + seed, {}, 90000);
        });
        return got.resp;
      };

      var r = null;
      try {
        r = await runDirect();
      } catch (e) {
        if (opt.onStatus) opt.onStatus('直连不通，改走后端…');
        r = await runBackend();
      }

      // 402：先按 Retry-After 等一次直连，仍限速再试后端
      if (r.status === 402 && !opt.noRetry) {
        var wait = Number(r.headers.get('Retry-After') || 45) || 45;
        if (opt.onStatus) opt.onStatus('图片限速，' + wait + 's 后自动重试');
        await sleep(wait * 1000 + 800);
        r = await runDirect();
        if (r.status === 402) r = await runBackend();
      }

      if (!r.ok) {
        if (r.status === 402) throw new Error('免费池限速（1 张 / 45 秒 / IP），稍后再试');
        throw new Error('HTTP ' + r.status);
      }
      return URL.createObjectURL(await r.blob());
    },

    /* ---------- ② OVO ---------- */
    chat: async function (text, opt) {
      opt = opt || {};
      var msgs = [];
      if (opt.system) msgs.push({ role: 'system', content: opt.system });
      if (opt.history && opt.history.length) msgs = msgs.concat(opt.history);
      msgs.push({ role: 'user', content: text });

      var payload = JSON.stringify({
        model: opt.model || 'openai',
        messages: msgs,
        stream: true,
        temperature: opt.temperature != null ? opt.temperature : 0.85,
        max_tokens: opt.max_tokens || 800,
        seed: Math.floor(Math.random() * 2147483647)
      });

      var runDirect = function () {
        return req('https://text.pollinations.ai/openai',
          { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: payload }, 60000);
      };
      var runBackend = async function () {
        var got = await backendCall(function (b) {
          return req(b + '/chat', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'X-Awu-Uid': uid() },
            body: payload
          }, 60000);
        });
        return got.resp;
      };

      var r = null;
      try {
        r = await runDirect();
      } catch (e) {
        if (opt.onStatus) opt.onStatus('直连不通，改走后端…');
        r = await runBackend();
      }

      if (r.status === 402 && !opt.noRetry) {
        var wait = Number(r.headers.get('Retry-After') || 45) || 45;
        if (opt.onStatus) opt.onStatus('对话限速，' + wait + 's 后自动重试');
        await sleep(wait * 1000 + 800);
        r = await runDirect();
        if (r.status === 402) r = await runBackend();
      }

      if (r.status === 429) throw new Error('今日额度已用完，明天再来');
      if (!r.ok) throw new Error('HTTP ' + r.status + (r.status === 402 ? '（免费池 1 条/45 秒/IP）' : ''));

      var out = '';
      await readStream(r, function (ev) {
        var c = ev.choices && ev.choices[0] && ev.choices[0].delta && ev.choices[0].delta.content;
        if (c) { out += c; if (opt.onDelta) opt.onDelta(c, out); }
      });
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
      status('已分流：' + ({ image: '生成图片', chat: 'OVO 对话', agnes: '啊呜 深度', uncensored: '无审查' }[route]));

      // 无审查 / 啊呜 走后端，走队列；直连的两条不需要排队（各自有 IP 配额）
      if (route === 'image') {
        var url = route === 'image' ? await AwuAI.image(text, opt) : '';
        if (opt.onImage) opt.onImage(url);
        return { route: route, text: '', imageUrl: url };
      }
      if (route === 'uncensored') {
        var t1 = await enqueue(function () { return AwuAI.notrack(text, opt); });
        return { route: route, text: t1 };
      }
      if (route === 'agnes') {
        var t2 = await enqueue(function () { return AwuAI.agnes(text, opt); });
        return { route: route, text: t2 };
      }
      var t3 = await AwuAI.chat(text, opt);
      return { route: 'chat', text: t3 };
    },

    /* ---------- 运维 ---------- */
    health: async function () {
      var out = [];
      for (var i = 0; i < BACKENDS.length; i++) {
        var t0 = Date.now();
        try {
          var r = await req(BACKENDS[i] + '/', {}, 15000);
          out.push({ backend: BACKENDS[i], ok: r.ok, status: r.status, ms: Date.now() - t0 });
        } catch (e) {
          out.push({ backend: BACKENDS[i], ok: false, error: e.message });
        }
      }
      return out;
    },
    usage: async function () {
      var got = await backendCall(function (b) { return req(b + '/usage?uid=' + uid(), {}, 15000); });
      return got.resp.json();
    }
  };

  if (typeof module !== 'undefined' && module.exports) module.exports = AwuAI;
  global.AwuAI = AwuAI;
})(typeof window !== 'undefined' ? window : globalThis);

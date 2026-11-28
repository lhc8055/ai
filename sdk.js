/**
 * awu-sdk.js —— 把四个免费 AI 接进任意网站（零依赖，<script> 直接用）
 *
 *   <script src="https://一.fun/ai/sdk.js"></script>
 *   <script>
 *     // ① 图片（直连，无后端）
 *     AwuAI.image('一只戴耳机的柴犬').then(src => img.src = src);
 *
 *     // ② OVO 对话（直连，流式）
 *     AwuAI.chat('你好', { onDelta: t => out.textContent += t });
 *
 *     // ③ 无审查（走后端）
 *     AwuAI.notrack('你好', { persona: 'detailed', onDelta: t => out.textContent += t });
 *
 *     // ④ 啊呜（走后端，key 在服务端）
 *     AwuAI.agnes('你好', { onDelta: t => out.textContent += t });
 *   </script>
 *
 * 说明：
 *  - ① ② 是直连 pollinations，吃访客自己的 IP 额度（图片 1 张/45 秒，文本 1 条/45 秒）。
 *  - ③ ④ 走 AwuAI.backend 指定的后端（默认 Supabase Edge；国内可达）。
 *  - 命中 402 时所有方法都会读 Retry-After 并自动等待重试一次，可用 { noRetry: true } 关掉。
 */
(function (global) {
  'use strict';

  var SUPABASE = 'https://jsrxbpysgaywdhnntqnl.supabase.co/functions/v1/awu-api';
  var WORKER = 'https://awu-api.3552453862.workers.dev';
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

  /** 带超时的 fetch，网络层错误翻译成人话 */
  function req(url, opt, ms) {
    opt = opt || {};
    ms = ms || 60000;
    var ac = new AbortController();
    var t = setTimeout(function () { ac.abort(); }, ms);
    opt.signal = ac.signal;
    return fetch(url, opt).catch(function (e) {
      var m = (e && e.name === 'AbortError') ? '超时 ' + (ms / 1000) + 's' : (e && e.message) || String(e);
      if (m === 'Failed to fetch' || m === 'Load failed' || m === 'NetworkError when attempting to fetch resource.')
        m = '网络不可达（域名被墙 / DNS 污染 / CORS 被拒）';
      throw new Error(m);
    }).then(function (r) { clearTimeout(t); return r; },
            function (e) { clearTimeout(t); throw e; });
  }

  /** 402 限速：按 Retry-After 等待后重试一次 */
  async function retry402(resp, run, opt) {
    if (resp.status !== 402 || (opt && opt.noRetry)) return resp;
    var wait = Number(resp.headers.get('Retry-After') || 0);
    var msg = '';
    try {
      var j = await resp.json();
      msg = (j.error && (j.error.message || j.error.code)) || j.detail || '';
      wait = wait || Number(j.retry_after || 45);
    } catch (e) {}
    if (!wait) wait = 45;
    if (opt && opt.onWait) opt.onWait(wait, msg);
    await sleep(wait * 1000 + 500);
    return run();
  }

  /** 读 SSE：兼容 OpenAI 格式与 notrack 的 {type:...} 格式 */
  async function readStream(resp, onObj) {
    var reader = resp.body.getReader();
    var dec = new TextDecoder();
    var buf = '';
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

  var AwuAI = {
    /** 后端地址（③④ 用）。改完会写进 localStorage */
    backend: function (url) {
      if (url) { store('awu_api', url.replace(/\/$/, '')); return AwuAI; }
      return (store('awu_api') || SUPABASE).replace(/\/$/, '');
    },
    PRESETS: { supabase: SUPABASE, worker: WORKER },
    uid: uid,

    /* ---------- ① 图片生成（直连） ---------- */
    /** @returns {Promise<string>} 图片 URL（blob:） */
    image: async function (prompt, opt) {
      opt = opt || {};
      var zh = prompt;
      var en = zh;
      try {
        var t = await req('https://api.mymemory.translated.net/get?q=' +
          encodeURIComponent(zh) + '&langpair=zh|en', {}, 15000).then(function (r) { return r.json(); });
        en = (t && t.responseData && t.responseData.translatedText) || zh;
      } catch (e) {}

      var seed = opt.seed != null ? opt.seed : Date.now() % 2147483647;
      var w = opt.width || 768, h = opt.height || 768;
      var url = 'https://image.pollinations.ai/prompt/' + encodeURIComponent(en) +
        '?width=' + w + '&height=' + h + '&seed=' + seed;
      var run = function () { return req(url, {}, 90000); };
      var r = await run();
      r = await retry402(r, run, opt);
      if (!r.ok) throw new Error('HTTP ' + r.status + (r.status === 402 ? '（免费池 1 张/45 秒/IP）' : ''));
      return URL.createObjectURL(await r.blob());
    },

    /* ---------- ② OVO 对话（直连） ---------- */
    chat: async function (text, opt) {
      opt = opt || {};
      var msgs = [];
      if (opt.system) msgs.push({ role: 'system', content: opt.system });
      if (opt.history && opt.history.length) msgs = msgs.concat(opt.history);
      msgs.push({ role: 'user', content: text });

      var body = JSON.stringify({
        model: opt.model || 'openai',
        messages: msgs,
        stream: true,
        temperature: opt.temperature != null ? opt.temperature : 0.85,
        max_tokens: opt.max_tokens || 800,
        seed: Math.floor(Math.random() * 2147483647)
      });
      var run = function () {
        return req('https://text.pollinations.ai/openai',
          { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: body }, 60000);
      };
      var r = await run();
      r = await retry402(r, run, opt);
      if (!r.ok) throw new Error('HTTP ' + r.status + (r.status === 402 ? '（免费池 1 条/45 秒/IP）' : ''));

      var out = '';
      await readStream(r, function (ev) {
        var c = ev.choices && ev.choices[0] && ev.choices[0].delta && ev.choices[0].delta.content;
        if (c) { out += c; if (opt.onDelta) opt.onDelta(c, out); }
      });
      if (opt.onDone) opt.onDone(out);
      return out;
    },

    /* ---------- ④ 啊呜（走后端，key 服务端持有） ---------- */
    agnes: async function (text, opt) {
      opt = opt || {};
      var msgs = [];
      if (opt.system) msgs.push({ role: 'system', content: opt.system });
      if (opt.history && opt.history.length) msgs = msgs.concat(opt.history);
      msgs.push({ role: 'user', content: text });

      var r = await req(AwuAI.backend() + '/agnes', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          messages: msgs,
          model: opt.model || 'agnes-2.5-flash',
          stream: true,
          temperature: opt.temperature != null ? opt.temperature : 0.7,
          max_tokens: opt.max_tokens || 2048
        })
      }, 60000);
      if (!r.ok) throw new Error('HTTP ' + r.status + ' ' + (await r.text()).slice(0, 160));

      var out = '';
      await readStream(r, function (ev) {
        var c = ev.choices && ev.choices[0] && ev.choices[0].delta && ev.choices[0].delta.content;
        if (c) { out += c; if (opt.onDelta) opt.onDelta(c, out); }
      });
      if (opt.onDone) opt.onDone(out);
      return out;
    },

    /* ---------- ③ 无审查（走后端，服务端记住会话） ---------- */
    notrack: async function (text, opt) {
      opt = opt || {};
      var r = await req(AwuAI.backend() + '/notrack', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Awu-Uid': uid() },
        body: JSON.stringify({
          user_input: text,
          persona: opt.persona || 'detailed',
          model: opt.model || 'C',
          chat_id: opt.chatId || store('awu_chat') || ''
        })
      }, 60000);

      var nu = r.headers.get('X-Awu-Uid');
      if (nu) store('awu_uid', nu);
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

    /* ---------- 健康检查 ---------- */
    health: async function () {
      var t0 = Date.now();
      var r = await req(AwuAI.backend() + '/', {}, 25000);
      return { ok: r.ok, status: r.status, ms: Date.now() - t0, backend: AwuAI.backend() };
    }
  };

  if (typeof module !== 'undefined' && module.exports) module.exports = AwuAI;
  global.AwuAI = AwuAI;
})(typeof window !== 'undefined' ? window : globalThis);

// awu-integration/proxy.mjs
// 零依赖 Node 代理（node:http + 全局 fetch），给「啊呜免费AI」「无审查AI」做服务端代持。
// 启动：node proxy.mjs        → http://127.0.0.1:8787
// 前端只需要：fetch('http://你的域名/api/agnes', {...})

import http from 'node:http';

const PORT = Number(process.env.PORT || 8787);
const ALLOW_ORIGIN = process.env.ALLOW_ORIGIN || '*';

// ===== ④ 啊呜 免费 AI 的三把 key（服务端持有，前端永不接触）=====
const AGNES_KEYS = [
  'sk-j0E2j5pCCnpZIwgISuUNaS5lBIh6hgfNtlNixh7ffPFBgiVx',
  'sk-HdNCJNX9q95ra049XGDAUf9R55B3s2r5jqayPHpL6AxIWDEI',
  'sk-JtiXCl6EW3HKdxJ7DNij5aR6RNohWWsSpxvpYZFFz5mCN3uj',
];
let agnesIdx = 0;

const BROWSER_UA = 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 ' +
  '(KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36';

// ===== ③ 无审查 AI：每个访客一个 uid，历史才不会串 =====
const UID_MAP = new Map();          // visitorId -> uid
const VISITORS = new Map();         // visitorId -> {chatId}

function cors(res) {
  res.setHeader('Access-Control-Allow-Origin', ALLOW_ORIGIN);
  res.setHeader('Access-Control-Allow-Methods', 'GET,POST,OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  res.setHeader('Access-Control-Max-Age', '43200');
}

function json(res, code, obj) {
  cors(res);
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(obj));
}

async function body(req) {
  const chunks = [];
  for await (const c of req) chunks.push(c);
  const raw = Buffer.concat(chunks).toString('utf8');
  try { return JSON.parse(raw || '{}'); } catch { return {}; }
}

// ---------------------------------------------------------------
// ④ /api/agnes  —— OpenAI 兼容转发，401/402/403/429 自动换 key
// ---------------------------------------------------------------
async function handleAgnes(req, res) {
  const payload = await body(req);
  if (!payload.messages) return json(res, 400, { error: 'messages required' });

  for (let attempt = 0; attempt < AGNES_KEYS.length; attempt++) {
    const key = AGNES_KEYS[agnesIdx];
    const upstream = await fetch('https://api.agnes-ai.cn/v1/chat/completions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + key },
      body: JSON.stringify({
        model: payload.model || 'agnes-2.5-flash',
        messages: payload.messages,
        temperature: payload.temperature ?? 0.7,
        max_tokens: payload.max_tokens ?? 2048,
        stream: !!payload.stream,
      }),
    });

    if ([401, 402, 403, 429].includes(upstream.status) && attempt < AGNES_KEYS.length - 1) {
      agnesIdx = (agnesIdx + 1) % AGNES_KEYS.length;   // 换下一把
      continue;
    }

    cors(res);
    res.writeHead(upstream.status, {
      'Content-Type': upstream.headers.get('content-type') || 'application/json',
      'Cache-Control': 'no-cache',
    });
    if (payload.stream && upstream.body) {
      for await (const chunk of upstream.body) res.write(chunk);   // 原样吐 SSE
      return res.end();
    }
    return res.end(Buffer.from(await upstream.arrayBuffer()));
  }
  json(res, 502, { error: 'all keys exhausted' });
}

// ---------------------------------------------------------------
// ③ /api/notrack  —— 转发 /api/dispatch，保留 uid 与 chat_id
// ---------------------------------------------------------------
function visitorFrom(req) {
  // 这里图省事用 IP；正式站请换成你自己的登录态 / sessionId
  return (req.socket.remoteAddress || '') + '|' + (req.headers['x-forwarded-for'] || '');
}

async function handleNotrack(req, res) {
  const payload = await body(req);
  const vid = visitorFrom(req);
  const state = VISITORS.get(vid) || { chatId: '' };
  const uid = UID_MAP.get(vid);

  const upstream = await fetch('https://nottrackai.com/api/dispatch', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      // 关键：上游只放行浏览器 UA，curl/node 默认 UA 直接 403
      'User-Agent': BROWSER_UA,
      'Accept-Language': 'zh-CN,zh;q=0.9',
      ...(uid ? { Cookie: 'uid=' + uid } : {}),
    },
    body: JSON.stringify({
      user_input: payload.user_input || payload.text || '',
      mode: 'usual',
      model: payload.model || 'C',
      persona: payload.persona || 'detailed',
      max_turns: 1,
      chat_id: payload.chat_id ?? state.chatId,
      attachments: payload.attachments || [],
      regenerate: false, edit: false, edit_mid: '', via: 'typed',
    }),
  });

  // 记住上游发的 uid
  const sc = upstream.headers.get('set-cookie') || '';
  const m = /uid=([0-9a-f-]{36})/i.exec(sc);
  if (m) UID_MAP.set(vid, m[1]);

  cors(res);
  res.writeHead(upstream.status, {
    'Content-Type': upstream.headers.get('content-type') || 'text/event-stream',
    'Cache-Control': 'no-cache',
    'X-Accel-Buffering': 'no',
  });
  if (!upstream.body) return res.end();
  let buf = '';
  for await (const chunk of upstream.body) {
    res.write(chunk);
    buf += chunk.toString('utf8');
    const hit = /"type":"chat_meta"[^}]*"chat_id":"([^"]+)"/.exec(buf);
    if (hit) state.chatId = hit[1];
  }
  VISITORS.set(vid, state);
  res.end();
}

// ---------------------------------------------------------------
// ① / ② 不需要代理：CORS 全开，直接浏览器直连（每个访客吃自己的 IP 额度）
// 这里只给一个可选的图片缓存代理 /api/image，用服务器做 CDN 兜底
// ---------------------------------------------------------------
const IMG_CACHE = new Map();   // url -> {buf, type, at}

async function handleImage(req, res, url) {
  const prompt = url.searchParams.get('q') || '';
  if (!prompt) return json(res, 400, { error: 'q required' });
  const w = url.searchParams.get('w') || '768';
  const h = url.searchParams.get('h') || '768';
  const seed = url.searchParams.get('seed') || String(Date.now() % 2147483647);
  const target = `https://image.pollinations.ai/prompt/${encodeURIComponent(prompt)}` +
    `?width=${w}&height=${h}&seed=${seed}`;

  const hit = IMG_CACHE.get(target);
  if (hit && Date.now() - hit.at < 864e5) {
    cors(res);
    res.writeHead(200, { 'Content-Type': hit.type, 'Cache-Control': 'public, max-age=86400' });
    return res.end(hit.buf);
  }

  const up = await fetch(target);
  if (!up.ok) {
    const wait = up.headers.get('retry-after') || '45';
    const msg = await up.text();
    cors(res);
    return json(res, up.status, { error: 'upstream', retry_after: wait, detail: msg.slice(0, 200) });
  }
  const buf = Buffer.from(await up.arrayBuffer());
  const type = up.headers.get('content-type') || 'image/jpeg';
  IMG_CACHE.set(target, { buf, type, at: Date.now() });
  cors(res);
  res.writeHead(200, { 'Content-Type': type, 'Cache-Control': 'public, max-age=86400' });
  res.end(buf);
}

// ---------------------------------------------------------------
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host}`);
  if (req.method === 'OPTIONS') { cors(res); res.writeHead(204); return res.end(); }
  try {
    if (url.pathname === '/api/agnes' && req.method === 'POST') return await handleAgnes(req, res);
    if (url.pathname === '/api/notrack' && req.method === 'POST') return await handleNotrack(req, res);
    if (url.pathname === '/api/image' && req.method === 'GET') return await handleImage(req, res, url);
    if (url.pathname === '/') {
      return json(res, 200, {
        ok: true,
        routes: {
          'POST /api/agnes': '啊呜免费AI（key 服务端代持，自动轮换）',
          'POST /api/notrack': '无审查AI（转发 dispatch，保留 uid/chat_id）',
          'GET  /api/image?q=&w=&h=&seed=': '图片生成（带 1 天缓存兜底）',
          '直连建议': '图片和 OVO 请让浏览器直接打 pollinations（CORS: *），别挤服务器 IP',
        },
      });
    }
    json(res, 404, { error: 'not found' });
  } catch (e) {
    json(res, 500, { error: String(e && e.message || e) });
  }
});

server.listen(PORT, () => console.log(`awu proxy on http://127.0.0.1:${PORT}`));

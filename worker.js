/**
 * awu-integration/worker.js
 * Cloudflare Worker：把「啊呜四件套」包装成你自己站点的后端。
 *
 * 路由
 *   POST /api/chat      OVO AI        → text.pollinations.ai   （无 key）
 *   GET  /api/image     免费图片生成   → image.pollinations.ai  （无 key，带缓存）
 *   POST /api/agnes     啊呜 免费 AI   → api.agnes-ai.cn        （key 走 secret，自动轮换）
 *   POST /api/notrack   无审查 AI      → nottrackai.com/dispatch（伪装 UA + 透传 uid）
 *
 * 部署
 *   wrangler secret put AGNES_KEYS      # "sk-xxx,sk-yyy,sk-zzz"
 *   wrangler secret put ALLOW_ORIGIN    # "https://yourname.github.io"
 *   wrangler deploy
 */

const UP = {
  text:    'https://text.pollinations.ai/openai',
  image:   'https://image.pollinations.ai/prompt',
  agnes:   'https://api.agnes-ai.cn/v1/chat/completions',
  notrack: 'https://nottrackai.com/api/dispatch',
};

// 无审查AI 只放行浏览器 UA，curl/node 默认 UA 直接 403
const BROWSER_UA =
  'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 ' +
  '(KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36';

const AGNES_MODELS = ['agnes-2.5-flash', 'agnes-2.0-flash'];
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/* ------------------------------------------------------------------ */
/* CORS                                                                */
/* ------------------------------------------------------------------ */
function corsHeaders(env, req) {
  const allowed = (env.ALLOW_ORIGIN || '*').split(',').map(s => s.trim()).filter(Boolean);
  const origin = req.headers.get('Origin') || '';
  let allow = '*';
  let creds = false;
  if (!allowed.includes('*')) {
    // 精确回显，才能和 credentials 一起用
    if (allowed.includes(origin)) { allow = origin; creds = true; }
    else allow = allowed[0] || '*';
  }
  const h = {
    'Access-Control-Allow-Origin': allow,
    'Access-Control-Allow-Methods': 'GET,POST,OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type,X-Awu-Uid',
    'Access-Control-Max-Age': '43200',
    'Vary': 'Origin',
  };
  if (creds) h['Access-Control-Allow-Credentials'] = 'true';
  return h;
}

function json(env, req, code, obj) {
  return new Response(JSON.stringify(obj), {
    status: code,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      ...corsHeaders(env, req),
    },
  });
}

/** 拿上游的流/体，套上 CORS 头再回给浏览器（流式必须这样包） */
function passThrough(upstream, env, req, extra) {
  const h = new Headers(corsHeaders(env, req));
  const ct = upstream.headers.get('content-type');
  if (ct) h.set('Content-Type', ct);
  h.set('Cache-Control', 'no-cache');
  h.set('X-Accel-Buffering', 'no');
  for (const [k, v] of Object.entries(extra || {})) h.set(k, v);
  return new Response(upstream.body, { status: upstream.status, headers: h });
}

async function readJson(req) {
  try { return await req.json(); } catch { return {}; }
}

/* ------------------------------------------------------------------ */
/* ① /api/chat —— OVO AI（pollinations OpenAI 兼容）                    */
/* ------------------------------------------------------------------ */
async function handleChat(req, env) {
  const p = await readJson(req);
  const messages = Array.isArray(p.messages) ? p.messages : null;
  if (!messages) return json(env, req, 400, { error: 'messages[] required' });

  const up = await fetch(UP.text, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      model: p.model || 'openai',
      messages,
      stream: p.stream !== false,
      temperature: p.temperature ?? 0.85,
      max_tokens: p.max_tokens ?? 800,
      seed: p.seed ?? Math.floor(Math.random() * 2147483647),
    }),
    signal: AbortSignal.timeout(110000),
  });

  if (!up.ok) {
    const detail = (await up.text()).slice(0, 300);
    return json(env, req, up.status, { error: 'upstream', detail, retry_after: up.headers.get('retry-after') });
  }
  return passThrough(up, env, req, { 'X-Upstream': 'pollinations-text' });
}

/* ------------------------------------------------------------------ */
/* ② /api/image —— 免费图片生成（免费档 1 张/45 秒/IP）                  */
/* ------------------------------------------------------------------ */
async function handleImage(req, env, url) {
  const q = url.searchParams.get('q') || url.searchParams.get('prompt') || '';
  if (!q) return json(env, req, 400, { error: 'q required' });
  const w = Math.min(2048, Math.max(64, parseInt(url.searchParams.get('w') || url.searchParams.get('width') || '768', 10)));
  const h = Math.min(2048, Math.max(64, parseInt(url.searchParams.get('h') || url.searchParams.get('height') || '768', 10)));
  let seed = parseInt(url.searchParams.get('seed') || '', 10);
  if (!Number.isFinite(seed) || seed < 0) seed = Date.now() % 2147483647;
  seed = seed % 2147483647;

  const target = `${UP.image}/${encodeURIComponent(q)}?width=${w}&height=${h}&seed=${seed}&nologo=true`;
  const cacheKey = new Request(target, { method: 'GET' });

  // Cloudflare 边缘缓存：同一个 prompt+seed 只打一次上游，能绕掉 45 秒限速
  const cache = caches.default;
  let hit = await cache.match(cacheKey);
  if (hit) {
    const r = new Response(hit.body, hit);
    r.headers.set('X-Awu-Cache', 'HIT');
    for (const [k, v] of Object.entries(corsHeaders(env, req))) r.headers.set(k, v);
    return r;
  }

  const up = await fetch(target, {
    headers: { 'User-Agent': BROWSER_UA, 'Accept': 'image/*' },
    signal: AbortSignal.timeout(110000),
  });

  if (!up.ok) {
    const wait = up.headers.get('Retry-After') || '45';
    const detail = (await up.text()).slice(0, 300);
    return json(env, req, up.status, {
      error: 'upstream', retry_after: Number(wait), detail,
      hint: '免费档 1 张/45 秒/IP；前端读到 402 就等 retry_after 再试',
    });
  }

  const resp = new Response(up.body, {
    status: 200,
    headers: {
      'Content-Type': up.headers.get('content-type') || 'image/jpeg',
      'Cache-Control': 'public, max-age=86400',
      'X-Model-Used': up.headers.get('x-model-used') || 'unknown',
      'X-Awu-Cache': 'MISS',
      ...corsHeaders(env, req),
    },
  });
  // 只在成功时写缓存
  const toCache = resp.clone();
  toCache.headers.set('Cache-Control', 'public, max-age=86400');
  await cache.put(cacheKey, toCache).catch(() => {});
  return resp;
}

/* ------------------------------------------------------------------ */
/* ③ /api/agnes —— 啊呜 免费 AI（key 服务端代持 + 自动轮换）              */
/* ------------------------------------------------------------------ */
async function handleAgnes(req, env) {
  const p = await readJson(req);
  const messages = Array.isArray(p.messages) ? p.messages : null;
  if (!messages) return json(env, req, 400, { error: 'messages[] required' });

  const keys = (env.AGNES_KEYS || '').split(',').map(s => s.trim()).filter(Boolean);
  if (!keys.length) return json(env, req, 500, { error: 'AGNES_KEYS secret 未配置' });

  const model = AGNES_MODELS.includes(p.model) ? p.model : AGNES_MODELS[0];
  const start = Math.floor(Math.random() * keys.length);
  let last = null;

  for (let i = 0; i < keys.length; i++) {
    const key = keys[(start + i) % keys.length];
    const up = await fetch(UP.agnes, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + key },
      body: JSON.stringify({
        model,
        messages,
        temperature: p.temperature ?? 0.7,
        max_tokens: p.max_tokens ?? 2048,
        stream: p.stream !== false,
      }),
      signal: AbortSignal.timeout(110000),
    });

    if ([401, 402, 403, 429].includes(up.status)) {
      last = up;
      continue;                       // 换下一把 key
    }
    if (!up.ok) {
      const detail = (await up.text()).slice(0, 300);
      return json(env, req, up.status, { error: 'upstream', detail });
    }
    return passThrough(up, env, req, {
      'X-Upstream': 'agnes', 'X-Key-Index': String((start + i) % keys.length),
    });
  }

  const detail = last ? (await last.text()).slice(0, 300) : '';
  return json(env, req, 502, { error: 'all keys exhausted', detail });
}

/* ------------------------------------------------------------------ */
/* ④ /api/notrack —— 无审查 AI（uid 由前端 localStorage 提供）           */
/* ------------------------------------------------------------------ */
async function handleNotrack(req, env) {
  const p = await readJson(req);
  const text = p.user_input || p.text || '';
  if (!text) return json(env, req, 400, { error: 'user_input required' });

  // 访客身份：前端 localStorage 里的 uuid，用 header 传过来最省事
  let uid = (req.headers.get('X-Awu-Uid') || p.uid || '').trim();
  if (!UUID_RE.test(uid)) uid = '';

  const up = await fetch(UP.notrack, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'User-Agent': BROWSER_UA,
      'Accept-Language': 'zh-CN,zh;q=0.9',
      ...(uid ? { Cookie: 'uid=' + uid } : {}),
    },
    body: JSON.stringify({
      user_input: text,
      mode: 'usual',
      model: ['A', 'B', 'C'].includes(p.model) ? p.model : 'C',
      persona: ['normal', 'concise', 'detailed', 'creative'].includes(p.persona) ? p.persona : 'detailed',
      max_turns: 1,
      chat_id: typeof p.chat_id === 'string' ? p.chat_id : '',
      attachments: Array.isArray(p.attachments) ? p.attachments : [],
      regenerate: !!p.regenerate,
      edit: false,
      edit_mid: '',
      via: 'typed',
    }),
    signal: AbortSignal.timeout(110000),
  });

  // 上游第一次会下发 uid，浏览器拿不到（无 CORS），这里抽出来回给前端存
  const sc = up.headers.get('set-cookie') || '';
  const got = /uid=([0-9a-f-]{36})/i.exec(sc);
  const newUid = got ? got[1] : '';

  if (!up.ok) {
    const detail = (await up.text()).slice(0, 300);
    return json(env, req, up.status, { error: 'upstream', detail, uid: newUid });
  }
  return passThrough(up, env, req, {
    'X-Upstream': 'notrack',
    ...(newUid ? { 'X-Awu-Uid': newUid } : {}),
  });
}

/* ------------------------------------------------------------------ */
/* 入口                                                                */
/* ------------------------------------------------------------------ */
export default {
  async fetch(req, env) {
    const url = new URL(req.url);

    if (req.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: corsHeaders(env, req) });
    }

    try {
      if (url.pathname === '/api/chat') {
        if (req.method !== 'POST') return json(env, req, 405, { error: 'POST only' });
        return await handleChat(req, env);
      }
      if (url.pathname === '/api/image') {
        if (req.method !== 'GET') return json(env, req, 405, { error: 'GET only' });
        return await handleImage(req, env, url);
      }
      if (url.pathname === '/api/agnes') {
        if (req.method !== 'POST') return json(env, req, 405, { error: 'POST only' });
        return await handleAgnes(req, env);
      }
      if (url.pathname === '/api/notrack') {
        if (req.method !== 'POST') return json(env, req, 405, { error: 'POST only' });
        return await handleNotrack(req, env);
      }
      if (url.pathname === '/' || url.pathname === '/api') {
        return json(env, req, 200, {
          ok: true,
          routes: {
            'POST /api/chat':    'OVO AI（pollinations，无 key，SSE）',
            'GET  /api/image?q=&w=&h=&seed=': '图片生成（带边缘缓存，402 有 retry_after）',
            'POST /api/agnes':   '啊呜免费AI（key 走 secret，自动轮换）',
            'POST /api/notrack': '无审查AI（需 X-Awu-Uid 头，伪装浏览器 UA）',
          },
          allow_origin: env.ALLOW_ORIGIN || '*',
        });
      }
      return json(env, req, 404, { error: 'not found' });
    } catch (e) {
      return json(env, req, 500, { error: String((e && e.message) || e) });
    }
  },
};

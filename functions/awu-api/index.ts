// Supabase Edge Function: awu-api
// 路由（前缀 /functions/v1/awu-api）：
//   POST /chat      ② OVO（pollinations）
//   GET  /image     ① 图片
//   POST /agnes     ④ 啊呜（key 服务端持有）
//   POST /notrack   ③ 无审查（伪装 UA + uid）

const UP = {
  text: "https://text.pollinations.ai/openai",
  image: "https://image.pollinations.ai/prompt",
  agnes: "https://api.agnes-ai.cn/v1/chat/completions",
  notrack: "https://nottrackai.com/api/dispatch",
};

const BROWSER_UA =
  "Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36";

const AGNES_KEYS = [
  "sk-j0E2j5pCCnpZIwgISuUNaS5lBIh6hgfNtlNixh7ffPFBgiVx",
  "sk-HdNCJNX9q95ra049XGDAUf9R55B3s2r5jqayPHpL6AxIWDEI",
  "sk-JtiXCl6EW3HKdxJ7DNij5aR6RNohWWsSpxvpYZFFz5mCN3uj",
];

const DAILY_LIMIT = Number(Deno.env.get("DAILY_LIMIT") || "200");
const SB_URL = Deno.env.get("SUPABASE_URL") || "";
const SB_SRK = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") || "";

/** 记一次调用并返回今日已用次数；失败不阻塞主流程 */
async function bumpQuota(uid: string): Promise<number | null> {
  if (!uid || !SB_URL || !SB_SRK) return null;
  try {
    const r = await fetch(`${SB_URL}/rest/v1/rpc/awu_bump`, {
      method: "POST",
      headers: {
        apikey: SB_SRK,
        Authorization: `Bearer ${SB_SRK}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ p_uid: uid, p_limit: DAILY_LIMIT }),
    });
    if (!r.ok) return null;
    return Number(await r.json());
  } catch {
    return null;
  }
}

/** 只查询，不计数 */
async function peekQuota(uid: string): Promise<number | null> {
  if (!uid || !SB_URL || !SB_SRK) return null;
  try {
    const r = await fetch(`${SB_URL}/rest/v1/rpc/awu_peek`, {
      method: "POST",
      headers: {
        apikey: SB_SRK,
        Authorization: `Bearer ${SB_SRK}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ p_uid: uid }),
    });
    if (!r.ok) return null;
    return Number(await r.json());
  } catch {
    return null;
  }
}

/** 统一的配额检查：超了直接 429，返回 null 表示放行 */
async function quotaGate(req: Request, uidRaw: string): Promise<Response | null> {
  const uid = UUID_RE.test(uidRaw) ? uidRaw : "";
  if (!uid) return null;                       // 没身份就不限额（前端 SDK 都带）
  const used = await bumpQuota(uid);
  if (used === null) return null;              // 数据库不可用时不拦人
  if (used > DAILY_LIMIT) {
    return new Response(JSON.stringify({
      error: "daily_quota", limit: DAILY_LIMIT, used,
      message: `今日额度已用完（${DAILY_LIMIT} 次/天），明天再来`,
    }), {
      status: 429,
      headers: { "Content-Type": "application/json; charset=utf-8", ...cors(req) },
    });
  }
  return null;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function cors(req: Request, extra: Record<string, string> = {}) {
  const h: Record<string, string> = {
    "Access-Control-Allow-Origin": req.headers.get("Origin") || "*",
    "Access-Control-Allow-Methods": "GET,POST,OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type,X-Awu-Uid,Authorization,apikey",
    "Access-Control-Max-Age": "43200",
    Vary: "Origin",
    ...extra,
  };
  return h;
}

const j = (req: Request, code: number, obj: unknown) =>
  new Response(JSON.stringify(obj), {
    status: code,
    headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", ...cors(req) },
  });

async function readJson(req: Request): Promise<any> {
  try { return await req.json(); } catch { return {}; }
}

Deno.serve(async (req: Request) => {
  const url = new URL(req.url);
  // 平台可能已剥掉 /functions/v1，也可能保留，两种都兼容
  let path = url.pathname
    .replace(/^\/functions\/v1/, "")
    .replace(/^\/awu-api/, "");
  if (!path || path === "") path = "/";
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: cors(req) });

  try {
    // ---------- ② OVO ----------
    if (path === "/" || path === "") {
      return j(req, 200, {
        ok: true, service: "awu-api (supabase edge)",
        routes: ["POST /chat", "GET /image?q=&w=&h=&seed=", "POST /agnes", "POST /notrack", "GET /usage?uid="],
        daily_limit: DAILY_LIMIT,
      });
    }

    if (path === "/chat" && req.method === "POST") {
      const p = await readJson(req);
      const gate = await quotaGate(req, String(req.headers.get("X-Awu-Uid") || p.uid || ""));
      if (gate) return gate;
      if (!Array.isArray(p.messages)) return j(req, 400, { error: "messages[] required" });
      const up = await fetch(UP.text, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          model: p.model || "openai",
          messages: p.messages,
          stream: p.stream !== false,
          temperature: p.temperature ?? 0.85,
          max_tokens: p.max_tokens ?? 800,
          seed: p.seed ?? Math.floor(Math.random() * 2147483647),
        }),
      });
      if (!up.ok) {
        return j(req, up.status, {
          error: "upstream", retry_after: Number(up.headers.get("retry-after") || 45),
          detail: (await up.text()).slice(0, 300),
        });
      }
      return new Response(up.body, {
        status: 200,
        headers: { "Content-Type": up.headers.get("content-type") || "text/event-stream", "Cache-Control": "no-cache", ...cors(req) },
      });
    }

    // ---------- ① 图片 ----------
    if (path === "/image" && req.method === "GET") {
      const q = url.searchParams.get("q") || url.searchParams.get("prompt") || "";
      if (!q) return j(req, 400, { error: "q required" });
      const w = Math.min(2048, Math.max(64, parseInt(url.searchParams.get("w") || "768", 10)));
      const h = Math.min(2048, Math.max(64, parseInt(url.searchParams.get("h") || "768", 10)));
      let seed = parseInt(url.searchParams.get("seed") || "", 10);
      if (!Number.isFinite(seed)) seed = Date.now() % 2147483647;
      seed = Math.abs(seed) % 2147483647;

      const target = `${UP.image}/${encodeURIComponent(q)}?width=${w}&height=${h}&seed=${seed}&nologo=true`;
      const up = await fetch(target, { headers: { "User-Agent": BROWSER_UA, Accept: "image/*" } });
      if (!up.ok) {
        return j(req, up.status, {
          error: "upstream", retry_after: Number(up.headers.get("Retry-After") || 45),
          detail: (await up.text()).slice(0, 300),
        });
      }
      return new Response(up.body, {
        status: 200,
        headers: {
          "Content-Type": up.headers.get("content-type") || "image/jpeg",
          "Cache-Control": "public, max-age=86400",
          ...cors(req),
        },
      });
    }

    // ---------- ④ 啊呜 ----------
    if (path === "/agnes" && req.method === "POST") {
      const p = await readJson(req);
      const gate = await quotaGate(req, String(req.headers.get("X-Awu-Uid") || p.uid || ""));
      if (gate) return gate;
      if (!Array.isArray(p.messages)) return j(req, 400, { error: "messages[] required" });
      const start = Math.floor(Math.random() * AGNES_KEYS.length);
      let lastDetail = "";
      let rateLimited = 0;
      for (let i = 0; i < AGNES_KEYS.length; i++) {
        const idx = (start + i) % AGNES_KEYS.length;
        const up = await fetch(UP.agnes, {
          method: "POST",
          headers: { "Content-Type": "application/json", Authorization: "Bearer " + AGNES_KEYS[idx] },
          body: JSON.stringify({
            model: ["agnes-2.5-flash", "agnes-2.0-flash"].includes(p.model) ? p.model : "agnes-2.5-flash",
            messages: p.messages,
            temperature: p.temperature ?? 0.7,
            max_tokens: p.max_tokens ?? 2048,
            stream: p.stream !== false,
          }),
        });
        if ([401, 402, 403, 429].includes(up.status)) {
          if (up.status === 429) rateLimited++;
          lastDetail = (await up.text()).slice(0, 200);
          continue;
        }
        if (!up.ok) return j(req, up.status, { error: "upstream", detail: (await up.text()).slice(0, 300) });
        return new Response(up.body, {
          status: 200,
          headers: {
            "Content-Type": up.headers.get("content-type") || "text/event-stream",
            "Cache-Control": "no-cache",
            ...cors(req, { "X-Key-Index": String(idx) }),
          },
        });
      }
      // 全部 key 都是 429（RPM 限流）→ 用 429 + retry_after，前端才能给出"稍等一会"的提示
      if (rateLimited === AGNES_KEYS.length) {
        return new Response(JSON.stringify({
          error: "busy",
          retry_after: 60,
          message: "这个通道正在排队，稍等一下就能接上",
          detail: lastDetail,
        }), {
          status: 429,
          headers: {
            "Content-Type": "application/json; charset=utf-8",
            "Retry-After": "60",
            ...cors(req),
          },
        });
      }
      return j(req, 502, { error: "all keys exhausted", detail: lastDetail });
    }

    // ---------- ③ 无审查 ----------
    if (path === "/notrack" && req.method === "POST") {
      const p = await readJson(req);
      const text = p.user_input || p.text || "";
      if (!text) return j(req, 400, { error: "user_input required" });
      let uid = String(req.headers.get("X-Awu-Uid") || p.uid || "").trim();
      if (!UUID_RE.test(uid)) uid = "";
      const gate = await quotaGate(req, uid);
      if (gate) return gate;

      const up = await fetch(UP.notrack, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "User-Agent": BROWSER_UA,
          "Accept-Language": "zh-CN,zh;q=0.9",
          ...(uid ? { Cookie: "uid=" + uid } : {}),
        },
        body: JSON.stringify({
          user_input: text,
          mode: "usual",
          model: ["A", "B", "C"].includes(p.model) ? p.model : "C",
          persona: ["normal", "concise", "detailed", "creative"].includes(p.persona) ? p.persona : "detailed",
          max_turns: 1,
          chat_id: typeof p.chat_id === "string" ? p.chat_id : "",
          attachments: Array.isArray(p.attachments) ? p.attachments : [],
          regenerate: !!p.regenerate,
          edit: false, edit_mid: "", via: "typed",
        }),
      });

      const sc = up.headers.get("set-cookie") || "";
      const m = /uid=([0-9a-f-]{36})/i.exec(sc);
      const nu = m ? m[1] : "";
      if (!up.ok) {
        return j(req, up.status, { error: "upstream", uid: nu, detail: (await up.text()).slice(0, 300) });
      }
      return new Response(up.body, {
        status: 200,
        headers: {
          "Content-Type": up.headers.get("content-type") || "text/event-stream",
          "Cache-Control": "no-cache",
          ...cors(req, nu ? { "X-Awu-Uid": nu } : {}),
        },
      });
    }

    if (path === "/usage") {
      const uid = String(url.searchParams.get("uid") || "").trim();
      if (!UUID_RE.test(uid)) return j(req, 400, { error: "uid required" });
      const used = await peekQuota(uid);
      return j(req, 200, { uid, used, limit: DAILY_LIMIT, remaining: Math.max(0, DAILY_LIMIT - (used ?? 0)) });
    }

    return j(req, 404, { error: "not found", path });
  } catch (e) {
    return j(req, 500, { error: String((e && (e as Error).message) || e) });
  }
});

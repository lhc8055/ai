# ai · awu 四件套接入

GitHub Pages（前端）+ Cloudflare Worker（后端），把 awu.ct.ws 上那四个免费 AI 接进自己的站。

## 线上地址

| 项 | 值 |
|---|---|
| 前端主页（Pages） | https://一.fun/ai/ |
| 链路自检页 | https://一.fun/ai/check.html |
| 后端（Worker） | https://awu-api.3552453862.workers.dev |
| Worker 名 | `awu-api`（账号 `c81caec7e09fa22d3c5f7024db6278e7`） |
| Secrets | `AGNES_KEYS`、`ALLOW_ORIGIN` 已写入（值不进仓库） |
| Pages 自定义域 | `一.fun`（punycode `xn--4gq.fun`） |

## 架构

```
访客浏览器 ─► GitHub Pages（index.html）
   ├─ ① 图片   ──直连──► image.pollinations.ai        （ACAO: *）
   ├─ ② OVO   ──直连──► text.pollinations.ai/openai  （ACAO: *）
   └─ ③ 无审查 ─┐
      ④ 啊呜   ─┴──► Worker /api/notrack、/api/agnes ──► 上游
```

**为什么 ①② 直连**：免费额度按**访客 IP** 计算。走 Worker 会让全站挤在 Worker 的出口 IP 上（图片 1 张/45 秒、文本 1 条/45 秒），三个用户就开始 402。

**为什么 ③④ 走后端**：③ 上游不发任何 CORS 头（`OPTIONS` 403）、且只放行浏览器 UA；④ 的 key 放前端等于公开，三把 key 谁都能拿走。

## Worker 路由

| 路由 | 上游 | 说明 |
|---|---|---|
| `POST /api/chat` | `text.pollinations.ai/openai` | OpenAI 格式，SSE 透传（备用；正常请前端直连） |
| `GET /api/image?q=&w=&h=&seed=` | `image.pollinations.ai/prompt` | 带 Cloudflare 边缘缓存，同 prompt+seed 只打一次上游；402 回 `retry_after` |
| `POST /api/agnes` | `api.agnes-ai.cn/v1/chat/completions` | key 在 secret，401/402/403/429 自动换下一把，回 `X-Key-Index` |
| `POST /api/notrack` | `nottrackai.com/api/dispatch` | 伪装 Chrome UA；`X-Awu-Uid` 头传访客 uuid，上游下发的 uid 从响应头回传 |

请求示例：

```js
// ④ 啊呜
await fetch(API_BASE + '/api/agnes', {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ messages: [{ role: 'user', content: '你好' }], stream: true })
});

// ③ 无审查（uid 走 header，chat_id 二次续聊）
await fetch(API_BASE + '/api/notrack', {
  method: 'POST',
  headers: { 'Content-Type': 'application/json', 'X-Awu-Uid': localStorage.getItem('awu_uid') || '' },
  body: JSON.stringify({ user_input: '你好', persona: 'detailed', model: 'C', chat_id: '' })
});

// 图片（Worker 版，带缓存）
await fetch(`${API_BASE}/api/image?q=${encodeURIComponent('一只猫')}&w=768&h=768`);
```

## 文件

| 文件 | 作用 |
|---|---|
| `index.html` | Pages 前端 demo：对话 / 无审查 / 图片，全流式 |
| `check.html` | 链路自检页：一键把 4 条链路从浏览器全打一遍 |
| `worker.js` | Cloudflare Worker 全部逻辑（4 路由 + CORS + 缓存 + key 轮换） |
| `wrangler.toml` | wrangler 配置（也可纯 API 部署，见文件内注释） |
| `proxy.mjs` | 非 Cloudflare 环境的 Node 版代理（VPS / 本地调试） |
| `test_worker.mjs` | 本地直接加载 Worker 跑四个路由：`node test_worker.mjs` |

## 更新 Worker

```bash
npx wrangler deploy
```

纯 API 方式（不用 wrangler login）：

```bash
curl -X PUT "https://api.cloudflare.com/client/v4/accounts/$ACC/workers/scripts/awu-api" \
  -H "Authorization: Bearer $CF_TOKEN" \
  -F 'metadata={"main_module":"worker.js","compatibility_date":"2026-11-01"};type=application/json' \
  -F "worker.js=@worker.js;type=application/javascript+module"
```

## 改动 CORS 白名单

`ALLOW_ORIGIN` 是 secret（逗号分隔，浏览器发的 Origin **不含路径**、中文域名是 punycode）：

```
https://xn--4gq.fun,https://lhc8055.github.io,http://localhost:8080
```

```bash
curl -X PUT "https://api.cloudflare.com/client/v4/accounts/$ACC/workers/scripts/awu-api/secrets" \
  -H "Authorization: Bearer $CF_TOKEN" -H 'Content-Type: application/json' \
  -d '{"name":"ALLOW_ORIGIN","text":"https://xn--4gq.fun,https://lhc8055.github.io","type":"secret_text"}'
```

## 已知坑

- 图片 `seed` 必须 ≤ `2147483647`，超了 400 `ValidationError`（原站用 `Math.random()`）。
- 文本免费池同样限速：`402 {"error":{"code":"FREE_LIMIT","message":"Free limit reached: 1 reply every 45 seconds per IP"}}`；相同 payload 命中公共缓存（`x-cache: HIT`）则不限，所以前端每次都要换随机 `seed`。
- 无审查 AI：`curl` / `node` 默认 UA → `403 Automated access is not allowed on this endpoint`，必须浏览器 UA；连续两发会吃 `{"type":"error","code":"ratelimit","content":"Slow down, please wait a moment."}`，给每个用户 2~3 秒节流。
- 大陆网络下 `*.workers.dev` 的 DNS 会被污染到 Facebook 的 IP，`curl` 打不开属于网络问题，不是部署问题 —— 部署状态以 Cloudflare API 返回的脚本 + secrets 为准。
- `nologo=true` 已失效，pollinations 出的图右下角仍有水印。

## 后续可接

Supabase 项目 `lhc`（ref `jsrxbpysgaywdhnntqnl`，ap-south-1，ACTIVE_HEALTHY）已就绪：

- 可用它把 Worker 内存里的 `uid` / 会话落库（当前 `chat_id` 由前端 localStorage 保存，换设备会丢）。
- `service_role` key **只能**放进 Worker secret，绝不放前端；前端只允许 `anon`。

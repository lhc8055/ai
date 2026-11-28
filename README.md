# GitHub Pages + Cloudflare Worker 接入 awu 四件套

**结论：可以。但四个接口不能都塞进 Worker —— 两个必须直连，一个必须走后端，一个能走但要走后端才安全。**

```
访客浏览器 ──► GitHub Pages（index.html，纯静态）
     │
     ├─ ① 图片生成  ──直连──► image.pollinations.ai        （CORS: *，每个访客吃自己 IP 的额度）
     ├─ ② OVO 对话  ──直连──► text.pollinations.ai/openai  （CORS: *，同上）
     │
     └─ ③ 无审查  ─┐
        ④ 啊呜    ─┴─跨域──► Cloudflare Worker ──► 上游
                              （补 CORS、藏 key、伪装 UA、边缘缓存）
```

| 接口 | 走法 | 原因 |
|---|---|---|
| ① 免费图片生成 | **浏览器直连** | `Access-Control-Allow-Origin: *`；而且免费额度是**按访客 IP**算的，走 Worker 等于全站人挤你 Worker 的出口 IP，45 秒 1 张，来 3 个人就集体 402 |
| ② OVO AI | **浏览器直连** | 同上，`*` 全开；免费池限速也是按 IP |
| ③ 无审查 AI | **必须走 Worker** | 上游**一个 CORS 头都不发**，`OPTIONS` 直接 403；且只放行浏览器 UA |
| ④ 啊呜 免费 AI | **走 Worker** | 技术上能直连（`*`），但 key 会躺在你的 JS 里，等于把你三把 key 送人 |

---

## 一、部署 Worker（3 条命令）

```bash
cd awu-integration
npx wrangler login
npx wrangler secret put AGNES_KEYS     # 粘贴：sk-xxx,sk-yyy,sk-zzz（逗号分隔）
npx wrangler secret put ALLOW_ORIGIN   # 粘贴：https://你的名字.github.io
npx wrangler deploy
```

部署完会给你一个 `https://awu-api.你的账号.workers.dev`。

> `ALLOW_ORIGIN` 支持多个（逗号分隔）；填了具体域名后 Worker 会**精确回显**并带上 `Access-Control-Allow-Credentials`，填 `*` 则不带凭据。

## 二、前端（GitHub Pages）

把 `index.html` 丢到你的 Pages 仓库根目录，改一行：

```js
const API_BASE = 'https://awu-api.你的账号.workers.dev';   // ← 换成你的
const USE_WORKER_IMAGE = false;                            // 图片建议 false（直连）
```

推送 → `https://你的名字.github.io/仓库名/` 就能用。

## 三、Worker 路由清单

| 路由 | 说明 |
|---|---|
| `POST /api/chat` | 转发 pollinations，OpenAI 格式，SSE 原样回吐（**仅作备用，正常让前端直连**） |
| `GET /api/image?q=&w=&h=&seed=` | 出图 + **Cloudflare 边缘缓存**（同 prompt+seed 只打一次上游，等于绕过 45 秒限速）；402 时回 `retry_after` |
| `POST /api/agnes` | 啊呜，key 在 secret 里，401/402/403/429 自动换下一把；回 `X-Key-Index` 方便排查 |
| `POST /api/notrack` | 无审查，自动加浏览器 UA；`X-Awu-Uid` 头传访客 uuid，第一次上游下发的 uid 通过 `X-Awu-Uid` 响应头回给前端存 |

**请求示例**

```js
// 啊呜
await fetch(API_BASE + '/api/agnes', {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({
    messages: [{ role: 'user', content: '你好' }],
    model: 'agnes-2.5-flash', stream: true, max_tokens: 1024
  })
});

// 无审查（历史按 uid 走，chat_id 二次续聊）
const uid = localStorage.getItem('awu_uid') || crypto.randomUUID();
await fetch(API_BASE + '/api/notrack', {
  method: 'POST',
  headers: { 'Content-Type': 'application/json', 'X-Awu-Uid': uid },
  body: JSON.stringify({ user_input: '你好', persona: 'detailed', model: 'C', chat_id: '' })
});

// 图片（Worker 版，带缓存）
await fetch(`${API_BASE}/api/image?q=${encodeURIComponent('一只猫')}&w=768&h=768`);
```

## 四、本地验证（已跑通）

用 Node 直接加载 Worker（`node:http` 不需要，Worker 用标准 Fetch API）：

```bash
node /tmp/test_worker.mjs   # 见仓库里 test_worker.mjs
```

实测结果：

```
[/]               200  路由表正常
[OPTIONS]         204  ACAO=https://yourname.github.io  ACAH=Content-Type,X-Awu-Uid
[/api/chat]       200  text/event-stream，原样吐 OpenAI chunk（限速时正确回 402 + retry_after）
[/api/agnes]      200  "后端通"，X-Key-Index=1
[/api/notrack]    200  uid=853886b7-…（上游下发已抽出），data:{type:chat_meta,…} 正常流
[/api/image]      200  image/jpeg 11,078 bytes  x-model-used=sana
```

## 五、踩坑清单（这四条不注意会白折腾）

1. **文本免费池也是 45 秒 1 条/IP**：`text.pollinations.ai` 超了回
   `402 {"error":{"code":"FREE_LIMIT","message":"Free limit reached: 1 reply every 45 seconds per IP"}}`。
   相同 payload 命中公共缓存（`x-cache: HIT`）则不限 —— 所以前端要随机 `seed`，别用固定值硬撞缓存也别乱撞限速。
2. **图片 `seed` 上限 2147483647**，超了直接 400 `ValidationError`；站点原本用 `Math.random()`（0~1 小数）。
3. **无审查 AI 有 UA 风控**：`curl`/`node` 默认 UA → `403 Automated access is not allowed on this endpoint`；浏览器 UA → 200。Worker 里已固定成 Chrome UA。
4. **无审查 AI 还会 ratelimit 突发**：连续两发会回
   `{"type":"error","code":"ratelimit","content":"Slow down, please wait a moment."}`；
   给每个用户加 2~3 秒节流，或前端做"重试"按钮。

## 六、Cloudflare 免费档够不够

| 项 | 免费额度 | 你的场景 |
|---|---|---|
| Worker 请求数 | 100,000 / 天 | 一个聊天站够几百人日活 |
| CPU 时间 | 10ms / 次 | 这些接口全是 I/O 等待，不计 CPU，SSE 长连接没问题 |
| 子请求 | 50 / 次 | 我们每次只用 1 个 |
| 边缘缓存 | 免费 | `/api/image` 命中就不打上游，等于白嫖额外额度 |

**注意**：Worker 的出口是 Cloudflare 的共享 IP，所以 ③ 的 ratelimit 和 ④ 的额度是**全站共用一个池**。这也是 ①② 必须让浏览器直连的原因 —— 直连时每个访客吃自己家里的 IP 额度，你的站越大越不吃亏。

## 七、更省事的两个替代

- **Cloudflare Pages + Functions**：前端和函数在同一个项目里，`functions/api/agnes.js` 导出 `onRequestPost`，连 `wrangler deploy` 都不用手动跑（推 Git 自动构建）。缺点是要把前端从 GitHub Pages 迁到 Cloudflare Pages。
- **GitHub Pages 只做展示**：把 ④ 的三把 key 换成"让用户自己填 key，存在 localStorage"，然后一切直连，你连 Worker 都不用开。缺点是要用户自己搞 key。

## 文件清单

| 文件 | 作用 |
|---|---|
| `worker.js` | Cloudflare Worker 全部逻辑（4 个路由 + CORS + 缓存 + key 轮换） |
| `wrangler.toml` | 部署配置 |
| `index.html` | GitHub Pages 前端 demo（对话 / 无审查 / 图片，全流式） |
| `proxy.mjs` | 非 Cloudflare 环境用的 Node 版代理（VPS / 本地调试，已验证） |

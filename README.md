# ai · awu 四件套接入

把 awu.ct.ws 上那四个免费 AI 接进自己的站：**GitHub Pages 前端 + Supabase Edge Function 后端**。

## 线上地址

| 项 | 值 |
|---|---|
| 前端主页 | https://一.fun/ai/ |
| 链路自检 | https://一.fun/ai/check.html |
| 后端（主） | `https://jsrxbpysgaywdhnntqnl.supabase.co/functions/v1/awu-api` |
| 后端（备） | `https://awu-api.3552453862.workers.dev`（Cloudflare Worker，国内被墙） |
| 仓库 | https://github.com/lhc8055/ai |

> **为什么后端从 Cloudflare Workers 换到 Supabase**：`*.workers.dev` 在大陆被 DNS 污染（解析到 Facebook 的 IP），手机浏览器直接 `Failed to fetch`。Supabase 的 `*.supabase.co` 国内可直连，而且你项目已经有了。实测四条链路全通，延迟 1.2~3.2s。

## 快速接入（SDK）

```html
<script src="https://一.fun/ai/sdk.js"></script>
<script>
  // ① 图片（直连，无需后端）
  AwuAI.image('一只戴耳机的柴犬').then(src => img.src = src);

  // ② OVO 对话（直连，流式）
  AwuAI.chat('你好', { system: '你是本站助手', onDelta: (c, full) => out.textContent = full });

  // ③ 无审查（走后端，服务端记会话）
  AwuAI.notrack('你好', { persona: 'detailed', onDelta: (c, full) => out.textContent = full });

  // ④ 啊呜（走后端，key 在服务端）
  AwuAI.agnes('你好', { onDelta: (c, full) => out.textContent = full });

  // 换后端 / 探活
  AwuAI.backend('https://awu-api.3552453862.workers.dev');
  AwuAI.health().then(console.log);
</script>
```

四个方法都内建 402 限速处理（读 `Retry-After` 自动等一次，可用 `{noRetry:true}` 关掉），网络失败会翻译成「网络不可达（域名被墙 / DNS 污染 / CORS 被拒）」。

## 架构

```
访客浏览器 ─► GitHub Pages
   ├─ ① 图片   ──直连──► image.pollinations.ai        （ACAO: *）
   ├─ ② OVO   ──直连──► text.pollinations.ai/openai  （ACAO: *）
   └─ ③ 无审查 ─┐
      ④ 啊呜   ─┴──► Supabase Edge `awu-api` ──► 上游
```

- **①② 必须直连**：额度按访客 IP 算（图片 1 张/45 秒、文本 1 条/45 秒）；走后端会让全站挤在一个出口 IP 上。
- **③④ 必须走后端**：③ 上游不发 CORS 头（`OPTIONS` 403）+ 只放行浏览器 UA；④ 的 key 放前端等于公开。

## Edge Function 路由

前缀 `https://jsrxbpysgaywdhnntqnl.supabase.co/functions/v1/awu-api`

| 路由 | 上游 | 说明 |
|---|---|---|
| `GET /` | — | 路由表 + 健康检查（页面打开时会预热一次，消冷启动） |
| `POST /chat` | `text.pollinations.ai/openai` | OpenAI 格式，SSE 透传 |
| `GET /image?q=&w=&h=&seed=` | `image.pollinations.ai/prompt` | 402 时回 `retry_after` |
| `POST /agnes` | `api.agnes-ai.cn/v1/chat/completions` | 三把 key 轮换，回 `X-Key-Index` |
| `POST /notrack` | `nottrackai.com/api/dispatch` | 伪装 Chrome UA；`X-Awu-Uid` 头传访客 uuid，上游 uid 从响应头回传 |

源码：[`functions/awu-api/index.ts`](functions/awu-api/index.ts)。重新部署：

```bash
curl -X POST "https://api.supabase.com/v1/projects/jsrxbpysgaywdhnntqnl/functions/deploy?slug=awu-api" \
  -H "Authorization: Bearer $SUPABASE_PAT" \
  -F 'metadata={"entrypoint_path":"index.ts","name":"awu-api","slug":"awu-api","verify_jwt":false};type=application/json' \
  -F "file=@functions/awu-api/index.ts;type=application/typescript"
```

## 前端行为

- **图片 / OVO 直连**，命中 `402 FREE_LIMIT` 会读 `Retry-After` 倒计时并自动重试一次。
- **③④ 走后端**，后端地址可在「设置」里改（localStorage `awu_api`），预设 Supabase / Worker 两套。
- `check.html`：**单次运行锁**（不会连点撞限速）、串行执行、每条链路独立状态、402 自动倒计时。
- 访客 uuid 存 `localStorage.awu_uid`，会话 id 存 `localStorage.awu_chat`。

## 文件

| 文件 | 作用 |
|---|---|
| `index.html` | 前端：对话 / 无审查 / 图片 / 设置 |
| `check.html` | 链路自检（单次锁 + 402 倒计时） |
| `functions/awu-api/index.ts` | Supabase Edge Function 后端（主） |
| `worker.js` | Cloudflare Worker 版后端（同逻辑，境外网络可用） |
| `wrangler.toml` / `proxy.mjs` / `test_worker.mjs` | Worker 部署配置 / Node 代理 / 本地测试脚本 |

## 已知坑

- `*.workers.dev` 国内 DNS 被污染 → 必须用 `*.supabase.co` 或自有域名。
- 图片 `seed` ≤ `2147483647`，超了 400。
- 文本免费池 `402 FREE_LIMIT`，同 payload 命中公共缓存（`x-cache: HIT`）则不限 → 前端每次换随机 `seed`。
- 无审查 AI：默认 `curl`/`node` UA → 403（后端已固定 Chrome UA）；连续两发会 `code:"ratelimit"`，前端提示隔 3 秒。
- Edge Function 免费档有冷启动（首次约 1~40s 不等），页面加载时会先 `GET /` 预热。

## Supabase 相关

- 项目 `lhc` / `jsrxbpysgaywdhnntqnl`（ap-south-1）。
- 前端用 `publishable`（`sb_publishable_…`）或 legacy `anon`；`secret`（`sb_secret_…`）/ `service_role` **只能**放后端。
- 目前 `public` schema 没有表；要做跨设备会话历史，建 `chats` / `messages` 两表并开 RLS（按 `uid`）。

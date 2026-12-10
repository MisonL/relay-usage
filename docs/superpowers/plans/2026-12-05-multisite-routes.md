# relay-usage 多站点路由层 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 把 `src/routes.js` 从「单站点 + 服务端白名单」换成「任意 new-api 站点 + 客户端携带凭据 + 分享链接」的路由层，并补上 SSRF 防护、分享密文与能力探测。

**Architecture:** 全部凭据随请求头进入、只在单次调用内存在。站点地址先过 SSRF 校验，再按「会话模式（站点+访问令牌）」或「分享模式（分享密文+sk）」二选一解析出 `{site, ownerToken, tokenId, tokenName}`，然后调上游。分享密文用 AES-GCM 自包含，服务端不存储。

**Tech Stack:** Cloudflare Workers（ESM）、WebCrypto（AES-GCM / SHA-256）、Node 内置测试器。无新增依赖。

**Spec:** `docs/specs/2026-12-05-design.md`（以「多站点公共实例」一节为准）

> **2026-12-05 变更：分享功能取消。** Task 2（分享密文）整条跳过；Task 4/5 中所有分享分支（`X-Share-Blob`、`X-Strait-Key`、`createShare`/`openShare`、分享链接 UI）删除，只保留会话模式（`X-Strait-Site` + `X-Strait-Token`）。Global Constraints 中「分享模式必须同时具备…」一条作废；Review Focus 第 2 条整条删除。`SHARE_KEY` 已从 Worker secret 删除。

## Global Constraints

- 站点地址只允许 `https:`、端口 443、hostname 含点、无 userinfo；拒绝 IP 字面量与 `localhost`/`*.local`/`*.internal`/`169.254.169.254` 等元数据地址。
- 访问令牌**只从请求头读**（`X-Strait-Token`），绝不进 URL、不进 Cookie、不进日志、不进错误响应、不进 Cache 键。
- 分享模式必须同时具备分享密文（`X-Share-Blob`）与该密钥的 sk（`X-Strait-Key`），且 sk 解析出的 `token_id` 必须等于密文里的 `token_id`。
- 所有上游调用：`redirect: "manual"`、15s 超时、单次 Worker 调用最多 7 次上游子请求。
- 上游错误体不回传；只回固定 reason code（`unauthorized`/`rate_limited`/`timeout`/`bad_response`/`forbidden`/`expired`）。
- 任何查询都必须带非空 `token_name`，且恰好出现一次；每行返回前复校 `token_id`。
- 页面与静态资源走 Assets；`/api/*` 才进 Worker；所有响应带 CSP / nosniff / no-referrer / frame-ancestors。
- 不引入新依赖；测试用 `node --test`。

## Review Focus

1. SSRF：`https://127.0.0.1`、`https://10.0.0.1`、`https://[::1]`、`https://169.254.169.254`、`https://foo.local`、`http://x.com`、含 `@` 的 URL —— 期望全部拒绝且错误不泄露解析结果。
2. 分享链路：过期密文、被篡改密文、sk 与密文 token_id 不一致 —— 期望分别 `expired` / `invalid_share` / `forbidden`，且不透露密文内容。
3. 令牌泄漏：任何错误路径、日志、响应头、Cache 键里都不出现 `X-Strait-Token` 的值 —— 用一个测试令牌跑全部分支断言。
4. 能力差异：目标站点没有 `/api/log/self/export`、`page_size` 上限不是 100、`type` 过滤无效 —— 期望按探测结果降级而不是报错或返回错数。
5. 空数据与失败：上游 401/429/超时 → 明确错误码，绝不返回空数组冒充零消耗。

---

### Task 1: SSRF URL 校验

**Files:**
- Create: `src/lib/url_guard.js`
- Test: `test/url_guard.test.js`

**Interfaces:**
- Produces:
  - `class SiteUrlError extends Error { code: "invalid_scheme"|"invalid_host"|"invalid_port"|"ip_literal"|"private_host"|"userinfo" }`
  - `validateSiteUrl(raw: string): URL`（返回规范化后的 URL，path 必须为空或 `/`）
  - `isForbiddenHost(hostname: string): boolean`

- [ ] **Step 1: 写失败测试**

```js
import test from "node:test";
import assert from "node:assert/strict";
import { validateSiteUrl, SiteUrlError } from "../src/lib/url_guard.js";

const bad = [
  "http://x.com", "https://127.0.0.1", "https://10.0.0.5", "https://[::1]",
  "https://169.254.169.254", "https://foo.local", "https://user:pw@x.com",
  "https://x.com:8443", "https://localhost",
];
for (const u of bad) {
  test(`拒绝 ${u}`, () => {
    assert.throws(() => validateSiteUrl(u), (e) => e instanceof SiteUrlError);
  });
}
test("接受正常站点并去掉尾斜杠", () => {
  assert.equal(validateSiteUrl("https://api.example.com/").origin, "https://api.example.com");
});
```

- [ ] **Step 2: 跑测试确认失败** — `npm test`
- [ ] **Step 3: 实现 `src/lib/url_guard.js`**（`new URL` 解析后逐条校验；IPv4/IPv6 字面量用正则与 `URL.hostname` 判断；私网段含 10/8、172.16/12、192.168/16、127/8、169.254/16、::1、fc00::/7、fe80::/10）
- [ ] **Step 4: 跑测试确认通过** — `npm test`
- [ ] **Step 5: 提交** — `git commit -m "feat: SSRF 站点地址校验"`

---

### Task 2: 分享密文（AES-GCM）——已取消，跳过

> 2026-12-05 主人决定取消分享功能，本任务不实施。

**Files:**
- Create: `src/lib/share.js`（不创建）
- Test: `test/share.test.js`（不创建）

**Interfaces:**
- Produces:
  - `createShare(env, { site, tokenName, tokenId, ownerToken, ttlSec }): Promise<string>` — base64url(`v1` || exp(4B) || iv(12B) || ciphertext)，AAD = `v1||exp`
  - `openShare(env, blob): Promise<{ site, tokenName, tokenId, ownerToken, exp }>` — 过期抛 `ShareError("expired")`，篡改抛 `ShareError("invalid_share")`
  - `class ShareError extends Error { code }`
  - `env.SHARE_KEY` 是 base64 的 32 字节密钥

- [ ] **Step 1: 写失败测试**

```js
import test from "node:test";
import assert from "node:assert/strict";
import { createShare, openShare, ShareError } from "../src/lib/share.js";

const env = { SHARE_KEY: btoa(String.fromCharCode(...new Uint8Array(32).fill(7))) };
const payload = { site: "https://api.example.com", tokenName: "friend-key", tokenId: 42, ownerToken: "OWNER-TOKEN", ttlSec: 60 };

test("往返一致", async () => {
  const blob = await createShare(env, payload);
  const out = await openShare(env, blob);
  assert.equal(out.site, payload.site);
  assert.equal(out.tokenId, 42);
  assert.equal(out.ownerToken, "OWNER-TOKEN");
});
test("篡改即拒", async () => {
  const blob = await createShare(env, payload);
  const t = blob.slice(0, -2) + (blob.endsWith("AA") ? "BB" : "AA");
  await assert.rejects(() => openShare(env, t), (e) => e instanceof ShareError && e.code === "invalid_share");
});
test("过期即拒", async () => {
  const blob = await createShare(env, { ...payload, ttlSec: -10 });
  await assert.rejects(() => openShare(env, blob), (e) => e.code === "expired");
});
```

- [ ] **Step 2: 跑测试确认失败** — `npm test`
- [ ] **Step 3: 实现 `src/lib/share.js`**（`crypto.subtle.importKey("raw", …, "AES-GCM")`；随机 12 字节 IV；`crypto.getRandomValues`）
- [ ] **Step 4: 跑测试确认通过** — `npm test`
- [ ] **Step 5: 提交** — `git commit -m "feat: 分享密文 AES-GCM"`

---

### Task 3: 身份解析与能力探测

**Files:**
- Create: `src/lib/identity.js`
- Test: `test/identity.test.js`

**Interfaces:**
- Consumes: `upstreamJson`（现有）、`validateSiteUrl`
- Produces:
  - `resolveByKey(site, sk): Promise<{ userId, tokenId, tokenName }>` — 调 `/api/log/token`，无行抛 `IdentityError("no_data_yet")`
  - `detectCapabilities(site, ownerToken): Promise<{ tokenKind, exportRoute, pageSizeMax, totalCap, filters }>` — 结果按 `sha256(site + ownerToken)` 在模块内缓存 5 分钟
  - `class IdentityError extends Error { code }`

- [ ] **Step 1: 写失败测试**（注入 fetch）：`no_data_yet`、401→`unauthorized`、能力探测在缺 export 路由时 `exportRoute=false`、`page_size` 返回 100 时 `pageSizeMax=100`
- [ ] **Step 2: 跑测试确认失败**
- [ ] **Step 3: 实现 `src/lib/identity.js`**（探测：`/api/user/self` 认令牌类型；`/api/log/self/export?page_size=1` 判存在；`/api/log/self?page_size=500` 看回传 `page_size`；`type=5` 与不带 type 的 `stat` 对比判过滤是否生效）
- [ ] **Step 4: 跑测试确认通过**
- [ ] **Step 5: 提交** — `git commit -m "feat: 身份解析与站点能力探测"`

---

### Task 4: 路由层

**Files:**
- Modify: `src/routes.js`（整体替换）
- Test: `test/routes.test.js`（整体替换）

**Interfaces:**
- Consumes: `validateSiteUrl`、`resolveByKey`、`detectCapabilities`、`createShare`、`openShare`、`trimLogRow`
- Produces:
  - 请求头：会话模式 `X-Strait-Site` + `X-Strait-Token`；分享模式 `X-Strait-Site` + `X-Share-Blob` + `X-Strait-Key`
  - `GET /api/health` → `{ ok: true }`
  - `POST /api/session` → `{ ok, site, tokenKind, capabilities }`（不回显令牌）
  - `POST /api/share` → `{ blob, exp }`（body `{ site, tokenName, tokenId, ttlSec }`）
  - `GET /api/summary?day=YYYY-MM-DD` → `{ day, quota, usd }`
  - `GET /api/logs?p=&model=` → `{ rows, page, pageSize, total }`
  - `GET /api/export?p=` → `{ rows, next }`
  - 错误码：`invalid_site`(400)、`missing_credential`(401)、`forbidden`(403)、`expired`(401)、`invalid_share`(400)、`no_data_yet`(409)、`unauthorized`(401)、`rate_limited`(429)、`timeout`(504)

- [ ] **Step 1: 写失败测试**：SSRF 站点拒绝、缺凭据、分享过期、分享+sk 的 token_id 不一致、正常会话模式摘要、行上 token_id 被复校、错误体不含令牌
- [ ] **Step 2: 跑测试确认失败**
- [ ] **Step 3: 实现 `src/routes.js`**
- [ ] **Step 4: 跑测试确认通过**
- [ ] **Step 5: 提交** — `git commit -m "feat: 多站点路由层（会话/分享双模式）"`

---

### Task 5: 页面接入

**Files:**
- Modify: `public/app.js`、`public/index.html`
- Test: 手动 + `scripts/smoke.sh`

**Interfaces:**
- Consumes: 上面全部路由
- Produces: 三种界面状态（未连接 / 会话模式看板 / 分享模式看板）+ 生成分享链接

- [ ] **Step 1: 实现「连接」屏**：站点地址 + 访问令牌 → `/api/session`；令牌只进 sessionStorage。**站点是自由文本输入，代码里没有任何站点允许清单或硬编码域名**：任何通过 SSRF 校验的 https 站点都可连；连接成功后显示该站身份（域名 + new-api 兼容判定 + 能力探测结果），让用户确认连对了站。分享链接同样携带站点，所以朋友那条路径自动支持任意站点，不需要他再填。
- [ ] **Step 2: 实现看板**：额度（`/api/summary` 逐日）、明细（`/api/logs`）、导出（`/api/export` 分块 + 进度）、「生成分享链接」（`/api/share`，展示链接与过期时间）。
- [ ] **Step 3: 实现分享模式**：URL fragment 带 `#s=` 密文 → 提示粘 sk → `/api/logs` 等。
- [ ] **Step 4: 本地冒烟** — `wrangler dev` + `curl` 覆盖 4 条错误路径
- [ ] **Step 5: 提交** — `git commit -m "feat: 连接/看板/分享三种界面状态"`

---

### Task 6: 部署与冒烟

**Files:**
- Modify: `scripts/smoke.sh`、`README.md`

- [ ] **Step 1: 扩充 `scripts/smoke.sh`**：health、页面 200 与 CSP、SSRF 拒绝、缺凭据 401、伪造分享 400
- [ ] **Step 2: `wrangler deploy`**
- [ ] **Step 3: 跑冒烟** — 期望全 PASS
- [ ] **Step 4: 提交** — `git commit -m "chore: 多站点冒烟与部署"`

---

## 留给后续：图表、筛选 UI 细节、导出体验、暗色与移动端打磨；开源打包（LICENSE/README/示例配置/脱敏清理）已于 2026-12-06 完成
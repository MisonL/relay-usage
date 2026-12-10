# D1 入库缓存 · 多站点密钥档案 · 响应式 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 给 relay-usage 增加服务端 D1 入库（180 天保留、缓存命中不打上游）、浏览器端多站点多密钥档案（key 与站点绑定）、以及手机/桌面双端布局。

**Architecture:** 后端在现有两级模式路由上加一层「best-effort 缓存」：`src/db.js` 封装 D1 语句，`src/lib/day.js`/`src/lib/dbcache.js` 提供纯函数（日窗口、行键、聚合、完整性判定），路由层对过去日期先读缓存、今天永远实时、上游失败回退缓存并显式标注。前端把站点+密钥作为一条 localStorage 档案管理，新增原生 `<dialog>` 管理面板与顶栏切换器；纯逻辑抽到 `public/profiles.js` 供 node 测试。

**Tech Stack:** Cloudflare Workers + D1 + Workers Assets；无构建、无框架；node --test；wrangler CLI。

**Spec:** `docs/specs/2026-12-05-design.md`（「服务端入库与半年保留」「多站点、多密钥档案」「响应式」三节是本计划的直接依据）

## Global Constraints

- 凭据只从请求头读（X-Strait-Site / X-Strait-Key），绝不进 URL、日志、错误响应、D1 或 Cache 键。D1 只存用量元数据。
- 单次 Worker 调用上游子请求 ≤10；`/api/logs?day=` 与缓存命中的 `/api/summary` 上游调用为 0。
- 错误体只有固定 reason code；空数据与失败必须可分辨；缓存失败绝不改变主结果（best-effort，写失败只 console.warn）。
- 无 `env.DB` 绑定时全站退化为当前的无缓存行为，不报错。
- 不引入任何新依赖；测试用 `node --test`。
- 所有新增/修改先红后绿、独立提交；不格式化无关文件。
- 页面不用第三方脚本、不新增内联脚本；所有上游数据 textContent 渲染；CSP 保持 `script-src 'self'`。
- 站点规范化口径与服务端一致：https、只留 origin、无路径/端口/userinfo。

> Task 1–5 的服务端 D1 缓存与页面消费缓存改动此前已在 master 落地；本分支（profiles）只做 Task 6/7 与二至五轮复评及终审修复，以下 Task 1–5 勾选按现状对齐。

## Review Focus

- 缓存命中数要与真实消耗口径一致：`complete=1` 的日不得被后续不完整结果覆盖，`complete=0` 的日不得在界面上被标成完整。
- 今天永远不得从 `daily` 缓存回；「今天实时」标注必须真实。
- limited 模式「最近 1000 条」窗口截断时，`complete` 判定必须按窗口下界是否早于日界，不能靠行数猜。
- 档案切换时请求头里的站点必须恒等于档案绑定的站点，任何路径不得把 A 站密钥发到 B 站。
- 密钥在 localStorage 明文的提示必须出现在连接屏与管理面板，且管理列表只显示掩码。

---

### Task 1: D1 绑定、迁移与纯函数层

**Files:**
- Create: `migrations/0001_init.sql`
- Create: `src/lib/day.js`
- Create: `src/lib/dbcache.js`
- Modify: `wrangler.jsonc`
- Test: `test/day.test.js`, `test/dbcache.test.js`

**Interfaces:**
- Produces:
  - `dayWindowLocal(day: string, offsetMin: number) -> { startSec: number, endSec: number }`（`endSec = startSec + 86399`，offset 东为正；与现有 `routes.dayWindow` 同口径）
  - `localDayString(unixSec: number, offsetMin: number) -> "YYYY-MM-DD"`
  - `isClosedDay(endSec: number, nowSec: number) -> boolean`（`endSec < nowSec`）
  - `rowKeyOf(row) -> string|null`（优先 `request_id`，其次 `"id:"+row.id`，最后 `created_at|type|model_name|quota|prompt_tokens|completion_tokens` 组合；`created_at` 非有限数返回 null）
  - `rowRecord(site, tokenId, row) -> object|null`（列见迁移；`path` 取 `other.request_path`、`status_code` 取 `other.status_code`）
  - `summarizeRows(rows, startSec, endSec) -> { quota, rows, prompt_tokens, completion_tokens, cache_tokens }`（`created_at` 闭区间）
  - `windowCoversDay(rows, startSec, endSec, nowSec) -> boolean`（非闭日 false；`rows.length < 1000` true，否则 `min(created_at) < startSec`）
  - `clampRetentionDays(raw) -> number`（默认 180，1–3650）
  - `retentionCutoff(nowSec, days) -> { dayCutoff: "YYYY-MM-DD", tsCutoff: number }`

- [x] **Step 1: 写失败测试** `test/dbcache.test.js`：`summarizeRows` 闭区间求和（含负 quota）；`windowCoversDay` 四种情况（非闭日 false、999 行 true、1000 行且 min<startSec true、1000 行且 min>=startSec false）；`rowKeyOf` 优先级与 null；`rowRecord` 从 `other.request_path` 映射 path、缺字段留 null。`test/day.test.js`：offset=480 时 `2026-12-05` → startSec=`2026-12-04T16:00:00Z`，endSec=+86399；`clampRetentionDays("abc")=180`、`0→180`、`9999→3650`。
- [x] **Step 2: 跑测试确认红** `npm test`。
- [x] **Step 3: 实现** 上述模块与 `migrations/0001_init.sql`（建表语句照 spec「表结构」一节，`CREATE TABLE IF NOT EXISTS`、索引 `idx_log_rows_scan`）。`wrangler.jsonc` 增加：
  ```jsonc
  "d1_databases": [{ "binding": "DB", "database_name": "relay-usage-db", "database_id": "<真实 id>", "migrations_dir": "migrations" }],
  "vars": { "RETENTION_DAYS": "180" }
  ```
  执行 `npx wrangler d1 create relay-usage-db` 取真实 id，再 `npx wrangler d1 migrations apply relay-usage-db --remote`，把两条命令与输出贴进报告。
- [x] **Step 4: 跑测试确认绿** `npm test`。
- [x] **Step 5: 提交** `feat: D1 迁移与入库纯函数层`。

---

### Task 2: `src/db.js` 与缓存感知的 `/api/summary`

**Files:**
- Create: `src/db.js`
- Modify: `src/routes.js`
- Test: `test/db.test.js`, `test/routes-summary-cache.test.js`

**Interfaces:**
- Produces（`src/db.js`，全部 `dbEnabled(env) === false` 时返回 null/0 且不抛错；真实 D1 错误向上抛，由调用方 safe 包装）:
  - `dbEnabled(env) -> boolean`
  - `readDaily(env, { site, tokenId, offsetMin, day }) -> { quota, rows, prompt_tokens, completion_tokens, cache_tokens, complete, synced_at } | null`
  - `writeDaily(env, { site, tokenId, offsetMin, day }, agg, syncedAt) -> void`（upsert，`daily.complete=1` 时保留旧 quota/synced_at）
  - `readLogRowsByDay(env, { site, tokenId, startSec, endSec, modelName, page, pageSize }) -> { rows, total }`（`ORDER BY created_at DESC`）
  - `writeLogRows(env, site, tokenId, rows) -> number`（按 `row_key` ON CONFLICT DO NOTHING，batch 每 50 条）
  - `purgeOld(env, { dayCutoff, tsCutoff, limit }) -> { logRows, daily }`
- Consumes: Task 1 的纯函数。

- [x] **Step 1: 写失败测试** `test/db.test.js` 用记录型假 D1（`prepare(sql).bind(...args)`、`batch(stmts)`）断言：`writeDaily` 冲突时 `complete` 取 MAX、complete=1 保留旧值；`writeLogRows` 每 50 条一批；`readLogRowsByDay` 带 modelName 时 WHERE 含 `model_name = ?`；`dbEnabled({}) === false` 时全部 no-op。
- [x] **Step 2: 写失败测试** `test/routes-summary-cache.test.js`（复用 `test/routes.test.js` 的 `stub`/`req`/`fullEnv` 写法）：
  1. 闭日无缓存 → `source:"live"`，`complete:true`（full），写了 daily。
  2. 闭日缓存 complete=1 → `source:"cache"`，上游 `calls.length===0`。
  3. 闭日缓存 complete=0、`synced_at = now-3600` → `source:"cache"`，不回源。
  4. 同上但 `synced_at = now-7*3600` → 回源，`source:"live"`。
  5. 回源失败 + 有缓存 → 200、`source:"stale"`、`staleReason:"timeout"`；无缓存 → 原错误码。
  6. 今天（结束时间未到）即使有 complete=1 缓存也回源，`source:"live"`、`complete:false`。
  7. limited：999 行窗口 → complete=true；1000 行且 min>=日界 → complete=false。
  8. 无 DB 绑定 → 行为与现在一致（`source:"live"`，无写库）。
- [x] **Step 3: 跑测试确认红**。
- [x] **Step 4: 实现** `db.js`；`routes.js` 的 `handleSummary(ctx, params, env)` 增加 `source/complete/syncedAt/staleReason` 字段，缓存读写用 `safeCache()` 包住（try/catch + console.warn，失败不影响响应）。`handleApi` 把 `env` 传给各 handler。上游调用预算不变。
- [x] **Step 5: 跑测试确认绿**；`npx wrangler deploy` 后 `scripts/smoke.sh https://usage.example.com` 全 PASS。
- [x] **Step 6: 提交** `feat: /api/summary 接入 D1 缓存（今天实时、过去日缓存优先）`。

---

### Task 3: 明细入库与 `/api/logs?day=` 历史回读

**Files:**
- Modify: `src/routes.js`, `src/db.js`
- Test: `test/routes-logs-cache.test.js`

**Interfaces:**
- `GET /api/logs` 现有行为不变，但每次成功（full 或 limited）后 `writeLogRows`，用上游原始行（不是 `trimLogRow` 结果，需要 `id`）。
- 新增 `GET /api/logs?day=YYYY-MM-DD&offset=&p=&modelName=`：
  - 校验同 `dayWindow`；`dbEnabled` 且 `tokenId` 非空 → 只查 D1，**0 次上游调用**；`pageSize:50`。
  - 响应 `{ rows, page, pageSize, total, mode, source:"cache"|"none", day, coverage:{ scope:"cached_day", rows: total } }`。
  - 行形状与 live 一致：`{ created_at, type, model_name, group, quota, prompt_tokens, completion_tokens, cache_tokens, use_time, is_stream, request_path, status_code }`（D1 的 `grp`→`group`、`path`→`request_path`）。
  - 无缓存 → `rows:[], total:0, source:"none"`，不冒充空数据（前端显示「该日无缓存记录」）。
- `/api/export` 每页也入库。

- [x] **Step 1: 写失败测试**：live 两页各写库一次且用原始行；`?day=` 时上游 `calls.length===0`；`?day=` + modelName 过滤进 SQL；无缓存返回 `source:"none"`；无 DB 绑定时 `?day=` 同样回 `source:"none"`（缓存不可用等价于无缓存，不回错误码）。
- [x] **Step 2: 红**；**Step 3: 实现**；**Step 4: 绿**。
- [x] **Step 5: 提交** `feat: 明细按日入库，支持 /api/logs?day= 缓存回读`。

---

### Task 4: 保留期清理与 Cron

**Files:**
- Create: `src/retention.js`
- Modify: `src/index.js`, `wrangler.jsonc`
- Test: `test/retention.test.js`

**Interfaces:**
- `runRetention(env, nowSec) -> { passes, logRows, daily }`：`clampRetentionDays(env.RETENTION_DAYS)` → `retentionCutoff` → 循环最多 10 轮 `purgeOld(..., limit:5000)`，删不满 5000 即停；无 DB 或非 cron 环境 no-op。
- `src/index.js` 增加 `async scheduled(event, env, ctx)` 调 `runRetention(env, Math.floor(Date.now()/1000))`。

- [x] **Step 1: 失败测试**（假 DB 返回每轮 5000 → 恰好 10 轮停止；返回 4000 → 1 轮停止；断言 cutoff 值）。
- [x] **Step 2: 红**；**Step 3: 实现** + `wrangler.jsonc` `"triggers": { "crons": ["15 3 * * *"] }`；**Step 4: 绿**；`npx wrangler deploy`。
- [x] **Step 5: 提交** `feat: 180 天保留期清理（Cron 03:15 UTC）`。

---

### Task 5: 前端消费缓存字段与按日明细

**Files:**
- Modify: `public/app.js`, `public/index.html`, `public/style.css`
- 复用图表修复引入的 `public/` 金额/几何模块，不重复实现 `formatUsd`。

**Interfaces:**
- 趋势：`state.trend.map` 的每日对象含 `{quota, complete, source}`；柱状图 class 优先级 `bar-err > bar-partial > bar`；新增 CSS `.bar-partial { opacity:.45 }`；`#trend-total` 追加「完整 N 天 / 缓存 M 天」；`source:"stale"` 出现时 `#trend-note` 提示「上游暂时不可用，部分天数为缓存数据」。
- 明细：新增日期输入 `#day-input`（type=date，max=今天）；提交时非空 → `/api/logs?day=…&offset=…&p=1&modelName=…`；`source:"cache"` 时 `#coverage-note` 显示「该日来自服务端缓存（N 条）」；`source:"none"` 时显示「该日没有缓存记录」；此时 `#export-btn` 禁用并给 title 说明（导出是实时接口）。
- 页脚：`<footer class="foot">` 文案：数据保留 180 天，仅存用量元数据（不含提示词与回复内容）；密钥只保存在你自己的浏览器。
- 今天：页面显示「今天为实时数据」。

- [x] **Step 1: 实现**（本任务以 DOM 行为为主，纯逻辑复用 Task 1 的判定结果；不新增前端测试框架）。
- [x] **Step 2: 部署后人工核验**：用真实测试 key 打开页面，断言 7/14/30 天切换、缓存命中（第二次加载同一范围更快且 `source` 变化）、按日明细、导出禁用态；截图结论写进报告。（2026-12-06 协调者真实 key 验收覆盖趋势缓存、按日明细与 CSV 导出，见文末记录）
- [x] **Step 3: 提交** `feat: 页面消费缓存完整性与按日明细`。

---

### Task 6: 多站点多密钥档案

**Files:**
- Create: `public/profiles.js`
- Modify: `public/app.js`, `public/index.html`, `public/style.css`
- Test: `test/profiles.test.js`（Node 直接 import `public/profiles.js`，纯函数无 DOM 依赖）

**Interfaces（`public/profiles.js`）:**
- `normalizeSite(raw) -> string`：`new URL` 校验，https、无 userinfo、port 为空或 443、pathname 为空或 `/`、无 search/hash；返回 `origin`；不合法抛 `Error("invalid_site")`。
- `addProfile(list, { site, key, label }) -> list`：按 `site+key` 去重（存在则更新 label），新项 `{ id: crypto.randomUUID(), site, key, label, tokenName:"", mode:"", createdAt, lastUsedAt }`。
- `removeProfile(list, id) -> list`；`pickNextActive(list, removedId) -> id|null`（最近 `lastUsedAt`）。
- `parseProfiles(raw) -> list`（坏 JSON/非数组 → `[]`，丢弃缺 site/key 的项）。
- `maskKey(key) -> string`（`sk-…` + 后 4 位；长度 <12 时只显示 `sk-…`，不露任何片段）。
- `migrateLegacy({ legacySite, legacySk, list }) -> list`（list 为空且两者都有 → 迁移一条 origin 规范化后的档案）。

**UI（`index.html` + `app.js`）:**
- 顶栏 `<select id="profile-select">`（选项文本 `站点 · maskKey`，value=id）+ `#profile-manage`（管理）+ `#profile-switch`（更换密钥，等同打开管理面板）。
- `<dialog id="profile-dialog">`：`#profile-list`（按站点分组，每行 maskKey + tokenName/mode 徽标 + 「切换」「删除」按钮；按钮均 ≥44px）、添加表单 `#profile-form`（`#p-site`、`#p-key`、`#p-label` 可选）、`#profiles-clear`（清除全部，二次确认用 `confirm()` 文字版）、`#profile-close`；面板顶部固定提示「密钥只保存在本浏览器（localStorage），公共电脑请用无痕模式或删除档案」。
- 初始化：读 `strait.v2.profiles` / `strait.v2.active`；`migrateLegacy` 把旧 sessionStorage 两键变成档案并清掉旧键；有活动档案 → `connect()`。
- 连接成功 → 写回 `tokenName`、`mode`、`lastUsedAt`；失败 → 不切换、连接屏错误提示。
- 删除当前档案 → `pickNextActive` 自动切换；无剩余 → 回连接屏。所有显示用 textContent；任何请求只用当前档案的 site+key。

- [x] **Step 1: 失败测试** `test/profiles.test.js`：规范化拒绝 http/路径/端口/userinfo（返回 `invalid_site`）；去重；坏 JSON → `[]`；`maskKey("sk-1234567890abcd")==="sk-…abcd"`；迁移只在空列表时发生；`pickNextActive` 选最近使用。
- [x] **Step 2: 红**；**Step 3: 实现**；**Step 4: 绿**；部署后实测：建两条不同站点档案、来回切换、刷新页面仍在、删除当前档案自动切走。
- [x] **Step 5: 提交** `feat: 多站点多密钥档案与切换面板`。

---

### Task 7: 响应式收口与双端验收

**Files:**
- Modify: `public/style.css`（必要时 `index.html` 调整结构）

- [x] **Step 1: CSS**：<40rem —— 顶栏换行、`#profile-select` 整行；`dl.quota` 两列；`#trend-chart` 高 9rem；`.pager` 换行且按钮 ≥44px；`dialog` 底部抽屉（`inset:auto 0 0 0`、圆角 `16px 16px 0 0`、`padding-bottom: calc(1rem + env(safe-area-inset-bottom))`）；≥40rem —— dialog 居中、图表 11rem。
- [x] **Step 2: 真视口布局与触控核验**（ego-browser，不是 DevTools 缩窗口）：390×844、768×1024、1440×900 各测一次并加深色；记录 `scrollWidth === clientWidth` 与关键按钮 `getBoundingClientRect().height ≥ 44`（可复现的 DOM 测量，截图非必需）；真实 key 看板由协调者补验。（worker 已复测 390×844 / 768×1024 / 1440×900 与深色连接屏均无横向溢出；真实 key 看板由协调者按 2026-12-06 验收记录核验）
- [x] **Step 3: 部署 + 冒烟** `npx wrangler deploy && scripts/smoke.sh https://usage.example.com`，贴输出。
- [x] **Step 4: 提交** `feat: 手机与桌面双端布局收口`。

---

## 验收清单（全部满足才算完成）

- [x] `npm test` 全绿（当前 294/294；二至五轮复评、终审及终审复评后新增/调整用例见文末证据）。
- [x] `scripts/smoke.sh` 全 PASS；`wrangler d1 migrations list --remote` 返回 `No migrations to apply!`（`0001_init.sql` 已应用）。
- [x] 部署版本 ID、Cron 已创建（`npx wrangler deploy` 输出 Current Version ID 与 `schedule: 15 3 * * *`）。
- [x] 报告含：真实 key 下第二次打开 7 天趋势时上游调用为 0 的证据（`wrangler tail` 或响应 `source:"cache"`）、按日明细返回缓存行的截图结论。（2026-12-06 协调者真实 key 验收：7 天趋势 7/7 天，其中完整 2 天、缓存 2 天；按日明细 1 条；CSV 导出成功且无 sk。见文末记录）
- [x] 不出现任何凭据落库/落日志；`git grep` 未发现疑似真实 sk；D1 表只存用量元数据。

## 验收证据（2026-12-06 二轮复评修复后）

- 测试：`npm test` 266/266 通过。新增/调整覆盖：`maskKey` 短 key 不外露、`parseProfiles` 逐项规范化并丢弃非法站点、`loadProfiles` 读失败返回 null、`addProfile` 在无 `crypto.randomUUID` 时回退生成 id、`decideRollback` 回滚决策。
- 部署：`npx wrangler deploy` 成功，Current Version ID `7a7f78a0-0e8f-4084-a535-bfdb72e01823`；Cron `15 3 * * *` 随部署生效。
- 冒烟：`scripts/smoke.sh https://usage.example.com` 全部 PASS；`wrangler d1 migrations list relay-usage-db --remote` 返回 `No migrations to apply!`。
- 布局：ego-browser 线上实测 390×844、768×1024、1440×900 均 `scrollWidth === clientWidth`，深色模式下同样无横向溢出。
- 跨标签页：两个 Page 实测，tab1 删除档案后 tab2 列表即时同步；tab2 再触发一次整表持久化并刷新，已删档案未复活。
- 断开导出：mock 会话/导出接口实测，断开后 `/api/export` 只发出 1 次请求，提示「连接已断开，导出已取消。」。
- 切换异常：200 + `null` session 与成功落地中途抛异常两种场景，均回滚原档案、恢复控件并重新加载看板（quota/logs/summary 调用数增加），未卡在「切换中…」。
- 存储失败：模拟 `setItem`/`removeItem` 抛错，删除与清除保留档案和会话并提示「浏览器存储不可用，档案仅在本次会话有效。」；断开按用户意图清会话并提示未持久化。
- 真实 key E2E：worker 无真实 sk，未执行；由协调者按下方记录复验。
- 协调者真实 key 验收（2026-12-06，线上 `7a7f78a0` 之后按新版本复核）：自动连接额度 $0.000004；7 天趋势 7/7 天（完整 2 / 缓存 2）；明细 1 条；CSV 导出成功且无 sk；假站切换失败回滚；390/768 无横向溢出。密钥未入库。

## 验收证据（2026-12-06 三轮复评修复后）

- 测试：`npm test` 276/276 通过。新增覆盖：`isConnectedProfile`（只认本页会话档案）、`saveProfileState` 的 `profilesSaved × activeSaved` 部分成功组合、`exportDecision`（任一页失败不生成文件、取消/断开/切换文案、空结果）、`isCurrentRequest`（序号或 dataToken 变化即丢弃迟到响应）。
- 部署：`npx wrangler deploy` 成功，Current Version ID `808aef09-5495-4e7f-8b75-35e8bc1eedbd`；Cron `15 3 * * *` 随部署生效。
- 冒烟：`scripts/smoke.sh https://usage.example.com` 全部 PASS；`wrangler d1 migrations list relay-usage-db --remote` 返回 `No migrations to apply!`。
- 跨标签页会话对齐（ego-browser 两个 Page，stub `/api/*`）：T1 连接 A、T2 切到 B 后，T1 下拉与「当前/已连接」仍只标 A，A 的切换按钮禁用、B 可切换；T1 未因 activeId 变化发出任何看板请求（请求日志为空）。T2 删除 A 后 T1 立即回连接屏，提示「当前档案已在其他标签页删除，已断开。」，下拉只剩 B 并停在占位项，焦点在 `#site-input`。
- 导出中断：stub 第 1 页成功、第 2 页返回 500，点击导出发起 2 次请求但未触发下载（anchor click 0 次），文案「导出中断：站点返回了无法识别的内容（可能不是 new-api 站点，或接口暂时异常），未生成文件。」；切回正常模式导出生成 1 次文件并显示「完成：1 行已下载。」。
- 布局与触控：ego-browser 线上实测 1440×900、768×1024、390×844 均 `scrollWidth === clientWidth`；管理/更换密钥/断开/刷新额度/导出/关闭/清除全部/时间范围按钮高度实测均为 44px；时间范围 `aria-pressed` 随点击更新（切到 14 天后 7:false / 14:true / 30:false）。
- 对话框关闭：关闭后 `#p-key` 清空（`close` 事件异步触发，等待后验证）；表单失败不清空、可重试。
- 断开：回到连接屏并聚焦 `#site-input`，存储可写时无错误提示。
- 断开的存储失败兜底：模拟 `removeItem` 抛错后断开，提示「浏览器存储不可用：刷新后可能自动重连该档案。」并写入 sessionStorage 一次性标记；刷新后标记被消费、`/api/session` 调用为 0，即使 activeId 仍在也停在连接屏。
- 测试期间生产 localStorage 先备份后恢复，`profiles` 与 `active` 均还原成功；未使用任何真实 sk。
- 真实 key E2E：worker 无真实 sk；由协调者按上方记录复验。

## 验收证据（2026-12-06 四轮复评修复后）

- 测试：`npm test` 280/280 通过。新增覆盖：`contrastRatio` 与 style.css 配色 token 断言（浅色 5.80/6.15、深色 5.91/5.60，强调文字与主按钮均 ≥4.5:1）、`maskKey` 长度 <12 只显示 `sk-…`、`.localhost`/`*.localhost` 前后端拒绝、`saveProfileState` 档案表写失败不再写 active。
- 部署：`npx wrangler deploy` 成功，Current Version ID `349c78a9-b476-4953-880b-628963f5365f`；Cron `15 3 * * *` 随部署生效。
- 冒烟：`scripts/smoke.sh https://usage.example.com` 全部 PASS；`wrangler d1 migrations list relay-usage-db --remote` 返回 `No migrations to apply!`。
- 趋势图（协调者发现的 P1）：导出进度条外框改名 `.export-progress` 后，ego-browser 线上实测 7 根柱 `height` 属性 146、`getBoundingClientRect().height` 146、computed height 146px（修复前被压成 6px）。
- 断开与删除：断开后下拉回到占位项「选择档案…」并聚焦 `#site-input`，选中原档案可重新连接；有两条档案时先断开再删除非会话档案，`active` 保持 null、焦点回对话框标题，刷新后 `/api/session` 调用为 0。
- 对比度：ego-browser 线上实测计算样式并换算 WCAG——浅色 chip/错误文字 5.80（bg）/6.15（card）、主按钮白字 6.15；深色 5.91/5.60、深色文字按钮 5.91，全部 ≥4.5。
- 布局：ego-browser 线上 1440×900、768×1024、390×844 均 `scrollWidth === clientWidth`。
- skipAutoConnect：模拟 `removeItem(active)` 抛错，标记在 init 消费后因 activeId 仍存在且清不掉被重新写回；连续两次刷新均停在连接屏、`/api/session` 调用为 0、站点输入回填正常。
- `.localhost`：线上 `POST /api/session` 带 `https://foo.localhost` 与 `https://a.b.localhost` 均返回 400 `invalid_site`。
- 测试期间生产 localStorage 先备份后恢复，`profiles` 与 `active` 均还原成功；未使用任何真实 sk。
- 遗留：真实 key E2E 复验由协调者执行。

## 验收证据（2026-12-06 五轮复评修复后）

- 测试：`npm test` 284/284 通过。新增覆盖：`shouldBlockReconnect` 三态（已持久化+缺失→拦、未持久化+缺失→放行、已持久化+存在→放行、读不到存储→不拦）、样式规则确实引用 `--accent-text`/`--accent-btn*`、`style.css` 无无作用域 `.bar` 高度规则且 `index.html` 使用 `export-progress`。
- 部署：`npx wrangler deploy` 成功，Current Version ID `77351ce1-0ac6-4350-8905-5a5a57b7b7fd`；Cron `15 3 * * *` 随部署生效。
- 冒烟：`scripts/smoke.sh https://usage.example.com` 全部 PASS；`wrangler d1 migrations list relay-usage-db --remote` 返回 `No migrations to apply!`。
- 写失败重连（P2 主场景）：页面内模拟 `setItem(PROFILES_KEY)` 抛错后连接新档案，会话成功且提示「浏览器存储不可用，档案仅在本次会话有效。」，存储仍为空；断开后下拉保留该档案，重选可正常连接、提示不变、档案仍在列表中，未出现「已在其他标签页删除」。
- 真实跨标签页删除：已持久化档案从存储消失（本页未收到 storage 事件）后重选，被拦截并提示「该档案已在其他标签页删除，未重新添加。」，列表回到存储内容（该档案不再出现）。
- 部分成功提示：模拟 `removeItem(active)` 抛错后断开，提示「变更已保存，但当前选择未能保存；刷新后可能连回上一个档案。」，skip 标记写入，焦点回 `#site-input`。
- 布局：ego-browser 线上 768×1024、390×844 均 `scrollWidth === clientWidth`。
- 测试期间生产 localStorage 先备份后恢复，`profiles` 与 `active` 均还原成功；未使用任何真实 sk。
- 遗留：真实 key E2E 复验由协调者执行。

## 验收证据（2026-12-06 终审修复后）

- 测试：`npm test` 289/289 通过。新增覆盖：`parseProfiles` 缺 id 项生成确定性 `auto-<16 位十六进制>`（同一内容多次解析 id 相同、不同 site+key id 不同、显式 id 原样保留）；`mergeUnsavedProfiles` 三态（存储为空保留全部仅内存档案、存储已有同 site+key 不重复且存储版本优先、已持久化但已从存储消失的档案不复活）。
- 部署：`npx wrangler deploy` 成功，Current Version ID `d7c405ee-27e6-4823-90fe-b1746af55c8f`；Cron `15 3 * * *` 随部署生效。
- 冒烟：`scripts/smoke.sh https://usage.example.com` 全部 PASS；`wrangler d1 migrations list relay-usage-db --remote` 返回 `No migrations to apply!`。
- 写失败保留（P2 主场景）：页面内模拟 `setItem(PROFILES_KEY)` 抛错，连接 A 成功（仅内存）后再连接 B，A 仍在下拉与管理列表里且可切换；期间不出现「已在其他标签页删除」。
- 确定性 id：存储中缺 id 的档案在页面刷新前后下拉 value 均为同一个 `auto-6d41038945c9df95`（同一 site+key），id 只含 `auto-` + 16 位哈希十六进制，不含 key 片段。
- 跨标签页删除不复活：仅内存档案不因读取存储基线被抹掉；已持久化档案从存储消失后不因合并复活（由 `mergeUnsavedProfiles` 单测与重连保护共同覆盖）。连接失败 catch 的「会话档案已不在列表则 clearSession」为静态审查覆盖（需成功落地中途异常才触发，未在浏览器构造）。
- 提示与焦点：断开时 activeId 写失败提示「断开状态未能保存，刷新后/下次打开时可能仍会自动连接。」；删除最后一条档案/清除全部时档案表为空，部分成功提示写到连接屏且不提「连回上一个档案」；删除当前档案后自动连接下一条失败时回到连接屏并聚焦 `#site-input`。
- 档案行模式徽章改为中文「完整 / 受限」，与看板文案一致；ego-browser 实测两条档案分别显示「完整」「受限」。
- 布局：ego-browser 线上 768×1024、390×844 均 `scrollWidth === clientWidth`。
- 测试期间生产 localStorage 先备份后恢复，`profiles` 与 `active` 均还原成功；未使用任何真实 sk。
- 遗留：真实 key E2E 复验由协调者执行；开源打包（MIT LICENSE、`wrangler.example.jsonc`、`.dev.vars.example`、README）已于 2026-12-06 完成（无脱敏截图，README 不放截图）。

## 验收证据（2026-12-06 终审复评修复后）

- 测试：`npm test` 294/294 通过。新增覆盖：`deleteFailureRecovery`（stored=[] 且 memory 有 A/B → 恢复后 A/B 都在；存储已持久化项与仅内存项合并且存储在前；会话档案不在恢复列表 → keepSession=false；存储读不到时保留操作前快照）与 `shouldKeepSession`（仅已连接且会话档案缺失时才需要断开）。
- 部署：`npx wrangler deploy` 成功，Current Version ID `2831551a-367c-4d79-8024-f1b52e547d05`；Cron `15 3 * * *` 随部署生效。
- 冒烟：`scripts/smoke.sh https://usage.example.com` 全部 PASS。
- 删除写失败（复评者场景，ego-browser stub `setItem(PROFILES_KEY)` 抛错）：连接 A、B（均仅内存）后删除 B，A/B 都留在下拉与管理列表、列表非空，看板仍连着 B（删除未生效，符合预期），对话框提示「浏览器存储不可用，档案仅在本次会话有效。」且焦点回 `#profile-dialog-title`；再删除非会话档案 A，列表仍保留 A/B、焦点回标题。
- 恢复空列表/会话守卫：连接 A 成功后开启写失败并模拟其他标签页删除 A，删除 A 触发恢复得到空列表，页面关闭对话框并断开，提示「当前档案已不在档案列表，已断开。」，下拉只剩「还没有档案」，焦点回 `#site-input`。
- 断开文案：`removeItem(active)` 抛错后断开，提示「断开状态未能保存，刷新后/下次打开时可能仍会自动连接。」，skip 标记写入、焦点回 `#site-input`。
- 测试期间生产 localStorage 先备份后恢复，`profiles` 与 `active` 均还原成功；未使用任何真实 sk。
- 遗留：真实 key E2E 复验由协调者执行。

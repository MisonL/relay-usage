# relay-usage

给任意 new-api 中转站账号主人用的**密钥用量查询台**：打开页面，填站点地址 + 自己的一把 `sk-`，就能看这把密钥的额度、按天消耗、逐条明细，并导出 CSV。

[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)

- 形态：Cloudflare Worker + Workers Assets（同源返回页面 + 只读代理，无构建、无运行时依赖）
- 设计：`docs/specs/2026-12-05-design.md`（以「多站点公共实例」一节为准）· 计划：`docs/superpowers/plans/2026-12-05-d1-profiles-responsive.md`

## 自部署

前置：Node.js 20+、一个 Cloudflare 账号（Workers 免费档即可；首次运行 wrangler 命令会引导 `npx wrangler login` 授权）；想用自己的域名就先把域名接入 Cloudflare，先用 `*.workers.dev` 子域也可以。

```sh
git clone https://github.com/MisonL/relay-usage relay-usage
cd relay-usage
npm install

# 1. 复制部署模板，按注释填 Worker 名与域名
cp wrangler.example.jsonc wrangler.jsonc

# 2. 创建 D1 数据库，把返回的 database_id 填进 wrangler.jsonc
npx wrangler d1 create <your-db-name>

# 3. 建表
npx wrangler d1 migrations apply <your-db-name> --remote

# 4. 部署（首次部署会创建 Worker）
npx wrangler deploy

# 5. 可选：配置站点管理令牌，开启 full 模式（JSON 格式见「两级模式」）
npx wrangler secret put SITE_TOKENS
```

- 部署完成后打开 `https://<your-domain>`（未绑定自定义域则用 Worker 的 workers.dev 地址），粘贴自己的 `sk-` 即可查询。
- 不用 D1 也能跑：删掉 `wrangler.jsonc` 里的 `d1_databases` 与 `triggers`，服务退化为无缓存（额度与最近 1000 条仍可用）。
- 本地开发：`cp .dev.vars.example .dev.vars`（按需填 `SITE_TOKENS`），再 `npx wrangler dev --port 8799`。
- `.dev.vars` 与 `wrangler.jsonc` 含部署专属信息，已被 gitignore；仓库只保留 `*.example` 模板。

## 两级模式

- **full（完整历史）**：部署侧可选配置 secret `SITE_TOKENS`（站点 → 账号数组），sk 解析出的 `user_id` 精确匹配到某项时，Worker 用该项的管理令牌调 `/api/log/self`，明细真分页、趋势取 stat 权威值。
- **limited（默认）**：未配置、账号不匹配或管理令牌失效时，只用调用者自己的 sk 调 `/api/usage/token/` 与 `/api/log/token`，只覆盖最近 1000 条日志，界面明确标注。

`SITE_TOKENS` 形如（值只放部署侧，不进前端、不进仓库）：

```json
{ "https://api.example.com": [{ "token": "<管理令牌>", "userId": 1234 }] }
```

同站可配多个账号；同一 `userId` 重复出现时取第一项。

## 多密钥档案

- 顶栏下拉切换已保存的档案；「管理」对话框按站点分组列出档案，可新增、删除单条或清除全部，密钥只显示掩码。
- 密钥只保存在本浏览器 localStorage（明文）；查询时通过 `X-Strait-Key` 请求头发给本服务，服务端只在单次请求内短暂持有并透传给你填写的上游站点，不存储、不进日志、不出现在 URL。公共电脑请用无痕模式，用完删除档案或清除全部。

## 模型倍率与切换分组（可选）

页面提供按需加载的「倍率」区块（`GET /api/ratios`），展示的是**当前定价**，不是按天倍率（new-api 没有按天倍率）：

- 输入倍率 = 模型 `model_ratio` × 分组 `group_ratio`；输出倍率 = `model_ratio × group_ratio × completion_ratio`，两者各自从未舍入的乘积一次四舍五入到 4 位小数（不拿舍入后的输入倍率再乘）。
- full 模式：用 `SITE_TOKENS` 的管理令牌取 `/api/pricing`，并用 `GET /api/token/{token_id}` 按 id 直接读当前密钥的分组（该接口不可用时退回 `/api/token/search`）；只列 `enable_groups` 包含该分组的模型，`quota_type=1` 或 `model_price > 0` 的按次计费模型标注「按次」。`completion_ratio` 缺失或坏值的非按次模型直接跳过，不按 1 倍静默。管理令牌失效（401）且档案里填了访问令牌时，回退用访问令牌取分组与 pricing；两条路径都失败才按 `pricing_unavailable` 展示。
- limited 模式：`/api/pricing` 需要登录，默认拿不到倍率；档案里填了「站点访问令牌」时，Worker 会先校验它属于同一账号，再用它取精确分组与 pricing（此时才把访问令牌发给服务端）。
- 令牌分组名为 `auto`（new-api 的保留分组名，动态选择）时无法预览：该分组的 `ratio` 为 `null`，倍率卡片显示「auto 为动态分组，倍率不可预览」。
- 该区块点击后才加载；上游不可用时隐藏表格，只保留一句说明。

「切换分组」只改当前档案这把 `sk` 对应的令牌，不会碰账号下的其他密钥。**档案里填了站点访问令牌才会出现该功能**（full 模式看倍率不需要它，切换分组则必须要），服务端校验顺序：

1. 用 `sk` 解析出 `user_id` / `token_id` / `token_name`；
2. 访问令牌调 `/api/user/self`，`id` 必须等于第 1 步的 `user_id`，否则 `access_token_mismatch`；
3. 用访问令牌 `GET /api/token/{token_id}`（站点按 `user_id` 过滤，天然取不到别人的令牌），必须存在且 `id` 匹配，否则 `token_not_found`；
4. 目标分组必须来自 `/api/user/self/groups`（分组名两侧空格会被忽略；站点提供 `auto` 时同样允许），否则 `invalid_group`；
5. 回写 `PUT /api/token/` 时只带上游可写字段（`id`、`name`、`expired_time`、`remain_quota`、`unlimited_quota`、`model_limits_enabled`、`model_limits`、`allow_ips`、`group`、`cross_group_retry`），只改 `group`，`key` 等只读字段一律不碰。

第 5 步回写的是**令牌快照**，不是增量：上游 `UpdateToken` 用请求体覆盖全部可写字段，没有部分更新端点；省略字段会把额度写成 0，所以服务端在分组白名单校验通过之后、发 `PUT` 之前才读取快照，把窗口压到最小。极端情况下（同一时刻别的客户端在消费，或站点控制台改了这些字段），本次切换可能把这一趟往返内的消耗回写掉；这与在站点后台编辑令牌的行为等价，本服务不提供 `remain_quota`、`expired_time` 等额度类字段的修改能力。分组切换失败或访问令牌权限不足（`access_denied`，通常是 PAT 缺少 `profile:read`、`api_key:read` / `api_key:write`）时不会有任何写入。

访问令牌是**账号级凭据**，和 `sk` 一样明文保存在本浏览器 localStorage；公共电脑请用无痕模式，用完删除档案。任何路径都不会把访问令牌或 `sk` 写进响应、日志与错误消息。

## 安全边界

- 凭据只从请求头读（`X-Strait-Site` / `X-Strait-Key`；倍率与分组接口另可带 `X-Strait-Access-Token`），不进 URL、日志、错误响应与缓存键；页面把 sk 保存在本浏览器 localStorage 的档案里（明文，供多档案切换，关页不失效）；旧版 sessionStorage 键首次加载会迁移并删除（写失败会保留旧键，下次启动重试）；公共电脑请用无痕模式或删除档案。
- 站点地址逐条过 SSRF 校验（仅 https:443、非 IP 字面量、非内网/元数据、无 userinfo）；上游调用 `redirect: "manual"`、15s 超时、单次 Worker 调用最多 10 次子请求（免费档上限 50，留出 429 重试与能力探测余量）。
- 错误体只有固定 reason code；空数据与失败可分辨（401 / 429 / 超时 / 坏响应各自成码）。
- 密钥吊销/缓存窗口：身份解析与密钥名检查结果最多缓存 5 分钟（管理令牌 401 的否定结果 60 秒），额度 30 秒，数据级短缓存 10–60 秒。吊销一把 sk 或轮换管理令牌后，最长约 5 分钟内仍可能从缓存拿到该密钥的旧身份/额度数据（上游数据本身仍受令牌失效与 D1 完整性规则约束）；需要立即失效时等缓存窗口过去，或重新部署（会替换 isolate，清掉进程内缓存）。
- 页面与静态资源走 Workers Assets，安全头由 `public/_headers` 下发（CSP / nosniff / no-referrer）；`/api/*` 与兜底走 Worker。不发任何 CORS 头。

## 保留期清理

D1 的清理由 Cron（每天 03:15 UTC）执行：每轮最多删除 5,000 行，默认最多 10 轮，删不满一轮即停。首次启用或积压较多时可把 `RETENTION_MAX_PASSES`（1–20）调大，写进 `wrangler.jsonc` 的 `vars`（普通变量，不是 secret）。上限 20 是因为 D1 Free 档每次调用最多 50 次查询，一轮清理 = 2 条 DELETE，20 轮 = 40 次；超过当轮上限的剩余行会在次日 Cron 继续清理。

## 服务端存储（D1）

可选绑定 D1（`wrangler.jsonc` 的 `DB` 与 `migrations/`）；不配也能跑，只是没有缓存。

- 存什么：`daily`（按站点 + token_id + 时区偏移 + 日的聚合：quota、行数、tokens、完整标记、同步时间）与 `log_rows`（逐条用量元数据：时间、模型、分组、quota、tokens、耗时、是否流式、类型、路径、状态码）。
- 不存什么：提示词与回复正文、任何凭据（sk / 管理令牌）、用户名、IP、渠道信息。
- 明细去重：`log_rows` 以（站点 + token_id + 行标识）为主键，重复写入不会重复计数。limited 模式的实时列表按「已入库最新时间 − 300 秒」的重叠窗口写入，兜住迟到日志；晚于这个窗口才到达的旧日志不会被补录（full 的分页与导出不设水位，按主键去重）。
- 保留期：默认 180 天（`RETENTION_DAYS` 1–3650 可配），Cron 每天 03:15 UTC 清理。
- full 全量导出按页进行，每页 100 行都会写入 D1；用量大的密钥首次全量导出可能触及 D1 Free 档每天 100,000 行的写入上限，建议分批导出、次日继续（本项目不承诺无限量导出）。
- 删除数据：按「站点 + token_id」删除，请联系部署者；`token_id` 在站点控制台核对，或浏览器开发者工具的网络响应中查看会话响应里的 `tokenId`（D1 列名为 `token_id`）。

### 升级与回滚（0004）

`0004_user_scoped_cache.sql` 会重建 `daily` 与 `log_rows`（主键加 `uid`），并把现有行整表复制为 `uid=0`。这是一次前向迁移：**执行后不能只把 Worker 回滚到旧版本**——旧代码按 `(site, token_id, ...)` 读写的表已经不存在，回滚旧 Worker 会直接报错，或者需要重建旧表后才能工作。

- 升级前先备份：`npx wrangler d1 export <your-db-name> --remote --output backup-before-0004.sql`。
- 成熟库（180 天内日志行很多）注意 0004 是整表复制，执行时间与库大小成正比，尽量在低峰期跑 `wrangler d1 migrations apply`。
- 回滚顺序：先停流量（或接受缓存丢失），执行 `scripts/rollback-0004.sql`（手动，不在 `migrations/`，wrangler 不会自动跑）重建 0001–0003 的旧表结构，再部署旧 Worker；也可以直接用上面的 `d1 export` 备份恢复。脚本只恢复 schema、不保留 `daily`/`log_rows` 的缓存数据（空表重建，执行前必须先备份），且旧 Worker 的「同站不同账号同号 tokenId 互相命中」问题会回来——确认根因已排除后再重新升级。
- 0004 之后新写入的行不会再出现在回滚后的空表里；回滚前如有需要，先 export 存档。

## 性能与短缓存

- 服务端把互不依赖的上游调用并行：能力探测与密钥名扫描同时发起；探测内部 export 路由与样本页同时、type 与 group 过滤探测同时。成功路径的上游子请求总数不变（session full 仍是 identity 1 + 探测 4 + 名字扫描最多 2）；管理令牌 401 的短路路径因并行会多出 1 次样本页探测 + 1 次名字扫描，两者都进 60 秒负缓存，每个 60 秒窗口最多各多 1 次。串行层数从最多 7–8 层降到 3–4 层。
- 趋势改为一次批量请求 `GET /api/trend?days=7&offsets=480,480,...&end=YYYY-MM-DD`（2026-12-09 起）：身份与名字门禁每请求只解析一次，服务端逐天复用单日逻辑（今天回源、闭日先读 D1、未命中回源并 write-through），并发 3、总额受单请求上游预算（默认 10 次子请求）约束；`offsets` 为逐日偏移（与天数等长、取值最多两种——合法跨 DST 只会出现切换前后两个偏移），不传时回退单个 `offset`，`end` 只接受客户端今天 ±1 天。单日失败只返回该天 `{day, error}` 占位、不拖垮整批；预算耗尽在趋势批量里表现为该天的 `budget_exhausted` 占位（单日 `/api/summary` 直接返回 HTTP 503，无退避头），前端随后逐日补齐出错的天（已有成功/快照数据不重复请求，批量里已成功的天包括今天也不重取；`rate_limited` 不逐日补齐——限流是全局的，逐日重试只会放大上游）。真正的上游 429 让整请求 429 并把 `Retry-After` 透传（整数秒，>0 才带，封顶 60 秒），前端按 `min(值, 5 秒)` 退避并只重试一次。旧 Worker 返回 `not_found` 时前端自动回退到逐日 `/api/summary`；该端点保持兼容、语义不变。
- 前端遇到 429（包括 WAF/网关返回的非 JSON 429）会暂停后续派发并退避，HTTP-date 形式的 `Retry-After` 忽略；失败天保留错误占位，不会静默当成 0。切范围/重试时同一数据在途去重（TTL 120 秒，必须 ≥ 所有调用方的请求时限——批量趋势最大 120 秒，否则合法的慢请求会在截止时间结算前被同一范围再次发起）。
- 数据级短缓存（2026-12-09 起，仍是进程内 Map + Cache API 两级）：走到回源分支的 `/api/summary` 缓存 10 秒（原样返回 `source:"live"` 与原 `syncedAt`，最多滞后 10 秒）；闭日零消耗结果另存 60 秒（仍 `complete=false`、仍不写 daily `complete=1`，仅 full 读取）；`/api/logs` 首页（`p=1`）15 秒（命中不再回源、不再写 D1；full 且名字状态 missing/unknown 时绕过缓存）；`/api/trend` 批量结果 10 秒（仅 series 无错误、且 mode=limited 或名字确认为 ok 时写；任一条目带 `cache_contradiction` 时整批不写）。所有键都带「站点 + userId + tokenId」（同站点不同账号的同号 tokenId 不会互相命中；userId/tokenId 不完整时整条禁用），只含固定合成 origin、版本盐、命名空间与 SHA-256 摘要，明文凭据不进键与值；命中时按本次请求重算信任字段（complete/warning/modeVerified，只降不升：矛盾结果 `cache_contradiction` 命中后仍保留 warning 且 `complete=false`），读写失败静默回退，异常路径不进缓存。
- 身份、能力探测、密钥名状态缓存 5 分钟；管理令牌 401 的否定结果只缓存 60 秒（避免 `token_unavailable` 长时间卡住）；`/api/quota` 按「站点 + userId + tokenId」缓存 30 秒。Cache API 的 `put`/`match`/`delete` 与 fetch 子请求共享每次 Worker 调用 50 次的配额（Free 档），不是独立额度；常见单请求的缓存操作约 2–8 次，`/api/trend` 极端情况下（每个闭日都零消耗、全部走缓存读写）约 4×天数+2 次（days=31 时可能超过 50 次配额，超出的缓存读写按失败静默回退，不影响响应正确性）。
- 首屏快照（SWR）：`/api/session` 成功后、三个首屏加载之前，页面从 localStorage 读取同一档案、同一天、同模式、24 小时内的上次快照，按区块渲染（额度、趋势、明细首屏、倍率），并显示「显示上次缓存（MM-DD HH:MM），正在更新…」。快照为 v3 分区块结构：quota / logs / trend / ratios 各带自己的 `*At` 时间戳，加载成功只写自己的区块（quota 总是；明细仅首屏视图第 1 页无筛选；趋势仅本轮实际刷新至少一天且无错误占位（失败天即便保留了旧数据也算失败，fatal 至少算一天；区块只存当前范围的条目）；倍率成功即写），其他区块的值与时间戳原样保留；v2 及更旧快照直接丢弃。逐区块 24 小时过期：一个区块过期不影响其他区块，全部过期才不用。提示时间取 `snapshotFreshness`（各非空区块 `*At` 与趋势条目 `syncedAt` 的最旧值），不用写入时刻；首屏三个加载用 pending 计数，全部回来且无失败才隐藏，有失败显示「更新失败，显示上次缓存（…）；额度、明细未能更新」，首屏开始 30 秒后看门狗把提示切成「更新较慢，仍显示上次缓存（…），完成后会自动更新」——请求仍在跑，不断言失败，来源真正返回后按实际结果结算；慢速态会同时列出已结算的失败来源（如「额度未能更新；更新较慢…」），不被单一的「较慢」文案掩盖。失败天若有旧数据（区块里该天带自己的 syncedAt）只影响提示、不阻止区块保存；失败天没有旧数据时会写入错误占位并阻止该次区块保存（写回不等于刷新）。请求默认 45 秒截止时间（AbortController，覆盖 fetch 与响应体读取；`api()` 的 `opts.timeoutMs` 可按端点覆盖——`/api/session`、`/api/export` 与分组 PUT 都按 45 秒，批量 `/api/trend` 按天数放大预算（`trendTimeoutMs`：7 天 60 秒、14 天 90 秒、30 天封顶 120 秒——服务端按天并发 3、单天上游超时 15 秒，默认 45 秒覆盖不了合法的冷批量），覆盖服务端单请求最坏 15s 上游超时 + 5s 429 等待、identity 探测 8s 以及多请求组合的合法时长；响应头已到且非 2xx 时，即使读体超时也按状态码分类，429 仍按 `Retry-After` 退避），超时按 `timeout` 错误走既有失败路径结算，挂住的来源不会把提示永远停在「正在更新」。分组 PUT 超时后读回 `GET /api/groups` 核对：读回期间保持 apply/单选锁定（45 秒 abort 并不能停止服务端写入，放开控件会让用户与服务端迟到写入交叉）；一次读回不确认就隔 2 秒再读一次（PUT 可能只是迟到生效），两次都确认不了才显示「写入超时，且暂时无法确认当前分组，请稍后刷新分组列表确认。」；当前分组等于目标即按成功展示。写入前校验会话代际与档案（断开/切换后旧会话的迟到响应不写）；档案已换人时旧 continuation 只返回、不复位分组 busy，避免清掉新档案在途写入的锁；切换失败回滚时按档案的在途写入计数（`state.groups.writesByProfile`）决定：只检查回滚目标档案自己的在途写入，已结算才复位 busy，仍在途则保持锁，由 continuation 在回滚后（会话档案已恢复）按正常路径复位并应用结果；其他档案跨切换的残留写入不参与判定，不会永久锁死到刷新页面。趋势里恢复的条目一律标成 `source:"snapshot"`，不得据此宣称「今天为实时数据」；full↔limited 切换会清空趋势缓存重取（模式不匹配的整份快照直接丢弃；区块保存的基线也按档案/站点/日期/模式匹配，模式不匹配时按空基线重建，同槽其他区块（含与模式无关的额度）会一并丢弃——这是有意取舍，避免另一模式的标注混入）。迟到的趋势响应若模式与当前会话不一致（含 `modeVerified:false` 的旧模式整包或逐日汇总），不写入缓存也不计数，记 `modeDirty` 后按当前模式整体重载；一次用户操作（首屏、切范围、手动刷新）共享 1 次重载预算，批量、逐日补齐、回退与 modeDirty/窗口变化的重载共同消耗，用尽后不再发请求、按失败收口（保留旧数据）；fatal（unauthorized/no_data_yet）与 429 重试耗尽优先，不触发模式重载；趋势加载带模式代际（`state.modeGen`），加载途中模式真正变化后旧代际的响应整条作废；所有数据请求（明细、导出、趋势批量/逐日）都在发起时捕获模式代际，消费响应时代际已变即丢弃——迟到的旧代际响应不会把模式升回去。旧代际的明细响应整条丢弃（不渲染、不写快照），并立即按当前代际重拉同一页（保留当前列表）；重拉带 1 次预算（再遇到旧代际响应就停，不无限重发）、预算耗尽时按来源失败结算提示与状态（不停在「正在更新」）和 catch（渲染/存储异常按来源失败结算，不产生 unhandled rejection）。导出逐页校验代际，变化即停止且不生成部分文件（「模式已变化，导出已停止」）；每页之间 350ms 节奏等待窗口内也检查代际，模式已变则下一页不再发出，不白打一次上游请求。`syncMode` 只接受 `modeVerified:true` 的数据响应改写会话模式，full↔limited 双向都生效（重新配置管理令牌后能升回 full 并清空重取趋势）；limited 会话里缺 `mode` 的响应视为不可验证、不写入。趋势加载在发起时冻结 today、逐日偏移与缓存键，响应到达不再重算；若本地日期或某天偏移在请求途中变化（跨午夜/改时区/DST），本轮不保存、不按成功收口，按预算重载一次——窗口变化优先于本轮失败状态：即使批量/逐日已经失败，也走同一收口，绝不拿冻结的旧 `today` 保存。逐日 429 按天记录、重试成功后移除，一次已成功的限流重试不会让整轮永久带上失败标记、进而跳过窗口收口；批量路径同样先让尝试状态机消费结果再做代际检查——重试成功或重试失败（非 429）都按尝试结果更新限流标记（仅重试仍 429 时保持 directFail：不重载也不逐日补齐，直接失败收口——限流是全局的，逐日重试只会放大上游；模式切换已清空趋势缓存，逐日补齐会误判全部天缺失），即使结果因旧代际被丢弃也照常更新：重试成功/非 429 失败清除限流状态，收尾按重载预算整批重取新模式，不退化成逐日补齐或「暂无数据」。恢复快照时以 `trendDays` 设定首屏加载范围（不硬编码 7 天；范围按钮由首屏 `loadTrend` 起始统一同步，避免两处各写一份），只恢复当前 `offset` 口径的条目，没有可用条目不显示缓存提示。趋势失败注记按三态：没有任何数据时「本次刷新失败，暂无数据」；本轮刷新了部分天时「部分天数刷新失败，其余为本次新数据」；一天都没刷新但有上次数据时「本次刷新失败（时间），显示上次数据」。三态都抑制「今天为实时数据」，下次成功清除；首屏 pending 未清零时，已结算的失败来源也会显示（如「正在更新…；额度未能更新」）。趋势失败天统一按与会话一致的 `offset:day` 键记录（逐日补齐成功后能清掉批量留下的失败）；趋势区块按当前范围逐天用 `keyOf` 取条目，同一天的旧 offset 残留键不会写回、不会挤占 31 条上限。明细的 200 响应逐行验形（`rows` 是数组、每行是对象且带必要字段，`page`/`pageSize`/`total` 是数字，`rows:[null]` 属坏响应），坏响应与网络失败同一收尾（保留快照/keepSnapshot 的旧列表、状态报错、清覆盖说明、隐藏分页、按当前筛选更新来源与导出按钮）、不写区块；`source:"error"` 是缓存不可读的 200 占位，不清除首屏的明细失败。快照是单槽的，删除任一档案时按 profileId 匹配清除（断开本身保留快照），清空全部档案时整槽删除。快照只存展示数据（键 `strait.v2.snapshot`），绝不存 sk / 访问令牌 / 管理令牌（每个区块按白名单重建），日志行最多 200 条、趋势最多 31 天；存储写失败静默忽略。
- 明细写库去重：full 模式首页回源后，若 `rows[0]` 的行键与 D1 已入库最新行一致、且本页最后一行（最旧行）也已入库，跳过 `writeLogRows`——重复浏览同一页不再放大 D1 写入；上次批写若在后续批次失败，尾部行缺失会让去重失效并补写，不会永久跳过。同一账号的并发首页请求在进程内串行化「读最新行→决定写/跳过」（跨 isolate 仍是 best-effort，靠 `ON CONFLICT` 兜底）。已知边界：迟到且带旧 `created_at` 的行不会改变首行、也就不会触发写入（与 limited 的水位限制同类）。
- `migrations/0003_log_rows_page_indexes.sql` 把明细分页索引补成 `(site, token_id, created_at DESC, row_key DESC)`（模型过滤同理并加 `model_name`）：翻页排序完全由索引满足（`EXPLAIN QUERY PLAN` 无 TEMP B-TREE），`LIMIT/OFFSET` 不再先排完整个日窗口；旧的两个前缀索引被替换，索引数量不变，但每条索引项多了 `row_key`，写入放大略增。
- `migrations/0004_user_scoped_cache.sql` 给 `daily` / `log_rows` 增加 `uid`（上游 user_id）并纳入主键与索引：同站点不同账号的同号 tokenId 不再共用一行缓存。旧数据无法反推账号，整表复制为 `uid=0`（真实用户不再命中，保留到 180 天清理自然过期）。
- 部署前后可用 `scripts/bench.sh` 对同一实例逐端点计时（每次页面操作对应一次请求，quota 的第 2 次起会命中 30 秒短缓存）：

```sh
STRAIT_BENCH_BASE=https://<your-domain> \
STRAIT_BENCH_SITE=https://<上游站点> \
STRAIT_BENCH_KEY=<sk> \
scripts/bench.sh
```

凭据只从环境变量读，请求头经 `curl --config -` 从 stdin 传入，不进命令行参数、不落盘，输出只有端点、HTTP 状态与耗时。

## 支持范围

- 目标站点是标准 new-api 部署；limited 模式依赖 `/api/log/token` 恒为最近 1000 条的官方实现（`common.MaxRecentItems`）。站点若改动该上限，limited 的覆盖标注会失真，full 模式不受影响。
- new-api ≤ v0.10.x 的访问令牌接口需要 `New-Api-User: <userId>` 请求头（缺失或不匹配直接 401；已对 v0.9.0 / v0.10.0 的 `middleware/auth.go` 核实）；本服务在能确定 user id 时自动附带，且只加在访问令牌路径上（管理令牌路径不知道它自己的 user id，不传）。新版 new-api 已废弃该头、不参与鉴权，多带无害。
- full 模式对站点版本有要求：站点需为已废弃 `New-Api-User` 的新版 new-api（v1.0.0-rc 系列及更新的主线）。在 v0.9.x / v0.10.x 等旧版上，管理令牌路径不会附带该头（Worker 无法得知管理令牌自己的 user id），管理令牌会被站点以缺少 `New-Api-User` 拒绝，full 自动降级为 limited（页面可能提示管理令牌不可用）；limited 模式与访问令牌相关功能（倍率回退、切换分组）在旧版仍可用，因为访问令牌路径会用 sk 解析出的 user id 自动附头。旧版部署者应升级站点，或接受 limited 模式。
- full 模式依赖 `SITE_TOKENS` 配置的管理令牌与 `/api/log/self`、`/api/log/self/stat`、`/api/token/search` 三个接口。站点不支持 `/api/token/search` 时名字校验为 `unknown`：照常展示，但历史天数不会被标为「完整」（保守，不写 complete=1），页面 caps 行会提示；缺其他接口时对应功能降级或给出提示。
- 管理令牌在请求间失效、名字校验暂时不可用时，即使命中 complete=1 缓存也按不完整返回，并带 `name_check_unavailable`；页面 note 提示「名字校验暂时不可用，完整标记可能缺失」。
- full 明细的行归属复校要求行的 `token_name` 与会话一致；行里带 `token_id` 时还要求 `token_id` 一致。站点若不返回 `token_id`，这层校验只能覆盖 `token_name`，同名密钥的区分依赖 `/api/token/search` 的扫描（不可用时按 `unknown` 保守处理，见上一条）。
- 闭日 stat=0 且 D1 没有相反证据的天标记为「无记录」（zero）：不计入趋势的「不完整」天数，但趋势 note 会提示「其中 N 天无记录；若该密钥改过名，改名前历史可能不在当前名字下」。
- 站点启用 Cloudflare 人机验证（Turnstile、「Just a moment…」）时，服务端查询会被拦：`cf_clearance` 绑定 IP + UA，无法复用；需要站点对 `/api` 放行，或等待浏览器直连方案（未实现）。
- 部署者注意：`SITE_TOKENS` 里的管理令牌是账号的访问令牌，站点重新生成或重新登录可能使其失效；失效时 full 自动降级为 limited（`token_unavailable`），页面顶部横幅会面向使用者说明「当前只能查看最近 1000 条记录」，部署者需重新生成令牌并重设 `SITE_TOKENS` 后恢复。会话中途降级同样会出现该横幅；缓存/按日回读等未验证响应不会把已知的降级状态冲掉。

## 目录

```
src/          Worker 源码（入口 index.js；routes.js 路由层；lib/ 纯函数：SSRF 校验、身份与能力探测、裁剪、额度、CSV）
public/       前端（index.html + 外部 app.js/profiles.js/flow.js/money.js/trend.js/snapshot.js/style.css + _headers，无内联脚本）
migrations/   D1 建表与索引
test/         node --test 单元测试
scripts/      冒烟脚本与端点计时（smoke.sh / bench.sh）
docs/specs/   设计稿
docs/superpowers/plans/  实现计划
wrangler.example.jsonc   部署配置模板（复制为 wrangler.jsonc）
.dev.vars.example        本地 secret 模板（复制为 .dev.vars）
LICENSE       MIT
```

## 本地开发与测试

```sh
npm test                                # 单元测试（node --test，无依赖，不需要真实密钥）
npx wrangler dev --port 8799            # 本地起服务（8787 常被占用）
scripts/smoke.sh https://<your-domain>  # 部署后冒烟
STRAIT_BENCH_BASE=https://<your-domain> STRAIT_BENCH_SITE=https://<上游站点> STRAIT_BENCH_KEY=<sk> scripts/bench.sh  # 部署前后计时对比
```

给某站点开启 full 模式（可选，先部署再配即可）：

```sh
npx wrangler secret put SITE_TOKENS   # 粘贴上面的 JSON
```

## License

[MIT](LICENSE) © 2026 relay-usage contributors

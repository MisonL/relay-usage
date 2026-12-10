// 多站点两级模式路由层（2026-12-05 变更稿）。
// 凭据一律从请求头进：X-Strait-Site（站点基址，过 SSRF 校验）+ X-Strait-Key（调用者 sk）。
// 模式判定：sk → /api/log/token 首行取 user_id/token_id/token_name；
// SITE_TOKENS（部署侧 secret，站点→账号数组）里 user_id 精确匹配 → full（用配置的管理令牌走
// /api/log/self 全量历史）；匹配不到 / 未配置 / 管理令牌失效 → limited（仅 sk，最近 1000 条）。
// 纪律：任何令牌不进 URL、日志、错误响应或缓存键；单次调用 ≤10 次上游子请求
// （Cloudflare 免费档上限 50，留足 429 重试与探测余量）。能并行的上游调用一律并行：
// 能力探测与名字扫描一起发、探测内部 export∥样本页、type∥group；成功路径上游次数不变，
// session 冷路径的串行层数从 7 层压到 3 层；管理令牌 401 的短路路径因并行会多出
// 1 次样本页探测 + 1 次名字扫描，两者都进 60 秒负缓存，每个 60 秒窗口最多各多 1 次。
// 短缓存分两类（均为两级：进程内 Map + Cache API，见 lib/shortcache.js）：身份/能力/名字/
// 额度，以及数据级（summary 10s、闭日零消耗 60s、明细首页 15s、趋势批量 10s）。
// 所有数据缓存都按「站点 + userId + tokenId」隔离（userId/tokenId 不完整时整条禁用），
// 命中不产生 D1 写。ratios 的定价请求保持串行：管理令牌不可用时不能为提速多打一次 pricing。
// 错误体只有固定 reason code；空数据与失败可分辨（失败绝不伪装成空数组）。
import { validateSiteUrl, SiteUrlError } from "./lib/url_guard.js";
import { resolveIdentity, detectCapabilities, parseSiteTokens, pickSiteToken, IdentityError } from "./lib/identity.js";
import { inspectTokenName } from "./lib/tokenname.js";
import { buildRatioModels, pickTokenGroup, pricingItemsOf, toFiniteNumber } from "./lib/ratios.js";
import { GroupError, fetchGroups, fetchOwnToken, fetchTokenById, tokenGroupOf, updateTokenGroup, verifyAccessToken } from "./lib/group.js";
import { upstreamJson, UpstreamError, MAX_RETRY_AFTER_SEC } from "./upstream.js";
import { trimLogRow } from "./lib/logrow.js";
import { quotaToUsd } from "./lib/quota.js";
import { dayWindowLocal, isClosedDay, localDayString } from "./lib/day.js";
import { summarizeRows, windowCoversDay } from "./lib/dbcache.js";
import { readCache, writeCache, sha256Hex } from "./lib/shortcache.js";
import { dbEnabled, readDaily, writeDaily, readLogRowsByDay, writeLogRows, latestRowTs, dayRowSummary, readLatestRow, rowExists, rowKeyOf } from "./db.js";

const JSON_HEADERS = { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" };
const MAX_SUBREQUESTS = 10;
const EXPORT_CHUNK_LIMITED = 200;
const LOG_TOKEN_CAP = 1000; // /api/log/token 源码写死的上限
const CACHE_TTL_SEC = 6 * 3600; // 不完整日的历史缓存有效期
const WRITE_OVERLAP_SEC = 300; // 明细去重水位向前留出的重叠窗口，兜住迟到日志
const QUOTA_CACHE_TTL_MS = 30 * 1000; // 额度短缓存：30 秒内的刷新不重复打上游
// 2026-12-09 二次优化：除身份/能力/名字/额度外的数据级短缓存（两级，见 lib/shortcache.js）。
// 都只影响「重复请求的延迟与上游次数」，不改变任何字段语义；命中不写 D1。
const SUMMARY_SHORT_TTL_MS = 10 * 1000; // 今日/回源日 summary：最多 10 秒滞后（source 仍为 live）
const SUMMARY_ZERO_TTL_MS = 60 * 1000; // 闭日零消耗：60 秒内不重复回源（仍 complete=false）
const LOGS_PAGE1_TTL_MS = 15 * 1000; // 明细首页：15 秒内重复浏览不再回源、不再写 D1
const TREND_BATCH_TTL_MS = 10 * 1000; // /api/trend 批量结果：10 秒
const TREND_MAX_DAYS = 31;
const TREND_CONCURRENCY = 3; // 批量趋势的上游并发上限

const STATUS = {
  invalid_site: 400,
  invalid_param: 400,
  invalid_token_name: 400,
  missing_credential: 401,
  unauthorized: 401,
  no_data_yet: 409,
  ambiguous_token_name: 409,
  rate_limited: 429,
  budget_exhausted: 503, // 单请求上游子请求预算耗尽（与上游 429 区分：不可通过退避解决）
  timeout: 504,
  bad_response: 502,
  not_newapi: 502,
  method_not_allowed: 405,
  not_found: 404,
  impl_error: 500,
};

class ApiError extends Error {
  constructor(code) {
    super(`api ${code}`);
    this.name = "ApiError";
    this.code = code;
  }
}

const json = (obj, status = 200) => new Response(JSON.stringify(obj), { status, headers: JSON_HEADERS });
// Retry-After 秒数统一口径（与 upstream.parseRetryAfterSec 一致）：整数秒、>0 才写、封顶 60。
const retryAfterHeaderValue = (sec) => {
  const n = Number(sec);
  return Number.isFinite(n) && n > 0 ? String(Math.min(Math.ceil(n), MAX_RETRY_AFTER_SEC)) : null;
};
// 429 把上游的 Retry-After 秒数透传给浏览器；其余错误的状态码、响应体与 no-store 头保持不变。
const errRes = (code, retryAfterSec = null) => {
  const headers = { ...JSON_HEADERS };
  if (code === "rate_limited") {
    const value = retryAfterHeaderValue(retryAfterSec);
    if (value !== null) headers["retry-after"] = value;
  }
  return new Response(JSON.stringify({ error: code }), { status: STATUS[code] ?? 500, headers });
};

function mapError(e) {
  if (e instanceof ApiError) return e.code;
  if (e instanceof SiteUrlError) return "invalid_site";
  if (e instanceof IdentityError) return e.code;
  if (e instanceof UpstreamError) return e.kind; // unauthorized | rate_limited | timeout | bad_response
  return "impl_error";
}

// new-api 响应形状：data 为行数组或 {items:[...]}；不符返回 null。
function dataOf(jsonBody) {
  if (!jsonBody || typeof jsonBody !== "object") return null;
  if (!("data" in jsonBody) && !("success" in jsonBody) && !("code" in jsonBody)) return null;
  const d = jsonBody.data;
  if (Array.isArray(d)) return { rows: d, meta: {} };
  if (d && typeof d === "object" && Array.isArray(d.items)) return { rows: d.items, meta: d };
  return null;
}

const intOr = (v, fallback) => (Number.isFinite(Number(v)) ? Number(v) : fallback);

function parsePage(raw) {
  if (raw === null || raw === "") return 1;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1 || n > 100000) throw new ApiError("invalid_param");
  return n;
}

// 每请求上游预算：fetch 计数超 10 直接抛 BudgetError（由上游层归为 budget_exhausted/503，
// 批量趋势里转成单日占位、由前端逐日补齐；预算被 429 风暴打满时不该伪装成 502 坏响应，
// 也不该冒充上游限流让客户端退避重试）。
function budgetedEnv(env, origin) {
  const budget = { calls: 0, max: Number.isInteger(Number(env.__maxSubrequests)) && Number(env.__maxSubrequests) > 0 ? Number(env.__maxSubrequests) : MAX_SUBREQUESTS };
  const base = env.__fetch || ((url, init) => fetch(url, init));
  return {
    STRAIT_BASE_URL: origin,
    // 短缓存的测试注入口（真实部署走 globalThis.caches）；不向业务层暴露任何凭据。
    ...(env && env.__cache ? { __cache: env.__cache } : {}),
    __fetch: async (url, init) => {
      budget.calls += 1;
      if (budget.calls > budget.max) {
        const e = new Error("subrequest budget exceeded");
        e.name = "BudgetError";
        throw e;
      }
      return base(url, init);
    },
  };
}

const LIMITED_CAPS = Object.freeze({
  tokenKind: null,
  exportRoute: false,
  pageSizeMax: null,
  totalCap: null,
  // limited 模式不做任何服务端过滤探测；模型筛选由 Worker 内存完成。
  filters: Object.freeze({ scope: "none", type: false, group: false }),
});

async function resolveContext(request, env, { needCaps = true } = {}) {
  const siteRaw = request.headers.get("X-Strait-Site");
  const sk = (request.headers.get("X-Strait-Key") || "").trim();
  // 访问令牌是可选的账号级凭据：只有倍率（limited 站点）和分组切换会用到；
  // 其余端点拿到也不会转给上游。缺失时保持 null。
  const accessToken = (request.headers.get("X-Strait-Access-Token") || "").trim() || null;
  if (!siteRaw || !sk) throw new ApiError("missing_credential");
  const siteUrl = validateSiteUrl(siteRaw); // SiteUrlError → invalid_site
  const uenv = budgetedEnv(env, siteUrl.origin);
  const identity = await resolveIdentity(uenv, siteUrl, sk);
  const siteTokens = parseSiteTokens(env.SITE_TOKENS);
  const configured = Object.prototype.hasOwnProperty.call(siteTokens, siteUrl.origin);
  const entry = configured ? pickSiteToken(siteTokens, siteUrl.origin, identity.userId) : null;
  const ctx = {
    siteUrl,
    sk,
    uenv,
    identity,
    entry,
    mode: "full",
    caps: null,
    limitedReason: null,
    accessToken,
    // 本请求是否真的确认过「当前 mode 有效」：能力探测成功、探测到管理令牌失效、或模式
    // 由配置直接确定（未配置/账号不匹配）都算；跳过能力探测且没做令牌调用的路径保持 false。
    capsChecked: false,
  };
  if (!entry) {
    ctx.mode = "limited";
    ctx.limitedReason = configured ? "account_mismatch" : "no_config";
  } else if (needCaps) {
    // 能力探测（export 路由、page_size、过滤）只有 session / 实时明细 / 导出需要；
    // summary、quota、按日缓存回读跳过它。探测与名字扫描互不依赖：这里先把探测挂起，
    // handler 用 Promise.all 与名字扫描一起等，串行层数从 identity→探测→名字→页面 压到两层。
    // 401 仍在探测内部收敛为「降级 limited」；其它错误由等待方按原语义抛出。
    const run = async () => {
      try {
        const caps = await detectCapabilities(uenv, siteUrl, entry.token, { userId: identity.userId });
        // 名字扫描可能先一步发现 401 并降级：迟到的完整能力不得把 limited 的 caps 覆盖回去。
        if (!ctx.downgraded && ctx.mode === "full") {
          ctx.caps = caps;
          ctx.capsChecked = true;
        }
      } catch (e) {
        // 管理令牌失效：降级 limited 继续服务，不炸整个请求。这次探测本身就验证了 mode。
        if (e instanceof IdentityError && e.code === "unauthorized") {
          if (!ctx.downgraded) {
            ctx.mode = "limited";
            ctx.limitedReason = "token_unavailable";
            ctx.capsChecked = true;
          }
        } else {
          throw e;
        }
      }
    };
    const promise = run();
    // handler 可能在等它之前就因参数错误返回 400：先挂一个空 catch，避免未处理拒绝。
    promise.catch(() => {});
    ctx.capsPromise = promise;
  }
  return ctx;
}

// 等待挂起的能力探测（已解析或不存在时立即返回）。只会 await 一次，重复调用无副作用。
async function ensureCaps(ctx) {
  const promise = ctx.capsPromise;
  if (!promise) return;
  ctx.capsPromise = null;
  await promise;
}

// 响应里的 mode 是否可信：探测过能力/令牌，或 mode 由配置直接确定（limited）。
// 未验证的响应（如 /api/logs?day= 纯缓存回读、summary 的 cache/stale）不得让前端
// 改写会话模式，否则会把已知的 token_unavailable 冲掉。
const modeVerifiedOf = (ctx) => Boolean(ctx.capsChecked) || ctx.mode === "limited";

// 请求内降级：管理令牌失效时，本次请求用调用者 sk 走 limited，不把 401 抛给用户。
// downgraded 标记让 summary 把本次 limited 结果视为「未验证」：即使窗口覆盖整日，
// 也不标 complete=1、不写完整缓存。
function downgradeToLimited(ctx) {
  ctx.mode = "limited";
  ctx.limitedReason = "token_unavailable";
  ctx.downgraded = true;
  ctx.caps = { ...LIMITED_CAPS, filters: { ...LIMITED_CAPS.filters } };
}

// full 模式查询行复校：token_name 必须等于会话值；带 token_id 的行必须等于会话值。
function verifyRows(rows, identity) {
  for (const r of rows) {
    if (r.token_name !== identity.tokenName) throw new ApiError("impl_error");
    if (identity.tokenId !== null && r.token_id !== undefined && r.token_id !== null && r.token_id !== identity.tokenId) {
      throw new ApiError("impl_error");
    }
  }
}

async function fetchSelfPage(ctx, p, extra = {}) {
  const pageSize = ctx.caps?.pageSizeMax ?? 100;
  const query = { p, page_size: pageSize, token_name: ctx.identity.tokenName, ...extra };
  const jsonBody = await upstreamJson(ctx.uenv, "/api/log/self", { query, token: ctx.entry.token });
  const d = dataOf(jsonBody);
  if (d === null) throw new ApiError("bad_response");
  verifyRows(d.rows, ctx.identity);
  const total = intOr(d.meta.total, d.rows.length);
  const echo = intOr(d.meta.page_size, pageSize);
  return { rows: d.rows, total, pageSize: echo };
}

async function fetchRecentRows(ctx, query = {}) {
  const jsonBody = await upstreamJson(ctx.uenv, "/api/log/token", { query, token: ctx.sk });
  const d = dataOf(jsonBody);
  if (d === null) throw new ApiError("bad_response");
  return d.rows;
}

function coverageRecent(rows) {
  let from = null;
  let to = null;
  for (const r of rows) {
    const ts = Number(r.created_at);
    if (!Number.isFinite(ts)) continue;
    if (from === null || ts < from) from = ts;
    if (to === null || ts > to) to = ts;
  }
  return { scope: "recent_1000", rows: rows.length, from, to, capped: rows.length >= LOG_TOKEN_CAP };
}

// ---- 端点 ----

// full 会话的密钥名归属检查：duplicate/missing 时前端在 caps 行提示。
// 统一扫 2 页（预算 identity 1 + 能力探测最多 4 + 扫描 2 = 7，上限 10 留了 429 重试余量）；
// 管理令牌恰好在会话期间失效 → 降级 limited，不炸会话。
async function fullNameStatus(ctx, { maxPages } = {}) {
  try {
    return (await inspectTokenName(ctx.uenv, ctx.siteUrl, ctx.entry.token, ctx.identity.tokenName, { maxPages, userId: ctx.identity.userId })).status;
  } catch (e) {
    if (e instanceof IdentityError && e.code === "unauthorized") {
      downgradeToLimited(ctx);
      return null;
    }
    throw e;
  }
}

async function handleSession(ctx) {
  // session 的预算最紧：identity 1 + 能力探测最多 4 + 名字扫描 2 = 7，上限 10 留有重试余量。
  // 名字扫描与能力探测互不依赖，并行等待；降级后的响应保持串行版语义：nameStatus 只在
  // 响应仍是 full 时给出，capabilities 一律回到 limited 形状。
  const [rawNameStatus] = await Promise.all([
    ctx.mode === "full" ? fullNameStatus(ctx) : Promise.resolve(null),
    ensureCaps(ctx),
  ]);
  const nameStatus = ctx.mode === "full" ? rawNameStatus : null;
  const capabilities = ctx.mode === "full" ? ctx.caps : { ...LIMITED_CAPS, filters: { ...LIMITED_CAPS.filters } };
  return json({
    ok: true,
    site: ctx.siteUrl.origin,
    mode: ctx.mode,
    modeVerified: modeVerifiedOf(ctx),
    tokenName: ctx.identity.tokenName,
    tokenId: ctx.identity.tokenId,
    limitedReason: ctx.limitedReason,
    nameStatus,
    capabilities,
  });
}

// 额度短缓存：按「站点 origin + 账号 userId + tokenId」存 30 秒。身份仍逐请求校验
// （缓存键要 userId/tokenId，且不能让未认证请求读到别人的额度），命中时不打上游、
// 不碰 D1。带上 userId：同一站点不同账号的 tokenId 各自独立编号，只按 tokenId
// 会让两个账号的同号令牌串额度。只缓存裁剪后的响应字段。
async function handleQuota(ctx) {
  const tokenId = ctx.identity.tokenId;
  let cacheKey = null;
  if (ownerKeyOf(ctx.identity) !== null) {
    cacheKey = await sha256Hex(`quota|${ctx.siteUrl.origin}|${ctx.identity.userId}|${tokenId}`);
    const cached = await readCache(ctx.uenv, "quota", cacheKey);
    if (cached && typeof cached === "object" && typeof cached.name === "string") {
      return json({ ok: true, ...cached });
    }
  }
  const jsonBody = await upstreamJson(ctx.uenv, "/api/usage/token/", { token: ctx.sk });
  if (!jsonBody || typeof jsonBody !== "object" || !jsonBody.data || typeof jsonBody.data !== "object") {
    throw new ApiError("bad_response");
  }
  const d = jsonBody.data;
  const out = {
    name: typeof d.name === "string" ? d.name : ctx.identity.tokenName,
    granted: intOr(d.total_granted, 0),
    used: intOr(d.total_used, 0),
    available: intOr(d.total_available, 0),
    unlimited: d.unlimited_quota === true,
    expiresAt: intOr(d.expires_at, 0),
  };
  if (cacheKey) await writeCache(ctx.uenv, "quota", cacheKey, out, QUOTA_CACHE_TTL_MS);
  return json({ ok: true, ...out });
}

// ---- GET /api/ratios（模型倍率） ----
// 口径：输入倍率 = model_ratio × group_ratio；输出倍率 = 输入倍率 × completion_ratio。
// 只展示当前定价（new-api 没有按天倍率），不参与计费。该端点按需加载，不写 D1。
// 预算：identity 1 + 令牌详情 1（+ search 回退 1）+ pricing 1 = 最多 4 次上游调用。

// 令牌分组的取法：full 用管理令牌 GET /api/token/{identity.tokenId} 按 id 精确取（一次调用；
// 不翻 /api/token/ 列表，避免分页基准写错时漏掉后页的密钥）；该调用失败再退回
// /api/token/search 仍按 id 精确匹配。都取不到则 group=null。
// 管理令牌 401 单独记下：pricing 必然也不通，直接按 pricing_unavailable 报告。
// 令牌明文只进 Authorization，不进 URL/日志/响应。
async function findRatioGroup(ctx) {
  const tokenId = ctx.identity.tokenId;
  if (!Number.isInteger(tokenId)) return { group: null, unauthorized: false, verified: false };
  let unauthorized = false;
  let verified = false;
  try {
    const token = await fetchTokenById(ctx.uenv, ctx.identity, ctx.entry.token);
    // 管理令牌能读到令牌详情 = 这次请求验证过它，full 模式可信。
    return { group: tokenGroupOf(token), unauthorized, verified: true };
  } catch (e) {
    if (!(e instanceof GroupError)) throw e;
    if (e.reason === "access_token_invalid") unauthorized = true;
  }
  try {
    const jsonBody = await upstreamJson(ctx.uenv, "/api/token/search", {
      query: { keyword: ctx.identity.tokenName },
      token: ctx.entry.token,
    });
    const d = jsonBody && typeof jsonBody === "object" ? jsonBody.data : null;
    const items = Array.isArray(d) ? d : d && typeof d === "object" && Array.isArray(d.items) ? d.items : null;
    // search 用同一枚管理令牌成功返回，同样说明它可用。
    return { group: pickTokenGroup(items, tokenId), unauthorized, verified: true };
  } catch (e) {
    if (e instanceof UpstreamError && e.kind === "unauthorized") unauthorized = true;
    return { group: null, unauthorized, verified };
  }
}

// limited 没有管理令牌：分组只能取调用者 sk 最近一条日志行里的 group。
// /api/log/token 本来就只回最近 1000 条，失败不炸请求，按无分组处理。
async function recentGroupName(ctx) {
  try {
    const jsonBody = await upstreamJson(ctx.uenv, "/api/log/token", { token: ctx.sk });
    const d = dataOf(jsonBody);
    const first = d && d.rows.length > 0 ? d.rows[0] : null;
    const group = first && typeof first.group === "string" ? first.group.trim() : "";
    return group === "" ? null : group;
  } catch {
    return null;
  }
}

// 访问令牌取倍率：先校验访问令牌属于同一账号（/api/user/self），再按 id 读当前令牌的
// 分组，最后用访问令牌取 pricing。返回 { ok:true, group, info, models } 或
// { ok:false, reason, group }（group 仅用于「pricing 拿不到」时继续展示已知分组）。
// 不抛异常；每个上游端点在这条路径上只请求一次。
async function ratiosViaAccessToken(ctx) {
  try {
    const token = await fetchOwnToken(ctx.uenv, ctx.identity, ctx.accessToken);
    const group = tokenGroupOf(token);
    if (group === null) return { ok: false, reason: "group_unknown", group: null };
    const pricing = await fetchPricingJson(ctx, ctx.accessToken, ctx.identity.userId);
    if (pricing === null) return { ok: false, reason: "pricing_unavailable", group };
    const info = groupRatioInfoOf(pricing, group);
    const models = info.ratio === null ? null : buildRatioModels(pricing, group, info.ratio);
    return { ok: true, group, info, models };
  } catch (e) {
    return { ok: false, reason: e instanceof GroupError ? e.reason : "bad_response", group: null };
  }
}

async function handleRatios(ctx) {
  // 响应里不设 modeVerified：该字段只用于前端模式改写门控，而倍率卡片没有任何消费者；
  // 保留一个在回退路径上可能与 mode 不同源的字段只会产生歧义。
  const base = {
    ok: true,
    mode: ctx.mode,
    group: null,
    models: null,
    sourceSite: ctx.siteUrl.origin,
    fetchedAt: Math.floor(Date.now() / 1000),
    notes: [],
  };
  // limited：sk 无权访问 pricing / 令牌列表。若调用者提供了访问令牌，且它确实属于
  // 同一账号，就用它取精确分组与 pricing（站点不在 SITE_TOKENS 也能看倍率）；
  // 访问令牌无效则按原逻辑降级，并在 notes 里说明原因。
  if (ctx.mode === "limited") {
    const notes = ["pricing_requires_auth"];
    if (ctx.accessToken) {
      const viaToken = await ratiosViaAccessToken(ctx);
      if (viaToken.ok) {
        return json({ ...base, group: groupViewOf(viaToken.group, viaToken.info), models: viaToken.models, notes: [] });
      }
      if (viaToken.reason === "pricing_unavailable" && viaToken.group !== null) {
        return json({ ...base, group: { name: viaToken.group, ratio: null }, notes: ["pricing_unavailable"] });
      }
      notes.push(viaToken.reason);
    }
    const group = await recentGroupName(ctx);
    return json({
      ...base,
      group: group === null ? null : { name: group, ratio: null },
      notes,
    });
  }
  // full：先按配置的管理令牌试。结果不完整（拿不到分组 / 令牌未验证 / pricing 不可得）
  // 且档案里带了访问令牌时，回退到访问令牌流程——管理令牌失效正是 token_unavailable
  // 横幅出现的场景，此时用户填的有效访问令牌还能拿到分组与倍率。
  // pricing 保持串行：管理令牌 401 / 分组未知时不能多打一次上游（既有成本纪律，测试有断言）。
  const found = await findRatioGroup(ctx);
  let result;
  let pricingUnavailable = false;
  if (found.group === null) {
    result = {
      group: null,
      models: null,
      notes: found.unauthorized ? ["pricing_unavailable"] : [],
    };
  } else {
    // pricing 失败（401/超时/坏形状）不改变 HTTP 状态：分组仍展示，models=null，
    // 让页面用一句说明解释，而不是把整个请求打成错误。
    const pricing = await fetchPricingJson(ctx, ctx.entry.token);
    if (pricing === null) {
      pricingUnavailable = true;
      result = {
        group: { name: found.group, ratio: null },
        models: null,
        notes: ["pricing_unavailable"],
      };
    } else {
      const info = groupRatioInfoOf(pricing, found.group);
      const models = info.ratio === null ? null : buildRatioModels(pricing, found.group, info.ratio);
      result = { group: groupViewOf(found.group, info), models, notes: [] };
    }
  }
  if ((found.group === null || found.verified !== true || pricingUnavailable) && ctx.accessToken) {
    const viaToken = await ratiosViaAccessToken(ctx);
    if (viaToken.ok) {
      return json({
        ...base,
        group: groupViewOf(viaToken.group, viaToken.info),
        models: viaToken.models,
        notes: [],
      });
    }
    // 两条路径都失败：保留管理令牌路径已有的 notes，不回显访问令牌的失败细节。
  }
  return json({ ...base, ...result });
}

// pricing 取不到（401/超时/坏形状）一律返回 null，由调用方决定如何降级。
// userId 只在 token 是访问令牌时传（老版 new-api 的 New-Api-User 头）。
async function fetchPricingJson(ctx, token, userId) {
  try {
    const pricing = await upstreamJson(ctx.uenv, "/api/pricing", { token, userId });
    return pricingItemsOf(pricing) === null ? null : pricing;
  } catch {
    return null;
  }
}

// 分组倍率：数字/数字字符串 → 数字。auto 是 new-api 令牌的保留分组名（只出现在
// /api/user/self/groups），按分组名判断，倍率不可预览：ratio 保持 null，前端文案
// 走「自动选择」分支。group_ratio 是 map[string]float64，不能靠里面的 "auto" 键。
function groupRatioInfoOf(pricing, group) {
  if (group === "auto") return { ratio: null, auto: true };
  if (!pricing || typeof pricing !== "object") return { ratio: null, auto: false };
  const map = pricing.group_ratio;
  if (!map || typeof map !== "object" || Array.isArray(map)) return { ratio: null, auto: false };
  return { ratio: toFiniteNumber(map[group]), auto: false };
}

function groupViewOf(name, info) {
  return info.auto ? { name, ratio: info.ratio, auto: true } : { name, ratio: info.ratio };
}

// ---- 分组切换（GET /api/groups、PUT /api/group） ----
// 只允许改「调用者自己那把 sk」对应的令牌分组；访问令牌是账号级的，必须与 sk 同账号。
// 这两个端点统一回 HTTP 200 + ok 标志：校验失败给固定 reason，前端按文案映射，
// 避免把上游语义混进状态码。凭据不进响应、不进日志。

const MAX_JSON_BODY_BYTES = 4096;

// 请求体入口（PUT /api/group）：不信任 Content-Length —— chunked 或伪造头都能绕过它。
// 按流逐块累计真实字节数，超限立即取消读取并按 invalid_param 拒绝；解析后仍要求是对象。
async function readJsonBody(request) {
  const declared = Number(request.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > MAX_JSON_BODY_BYTES) throw new GroupError("invalid_param");
  if (!request.body) throw new GroupError("invalid_param");
  const reader = request.body.getReader();
  const chunks = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > MAX_JSON_BODY_BYTES) {
        try { await reader.cancel(); } catch { /* 取消失败不影响拒绝 */ }
        throw new GroupError("invalid_param");
      }
      chunks.push(value);
    }
  } catch (e) {
    if (e instanceof GroupError) throw e;
    throw new GroupError("invalid_param");
  }
  let body;
  try {
    const bytes = new Uint8Array(total);
    let off = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, off);
      off += chunk.byteLength;
    }
    body = JSON.parse(new TextDecoder().decode(bytes));
  } catch {
    throw new GroupError("invalid_param");
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) throw new GroupError("invalid_param");
  return body;
}

async function resolveGroupContext(request, env) {
  const siteRaw = request.headers.get("X-Strait-Site");
  const sk = (request.headers.get("X-Strait-Key") || "").trim();
  const accessToken = (request.headers.get("X-Strait-Access-Token") || "").trim();
  if (!siteRaw || !sk || !accessToken) throw new GroupError("missing_credential");
  let siteUrl;
  try {
    siteUrl = validateSiteUrl(siteRaw);
  } catch (e) {
    if (e instanceof SiteUrlError) throw new GroupError("invalid_site");
    throw e;
  }
  const uenv = budgetedEnv(env, siteUrl.origin);
  let identity;
  try {
    identity = await resolveIdentity(uenv, siteUrl, sk);
  } catch (e) {
    if (e instanceof IdentityError) throw new GroupError(e.code, e.retryAfterSec);
    throw e;
  }
  return { siteUrl, uenv, identity, accessToken };
}

function groupErrorResponse(e) {
  const reason = e instanceof GroupError ? e.reason
    : e instanceof IdentityError ? e.code
      : e instanceof UpstreamError ? e.kind
        : "impl_error";
  // 只记错误类型：上游消息可能带内部信息，凭据更不行。
  if (reason === "impl_error") console.error(`groups unexpected: ${e?.name || "Error"}`);
  // 分组端点保持 HTTP 200 + ok 标志，但 429 的 Retry-After 与 errRes 同口径透传；
  // 同时在 JSON 里带 retryAfterMs（毫秒，已按 60 秒封顶），前端优先读它（响应头保留兼容）。
  const headers = { ...JSON_HEADERS };
  let retryAfterMs = null;
  if (reason === "rate_limited") {
    const value = retryAfterHeaderValue(e instanceof GroupError || e instanceof IdentityError || e instanceof UpstreamError ? e.retryAfterSec : null);
    if (value !== null) {
      headers["retry-after"] = value;
      retryAfterMs = Number(value) * 1000;
    }
  }
  const body = retryAfterMs === null ? { ok: false, reason } : { ok: false, reason, retryAfterMs };
  return new Response(JSON.stringify(body), { status: 200, headers });
}

async function handleGroupsGet(request, env) {
  try {
    const ctx = await resolveGroupContext(request, env);
    const token = await fetchOwnToken(ctx.uenv, ctx.identity, ctx.accessToken);
    const groups = await fetchGroups(ctx.uenv, ctx.accessToken, ctx.identity.userId);
    return json({
      ok: true,
      currentGroup: tokenGroupOf(token),
      groups,
      canSwitch: groups.length > 0,
    });
  } catch (e) {
    return groupErrorResponse(e);
  }
}

async function handleGroupPut(request, env) {
  try {
    const body = await readJsonBody(request);
    const raw = typeof body.group === "string" ? body.group.trim() : "";
    if (raw === "" || raw.length > 64) throw new GroupError("invalid_param");
    const ctx = await resolveGroupContext(request, env);
    // 账号归属先校验（/api/user/self）；令牌详情读取留到 PUT 前一刻——中间隔的 groups
    // 请求可能让额度/过期时间发生变化，用更早的快照回写会把这些变化覆盖掉。
    await verifyAccessToken(ctx.uenv, ctx.identity, ctx.accessToken);
    const groups = await fetchGroups(ctx.uenv, ctx.accessToken, ctx.identity.userId);
    if (!groups.some((g) => g.name === raw)) throw new GroupError("invalid_group");
    const token = await fetchTokenById(ctx.uenv, ctx.identity, ctx.accessToken, ctx.identity.userId);
    const group = await updateTokenGroup(ctx.uenv, token, raw, ctx.accessToken, ctx.identity.userId);
    return json({ ok: true, group });
  } catch (e) {
    return groupErrorResponse(e);
  }
}

function dayWindow(params) {
  const day = params.get("day") || "";
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) throw new ApiError("invalid_param");
  // Date.parse 会把 2026-02-30 顺延成 3 月 2 日；回格式化后严格比对，日历上不存在就拒绝。
  const parsed = Date.parse(`${day}T00:00:00Z`);
  if (Number.isNaN(parsed) || new Date(parsed).toISOString().slice(0, 10) !== day) throw new ApiError("invalid_param");
  const offsetRaw = params.get("offset");
  const offset = offsetRaw === null ? 0 : Number(offsetRaw);
  if (!Number.isInteger(offset) || offset < -840 || offset > 840) throw new ApiError("invalid_param");
  const { startSec, endSec } = dayWindowLocal(day, offset);
  return { day, offset, startSec, endSec };
}

// 缓存读写一律 best-effort：失败只 warn，绝不改变主结果或状态码。
// warn 只记 label 与错误类型：D1 错误消息可能带连接信息或数据片段，不能进日志。
async function safeCache(label, fn) {
  try {
    return await fn();
  } catch (e) {
    console.warn(`dbcache ${label}: ${e?.name || "Error"}`);
    return null;
  }
}

// 回源取数：full 用 stat（quota 权威），limited 用最近 1000 条行聚合。
// 返回 { body, agg }；agg 用于 write-through，complete 严格按计划口径。
async function fetchLiveSummary(ctx, day, startSec, endSec, nowSec) {
  if (ctx.mode === "full") {
    const jsonBody = await upstreamJson(ctx.uenv, "/api/log/self/stat", {
      query: { token_name: ctx.identity.tokenName, start_timestamp: startSec, end_timestamp: endSec },
      token: ctx.entry.token,
    });
    const quota = jsonBody && typeof jsonBody === "object" ? Number(jsonBody.data?.quota) : NaN;
    if (!Number.isFinite(quota)) throw new ApiError("bad_response");
    const complete = isClosedDay(endSec, nowSec); // stat 是全量聚合，闭日即完整
    return {
      body: { day, quota, usd: quotaToUsd(quota), mode: "full", partial: false, coverage: { scope: "all_history" }, complete },
      agg: { quota, rows: 0, prompt_tokens: 0, completion_tokens: 0, cache_tokens: 0, complete: complete ? 1 : 0 },
    };
  }
  const rows = await fetchRecentRows(ctx);
  const agg = summarizeRows(rows, startSec, endSec);
  const complete = windowCoversDay(rows, startSec, endSec, nowSec);
  return {
    body: { day, quota: agg.quota, usd: quotaToUsd(agg.quota), mode: "limited", partial: true, coverage: coverageRecent(rows), complete },
    agg: { ...agg, complete: complete ? 1 : 0 },
  };
}

function cacheBody(ctx, day, cached, extra) {
  return {
    day,
    quota: cached.quota,
    usd: quotaToUsd(cached.quota),
    mode: ctx.mode,
    // 缓存/stale 的值不是本请求验证过的，默认不让前端据此改写会话模式（否则未验证的
    // full 会把已知的 token_unavailable 横幅冲掉）。但本请求确实观测到管理令牌 401
    // 并降级时（ctx.downgraded），或 mode 由配置直接确定为 limited（未配置管理令牌 /
    // 账号不匹配），mode/limitedReason 都是本请求可确认的事实，允许前端显示横幅。
    limitedReason: ctx.mode === "limited" ? ctx.limitedReason : null,
    modeVerified: ctx.downgraded === true || ctx.mode === "limited",
    partial: ctx.mode === "limited",
    coverage: { scope: "daily_cache" },
    complete: cached.complete === 1,
    syncedAt: cached.synced_at,
    ...extra,
  };
}

// 名字状态对响应的覆盖：missing（改名/查不到）带 warning；unknown 保守标不完整；
// duplicate 已在 handleSummary 直接拒答，不会走到这里。
function nameOverride(nameStatus) {
  if (nameStatus === "missing") return { complete: false, warning: "stale_token_name" };
  if (nameStatus === "unknown") return { complete: false };
  return {};
}

// 回源失败时是否允许拿缓存兜底：full 只信 complete=1 的缓存——不完整缓存兜底会把
// 「改名/缺数据」掩盖成看似正常的历史值；limited 本来就只有不完整缓存，允许 stale。
function canServeStale(ctx, cached) {
  return Boolean(cached) && !(ctx.mode === "full" && cached.complete !== 1);
}

// 单日 summary 的密钥名门禁（full）：同名密钥直接拒答（不把 A 的账单算到 B 头上）；
// 管理令牌失效则降级 limited 继续。summary 与 /api/trend 每个请求只解析一次。
async function resolveSummaryNameCtx(ctx) {
  let nameStatus = null;
  if (ctx.mode === "full") {
    nameStatus = await fullNameStatus(ctx);
    if (nameStatus === "duplicate") throw new ApiError("ambiguous_token_name");
  }
  // 名字校验因管理令牌 401 降级（nameStatus=null）时，无法确认当前名字仍唯一对应这把
  // 密钥：缓存和实时结果都不再声明完整，并带固定 warning 让页面解释原因。
  const nameUnavailable = ctx.downgraded && nameStatus === null
    ? { complete: false, warning: "name_check_unavailable" }
    : {};
  return { nameStatus, nameUnavailable };
}

// 名字/降级状态对响应体的覆盖（live 与短缓存命中共用同一口径）：
// 宁可标不完整，也不把未验证的结果当成可信数据抬高标注。
function applyTrustOverrides(ctx, body, { nameStatus, nameUnavailable }) {
  const override = nameOverride(nameStatus);
  if (override.complete === false) body.complete = false;
  if (override.warning) body.warning = override.warning;
  // 401 降级后的 limited 结果视为未验证：即使窗口覆盖整日也不标完整。
  if (ctx.downgraded) body.complete = false;
  if (nameUnavailable && nameUnavailable.complete === false) {
    body.complete = false;
    body.warning = body.warning || nameUnavailable.warning;
  }
  return body;
}

// 数据缓存的账号维度：userId 与 tokenId 都必须有效，才能安全区分「同站不同账号的同号
// tokenId」（token_id 是各账号独立编号）。任一非法时返回 null，调用方必须禁用该请求的
// 全部数据短缓存与 D1 缓存——绝不落一个 "none" 桶把多个账号混在一起。
const ownerKeyOf = (identity) => {
  const userId = identity && identity.userId;
  const tokenId = identity && identity.tokenId;
  return Number.isInteger(userId) && userId > 0 && Number.isInteger(tokenId) ? `${userId}|${tokenId}` : null;
};

// 单日摘要短缓存的键：site/userId/tokenId/offset/day/mode。userId+tokenId 与额度缓存同口径；
// tokenId 是站点侧编号，不是凭据；sk/管理令牌从不参与（也不进摘要输入）。mode 默认取当前
// ctx，写入时应传响应体实际的 mode——并发趋势里别的天触发 401 降级后，在途的 full 天晚
// 结算也必须落在 full 键下，不能把 full 响应体写进 limited 键。
async function summaryCacheKey(ctx, kind, day, offset, mode = ctx.mode) {
  return sha256Hex(`${kind}|${ctx.siteUrl.origin}|${ctx.identity.userId}|${ctx.identity.tokenId}|${offset}|${day}|${mode}`);
}

const isSummaryBody = (v) =>
  Boolean(v) && typeof v === "object" && typeof v.day === "string" && Number.isFinite(Number(v.quota));

// 单日 summary 核心（/api/summary 与 /api/trend 共用，返回响应体对象而非 Response）：
// 闭日先读 D1（full 只认 complete=1；limited partial 6 小时 TTL）→ 10 秒短缓存 →
// 闭日零消耗 60 秒缓存 → 回源并 write-through。今天不读 D1，只受短缓存 ≤10 秒的滞后。
async function resolveSummaryDay(ctx, { day, offset, startSec, endSec }, env, nameCtx) {
  const nowSec = Math.floor(Date.now() / 1000);
  const closed = isClosedDay(endSec, nowSec);
  // 账号维度不完整（userId/tokenId 非法）时整条链路退化：不读写 D1，也不读写短缓存。
  const owner = ownerKeyOf(ctx.identity);
  const cacheOn = owner !== null && dbEnabled(env);
  const cacheCtx = cacheOn
    ? { site: ctx.siteUrl.origin, uid: ctx.identity.userId, tokenId: ctx.identity.tokenId, offsetMin: offset, day }
    : null;

  // 闭日先读 D1（今天的日期永远实时：既不读缓存也不回退 stale）。
  let cached = null;
  if (cacheOn && closed) {
    cached = await safeCache("readDaily", () => readDaily(env, cacheCtx));
    // full 只认 complete=1：full 的 stat 是全量权威值，不能被 limited 留下的 partial 行挡住。
    // limited 的 partial 行在 6 小时 TTL 内可回缓存（0 <= 差值 防未来时间戳）。
    if (cached && (cached.complete === 1 || (ctx.mode === "limited" && 0 <= nowSec - cached.synced_at && nowSec - cached.synced_at <= CACHE_TTL_SEC))) {
      return applyTrustOverrides(ctx, cacheBody(ctx, day, cached, { source: "cache" }), nameCtx);
    }
  }

  // 走到回源分支的日期：先查 10 秒短缓存（原响应体按本次请求的信任口径重算后返回，
  // source 仍为 live、syncedAt 保留）；闭日零消耗再查 60 秒（只对 full 有意义）。
  // 命中不写 D1（上次回源已写过）。owner 非法时整段跳过。
  // 零消耗缓存同样受账号门控：owner 非法时既不写也不读，避免用一个含 null tokenId 的
  // 键去试探缓存（与写路径 owner !== null 一致）。
  let hit = owner !== null ? await readCache(ctx.uenv, "summary-short", await summaryCacheKey(ctx, "summary-short", day, offset)) : null;
  if (!isSummaryBody(hit) && owner !== null && closed && ctx.mode === "full") {
    hit = await readCache(ctx.uenv, "summary-zero", await summaryCacheKey(ctx, "summary-zero", day, offset));
  }
  if (isSummaryBody(hit)) {
    const body = { ...hit };
    // 矛盾结果是「stat=0 但 D1 明细非零」的降级判定，只降不升：命中缓存也必须保留
    // warning 并强制 complete=false，不能被下面的 full 重算洗成完整（10 秒 TTL 只约束
    // 新鲜度，不是可信度声明）。
    const contradictionHit = body.warning === "cache_contradiction";
    // 缓存里的 warning 是写入时的名字状态，不能沿用；trust 字段按本次请求重算：
    // full 的 complete 由本次 closed/partial/zero 重新推导（名字从 missing 恢复为 ok 时
    // 不应继续带着 stale_token_name），再按当前 nameStatus/downgraded 只降不升；
    // limited 保留缓存里的 complete（窗口事实，写入时已按 limited 口径判定）。
    delete body.warning;
    if (ctx.mode === "full") body.complete = Boolean(closed && body.partial === false && body.zero !== true);
    if (contradictionHit) {
      body.complete = false;
      body.warning = "cache_contradiction";
    }
    applyTrustOverrides(ctx, body, nameCtx);
    // 模式与验证状态按本次请求对齐：缓存不能替本请求声明另一个 mode / 验证状态。
    body.mode = ctx.mode;
    body.limitedReason = ctx.mode === "limited" ? ctx.limitedReason : null;
    body.modeVerified = ctx.mode === "limited" ? true : nameCtx.nameStatus !== null;
    return body;
  }

  let live;
  try {
    live = await fetchLiveSummary(ctx, day, startSec, endSec, nowSec);
  } catch (e) {
    // summary 不探测能力，管理令牌可能已失效：stat 401 时本次请求降级 limited 继续服务。
    if (ctx.mode === "full" && e instanceof UpstreamError && e.kind === "unauthorized") {
      downgradeToLimited(ctx);
      try {
        live = await fetchLiveSummary(ctx, day, startSec, endSec, nowSec);
      } catch (e2) {
        if (canServeStale(ctx, cached)) return applyTrustOverrides(ctx, cacheBody(ctx, day, cached, { source: "stale", staleReason: mapError(e2) }), nameCtx);
        throw e2;
      }
    } else if (canServeStale(ctx, cached)) {
      return applyTrustOverrides(ctx, cacheBody(ctx, day, cached, { source: "stale", staleReason: mapError(e) }), nameCtx);
    } else {
      throw e;
    }
  }

  // 名字查不到时数据不可信：响应强制不完整，且不写 daily（历史挂在旧名下，查不到就是 0）。
  // unknown 照常展示但不写 complete=1。今天永远实时，不写 daily。
  const override = nameOverride(nameCtx.nameStatus);
  if (override.complete === false) live.body.complete = false;
  if (override.warning) live.body.warning = override.warning;
  if (override.complete === false) live.agg.complete = 0;

  // 401 降级后的 limited 结果视为未验证：即使窗口覆盖整日也不标完整、不写 complete=1。
  if (ctx.downgraded) {
    live.body.complete = false;
    live.agg.complete = 0;
  }
  // 名字校验不可用：保留展示值，但明确告诉页面完整标记不可信。
  if (nameCtx.nameUnavailable.complete === false) {
    live.body.complete = false;
    live.body.warning = live.body.warning || nameCtx.nameUnavailable.warning;
    live.agg.complete = 0;
  }

  // 二次防线：full 闭日 stat 说 0，但 D1 明细里这天有非零消耗 → 名字多半改过。
  // 宁可标不完整，也不把 0 当真相写进缓存。
  let contradiction = false;
  if (ctx.mode === "full" && closed && live.body.quota === 0 && cacheOn) {
    const rows = await safeCache("dayRowSummary", () =>
      dayRowSummary(env, { site: ctx.siteUrl.origin, uid: ctx.identity.userId, tokenId: ctx.identity.tokenId, startSec, endSec }),
    );
    if (rows && rows.n > 0 && rows.q !== 0) {
      contradiction = true;
      live.body.complete = false;
      live.body.warning = "cache_contradiction";
      live.agg.complete = 0;
    }
  }
  // full 闭日 stat=0 且 D1 没有相反证据：标 zero。真零消耗不该在趋势里被算作「不完整」
  // 噪音；但不能写 complete=1 —— 无法区分「真零」与「改名到新名字且没有明细缓存」，
  // 所以 daily 只写 complete=0：full 下次会回源重核（full 不复用不完整缓存；60 秒内的
  // 零消耗短缓存除外），limited 视角下 6 小时内可回缓存。
  if (ctx.mode === "full" && closed && live.body.quota === 0 && !contradiction) {
    live.body.zero = true;
    live.body.complete = false;
    live.agg.complete = 0;
  }
  if (cacheOn && closed && nameCtx.nameStatus !== "missing" && !contradiction) {
    await safeCache("writeDaily", () => writeDaily(env, cacheCtx, live.agg, nowSec));
  }
  const limitedReason = ctx.mode === "limited" ? ctx.limitedReason : null;
  // 实时 summary 在 full 下一定跑过名字校验（ok/unknown/missing 都说明管理令牌可用）；
  // 降级或配置 limited 同样算验证过。cache/stale 分支不走这里，由 cacheBody 标 false。
  const modeVerified = ctx.mode === "limited" ? true : nameCtx.nameStatus !== null;
  const body = { ...live.body, source: "live", syncedAt: nowSec, limitedReason, modeVerified };
  // 成功回源后写 10 秒短缓存；闭日零消耗再写 60 秒（仍 complete=false，不写 complete=1）。
  // 矛盾结果写进 10 秒缓存（体上带着 complete=false + cache_contradiction，命中路径按
  // 「只降不升」保留，见上），避免改名窗口内每次请求都回源；它绝不进 60 秒零消耗缓存。
  // 异常路径在上面已抛出，不会进缓存。键按响应体实际的 mode 落，避免并发降级时串键。
  // owner 非法（userId/tokenId 不完整）的请求不进任何缓存，避免多个账号共用一个桶。
  if (owner !== null) {
    await writeCache(ctx.uenv, "summary-short", await summaryCacheKey(ctx, "summary-short", day, offset, body.mode), body, SUMMARY_SHORT_TTL_MS);
    if (closed && body.zero === true) {
      await writeCache(ctx.uenv, "summary-zero", await summaryCacheKey(ctx, "summary-zero", day, offset, body.mode), body, SUMMARY_ZERO_TTL_MS);
    }
  }
  return body;
}

async function handleSummary(ctx, params, env) {
  const win = dayWindow(params);
  const nameCtx = await resolveSummaryNameCtx(ctx);
  return json(await resolveSummaryDay(ctx, win, env, nameCtx));
}

// 明细成功返回后按原始行（保留 id/request_id）入库；失败只 warn，不影响响应。
// watermark=true 时先取全局水位、只写「水位 - 300 秒」之后的行：只适用于 limited 的
// /api/logs（每次都是最近 1000 条，重复刷新同一批行）。full 分页与导出、以及 limited
// 导出切片都可能是远早于水位的旧行，用水位会把它们全部滤掉、D1 永远只有最新一页，
// 这些调用一律 watermark=false，靠 ON CONFLICT DO NOTHING 去重。
// 已知边界：迟到超过 300 秒才出现在日志里的行不会被 limited 自动累积（full 分页不依赖
// 水位）；这是写放大与覆盖范围的取舍，不声称「全部入库」。
async function writeRowsBestEffort(env, ctx, rows, { watermark = false } = {}) {
  if (!dbEnabled(env) || ownerKeyOf(ctx.identity) === null) return;
  const owner = { site: ctx.siteUrl.origin, uid: ctx.identity.userId, tokenId: ctx.identity.tokenId };
  let sinceTs = 0;
  if (watermark) {
    const latest = await safeCache("latestRowTs", () => latestRowTs(env, owner));
    sinceTs = latest && latest > WRITE_OVERLAP_SEC ? latest - WRITE_OVERLAP_SEC : 0;
  }
  await safeCache("writeLogRows", () => writeLogRows(env, owner, rows, { sinceTs }));
}

// /api/logs?day=：纯 D1 历史回读（0 次上游调用）。无缓存回 source:"none"，不冒充空数据；
// D1 读失败回 source:"error"（仍 200），让前端能区分「缓存不可用」与「确实没有行」。
async function handleCachedDayLogs(ctx, params, env, p, modelName) {
  const { day, offset, startSec, endSec } = dayWindow(params);
  const pageSize = 50;
  // limitedReason 随明细一起回传：会话中途从 full 降级时，页面靠它显示横幅并纠正 caps 文案。
  // modeVerified 区分「本请求探测过能力/令牌」与纯缓存回读：后者不参与前端模式改写。
  const base = {
    page: p,
    pageSize,
    mode: ctx.mode,
    day,
    limitedReason: ctx.mode === "limited" ? ctx.limitedReason : null,
    modeVerified: modeVerifiedOf(ctx),
  };
  const empty = (source) => json({ ...base, rows: [], total: 0, source, complete: false, rowsComplete: false, coverage: { scope: "cached_day", rows: 0 } });
  if (!dbEnabled(env) || ownerKeyOf(ctx.identity) === null) return empty("none");
  let out;
  try {
    out = await readLogRowsByDay(env, { site: ctx.siteUrl.origin, uid: ctx.identity.userId, tokenId: ctx.identity.tokenId, startSec, endSec, modelName, page: p, pageSize });
  } catch (e) {
    console.warn(`dbcache readLogRowsByDay: ${e?.name || "Error"}`);
    return empty("error");
  }
  if (!out || out.total === 0) return empty("none");
  // 同日 daily 行的 complete 表示这天是否已整日收敛；rowsComplete 看行数一致性：
  // 只有 daily.complete === 1 且 daily.rows > 0 且等于本次总数才算行完整——limited 恰好
  // 1000 行触顶时 complete=0，行数即使对齐也只是「已知行」不是「全量行」。
  // full 的 daily 不记行数，一律 false。
  const daily = await safeCache("readDaily", () =>
    readDaily(env, { site: ctx.siteUrl.origin, uid: ctx.identity.userId, tokenId: ctx.identity.tokenId, offsetMin: offset, day }),
  );
  const complete = Boolean(daily && daily.complete === 1);
  const rowsComplete = Boolean(daily && daily.complete === 1 && daily.rows > 0 && daily.rows === out.total);
  return json({ ...base, rows: out.rows, total: out.total, source: "cache", complete, rowsComplete, coverage: { scope: "cached_day", rows: out.total } });
}

// full 明细首页的写库去重：回源页首行 rowKey 与 D1 最新行一致（且本页最旧一行也已在
// D1）时，说明重复浏览的同一页没有新行，跳过 writeLogRows（D1 写放大的主要来源）。
// 只比首行不够：上次批写在后续批次失败时，首行已在而尾部缺失，必须补写。读失败退回原路径照常写。
// 已知边界：迟到且带旧 created_at 的行不会改变首行，也就不会触发写入（与 limited 的
// watermark 限制同类）；它们只能靠后续翻到它们的页、导出或摘要回源补录。
// 并发闸门（进程内）：同一 (site,uid,tokenId) 的「读最新行 → 决定写/跳过」串行执行，
// 第二个并发请求等第一个完成后按新水位重新判断，避免两者都读到旧水位各写一批。
// 跨 isolate 仍是 best-effort：两个 isolate 可能同时读到旧行各写一次，由
// ON CONFLICT DO NOTHING 兜底（只影响写放大，不影响数据正确性）。
const firstPageWriteChains = new Map();

async function writeFirstPageRows(env, ctx, rows) {
  if (!dbEnabled(env) || ownerKeyOf(ctx.identity) === null) return;
  const chainKey = `${ctx.siteUrl.origin}|${ctx.identity.userId}|${ctx.identity.tokenId}`;
  const prev = firstPageWriteChains.get(chainKey) || Promise.resolve();
  // 前一个任务失败也要继续排队（catch 后仍然接链）；本任务自身的错误照常向上抛给 safeCache。
  const task = prev.catch(() => {}).then(() => writeFirstPageRowsOnce(env, ctx, rows));
  firstPageWriteChains.set(chainKey, task);
  try {
    await task;
  } finally {
    // 只有自己仍是队尾时才清理：等待期间新请求已把链尾换成自己的任务。
    if (firstPageWriteChains.get(chainKey) === task) firstPageWriteChains.delete(chainKey);
  }
}

async function writeFirstPageRowsOnce(env, ctx, rows) {
  const list = Array.isArray(rows) ? rows : [];
  const first = list[0] ? rowKeyOf(list[0]) : null;
  if (first !== null) {
    const owner = { site: ctx.siteUrl.origin, uid: ctx.identity.userId, tokenId: ctx.identity.tokenId };
    const latest = await safeCache("readLatestRow", () => readLatestRow(env, owner));
    if (latest && latest.rowKey === first) {
      // 首行匹配最新行只说明页首写过：上次批写若在后续批次失败，尾部行仍缺失。批写按
      // 页内顺序提交，缺失一定在后缀，所以「本页最后一行（最旧）已在 D1」即证明整页已写；
      // 单行页首行即最旧行，无需再点查。读失败（null）退回写库路径，靠 ON CONFLICT 兜底。
      const oldest = list.length > 1 ? rowKeyOf(list[list.length - 1]) : first;
      const done = oldest === first
        ? true
        : Boolean(await safeCache("rowExists", () => rowExists(env, { ...owner, rowKey: oldest })));
      if (done) return; // 这一页没有新行
    }
  }
  await writeRowsBestEffort(env, ctx, rows);
}

// 明细首页短缓存的键：site/userId/tokenId/mode/modelName（p=1 才有缓存）。userId+tokenId
// 与额度/摘要缓存同口径；tokenId 是站点侧编号，不是凭据。
async function logsPage1CacheKey(ctx, modelName) {
  return sha256Hex(`logs-page1|${ctx.siteUrl.origin}|${ctx.identity.userId}|${ctx.identity.tokenId}|${ctx.mode}|${modelName || ""}`);
}

async function handleLogs(ctx, params, env) {
  const p = parsePage(params.get("p"));
  const modelName = (params.get("modelName") || "").trim().slice(0, 128) || null;
  const dayRaw = params.get("day");
  if (dayRaw !== null && dayRaw !== "") return await handleCachedDayLogs(ctx, params, env, p, modelName);
  // full 明细与 summary 同一道门禁：同名密钥无法区分数据归属，直接拒答（命中 5 分钟缓存）。
  // 名字扫描与能力探测并行；页面请求依赖探测到的 pageSizeMax，放在两者之后。
  let nameStatus = null;
  if (ctx.mode === "full") {
    [nameStatus] = await Promise.all([fullNameStatus(ctx), ensureCaps(ctx)]);
    if (ctx.mode === "full" && nameStatus === "duplicate") throw new ApiError("ambiguous_token_name");
  }
  // 首页 15 秒短缓存（名字门禁之后、回源之前）：命中直接返回原响应体，不再回源也不再写 D1。
  // owner 不完整（userId/tokenId 非法）的请求不进缓存；full 且名字状态为 missing/unknown
  // 时同样绕过缓存：那时的响应（可能为空/未验证）不能喂给名字恢复正常后的请求。
  const cacheable = ownerKeyOf(ctx.identity) !== null
    && !(ctx.mode === "full" && (nameStatus === "missing" || nameStatus === "unknown"));
  const shortKey = p === 1 && cacheable ? await logsPage1CacheKey(ctx, modelName) : null;
  if (shortKey) {
    const hit = await readCache(ctx.uenv, "logs-page1", shortKey);
    if (hit && typeof hit === "object" && Array.isArray(hit.rows)) {
      // 命中时按本次请求重算 limitedReason/modeVerified（键含 mode，mode 本身不会串）。
      return json({
        ...hit,
        limitedReason: ctx.mode === "limited" ? ctx.limitedReason : null,
        modeVerified: modeVerifiedOf(ctx),
      });
    }
  }
  if (ctx.mode === "full") {
    const { rows, total, pageSize } = await fetchSelfPage(ctx, p, modelName ? { model_name: modelName } : {});
    if (p === 1) await writeFirstPageRows(env, ctx, rows);
    else await writeRowsBestEffort(env, ctx, rows);
    const out = {
      rows: rows.map(trimLogRow),
      page: p,
      pageSize,
      total,
      mode: "full",
      limitedReason: null,
      modeVerified: modeVerifiedOf(ctx),
      coverage: { scope: "all_history", rows: total },
    };
    if (shortKey) await writeCache(ctx.uenv, "logs-page1", shortKey, out, LOGS_PAGE1_TTL_MS);
    return json(out);
  }
  // limited：/api/log/token 无视一切查询参数（实测），模型筛选只能在服务端内存里做。
  const raw = await fetchRecentRows(ctx);
  const filtered = modelName ? raw.filter((r) => r.model_name === modelName) : raw;
  await writeRowsBestEffort(env, ctx, raw, { watermark: true });
  const out = {
    rows: filtered.map(trimLogRow),
    page: 1,
    pageSize: raw.length,
    total: raw.length,
    mode: "limited",
    limitedReason: ctx.limitedReason,
    modeVerified: modeVerifiedOf(ctx),
    coverage: coverageRecent(raw),
  };
  if (shortKey) await writeCache(ctx.uenv, "logs-page1", shortKey, out, LOGS_PAGE1_TTL_MS);
  return json(out);
}

// ---- GET /api/trend（批量趋势） ----

// days=1..31；end=YYYY-MM-DD（客户端本地今天）；offset 与 dayWindow 同口径。
// offsets（可选）：逗号分隔、长度必须等于 days、每项 -840..840，与 list 同序（旧→新）。
// 跨 DST 的客户端每天的主偏移不同，逐日 offset 才能切对日窗口；没有 offsets 时回退
// 单个 offset（兼容旧调用）。end 只允许「客户端今天 ±1 天」——客户端今天按 end 自己的
// offset（offsets 的最后一项或单 offset）计算，防止任意 end 生成大量 L2 条目。
// 服务端从 end 往前生成 day 列表、输出旧→新；处理顺序新→旧，让上游预算（429 重试 /
// 预算耗尽）先影响更早的天，最新几天优先保证。
function trendWindow(params, nowSec = Math.floor(Date.now() / 1000)) {
  const days = Number(params.get("days"));
  if (!Number.isInteger(days) || days < 1 || days > TREND_MAX_DAYS) throw new ApiError("invalid_param");
  const end = params.get("end") || "";
  if (!/^\d{4}-\d{2}-\d{2}$/.test(end)) throw new ApiError("invalid_param");
  const parsed = Date.parse(`${end}T00:00:00Z`);
  if (Number.isNaN(parsed) || new Date(parsed).toISOString().slice(0, 10) !== end) throw new ApiError("invalid_param");
  let offsets = null;
  const offsetsRaw = params.get("offsets");
  if (offsetsRaw !== null && offsetsRaw !== "") {
    const parts = offsetsRaw.split(",");
    if (parts.length !== days) throw new ApiError("invalid_param");
    offsets = parts.map((part) => (/^-?\d+$/.test(part.trim()) ? Number(part.trim()) : NaN));
    if (offsets.some((o) => !Number.isInteger(o) || o < -840 || o > 840)) throw new ApiError("invalid_param");
    // 合法跨 DST 最多只有两个取值（切换前后各一个）；更多取值只会把 L2 批量缓存的键空间
    // 放大成客户端可控的组合爆炸，直接拒绝。
    if (new Set(offsets).size > 2) throw new ApiError("invalid_param");
  }
  const offsetRaw = params.get("offset");
  const offset = offsetRaw === null ? 0 : Number(offsetRaw);
  if (!Number.isInteger(offset) || offset < -840 || offset > 840) throw new ApiError("invalid_param");
  const endOffset = offsets !== null ? offsets[offsets.length - 1] : offset;
  const clientToday = localDayString(nowSec, endOffset);
  const diffDays = Math.round((parsed - Date.parse(`${clientToday}T00:00:00Z`)) / 86400000);
  if (diffDays < -1 || diffDays > 1) throw new ApiError("invalid_param");
  const list = [];
  for (let i = days - 1; i >= 0; i--) list.push(new Date(parsed - i * 86400 * 1000).toISOString().slice(0, 10));
  return { days, end, offset, offsets, endOffset, list };
}

async function runWithConcurrency(items, limit, fn) {
  const list = Array.isArray(items) ? items : [];
  if (list.length === 0) return;
  let next = 0;
  const workers = Math.max(1, Math.min(Math.floor(Number(limit)) || 1, list.length));
  const run = async () => {
    for (;;) {
      const i = next++;
      if (i >= list.length) return;
      await fn(list[i], i);
    }
  };
  await Promise.all(Array.from({ length: workers }, () => run()));
}

async function trendCacheKey(ctx, days, offsetSpec, end) {
  return sha256Hex(`trend-batch|${ctx.siteUrl.origin}|${ctx.identity.userId}|${ctx.identity.tokenId}|${days}|${offsetSpec}|${end}|${ctx.mode}`);
}

// 批量趋势：身份/名字门禁只做一次；每天复用单日 summary 核心（今天回源、闭日先读 D1、
// 未命中回源并 write-through）。单日非鉴权失败（timeout/bad_response/子请求预算耗尽）
// 只产出该天的 {day, error} 占位；真正的上游 429 让整请求 429（带 Retry-After），由前端
// 退避重试一次。整批 10 秒短缓存，仅在 series 无错误时写。
async function handleTrend(ctx, params, env) {
  const { days, end, offset, offsets, list } = trendWindow(params);
  // 逐日偏移：有 offsets 时按 list 同序取；否则所有天共用单 offset（旧调用兼容）。
  const offsetFor = (day) => {
    if (offsets === null) return offset;
    const idx = list.indexOf(day);
    return idx >= 0 ? offsets[idx] : offsets[offsets.length - 1];
  };
  const offsetSpec = offsets !== null ? offsets.join(",") : String(offset);
  const nameCtx = await resolveSummaryNameCtx(ctx);
  // 批量缓存只在信任条件成立时读写：mode=limited（无 full-only 语义）或名字确认为 ok。
  // full 且名字 missing/unknown 时条目都不可信（complete 被强制压低），写进去只会喂给
  // 未来名字恢复后的请求；读同理（ok→missing 后不得继续吃完整的旧条目）。
  const trustOk = ctx.mode === "limited" || nameCtx.nameStatus === "ok";
  const cacheOn = ownerKeyOf(ctx.identity) !== null && trustOk;
  const batchCacheKey = () => trendCacheKey(ctx, days, offsetSpec, end);
  const cached = cacheOn ? await readCache(ctx.uenv, "trend-batch", await batchCacheKey()) : null;
  if (cached && typeof cached === "object" && Array.isArray(cached.series)) {
    // 命中时逐条重算 trust 字段（与 summary 命中同一口径）：warning 不沿用写入时的
    // 名字状态；full 条目的 complete 按本次 closed/partial/zero 重推，再按当前
    // nameStatus/downgraded 只降不升；limited 保留 complete（窗口事实）。
    const nowSec = Math.floor(Date.now() / 1000);
    const series = cached.series.map((entry) => {
      if (!entry || typeof entry.day !== "string" || entry.error) return entry;
      const clean = { ...entry };
      // 矛盾结果只降不升：命中缓存也必须保留 warning 并强制 complete=false，
      // 下面的 full 重算不得把它洗成完整（与单日 summary 命中同一口径）。
      const contradictionHit = clean.warning === "cache_contradiction";
      delete clean.warning;
      if (ctx.mode === "full") {
        const { endSec } = dayWindowLocal(entry.day, offsetFor(entry.day));
        clean.complete = Boolean(isClosedDay(endSec, nowSec) && clean.partial === false && clean.zero !== true);
      }
      if (contradictionHit) {
        clean.complete = false;
        clean.warning = "cache_contradiction";
      }
      return applyTrustOverrides(ctx, clean, nameCtx);
    });
    return json({
      ...cached,
      series,
      mode: ctx.mode,
      limitedReason: ctx.mode === "limited" ? ctx.limitedReason : null,
      modeVerified: ctx.mode === "limited" ? true : nameCtx.nameStatus !== null,
    });
  }
  const results = new Map();
  let rateLimited = null;
  const newestFirst = [...list].reverse();
  await runWithConcurrency(newestFirst, TREND_CONCURRENCY, async (day) => {
    if (rateLimited) return; // 已决定整请求 429：不再派发剩余的天
    const dayOffset = offsetFor(day);
    const { startSec, endSec } = dayWindowLocal(day, dayOffset);
    try {
      results.set(day, await resolveSummaryDay(ctx, { day, offset: dayOffset, startSec, endSec }, env, nameCtx));
    } catch (e) {
      // 真正的上游 429（status 429）整请求失败；子请求预算耗尽（status 0）只算这一天的错误。
      if (e instanceof UpstreamError && e.kind === "rate_limited" && e.status === 429) {
        rateLimited = e;
        return;
      }
      results.set(day, { day, error: mapError(e) });
    }
  });
  if (rateLimited) throw rateLimited;
  // 批量中途某天 stat 401 触发降级后，先按 full 完成的天还带着 full-only 语义
  // （partial:false / coverage all_history / complete）。必须按 limited 重新解析这些天
  // （读 D1/回源，受同一预算约束；失败出错误占位），否则响应里 full 标注与顶层
  // mode=limited 自相矛盾。重新解析走 resolveSummaryDay 的 limited 分支，D1 里
  // full 写下的 complete=1 行也只会以 partial=true 的缓存形状返回。
  if (ctx.downgraded) {
    const fullOnly = list.filter((day) => {
      const r = results.get(day);
      return r && !r.error && r.partial === false;
    });
    await runWithConcurrency([...fullOnly].reverse(), TREND_CONCURRENCY, async (day) => {
      const dayOffset = offsetFor(day);
      const { startSec, endSec } = dayWindowLocal(day, dayOffset);
      try {
        results.set(day, await resolveSummaryDay(ctx, { day, offset: dayOffset, startSec, endSec }, env, nameCtx));
      } catch (e) {
        results.set(day, { day, error: mapError(e) });
      }
    });
  }
  const series = list.map((day) => {
    const r = results.get(day);
    if (!r) return { day, error: "impl_error" };
    if (r.error) return r;
    // 模式信息只在顶层；单日条目只保留展示字段。
    const { mode: _mode, limitedReason: _limitedReason, modeVerified: _modeVerified, ...entry } = r;
    return entry;
  });
  const body = {
    mode: ctx.mode,
    limitedReason: ctx.mode === "limited" ? ctx.limitedReason : null,
    modeVerified: ctx.mode === "limited" ? true : nameCtx.nameStatus !== null,
    series,
  };
  if (cacheOn && series.every((e) => !e.error) && !series.some((e) => e.warning === "cache_contradiction")) {
    // 任一条目带矛盾判定时整批不写缓存：矛盾是「可能已改名」的降级信号，不能作为一个
    // 可信批次回放给后续请求（单日 summary 层会继续以矛盾体服务 10 秒）。
    // 降级可能发生在处理途中：按最终 mode 落缓存键（读的时候是旧 mode，天然 miss）。
    await writeCache(ctx.uenv, "trend-batch", await batchCacheKey(), body, TREND_BATCH_TTL_MS);
  }
  return json(body);
}

async function handleExport(ctx, params, env) {
  const tokenName = params.get("tokenName");
  if (tokenName !== null && tokenName !== "" && tokenName !== ctx.identity.tokenName) throw new ApiError("invalid_token_name");
  const p = parsePage(params.get("p"));
  // full 导出与明细同一道同名密钥门禁；名字扫描与能力探测并行。
  let nameStatus = null;
  if (ctx.mode === "full") {
    [nameStatus] = await Promise.all([fullNameStatus(ctx), ensureCaps(ctx)]);
    if (ctx.mode === "full" && nameStatus === "duplicate") throw new ApiError("ambiguous_token_name");
  }
  if (ctx.mode === "full") {
    const { rows, total, pageSize } = await fetchSelfPage(ctx, p);
    await writeRowsBestEffort(env, ctx, rows);
    const done = rows.length < pageSize || p * pageSize >= total;
    return json({
      rows: rows.map(trimLogRow),
      next: done ? null : p + 1,
      mode: "full",
      limitedReason: null,
      modeVerified: modeVerifiedOf(ctx),
      pageSize,
      total,
    });
  }
  const raw = await fetchRecentRows(ctx);
  const start = (p - 1) * EXPORT_CHUNK_LIMITED;
  const slice = raw.slice(start, start + EXPORT_CHUNK_LIMITED);
  await writeRowsBestEffort(env, ctx, slice);
  return json({
    rows: slice.map(trimLogRow),
    next: start + EXPORT_CHUNK_LIMITED < raw.length ? p + 1 : null,
    mode: "limited",
    limitedReason: ctx.limitedReason,
    modeVerified: modeVerifiedOf(ctx),
    pageSize: EXPORT_CHUNK_LIMITED,
    total: raw.length,
  });
}

// ---- 入口 ----

const ROUTES = {
  "/api/session": { method: "POST" },
  "/api/quota": { method: "GET" },
  "/api/summary": { method: "GET" },
  "/api/trend": { method: "GET" },
  "/api/logs": { method: "GET" },
  "/api/export": { method: "GET" },
  "/api/ratios": { method: "GET" },
};

// 分组切换单独走一套双凭据校验与响应形状（HTTP 200 + ok/reason），不参与 ROUTES。
const GROUP_ROUTES = { "/api/groups": "GET", "/api/group": "PUT" };

// 能力探测只服务于「会话说明 + 实时明细/导出」；summary、trend、quota、倍率、按日缓存
// 回读不需要，跳过它可以把这些端点的上游成本压到 1–2 次。
function needsCapabilities(path, params) {
  if (path === "/api/summary" || path === "/api/trend" || path === "/api/quota" || path === "/api/ratios") return false;
  if (path === "/api/logs") {
    const day = params.get("day");
    return day === null || day === "";
  }
  return true;
}

export async function handleApi(request, env) {
  const url = new URL(request.url);
  const path = url.pathname;
  try {
    if (path === "/api/health") {
      if (request.method !== "GET" && request.method !== "HEAD") throw new ApiError("method_not_allowed");
      return json({ ok: true });
    }
    const groupMethod = GROUP_ROUTES[path];
    if (groupMethod) {
      if (request.method !== groupMethod) return json({ ok: false, reason: "method_not_allowed" });
      return path === "/api/groups" ? await handleGroupsGet(request, env) : await handleGroupPut(request, env);
    }
    const route = ROUTES[path];
    if (!route) throw new ApiError("not_found");
    if (request.method !== route.method) throw new ApiError("method_not_allowed");
    const ctx = await resolveContext(request, env, { needCaps: needsCapabilities(path, url.searchParams) });
    switch (path) {
      case "/api/session":
        return await handleSession(ctx);
      case "/api/quota":
        return await handleQuota(ctx);
      case "/api/summary":
        return await handleSummary(ctx, url.searchParams, env);
      case "/api/trend":
        return await handleTrend(ctx, url.searchParams, env);
      case "/api/logs":
        return await handleLogs(ctx, url.searchParams, env);
      case "/api/export":
        return await handleExport(ctx, url.searchParams, env);
      case "/api/ratios":
        return await handleRatios(ctx);
      default:
        throw new ApiError("not_found");
    }
  } catch (e) {
    const code = mapError(e);
    if (code === "impl_error") console.error(`routes ${path}: unexpected ${e?.name || "Error"}: ${e?.message || ""}`);
    // 上游 429 的 Retry-After 可能裹在 UpstreamError（直调上游）或 IdentityError（身份层包装）里。
    const retryAfterSec = e instanceof UpstreamError || e instanceof IdentityError ? e.retryAfterSec : null;
    return errRes(code, retryAfterSec);
  }
}

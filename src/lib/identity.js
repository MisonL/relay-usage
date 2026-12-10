// 两级模式的身份层：
// - resolveIdentity：用调用者的 sk 调 /api/log/token 取首行 user_id/token_id/token_name。
//   sk 私有作用域，任何 new-api 站点都支持；这也是「模式判定」的输入。
// - parseSiteTokens/pickSiteToken：SITE_TOKENS（部署侧 secret）解析为「站点 → 账号数组」，
//   按 user_id 精确匹配；匹配不到、未配置、JSON 非法一律回落 limited，服务不因此报错。
// - detectCapabilities：用管理令牌探测 /api/log/self 世界（export 路由、page_size 上限、
//   type/group 过滤是否生效）。探测内部并行：export 与样本页一组、type 与 group 一组；
//   任一 401 仍按「管理令牌失效」处理（路由层降级 limited）。
// 缓存：身份结果按「站点 origin + SHA-256(sk)」摘要、能力探测结果按「站点 origin +
// 账号 userId + SHA-256(管理令牌)」摘要做两级短缓存（进程内 + Cache API），正向 5 分钟、
// 否定结果（管理令牌 401）60 秒，避免 token_unavailable 长时间卡住。身份键不含 userId：
// userId 正是这次解析的产出；能力键必须含 userId，同站不同账号的管理令牌互不复用。
// 失败一律不缓存（空数据与失败必须可分辨，重试要真打上游）。
// 纪律：令牌明文绝不进缓存键（只进摘要）、不进出错误消息。
import { upstreamJson, UpstreamError } from "../upstream.js";
import { readCache, writeCache, sha256Hex, __clearShortCaches } from "./shortcache.js";

export class IdentityError extends Error {
  constructor(code, retryAfterSec = null) {
    super(`identity ${code}`);
    this.name = "IdentityError";
    this.code = code; // no_data_yet | unauthorized | rate_limited | budget_exhausted | timeout | bad_response
    // 429 原样带上游最终响应的 Retry-After 秒数（口径见 upstream.UpstreamError），
    // 路由层据此给浏览器写响应头；其余错误恒为 null。
    this.retryAfterSec = retryAfterSec;
  }
}

const CACHE_TTL_MS = 5 * 60 * 1000;
const NEGATIVE_CACHE_TTL_MS = 60 * 1000;
const PROBE_TIMEOUT_MS = 8000;

export function __clearIdentityCaches() {
  __clearShortCaches("id", "cap");
}

async function cacheKey(label, origin, token, extra = "") {
  return sha256Hex(`${label}|${origin}|${token}|${extra}`);
}

// 响应须为 new-api 形状（data/success/code 之一）且能取到行数组；形状不符返回 null。
function extractRows(json) {
  if (!json || typeof json !== "object") return null;
  if (!("data" in json) && !("success" in json) && !("code" in json)) return null;
  const d = json.data;
  if (Array.isArray(d)) return d;
  if (d && typeof d === "object" && Array.isArray(d.items)) return d.items;
  return null;
}

const toInt = (v) => (typeof v === "number" && Number.isInteger(v) ? v : typeof v === "string" && /^\d+$/.test(v.trim()) ? Number(v.trim()) : null);

function mapUpstreamError(e) {
  if (e instanceof UpstreamError) return new IdentityError(e.kind, e.retryAfterSec);
  return new IdentityError("bad_response");
}

export async function resolveIdentity(env, site, sk) {
  const key = await cacheKey("id", site.origin, sk);
  const hit = await readCache(env, "id", key);
  if (hit && Number.isInteger(hit.userId) && typeof hit.tokenName === "string") return { ...hit };
  let json;
  try {
    json = await upstreamJson(env, "/api/log/token", { token: sk });
  } catch (e) {
    throw mapUpstreamError(e);
  }
  const rows = extractRows(json);
  if (rows === null) throw new IdentityError("bad_response");
  if (rows.length === 0) throw new IdentityError("no_data_yet");
  const first = rows[0] || {};
  const userId = toInt(first.user_id);
  const tokenName = typeof first.token_name === "string" && first.token_name !== "" ? first.token_name : null;
  if (userId === null || tokenName === null) throw new IdentityError("bad_response");
  // 缓存值只含 userId/tokenId 与展示用的 tokenName（密钥名，不是凭据）；sk 只作为键的摘要输入，不进值。
  const out = { userId, tokenId: toInt(first.token_id), tokenName };
  await writeCache(env, "id", key, out, CACHE_TTL_MS);
  return { ...out };
}

// SITE_TOKENS: { "https://site": [ { token, userId }, ... ] }；一切非法输入收敛为空表。
export function parseSiteTokens(raw) {
  const out = {};
  if (typeof raw !== "string" || raw.trim() === "") return out;
  let obj;
  try {
    obj = JSON.parse(raw);
  } catch {
    console.error("SITE_TOKENS: JSON parse failed, treating as unconfigured");
    return out;
  }
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) return out;
  for (const [siteKey, entries] of Object.entries(obj)) {
    let origin;
    try {
      origin = new URL(siteKey).origin;
    } catch {
      console.error("SITE_TOKENS: invalid site key skipped");
      continue;
    }
    if (!Array.isArray(entries)) {
      console.error(`SITE_TOKENS: ${origin} is not an array, skipping`);
      continue;
    }
    const list = [];
    for (const e of entries) {
      if (!e || typeof e.token !== "string" || e.token === "") continue;
      const userId = toInt(e.userId);
      if (userId === null) continue;
      list.push({ token: e.token, userId });
    }
    if (list.length > 0) out[origin] = list;
  }
  return out;
}

export function pickSiteToken(map, origin, userId) {
  if (!Number.isInteger(userId)) return null;
  const list = map && map[origin];
  if (!Array.isArray(list)) return null;
  const hit = list.find((e) => e.userId === userId);
  return hit ? { ...hit } : null;
}

async function probeRows(env, site, ownerToken, query) {
  // 探测子请求尽力而为：任何失败都算“探测不过”，不炸整个会话。
  try {
    const json = await upstreamJson(env, "/api/log/self", { query, token: ownerToken, timeoutMs: PROBE_TIMEOUT_MS });
    return extractRows(json);
  } catch (e) {
    if (e instanceof UpstreamError && e.kind === "unauthorized") throw new IdentityError("unauthorized");
    return null;
  }
}

// export 路由探测：200 且 JSON 可解析 = 存在；200 但流式 JSON lines 解析失败也算存在；
// 401 单独上报，由调用方按「管理令牌失效」处理；其余失败一律按不存在处理。
async function probeExportRoute(env, ownerToken) {
  try {
    await upstreamJson(env, "/api/log/self/export", {
      query: { page_size: 1, start_timestamp: 1, end_timestamp: 2 },
      token: ownerToken,
      timeoutMs: PROBE_TIMEOUT_MS,
    });
    return { route: true, unauthorized: false };
  } catch (e) {
    if (e instanceof IdentityError) throw e;
    if (!(e instanceof UpstreamError)) throw new IdentityError("bad_response");
    if (e.kind === "unauthorized") return { route: false, unauthorized: true };
    if (e.kind === "bad_response" && e.status >= 200 && e.status < 300) return { route: true, unauthorized: false };
    return { route: false, unauthorized: false };
  }
}

// 样本页探测：page_size 回传与 total 触顶。401 单独上报；其余失败按默认能力降级且不缓存。
async function probeSamplePage(env, ownerToken) {
  try {
    const json = await upstreamJson(env, "/api/log/self", { query: { page_size: 500 }, token: ownerToken, timeoutMs: PROBE_TIMEOUT_MS });
    const rows = extractRows(json);
    if (rows === null) return { ok: false, unauthorized: false, hasRows: false, pageSizeMax: 100, totalCap: null };
    const d = json.data && typeof json.data === "object" && !Array.isArray(json.data) ? json.data : {};
    let pageSizeMax = 100;
    let totalCap = null;
    const echoed = Number(d.page_size);
    if (Number.isInteger(echoed) && echoed > 0 && echoed <= 1000) pageSizeMax = echoed;
    const total = Number(d.total);
    if (total === 10000) totalCap = 10000; // 源码计数上限；恰好触顶按“≥”处理
    return { ok: true, unauthorized: false, hasRows: rows.length > 0, pageSizeMax, totalCap };
  } catch (e) {
    if (e instanceof UpstreamError && e.kind === "unauthorized") {
      return { ok: false, unauthorized: true, hasRows: false, pageSizeMax: 100, totalCap: null };
    }
    return { ok: false, unauthorized: false, hasRows: false, pageSizeMax: 100, totalCap: null };
  }
}

// 管理令牌能用的 /api/log/self 世界：export 路由、page_size 回传、total 触顶、明细过滤参数。
// 注意作用域：filters 探测的是明细接口 /api/log/self 的 type/group 参数是否生效，
// 不代表聚合接口 /api/log/self/stat 支持按 type/group 过滤（实测部分站点的 stat
// 对 type=5 与不带 type 返回相同 quota）。本项目的 summary 从不向 stat 传 type/group，
// 该差异不影响任何展示数字；scope 字段把这条语义写进响应，防止误读。
// 并行结构：export ∥ 样本页；样本有行时 type ∥ group。任一 401 → 负缓存 60 秒并抛
// unauthorized（路由层降级 limited），不含任何凭据的固定错误码。
export async function detectCapabilities(env, site, ownerToken, { userId } = {}) {
  const tokenKind = typeof ownerToken === "string" && ownerToken.startsWith("nap_") ? "pat" : "legacy";
  const key = await cacheKey("cap", site.origin, ownerToken, Number.isInteger(userId) ? String(userId) : "");
  const hit = await readCache(env, "cap", key);
  if (hit) {
    // 负缓存：管理令牌确认失效时，TTL（60 秒）内不再反复探测，但每次都如实报 unauthorized 供路由层降级。
    if (hit.unavailable === true) throw new IdentityError("unauthorized");
    return { ...hit, filters: { ...hit.filters } };
  }

  const [exportProbe, sampleProbe] = await Promise.all([
    probeExportRoute(env, ownerToken),
    probeSamplePage(env, ownerToken),
  ]);
  if (exportProbe.unauthorized || sampleProbe.unauthorized) {
    await writeCache(env, "cap", key, { unavailable: true }, NEGATIVE_CACHE_TTL_MS);
    throw new IdentityError("unauthorized");
  }

  const caps = {
    tokenKind,
    exportRoute: exportProbe.route,
    pageSizeMax: 100,
    totalCap: null,
    filters: { scope: "detail", type: false, group: false },
  };
  let sampleOk = false;
  if (sampleProbe.ok) {
    sampleOk = true;
    caps.pageSizeMax = sampleProbe.pageSizeMax;
    caps.totalCap = sampleProbe.totalCap;
    if (sampleProbe.hasRows) {
      // 不存在的 type/group 取值去查：过滤生效应得空页；返回任何行 = 过滤被忽略。
      try {
        const [typeRows, groupRows] = await Promise.all([
          probeRows(env, site, ownerToken, { page_size: 1, type: 999 }),
          probeRows(env, site, ownerToken, { page_size: 1, group: "zz-nonexistent-probe" }),
        ]);
        caps.filters.type = typeRows !== null && typeRows.length === 0;
        caps.filters.group = groupRows !== null && groupRows.length === 0;
      } catch (e) {
        if (e instanceof IdentityError && e.code === "unauthorized") {
          await writeCache(env, "cap", key, { unavailable: true }, NEGATIVE_CACHE_TTL_MS);
        }
        throw e;
      }
    }
  }

  if (sampleOk) await writeCache(env, "cap", key, caps, CACHE_TTL_MS);
  return { ...caps, filters: { ...caps.filters } };
}

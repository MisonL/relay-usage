// 密钥名归属检查（full 模式）：用管理令牌调 GET /api/token/search?keyword=<name>，
// 按 item.name === name 精确计数。设计稿要求：同名密钥直接拒答；名字查不到要提示核对，
// 不静默显示 0。Token.Name 无唯一索引，日志里的 token_name 只是写入时快照，故必须现查。
// 缓存：结果按「站点 origin + 账号 userId + SHA-256(管理令牌|名字)」摘要做两级短缓存
// （进程内 + Cache API），正向 5 分钟；管理令牌 401 的否定结果只缓存 60 秒，
// 旋转令牌后能尽快恢复。令牌与名字明文绝不进缓存键（只进摘要）。
// 纪律：unauthorized 抛 IdentityError 交由路由层降级；其余失败收敛为 unknown（保守，不写 complete=1）。
import { upstreamJson, UpstreamError } from "../upstream.js";
import { IdentityError } from "./identity.js";
import { readCache, writeCache, sha256Hex, __clearShortCaches } from "./shortcache.js";

const CACHE_TTL_MS = 5 * 60 * 1000;
const NEGATIVE_CACHE_TTL_MS = 60 * 1000;
const PAGE_SIZE = 100;
// 单请求上游预算 MAX_SUBREQUESTS = 10（routes.budgetedEnv，第 11 次直接抛错）。名字扫描必须
// 给同请求的其他调用留余地：session full = identity 1 + 能力探测最多 4 + 扫描 2 = 7；
// full 明细/导出 = identity 1 + 探测 4 + 扫描 2 + 页面 1 = 8；summary full = 1 + 2 + 1 = 4。
// 都留了 429 重试余量。默认最多扫 2 页（200 个模糊匹配），扫不完仍回 unknown
// （保守，不写 complete=1），语义不变。
const MAX_PAGES = 2;
// 缓存按 maxPages 分开：maxPages=1 的 ok/missing 只说明「前 1 页里」如此，不能拿来回答
// maxPages=2 的查询（可能漏掉第 2 页的重名）。duplicate 是确定性事实，另存一份通配键，
// 任何 maxPages 都直接复用；401 负缓存同样走通配键（与翻几页无关）。
const WILDCARD_MAX_PAGES = "*";
const UNAVAILABLE = "unavailable";
// 同键并发单飞：同一 (站点, 令牌, 名字, maxPages) 的并发检查共享一次扫描，
// 避免 session 与 summary/明细并发时重复打上游。结算后清除；缓存语义不变。
const inflight = new Map();

export function __clearTokenNameCache() {
  __clearShortCaches("name");
  inflight.clear();
}

async function cacheKey(origin, token, name, userId) {
  const extra = Number.isInteger(userId) ? String(userId) : "";
  return sha256Hex(`name|${origin}|${token}|${name}|${extra}`);
}

async function cacheGetFor(env, base, maxPages) {
  return (await readCache(env, "name", `${base}|${maxPages}`))
    || (await readCache(env, "name", `${base}|${WILDCARD_MAX_PAGES}`));
}

async function cachePutFor(env, base, maxPages, value, ttlMs) {
  await writeCache(env, "name", `${base}|${maxPages}`, value, ttlMs);
  if (value.status === "duplicate" || value.status === UNAVAILABLE) {
    await writeCache(env, "name", `${base}|${WILDCARD_MAX_PAGES}`, value, ttlMs);
  }
}

// 逐页扫描搜索结果：任何一页出现第二个精确同名立即判 duplicate；
// 扫完全部（达到 total，或 total 未知时的短页）后按精确命中数判 ok / missing；
// maxPages 内扫不完判 unknown。
async function scan(env, ownerToken, name, maxPages) {
  let scanned = 0;
  let exact = 0;
  let total = null;
  for (let p = 1; p <= maxPages; p++) {
    const json = await upstreamJson(env, "/api/token/search", {
      query: { keyword: name, p, page_size: PAGE_SIZE },
      token: ownerToken,
    });
    const d = json && typeof json === "object" ? json.data : null;
    let items;
    if (Array.isArray(d)) items = d;
    else if (d && typeof d === "object" && Array.isArray(d.items)) items = d.items;
    else return { status: "unknown" };
    if (d && typeof d === "object" && !Array.isArray(d)) {
      const t = Number(d.total);
      if (Number.isFinite(t) && t >= 0) total = t;
    }
    scanned += items.length;
    // total 与已扫行数矛盾（本页 items 多于 total，或翻页间 scanned 超过 total）：
    // 数据自相矛盾，判不了 ok/missing，按 unknown 保守处理。
    if (total !== null && scanned > total) return { status: "unknown" };
    for (const item of items) {
      if (item && item.name === name) exact += 1;
    }
    if (exact > 1) return { status: "duplicate" };
    // 扫完判定：total 已知时以「扫满 total」为唯一结束条件——上游把 page_size 钳小时
    // 短页不代表扫完，否则会漏掉后页的第二个同名（误判 ok）或改名后的名字（误判 missing）。
    // total 未知时才用短页/空页判结束。total 说还有、却拿到空页 → unknown（说不清）。
    if (total !== null) {
      if (scanned >= total) return { status: exact === 1 ? "ok" : "missing" };
      if (items.length === 0) return { status: "unknown" };
    } else if (items.length < PAGE_SIZE) {
      return { status: exact === 1 ? "ok" : "missing" };
    }
  }
  return { status: "unknown" };
}

// maxPages：最多翻几页（默认 2，session / summary / 明细 / 导出统一）。结果按
// site+账号+令牌摘要+名字+maxPages 缓存 5 分钟（duplicate 可跨 maxPages 复用；
// 401 负缓存 60 秒、也跨 maxPages 复用）。同键并发共享一次扫描（single-flight）。
export async function inspectTokenName(env, site, ownerToken, name, { maxPages = MAX_PAGES, userId } = {}) {
  if (typeof name !== "string" || name === "") return { status: "unknown" };
  const base = await cacheKey(site.origin, ownerToken, name, userId);
  const pages = Math.max(1, Math.floor(Number(maxPages) || MAX_PAGES));
  const hit = await cacheGetFor(env, base, pages);
  if (hit) {
    if (hit.status === UNAVAILABLE) throw new IdentityError("unauthorized");
    return { ...hit };
  }
  const flightKey = `${base}|${pages}`;
  let flight = inflight.get(flightKey);
  if (!flight) {
    flight = (async () => {
      let result;
      try {
        result = await scan(env, ownerToken, name, pages);
      } catch (e) {
        if (e instanceof UpstreamError && e.kind === "unauthorized") {
          await cachePutFor(env, base, pages, { status: UNAVAILABLE }, NEGATIVE_CACHE_TTL_MS);
          throw new IdentityError("unauthorized");
        }
        result = { status: "unknown" };
      }
      await cachePutFor(env, base, pages, result, CACHE_TTL_MS); // unknown 也缓存：宁可 5 分钟内保守，也不反复打上游
      return result;
    })().finally(() => {
      if (inflight.get(flightKey) === flight) inflight.delete(flightKey);
    });
    inflight.set(flightKey, flight);
  }
  return { ...(await flight) };
}

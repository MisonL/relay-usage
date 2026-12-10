// 两级短缓存：L1 进程内 Map（同 isolate 热路径）+ L2 Cache API（同 colo 跨 isolate）。
// 纪律：
// - 缓存键 = 固定合成 origin + 命名空间 + 调用方算好的 SHA-256 十六进制摘要；
//   sk / 访问令牌 / 管理令牌只作为摘要输入，绝不以明文进入键或值；
// - Cache API 不可用（Node 测试、本地未启用）或读写失败时静默回退，绝不影响主流程；
// - 值必须是纯 JSON 且不含凭据：身份缓存里的 tokenName、额度缓存里的 name 是密钥名的
//   展示元数据（页面要显示），不是凭据，允许入值；条目自带绝对过期时间，TTL 同时写进 Cache-Control。
// Cache API 是 per-zone 的私有键命名空间；键用 .invalid 保留域（不可能是真实 Cloudflare
// zone），因此不与任何真实站点/资产路径共用命名空间，也不依赖上游站点是否在 Cloudflare。

const CACHE_ORIGIN = "https://relay-usage-shortcache.invalid";
// 键空间版本盐：换实现或改键格式时升版本，旧部署/旧版本写下的 L2 条目自然失效，不会互相碰撞。
const CACHE_KEY_VERSION = "v1";
// L1：`${ns}|${digest}` -> { exp, value }。测试可通过 __setShortCacheClockForTests 接管时间。
// 长活 isolate 里 Map 只增不减会缓慢吃内存：超过上限时先清已过期项，再按插入顺序淘汰最旧。
const MEMORY_MAX_ENTRIES = 1000;
const memory = new Map();
let clock = () => Date.now();

export function __clearShortCaches(...namespaces) {
  if (namespaces.length === 0) {
    memory.clear();
    return;
  }
  const prefixes = namespaces.map((ns) => `${ns}|`);
  for (const key of [...memory.keys()]) {
    if (prefixes.some((p) => key.startsWith(p))) memory.delete(key);
  }
}

export function __shortCacheSize() {
  return memory.size;
}

export function __setShortCacheClockForTests(fn) {
  clock = typeof fn === "function" ? fn : () => Date.now();
}

export async function sha256Hex(text) {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(String(text)));
  return Array.from(new Uint8Array(buf), (b) => b.toString(16).padStart(2, "0")).join("");
}

function memoryGet(ns, digest) {
  const key = `${ns}|${digest}`;
  const hit = memory.get(key);
  if (!hit) return null;
  if (!(hit.exp > clock())) {
    memory.delete(key);
    return null;
  }
  return hit.value;
}

function memoryPut(ns, digest, value, ttlMs) {
  const key = `${ns}|${digest}`;
  if (!memory.has(key) && memory.size >= MEMORY_MAX_ENTRIES) {
    const now = clock();
    for (const [k, hit] of memory) {
      if (!(hit.exp > now)) memory.delete(k);
    }
    while (memory.size >= MEMORY_MAX_ENTRIES) {
      memory.delete(memory.keys().next().value); // Map 保持插入顺序：最旧的先出
    }
  }
  memory.set(key, { exp: clock() + ttlMs, value });
}

// 只缓存纯 JSON 值；undefined / 函数等无法进 Cache API 的一律不写。
function jsonCacheable(value) {
  if (value === undefined) return false;
  try {
    JSON.stringify(value);
    return true;
  } catch {
    return false;
  }
}

function cacheImplOf(env) {
  const injected = env && env.__cache;
  if (injected && typeof injected.match === "function" && typeof injected.put === "function") return injected;
  try {
    const c = globalThis.caches;
    return c && c.default ? c.default : null;
  } catch {
    return null;
  }
}

function cacheUrlOf(ns, digest) {
  return `${CACHE_ORIGIN}/${CACHE_KEY_VERSION}/${ns}/${digest}`;
}

// 读缓存：先 L1，再 L2（命中后回填 L1）。任何异常都按未命中处理。
export async function readCache(env, ns, digest) {
  const hit = memoryGet(ns, digest);
  if (hit !== null) return hit;
  const impl = cacheImplOf(env);
  if (!impl) return null;
  try {
    const res = await impl.match(cacheUrlOf(ns, digest));
    if (!res) return null;
    const body = await res.json();
    if (!body || typeof body !== "object" || !Number.isFinite(body.exp) || body.exp <= clock()) return null;
    const value = body.value === undefined ? null : body.value;
    if (value !== null) memoryPut(ns, digest, value, body.exp - clock());
    return value;
  } catch {
    return null;
  }
}

// 写缓存：L1 立即生效，L2 尽力而为。ttlMs <= 0 或值不可序列化时不写。
export async function writeCache(env, ns, digest, value, ttlMs) {
  const ttl = Math.floor(Number(ttlMs));
  if (!Number.isFinite(ttl) || ttl <= 0) return;
  if (!jsonCacheable(value)) return;
  memoryPut(ns, digest, value, ttl);
  const impl = cacheImplOf(env);
  if (!impl) return;
  try {
    const exp = clock() + ttl;
    const maxAge = Math.max(1, Math.ceil(ttl / 1000));
    await impl.put(
      cacheUrlOf(ns, digest),
      new Response(JSON.stringify({ exp, value }), {
        headers: { "cache-control": `max-age=${maxAge}`, "content-type": "application/json" },
      }),
    );
  } catch {
    // 缓存写失败静默回退：不影响本次请求，也不进日志（值里可能含账号数据）。
  }
}

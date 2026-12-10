// 上游客户端。纪律：
// - fetch 一律 redirect: "manual"，不跨 host 跟随重定向；
// - 超时用 AbortSignal.timeout，默认 15 秒；
// - 429 读 Retry-After 等待一次后重试（上限 5 秒，避免长阻塞），再失败抛 rate_limited，
//   并把最终响应的 Retry-After 秒数带进错误对象（路由层据此给浏览器写响应头）；
// - 上游响应体绝不进错误消息（可能含令牌或内部信息），只带 kind/status/path。
export class UpstreamError extends Error {
  constructor(kind, status, path, retryAfterSec = null) {
    super(`upstream ${kind} (HTTP ${status}) at ${path}`);
    this.name = "UpstreamError";
    this.kind = kind; // "unauthorized" | "rate_limited" | "budget_exhausted" | "timeout" | "bad_response"
    this.status = status;
    this.path = path;
    // 仅 rate_limited 可能有值：parseRetryAfterSec 口径（非负、封顶 MAX_RETRY_AFTER_SEC、
    // HTTP-date 为 null）。其余错误恒为 null。
    this.retryAfterSec = retryAfterSec;
  }
}

const DEFAULT_TIMEOUT_MS = 15000;
const MAX_RETRY_WAIT_MS = 5000;
const DEFAULT_RETRY_WAIT_MS = 1000;
// Retry-After 秒数的上限：更长的退避对调用方没有意义，也不该把上游的长等待原样转给浏览器。
export const MAX_RETRY_AFTER_SEC = 60;

// Retry-After 只接受非负秒数；HTTP-date 与非法值（Number() 得 NaN）一律忽略，返回 null。
// 负数是非法输入，同样忽略。超过上限按 MAX_RETRY_AFTER_SEC 截断。
function parseRetryAfterSec(raw) {
  if (raw === null) return null;
  const sec = Number(raw);
  if (!Number.isFinite(sec) || sec < 0) return null;
  return Math.min(sec, MAX_RETRY_AFTER_SEC);
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function toError(e, path) {
  if (e instanceof UpstreamError) return e;
  const name = e && e.name;
  if (name === "TimeoutError" || name === "AbortError") return new UpstreamError("timeout", 0, path);
  // 子请求预算耗尽（routes.budgetedEnv）：独立错误 budget_exhausted（HTTP 503，无
  // Retry-After）。批量趋势据此给单天占位、由前端逐日补齐，而不是伪装成上游限流。
  if (name === "BudgetError") return new UpstreamError("budget_exhausted", 0, path);
  return new UpstreamError("bad_response", 0, path);
}

// token 缺省用 env.STRAIT_ACCESS_TOKEN（现实部署由路由层逐请求传入）；调用方可传朋友的 sk。
// Authorization 一律发 "Bearer <credential>"：实测 new-api 的 sk 端点只认 Bearer
// （裸值 401 {"message":"Invalid Bearer token"}），访问令牌 raw 与 Bearer 都收，统一最稳。
// 现实请求由路由层逐请求写入 STRAIT_BASE_URL（站点 origin），这里的缺省值只作占位。
// method/body 供分组切换的 PUT /api/token/ 使用；默认仍是 GET，行为不变。
// userId 只在用访问令牌调用登录态接口时传：老版 new-api（≤ v0.10.x）的 AuthRequired
// 强制要求 New-Api-User 等于登录用户 id，缺失或不匹配直接 401；新版已废弃该头、不参与
// 鉴权（多带一个无害）。管理令牌路径不传——我们不知道它自己的 user id，传错反而 401。
export async function upstreamJson(env, path, { query = {}, timeoutMs = DEFAULT_TIMEOUT_MS, token, method = "GET", body, userId } = {}) {
  const base = env.STRAIT_BASE_URL || "https://api.example.com";
  const url = new URL(path, base);
  for (const [k, v] of Object.entries(query)) {
    if (v !== undefined && v !== null) url.searchParams.set(k, String(v));
  }
  const fetchImpl = env.__fetch || fetch;
  const auth = token ?? env.STRAIT_ACCESS_TOKEN;
  const headers = { Authorization: `Bearer ${auth}` };
  if (Number.isInteger(userId)) headers["New-Api-User"] = String(userId);
  const baseInit = { method, headers, redirect: "manual" };
  if (body !== undefined) {
    headers["Content-Type"] = "application/json";
    baseInit.body = JSON.stringify(body);
  }

  let res;
  let firstRetryAfterSec = null;
  for (let attempt = 0; ; attempt++) {
    try {
      res = await fetchImpl(url.toString(), { ...baseInit, signal: AbortSignal.timeout(timeoutMs) });
    } catch (e) {
      throw toError(e, path);
    }
    if (res.status === 429 && attempt === 0) {
      const raw = res.headers.get("retry-after");
      firstRetryAfterSec = parseRetryAfterSec(raw);
      let waitMs = DEFAULT_RETRY_WAIT_MS;
      if (raw !== null) {
        const ra = Number(raw);
        waitMs = Number.isFinite(ra) && ra > 0 ? Math.min(ra * 1000, MAX_RETRY_WAIT_MS) : 0;
      }
      await sleep(waitMs);
      continue;
    }
    break;
  }

  if (res.status === 401) throw new UpstreamError("unauthorized", 401, path);
  if (res.status === 429) {
    // 优先用最终响应的 Retry-After；最终响应没带这个头时沿用第一次 429 的值
    // （第一次有头说明上游确实在限流，最终省略头不代表可以立即重试）。最终响应带的是
    // HTTP-date 时按「忽略」处理，不退回第一次的值。
    const finalRaw = res.headers.get("retry-after");
    const retryAfterSec = finalRaw === null ? firstRetryAfterSec : parseRetryAfterSec(finalRaw);
    throw new UpstreamError("rate_limited", 429, path, retryAfterSec);
  }
  if (!res.ok || (res.status >= 300 && res.status < 400)) throw new UpstreamError("bad_response", res.status, path);
  try {
    return await res.json();
  } catch {
    throw new UpstreamError("bad_response", res.status, path);
  }
}

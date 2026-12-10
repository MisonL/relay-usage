// 分组切换（写操作）：把「调用者自己的 sk」和「账号访问令牌」绑在一起用。
// 安全边界：访问令牌是账号级凭据，只允许操作调用者自己 sk 对应的那把令牌：
//   1) sk 解析出 user_id / token_id / token_name（identity.js）；
//   2) 访问令牌的 /api/user/self.id 必须等于该 user_id；
//   3) GET /api/token/{token_id}（new-api 服务端按 user_id 过滤，天然取不到别人的令牌）；
//   4) 目标分组必须来自 /api/user/self/groups；
//   5) PUT /api/token/ 只回写上游可写字段，只改 group。
// 纪律：访问令牌与 sk 只进 Authorization 头，不进 URL、日志、响应；
// key / used_quota / created_time 等只读或敏感字段绝不回写。
import { upstreamJson, UpstreamError } from "../upstream.js";
import { toFiniteNumber } from "./ratios.js";

export class GroupError extends Error {
  constructor(reason, retryAfterSec = null) {
    super(`group ${reason}`);
    this.name = "GroupError";
    this.reason = reason; // 固定 code，直接进响应；不含任何凭据或上游正文
    // 429 原样带上游最终响应的 Retry-After 秒数（与 upstream.UpstreamError 同口径），
    // 路由层据此给浏览器写响应头；其余错误恒为 null。
    this.retryAfterSec = retryAfterSec;
  }
}

// new-api UpdateToken 会读取并回写的字段（不含 key / used_quota 等只读字段）。
export const TOKEN_WRITE_FIELDS = Object.freeze([
  "id", "name", "expired_time", "remain_quota", "unlimited_quota",
  "model_limits_enabled", "model_limits", "allow_ips", "group", "cross_group_retry",
]);

function mapUpstream(e) {
  if (e instanceof GroupError) return e;
  if (e instanceof UpstreamError) {
    // 访问令牌的 401 与会话 sk 的 401 含义不同，单独成码供前端提示；
    // 403 是权限/scope 不足（PAT 常见），也不能混进 unauthorized。
    if (e.kind === "unauthorized") return new GroupError("access_token_invalid");
    if (e.status === 403) return new GroupError("access_denied");
    return new GroupError(e.kind, e.retryAfterSec);
  }
  return new GroupError("bad_response");
}

// GET /api/token/{id} 的 data：对象，或（某些版本）数组里的对应项。
// id 必须匹配；行里带 user_id 时也校验，双重确认令牌属于 sk 的账号。
export function tokenDataOf(json, tokenId, userId) {
  if (!json || typeof json !== "object") return null;
  const d = json.data;
  const token = Array.isArray(d) ? d.find((t) => t && Number(t.id) === tokenId) : d;
  if (!token || typeof token !== "object") return null;
  if (Number(token.id) !== tokenId) return null;
  if (token.user_id !== undefined && token.user_id !== null && Number(token.user_id) !== userId) return null;
  return token;
}

export function tokenGroupOf(token) {
  if (!token || typeof token.group !== "string") return null;
  const group = token.group.trim();
  return group === "" ? null : group;
}

// 只带白名单字段，且 group 一定被改成目标值；其余字段原样保留。
export function buildTokenUpdate(token, group) {
  const out = {};
  for (const field of TOKEN_WRITE_FIELDS) {
    if (field === "group") continue;
    if (Object.prototype.hasOwnProperty.call(token, field)) out[field] = token[field];
  }
  out.group = group;
  return out;
}

// GET /api/token/{id}：按 id 精确读取令牌（new-api 服务端按 user_id 过滤）。
// credential 可以是管理令牌或调用者的访问令牌，调用方负责先确认凭据与账号的归属。
// userId 只在 credential 是访问令牌时传（老版 new-api 的 New-Api-User 头）；管理令牌不传。
export async function fetchTokenById(env, identity, credential, userId) {
  if (!Number.isInteger(identity.tokenId)) throw new GroupError("token_not_found");
  let tokenJson;
  try {
    tokenJson = await upstreamJson(env, `/api/token/${identity.tokenId}`, { token: credential, userId });
  } catch (e) {
    // 404 = 账号下没有这把令牌（或无权读取）；语义上统一按 token_not_found 报。
    if (e instanceof UpstreamError && e.status === 404) throw new GroupError("token_not_found");
    throw mapUpstream(e);
  }
  const token = tokenDataOf(tokenJson, identity.tokenId, identity.userId);
  if (token === null) throw new GroupError("token_not_found");
  return token;
}

// 账号归属校验：访问令牌的 /api/user/self.id 必须等于 sk 解析出的 user_id。
// 只做一次轻量调用，不读取令牌快照；写路径把快照读取留在 PUT 前一刻。
export async function verifyAccessToken(env, identity, accessToken) {
  let user;
  try {
    user = await upstreamJson(env, "/api/user/self", { token: accessToken, userId: identity.userId });
  } catch (e) {
    throw mapUpstream(e);
  }
  const data = user && typeof user === "object" ? user.data : null;
  const userId = data && typeof data === "object" ? toFiniteNumber(data.id) : null;
  if (userId === null) throw new GroupError("bad_response");
  if (userId !== identity.userId) throw new GroupError("access_token_mismatch");
}

// 访问令牌 → 当前 sk 对应的令牌对象：先校验访问令牌的账号，再按 id 读取。
// 两处都带 identity.userId（New-Api-User）：老版站点缺这个头会直接 401。
export async function fetchOwnToken(env, identity, accessToken) {
  if (!Number.isInteger(identity.tokenId)) throw new GroupError("token_not_found");
  await verifyAccessToken(env, identity, accessToken);
  return fetchTokenById(env, identity, accessToken, identity.userId);
}

// /api/user/self/groups：分组名 → { desc, ratio }。按名称排序，便于前端稳定展示。
// userId 同 fetchTokenById：访问令牌路径必传，老版站点要求这个头。
export async function fetchGroups(env, accessToken, userId) {
  let json;
  try {
    json = await upstreamJson(env, "/api/user/self/groups", { token: accessToken, userId });
  } catch (e) {
    throw mapUpstream(e);
  }
  const d = json && typeof json === "object" ? json.data : null;
  if (!d || typeof d !== "object" || Array.isArray(d)) throw new GroupError("bad_response");
  // 分组名统一 trim（站点/令牌两侧的空格会害得白名单匹配失败）；trim 后重名取第一条。
  // ratio 为 "auto" 等非数字时归一化为 null（动态分组，倍率不可预览）。
  const byName = new Map();
  for (const [rawName, v] of Object.entries(d)) {
    const name = typeof rawName === "string" ? rawName.trim() : "";
    if (name === "" || byName.has(name)) continue;
    byName.set(name, {
      name,
      ratio: toFiniteNumber(v && typeof v === "object" ? v.ratio : null),
      desc: v && typeof v === "object" && typeof v.desc === "string" ? v.desc : "",
    });
  }
  return [...byName.values()].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
}

export async function updateTokenGroup(env, token, group, accessToken, userId) {
  let json;
  try {
    json = await upstreamJson(env, "/api/token/", {
      token: accessToken,
      userId,
      method: "PUT",
      body: buildTokenUpdate(token, group),
    });
  } catch (e) {
    throw mapUpstream(e);
  }
  // new-api 业务失败可能仍是 HTTP 200 + success:false。
  if (json && typeof json === "object" && json.success === false) throw new GroupError("update_failed");
  return group;
}

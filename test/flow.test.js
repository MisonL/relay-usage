// test/flow.test.js — 导出收尾决策与页内请求有效性判定（public/flow.js，无 DOM）。
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  apiErrorOf,
  applyModeResponse,
  buildApiHeaders,
  deleteFailureRecovery,
  exportDecision,
  isCurrentRequest,
  mergeSessionMode,
  mergeUnsavedProfiles,
  profileRequestPlan,
  shouldBlockReconnect,
  shouldKeepSession,
} from "../public/flow.js";

const base = {
  rowCount: 10,
  failureText: null,
  cancelled: false,
  tokenChanged: false,
  connected: true,
  sameProfile: true,
  truncated: false,
  limited: false,
};

test("exportDecision: 全部页成功且有数据才生成文件", () => {
  const d = exportDecision(base);
  assert.equal(d.download, true);
  assert.equal(d.text, "完成：10 行已下载。");
});

test("exportDecision: 任何一页失败都不生成文件，即使已经拉到部分行", () => {
  const d = exportDecision({ ...base, failureText: "上游响应超时，请稍后重试。" });
  assert.equal(d.download, false);
  assert.equal(d.text, "导出中断：上游响应超时，请稍后重试，未生成文件。");
});

test("exportDecision: 第一页就失败且没有任何行时给出中断文案，而不是「没有可导出的记录」", () => {
  const d = exportDecision({ ...base, rowCount: 0, failureText: "请求失败（HTTP 500）。" });
  assert.equal(d.download, false);
  assert.equal(d.text, "导出中断：请求失败（HTTP 500），未生成文件。");
});

test("exportDecision: 空结果且无失败才提示没有记录", () => {
  assert.deepEqual(exportDecision({ ...base, rowCount: 0 }), { download: false, text: "没有可导出的记录。" });
});

test("exportDecision: 断开 / 切换 / 同档案重连的取消文案", () => {
  assert.deepEqual(exportDecision({ ...base, tokenChanged: true, connected: false }), { download: false, text: "连接已断开，导出已取消。" });
  assert.deepEqual(exportDecision({ ...base, tokenChanged: true, sameProfile: false }), { download: false, text: "档案已切换，已取消导出。" });
  assert.deepEqual(exportDecision({ ...base, tokenChanged: true, sameProfile: true }), { download: false, text: "连接尝试已取消导出。" });
});

test("exportDecision: 用户取消优先于空结果，token 变化优先于取消", () => {
  assert.deepEqual(exportDecision({ ...base, rowCount: 0, cancelled: true }), { download: false, text: "已取消，未生成本次文件。" });
  assert.deepEqual(exportDecision({ ...base, cancelled: true, tokenChanged: true, connected: false }), { download: false, text: "连接已断开，导出已取消。" });
});

test("exportDecision: 截断与 limited 的补充说明只挂在完成文案上", () => {
  const d = exportDecision({ ...base, truncated: true, limited: true });
  assert.equal(d.download, true);
  assert.match(d.text, /达到 20000 行上限已截断/);
  assert.match(d.text, /limited 模式最多覆盖最近 1000 条/);
});

test("isCurrentRequest: 序号或 dataToken 任一变化即判旧响应", () => {
  assert.equal(isCurrentRequest(2, 2, 5, 5), true);
  assert.equal(isCurrentRequest(1, 2, 5, 5), false); // 被更新的明细请求取代
  assert.equal(isCurrentRequest(2, 2, 4, 5), false); // 已切换档案
  assert.equal(isCurrentRequest(2, 2, 5, 4), false);
});

test("deleteFailureRecovery: 存储为空时保留全部仅内存档案（删除写失败不再丢 A/B）", () => {
  const memory = [
    { id: "mA", site: "https://a.example.com", key: "sk-1" },
    { id: "mB", site: "https://b.example.com", key: "sk-2" },
  ];
  const r = deleteFailureRecovery({ stored: [], memory, persistedIds: new Set(), sessionProfileId: "mB", connected: true });
  assert.deepEqual(r.profiles.map((p) => p.id), ["mA", "mB"]);
  assert.equal(r.keepSession, true);
});

test("deleteFailureRecovery: 存储已持久化项与仅内存项合并，存储在前", () => {
  const stored = [{ id: "sP", site: "https://p.example.com", key: "sk-p" }];
  const memory = [
    { id: "sP", site: "https://p.example.com", key: "sk-p" },
    { id: "mM", site: "https://m.example.com", key: "sk-m" },
  ];
  const r = deleteFailureRecovery({ stored, memory, persistedIds: new Set(["sP"]), sessionProfileId: "sP", connected: true });
  assert.deepEqual(r.profiles.map((p) => p.id), ["sP", "mM"]);
  assert.equal(r.keepSession, true);
});

test("deleteFailureRecovery: 会话档案不在恢复后的列表里就必须断开", () => {
  // 会话档案已持久化但被其他标签页删除：存储里没有、persistedIds 有 → 不复活
  const memory = [{ id: "gone", site: "https://a.example.com", key: "sk-1" }];
  const r = deleteFailureRecovery({ stored: [], memory, persistedIds: new Set(["gone"]), sessionProfileId: "gone", connected: true });
  assert.deepEqual(r.profiles, []);
  assert.equal(r.keepSession, false);
  // 未连接时不需要断开
  const r2 = deleteFailureRecovery({ stored: [], memory, persistedIds: new Set(["gone"]), sessionProfileId: "gone", connected: false });
  assert.equal(r2.keepSession, true);
});

test("deleteFailureRecovery: 存储读不到时保留操作前快照（不假设档案已被删）", () => {
  const memory = [{ id: "pA", site: "https://a.example.com", key: "sk-1" }];
  const r = deleteFailureRecovery({ stored: null, memory, persistedIds: new Set(["pA"]), sessionProfileId: "pA", connected: true });
  assert.deepEqual(r.profiles.map((p) => p.id), ["pA"]);
  assert.equal(r.keepSession, true);
});

test("shouldKeepSession: 只有已连接且会话档案不在列表时才需要断开", () => {
  assert.equal(shouldKeepSession({ profiles: [{ id: "a" }], sessionProfileId: "a", connected: true }), true);
  assert.equal(shouldKeepSession({ profiles: [], sessionProfileId: "a", connected: true }), false);
  assert.equal(shouldKeepSession({ profiles: [], sessionProfileId: "a", connected: false }), true);
  assert.equal(shouldKeepSession({ profiles: [], sessionProfileId: null, connected: true }), true);
  assert.equal(shouldKeepSession({}), true);
});

test("shouldBlockReconnect: 只有已持久化且最新存储已缺失的档案才拦", () => {
  const persisted = new Set(["pA"]);
  // 已持久化 + 最新存储没有 → 其他标签页删除，拦截
  assert.equal(shouldBlockReconnect({ latestIds: ["pB"], profileId: "pA", persistedIds: persisted }), true);
  assert.equal(shouldBlockReconnect({ latestIds: [], profileId: "pA", persistedIds: persisted }), true);
  // 从未成功持久化（迁移/写失败）→ 允许重连并再次尝试写
  assert.equal(shouldBlockReconnect({ latestIds: [], profileId: "pNew", persistedIds: persisted }), false);
  // 已持久化且仍然存在 → 放行
  assert.equal(shouldBlockReconnect({ latestIds: ["pA"], profileId: "pA", persistedIds: persisted }), false);
  // 读不到存储（null）→ 不拦
  assert.equal(shouldBlockReconnect({ latestIds: null, profileId: "pA", persistedIds: persisted }), false);
  // persistedIds 也接受数组
  assert.equal(shouldBlockReconnect({ latestIds: [], profileId: "pA", persistedIds: ["pA"] }), true);
  // 非法 profileId 不拦
  assert.equal(shouldBlockReconnect({ latestIds: [], profileId: "", persistedIds: persisted }), false);
});

test("mergeUnsavedProfiles: 存储为空时保留全部仅内存档案，保持原顺序", () => {
  const memory = [
    { id: "m1", site: "https://a.example.com", key: "sk-1" },
    { id: "m2", site: "https://b.example.com", key: "sk-2" },
  ];
  const merged = mergeUnsavedProfiles({ stored: [], memory, persistedIds: new Set() });
  assert.deepEqual(merged.map((p) => p.id), ["m1", "m2"]);
  // 纯函数：不改入参
  assert.equal(memory.length, 2);
});

test("mergeUnsavedProfiles: 存储已有的 site+key 不重复补回，存储版本优先且排在前", () => {
  const stored = [{ id: "s1", site: "https://a.example.com", key: "sk-1", label: "stored" }];
  const memory = [
    { id: "m1", site: "https://a.example.com", key: "sk-1", label: "memory" },
    { id: "m2", site: "https://b.example.com", key: "sk-2" },
  ];
  const merged = mergeUnsavedProfiles({ stored, memory, persistedIds: new Set() });
  assert.deepEqual(merged.map((p) => p.id), ["s1", "m2"]);
  assert.equal(merged[0].label, "stored");
});

test("mergeUnsavedProfiles: 已持久化但已从存储消失的档案不复活；仍存在的持久化档案保留", () => {
  const stored = [{ id: "s2", site: "https://b.example.com", key: "sk-2" }];
  const memory = [
    { id: "gone", site: "https://a.example.com", key: "sk-1" }, // 其他标签页已删除
    { id: "s2", site: "https://b.example.com", key: "sk-2" }, // 仍持久化
  ];
  const merged = mergeUnsavedProfiles({ stored, memory, persistedIds: new Set(["gone", "s2"]) });
  assert.deepEqual(merged.map((p) => p.id), ["s2"]);
  // persistedIds 也接受数组
  const withArray = mergeUnsavedProfiles({ stored: [], memory, persistedIds: ["gone"] });
  assert.deepEqual(withArray.map((p) => p.id), ["s2"]);
});

// ---- 会话模式合并（连接后中途降级） ----

test("mergeSessionMode: 连接后收到 limited + token_unavailable 会更新模式与原因", () => {
  const next = mergeSessionMode(
    { mode: "full", limitedReason: null },
    { mode: "limited", limitedReason: "token_unavailable" },
  );
  assert.deepEqual(next, { mode: "limited", limitedReason: "token_unavailable" });
  // 正是前端横幅与 caps 文案的判据
  assert.equal(next.mode === "limited" && next.limitedReason === "token_unavailable", true);
});

test("mergeSessionMode: 响应未带 limitedReason 时保留现有原因；full 时清空", () => {
  // logs/export 这类没带原因的响应不能把会话已知的 token_unavailable 抹掉
  assert.deepEqual(
    mergeSessionMode({ mode: "limited", limitedReason: "token_unavailable" }, { mode: "limited" }),
    { mode: "limited", limitedReason: "token_unavailable" },
  );
  // full 一定没有 limitedReason
  assert.deepEqual(
    mergeSessionMode({ mode: "limited", limitedReason: "token_unavailable" }, { mode: "full", limitedReason: null }),
    { mode: "full", limitedReason: null },
  );
  // 明确给出空值才清空
  assert.deepEqual(
    mergeSessionMode({ mode: "limited", limitedReason: "no_config" }, { mode: "limited", limitedReason: null }),
    { mode: "limited", limitedReason: null },
  );
});

test("mergeSessionMode: 没有模式信息的响应不改状态", () => {
  assert.deepEqual(
    mergeSessionMode({ mode: "limited", limitedReason: "account_mismatch" }, { mode: "" }),
    { mode: "limited", limitedReason: "account_mismatch" },
  );
  assert.deepEqual(mergeSessionMode(null, {}), { mode: null, limitedReason: null });
});

// ---- 未验证响应不得改写会话模式（modeVerified 门控） ----

test("applyModeResponse: 未验证的 full 响应（缓存/stale/旧格式）不会清掉 token_unavailable", () => {
  const current = { mode: "limited", limitedReason: "token_unavailable" };
  // 缓存回读可能带 mode:full；modeVerified:false 时必须原样保留降级状态（横幅不能消失）
  assert.deepEqual(applyModeResponse(current, { mode: "full", limitedReason: null, modeVerified: false }), current);
  // 旧格式没有 modeVerified 字段：同样不更新
  assert.deepEqual(applyModeResponse(current, { mode: "full", limitedReason: null }), current);
  // limited 但未验证：也不能把原因冲成 null
  assert.deepEqual(applyModeResponse(current, { mode: "limited", limitedReason: null, modeVerified: false }), current);
});

test("applyModeResponse: modeVerified:true 的响应才更新，并由 mergeSessionMode 合并原因", () => {
  assert.deepEqual(
    applyModeResponse(
      { mode: "full", limitedReason: null },
      { mode: "limited", limitedReason: "token_unavailable", modeVerified: true },
    ),
    { mode: "limited", limitedReason: "token_unavailable" },
  );
  assert.deepEqual(
    applyModeResponse(
      { mode: "limited", limitedReason: "token_unavailable" },
      { mode: "full", limitedReason: null, modeVerified: true },
    ),
    { mode: "full", limitedReason: null },
  );
  // 空状态收到 verified 响应同样生效
  assert.deepEqual(applyModeResponse(null, { mode: "limited", limitedReason: "no_config", modeVerified: true }), {
    mode: "limited",
    limitedReason: "no_config",
  });
});

// 静态接线守卫：所有数据响应都交给 syncMode(resp)，由 applyModeResponse 按 modeVerified 门控；
// 否则中途降级只会改 mode、横幅不出现，或未验证缓存把横幅冲掉。
test("app.js：所有 syncMode 调用都传完整响应对象，且 syncMode 使用 applyModeResponse", () => {
  const appJs = readFileSync(new URL("../public/app.js", import.meta.url), "utf8");
  const calls = [...appJs.matchAll(/syncMode\(([^)]*)\)/g)]
    .map((m) => m[1].trim())
    .filter((arg) => !arg.startsWith("resp")); // 函数定义自身
  assert.ok(calls.length >= 3, `只找到 ${calls.length} 处 syncMode 调用`);
  for (const arg of calls) {
    // 轮 9：数据响应还必须带上发起时捕获的模式代际，旧代际的响应不得改写模式。
    // 轮 10：不再允许不带代际的裸 `b`——所有数据响应调用都必须是 `b, { startGen: modeGen }`。
    assert.ok(/^b,\s*\{\s*startGen: modeGen\s*\}$/.test(arg), `syncMode 调用参数不是完整响应: ${arg}`);
  }
  assert.match(appJs, /applyModeResponse\(/);
  assert.ok(!/syncMode\(b\.mode/.test(appJs), "syncMode 仍只传 b.mode，会丢掉 modeVerified/limitedReason");
  assert.match(appJs, /function syncMode\(resp, \{ startGen \} = \{\}\) \{\s*if \(startGen !== undefined && startGen !== state\.modeGen\) return;/, "syncMode 必须按发起代际丢弃旧响应");
});

// ---- 档案级请求（分组/倍率）的凭据绑定：跨档案混发是 P1 ----

const PROFILE_A = { id: "p-a", site: "https://a.example.com", key: "sk-a", accessToken: "AT-A" };
const PROFILE_B = { id: "p-b", site: "https://b.example.com", key: "sk-b", accessToken: "AT-B" };
const planFor = (over = {}) =>
  profileRequestPlan({
    switching: false,
    profile: PROFILE_A,
    sessionProfileId: "p-a",
    site: PROFILE_A.site,
    sk: PROFILE_A.key,
    ...over,
  });

test("profileRequestPlan: 切换在途一律不发（分组入口在 switching 期间零请求）", () => {
  // 全局凭据已指向 B、会话档案仍是 A：这正是 A 的访问令牌会被发往 B 站点的窗口
  assert.equal(planFor({ switching: true, site: PROFILE_B.site, sk: PROFILE_B.key }), null);
  // 即使全局值还没换过去，在途期间也不允许另起档案级请求
  assert.equal(planFor({ switching: true }), null);
});

test("profileRequestPlan: 凭据三元组整组取自同一档案，不回退全局 state", () => {
  assert.deepEqual(planFor(), { site: PROFILE_A.site, sk: PROFILE_A.key, accessToken: "AT-A" });
  // 没有保存访问令牌的档案：accessToken 为空串，站点/密钥仍取自该档案
  assert.deepEqual(
    planFor({ profile: { ...PROFILE_A, accessToken: "" } }),
    { site: PROFILE_A.site, sk: PROFILE_A.key, accessToken: "" },
  );
});

test("profileRequestPlan: 全局凭据已被切换改走时判 null（绝不出现 A 令牌配 B 站点）", () => {
  assert.equal(planFor({ site: PROFILE_B.site }), null);
  assert.equal(planFor({ sk: PROFILE_B.key }), null);
  assert.equal(planFor({ site: PROFILE_B.site, sk: PROFILE_B.key }), null);
});

test("profileRequestPlan: 会话档案与 sessionProfileId 不一致时判 null", () => {
  assert.equal(planFor({ sessionProfileId: "p-b" }), null);
  assert.equal(planFor({ sessionProfileId: null }), null);
  assert.equal(planFor({ profile: null }), null);
  assert.equal(planFor({ profile: { ...PROFILE_A, id: "" } }), null);
  assert.equal(planFor({ profile: { ...PROFILE_A, site: "" } }), null);
  assert.equal(planFor({ profile: { ...PROFILE_A, key: "" } }), null);
});

test("buildApiHeaders: 头只由显式凭据生成，档案级请求由此保证站点与令牌同源", () => {
  const plan = planFor();
  assert.deepEqual(buildApiHeaders(plan, plan.accessToken), {
    "X-Strait-Site": "https://a.example.com",
    "X-Strait-Key": "sk-a",
    "X-Strait-Access-Token": "AT-A",
  });
  // 无访问令牌时不带该头（不发空值头）
  assert.deepEqual(buildApiHeaders({ site: PROFILE_A.site, sk: PROFILE_A.key }, ""), {
    "X-Strait-Site": "https://a.example.com",
    "X-Strait-Key": "sk-a",
  });
});

test("app.js：连接成功写回以最新存储的访问令牌为准（storedAccessTokenFor）", () => {
  const appJs = readFileSync(new URL("../public/app.js", import.meta.url), "utf8");
  assert.match(appJs, /storedAccessTokenFor\(latest,/);
  // 不允许再直接用心里的旧值组装 input.accessToken
  assert.ok(
    !/input\.accessToken = profile\.accessToken/.test(appJs),
    "写回仍直接使用内存里的 profile.accessToken，会复活其他标签页清除的令牌",
  );
});

// ---- apiErrorOf：HTTP 错误 → 前端错误对象（429 归类，含 WAF 的非 JSON 429）----

test("apiErrorOf：非 JSON 的 429（WAF/网关拦截）也归类为 rate_limited，让退避生效", () => {
  assert.deepEqual(apiErrorOf({ status: 429, body: null, retryAfterSec: NaN }), {
    status: 429,
    code: "rate_limited",
    retryAfterMs: null,
  });
  assert.equal(apiErrorOf({ status: 429, body: null, retryAfterSec: 2 }).retryAfterMs, 2000);
  // HTTP-date 经 Number() 得 NaN → 不产生退避秒数
  assert.equal(apiErrorOf({ status: 429, body: null, retryAfterSec: Number("Wed, 21 Oct 2015 07:28:00 GMT") }).retryAfterMs, null);
});

test("apiErrorOf：响应体 retryAfterMs 优先于 Retry-After 头（groups/ratios 的 200+ok:false）", () => {
  assert.equal(apiErrorOf({ status: 429, body: { error: "rate_limited", retryAfterMs: 4000 }, retryAfterSec: 9 }).retryAfterMs, 4000);
  assert.equal(apiErrorOf({ status: 200, body: { ok: false, reason: "rate_limited", retryAfterMs: 2000 } }).retryAfterMs, 2000);
  assert.equal(apiErrorOf({ status: 429, body: { error: "rate_limited", retryAfterMs: NaN }, retryAfterSec: 9 }).retryAfterMs, 9000);
  assert.equal(apiErrorOf({ status: 429, body: { error: "rate_limited", retryAfterMs: -5 } }).retryAfterMs, null);
});

test("apiErrorOf：JSON 错误码优先；非 429 的非 JSON 错误不编造 code", () => {
  assert.equal(apiErrorOf({ status: 429, body: { error: "rate_limited" } }).code, "rate_limited");
  assert.equal(apiErrorOf({ status: 409, body: { error: "ambiguous_token_name" } }).code, "ambiguous_token_name");
  assert.equal(apiErrorOf({ status: 502, body: null }).code, undefined);
  assert.equal(apiErrorOf({ status: 502, body: "text" }).code, undefined);
  assert.deepEqual(apiErrorOf({}), { status: undefined, retryAfterMs: null }, "空输入不至于抛错");
});

test("app.js：api() 的错误对象统一走 apiErrorOf（429 归类只维护一处）", () => {
  const appJs = readFileSync(new URL("../public/app.js", import.meta.url), "utf8");
  assert.match(appJs, /apiErrorOf\(/);
});

// test/ratios.test.js — 模型倍率：换算/过滤/排序去重纯函数，以及 GET /api/ratios 路由（full/limited）。
import test from "node:test";
import assert from "node:assert/strict";
import { handleApi } from "../src/routes.js";
import { __clearIdentityCaches } from "../src/lib/identity.js";
import { __clearTokenNameCache } from "../src/lib/tokenname.js";
import { buildRatioModels, pickTokenGroup, round4 } from "../src/lib/ratios.js";

const SITE = "https://acct.example.com";
const SK = "sk-demo-key";
const OWNER = "OWNER-ADMIN-TOKEN";

const J = (obj, status = 200, headers = {}) => new Response(JSON.stringify(obj), { status, headers });

function stub(handlers) {
  const calls = [];
  const impl = async (url, init) => {
    const u = new URL(url);
    calls.push({ path: u.pathname, q: Object.fromEntries(u.searchParams), auth: init.headers?.Authorization, user: init.headers?.["New-Api-User"] });
    const h = handlers[u.pathname];
    if (!h) return new Response("nope", { status: 404 });
    return h(u.searchParams, calls.length, init);
  };
  impl.calls = calls;
  return impl;
}

const ROW = {
  created_at: 1764518400, type: 2, model_name: "deepseek-chat", group: "vip", quota: 1200,
  user_id: 7, token_id: 42, token_name: "my-key",
};

const PRICING = {
  success: true,
  group_ratio: { default: 1, vip: 0.052 },
  data: [
    { model_name: "deepseek-v4-pro", model_ratio: 4.5, completion_ratio: 3, model_price: 0, enable_groups: ["default", "vip"] },
    { model_name: "gpt-4o", model_ratio: 2.5, completion_ratio: 4, model_price: 0, enable_groups: ["default"] },
    { model_name: "image-per-call", model_ratio: 0, completion_ratio: 1, model_price: 0.02, enable_groups: ["vip"] },
    { model_name: "deepseek-v4-pro", model_ratio: 9.9, completion_ratio: 9, model_price: 0, enable_groups: ["vip"] },
    { model_name: "a-model", model_ratio: 1, completion_ratio: 2, model_price: 0, enable_groups: ["vip"] },
    { model_name: "video-per-call", model_price: 0.5, enable_groups: ["vip"] },
    { model_name: "broken", model_ratio: "nope", enable_groups: ["vip"] },
    { model_name: "no-groups", model_ratio: 1, enable_groups: [] },
  ],
};

const ACCESS_TOKEN = "USER-ACCESS-TOKEN";

function handlers(extra = {}) {
  return {
    "/api/log/token": () => J({ success: true, data: [{ ...ROW }] }),
    "/api/token/42": () => J({ success: true, data: { id: 42, user_id: 7, name: "my-key", group: "vip" } }),
    "/api/token/search": (q) => J({ success: true, data: { items: [{ id: 42, name: q.get("keyword"), group: "vip" }], total: 1 } }),
    "/api/user/self": () => J({ success: true, data: { id: 7, username: "owner" } }),
    "/api/user/self/groups": () => J({ success: true, data: { vip: { desc: "特惠", ratio: 0.052 }, default: { desc: "默认", ratio: 1 } } }),
    "/api/pricing": () => J(PRICING),
    "/api/log/self": () => J({ success: true, data: { items: [], page: 1, page_size: 100, total: 0 } }),
    "/api/log/self/export": () => new Response("no", { status: 404 }),
    ...extra,
  };
}

const req = (path, { method = "GET", site = SITE, sk = SK, accessToken = null } = {}) =>
  new Request(`https://worker.test${path}`, {
    method,
    headers: {
      ...(site !== null ? { "X-Strait-Site": site } : {}),
      ...(sk !== null ? { "X-Strait-Key": sk } : {}),
      ...(accessToken !== null ? { "X-Strait-Access-Token": accessToken } : {}),
    },
  });

const fullEnv = (fetch) => ({ __fetch: fetch, SITE_TOKENS: JSON.stringify({ [SITE]: [{ token: OWNER, userId: 7 }] }) });
const limitedEnv = (fetch) => ({ __fetch: fetch });
const body = async (res) => await res.json();

test.beforeEach(() => {
  __clearIdentityCaches();
  __clearTokenNameCache();
});

// ---- 纯函数 ----

test("round4 四舍五入到 4 位小数（消除浮点尾巴）", () => {
  assert.equal(round4(0.23400000000000004), 0.234);
  assert.equal(round4(0.020000000000000004), 0.02);
  assert.equal(round4(4.5 * 0.052), 0.234);
  assert.equal(round4(1.23456), 1.2346);
});

test("buildRatioModels：按分组过滤、按名称排序去重、计算输入/输出倍率", () => {
  const models = buildRatioModels(PRICING, "vip", 0.052);
  assert.deepEqual(models.map((m) => m.name), ["a-model", "deepseek-v4-pro", "image-per-call", "video-per-call"]);
  const pro = models.find((m) => m.name === "deepseek-v4-pro");
  // 重复项保留第一次出现的值，不被后一条覆盖
  assert.deepEqual(pro, { name: "deepseek-v4-pro", modelRatio: 4.5, completionRatio: 3, input: 0.234, output: 0.702, perUse: false });
  assert.deepEqual(models.find((m) => m.name === "a-model"), { name: "a-model", modelRatio: 1, completionRatio: 2, input: 0.052, output: 0.104, perUse: false });
  // 按次计费：保留并标记，model_ratio 缺失时倍率为 null
  assert.deepEqual(models.find((m) => m.name === "video-per-call"), { name: "video-per-call", modelRatio: null, completionRatio: null, input: null, output: null, perUse: true });
  assert.equal(models.find((m) => m.name === "image-per-call").perUse, true);
  // 分组不在 enable_groups 里、没有 enable_groups、model_ratio 坏值且非按次：都不出现
  assert.ok(!models.some((m) => m.name === "gpt-4o"));
  assert.ok(!models.some((m) => m.name === "no-groups"));
  assert.ok(!models.some((m) => m.name === "broken"));
});

test("buildRatioModels：group 为 null 或 pricing 坏形状 → null", () => {
  assert.equal(buildRatioModels(PRICING, null, null), null);
  assert.equal(buildRatioModels(PRICING, null, 0.052), null);
  assert.equal(buildRatioModels(null, "vip", 0.052), null);
  assert.equal(buildRatioModels({ success: true, data: "nope" }, "vip", 0.052), null);
});

test("buildRatioModels：completion_ratio 缺失或坏值 → 跳过，不按 1 倍静默", () => {
  const missing = { data: [{ model_name: "m", model_ratio: 2, enable_groups: ["vip"] }] };
  assert.deepEqual(buildRatioModels(missing, "vip", 0.5), []);
  const bad = { data: [
    { model_name: "bad", model_ratio: 2, completion_ratio: "nope", enable_groups: ["vip"] },
    { model_name: "ok", model_ratio: 2, completion_ratio: 1, enable_groups: ["vip"] },
  ] };
  assert.deepEqual(buildRatioModels(bad, "vip", 0.5).map((m) => m.name), ["ok"]);
  // 按次计费模型不受 completion_ratio 影响
  const perUse = { data: [{ model_name: "img", model_price: 0.02, enable_groups: ["vip"] }] };
  assert.equal(buildRatioModels(perUse, "vip", 0.5)[0].perUse, true);
});

test("buildRatioModels：输出倍率从未舍入的乘积一次算到位", () => {
  // 先舍入输入倍率（1.00004 → 1）再乘会得到 1；正确做法是 (m × g × c) 一次舍入。
  const pricing = { data: [{ model_name: "m", model_ratio: 1.00004, completion_ratio: 1.00004, enable_groups: ["vip"] }] };
  const [m] = buildRatioModels(pricing, "vip", 1);
  assert.equal(m.input, 1);
  assert.equal(m.output, 1.0001);
});

test("pickTokenGroup：按 id 精确匹配（兼容字符串 id），取不到返回 null", () => {
  const items = [{ id: 41, group: "default" }, { id: 42, group: "vip" }];
  assert.equal(pickTokenGroup(items, 42), "vip");
  assert.equal(pickTokenGroup([{ id: "42", group: "vip" }], 42), "vip");
  assert.equal(pickTokenGroup(items, 999), null);
  assert.equal(pickTokenGroup(items, null), null);
  assert.equal(pickTokenGroup(null, 42), null);
  assert.equal(pickTokenGroup([{ id: 42, group: "" }], 42), null);
});

// ---- GET /api/ratios ----

test("ratios(full)：管理令牌取 pricing + 令牌分组，返回分组与模型倍率", async () => {
  const f = stub(handlers());
  const res = await handleApi(req("/api/ratios"), fullEnv(f));
  assert.equal(res.status, 200);
  const b = await body(res);
  assert.equal(b.ok, true);
  assert.equal(b.mode, "full");
  assert.equal("modeVerified" in b, false, "ratios 响应不再返回语义含歧义的 modeVerified");
  assert.equal(b.sourceSite, SITE);
  assert.equal(typeof b.fetchedAt, "number");
  assert.deepEqual(b.notes, []);
  assert.deepEqual(b.group, { name: "vip", ratio: 0.052 });
  assert.deepEqual(b.models.map((m) => m.name), ["a-model", "deepseek-v4-pro", "image-per-call", "video-per-call"]);
  // pricing 与令牌详情都走管理令牌，sk 与令牌都不进响应
  assert.equal(f.calls.find((c) => c.path === "/api/pricing").auth, `Bearer ${OWNER}`);
  assert.equal(f.calls.find((c) => c.path === "/api/token/42").auth, `Bearer ${OWNER}`);
  assert.ok(!JSON.stringify(b).includes(OWNER));
  assert.ok(!JSON.stringify(b).includes(SK));
});

test("ratios(full)：用 GET /api/token/{id} 按 id 一次取到分组，不翻令牌列表", async () => {
  const f = stub(handlers());
  const b = await body(await handleApi(req("/api/ratios"), fullEnv(f)));
  assert.deepEqual(b.group, { name: "vip", ratio: 0.052 });
  assert.equal(f.calls.filter((c) => c.path === "/api/token/42").length, 1);
  assert.equal(f.calls.find((c) => c.path === "/api/token/42").auth, `Bearer ${OWNER}`);
  // 不再走 /api/token/ 列表分页（0 基分页会把第 1 页读两次并漏掉后页）
  assert.equal(f.calls.filter((c) => c.path === "/api/token/").length, 0);
});

test("ratios(full)：按 id 读取失败时退回 /api/token/search", async () => {
  const f = stub(handlers({ "/api/token/42": () => new Response("{}", { status: 404 }) }));
  const b = await body(await handleApi(req("/api/ratios"), fullEnv(f)));
  assert.equal(f.calls.filter((c) => c.path === "/api/token/search").length, 1);
  assert.deepEqual(b.group, { name: "vip", ratio: 0.052 });
});

test("ratios(full)：分组取不到 → group/models 均为 null，且不请求 pricing", async () => {
  const f = stub(
    handlers({
      "/api/token/42": () => J({ success: true, data: { id: 999, group: "vip" } }),
      "/api/token/search": () => J({ success: true, data: { items: [], total: 0 } }),
    }),
  );
  const res = await handleApi(req("/api/ratios"), fullEnv(f));
  assert.equal(res.status, 200);
  const b = await body(res);
  assert.equal(b.group, null);
  assert.equal(b.models, null);
  assert.deepEqual(b.notes, []);
  assert.equal(f.calls.filter((c) => c.path === "/api/pricing").length, 0);
});

test("ratios(full)：pricing 401 → 200 + pricing_unavailable，分组仍返回、models 为 null", async () => {
  const f = stub(handlers({ "/api/pricing": () => new Response("{}", { status: 401 }) }));
  const res = await handleApi(req("/api/ratios"), fullEnv(f));
  assert.equal(res.status, 200);
  const b = await body(res);
  assert.equal(b.ok, true);
  assert.deepEqual(b.group, { name: "vip", ratio: null });
  assert.equal(b.models, null);
  assert.deepEqual(b.notes, ["pricing_unavailable"]);
});

test("ratios(full)：pricing 坏形状 → 200 + pricing_unavailable", async () => {
  const f = stub(handlers({ "/api/pricing": () => J({ success: true, data: "nope" }) }));
  const b = await body(await handleApi(req("/api/ratios"), fullEnv(f)));
  assert.equal(b.models, null);
  assert.deepEqual(b.notes, ["pricing_unavailable"]);
});

test("ratios(full)：令牌分组为 auto → 按分组名识别，ratio null 且标记 auto，不计算模型倍率", async () => {
  // new-api 的 group_ratio 是 map[string]float64，真实响应不会出现 "auto" 键；
  // auto 只是令牌的保留分组名，只能按令牌分组名判断。
  assert.equal(Object.prototype.hasOwnProperty.call(PRICING.group_ratio, "auto"), false);
  const f = stub(
    handlers({
      "/api/token/42": () => J({ success: true, data: { id: 42, user_id: 7, name: "my-key", group: "auto" } }),
    }),
  );
  const b = await body(await handleApi(req("/api/ratios"), fullEnv(f)));
  assert.deepEqual(b.group, { name: "auto", ratio: null, auto: true });
  assert.equal(b.models, null);
  assert.deepEqual(b.notes, []);
});

test("ratios(full)：管理令牌 401 → pricing_unavailable，不请求 pricing", async () => {
  const f = stub(
    handlers({
      "/api/token/42": () => new Response("{}", { status: 401 }),
      "/api/token/search": () => new Response("{}", { status: 401 }),
    }),
  );
  const res = await handleApi(req("/api/ratios"), fullEnv(f));
  assert.equal(res.status, 200);
  const b = await body(res);
  assert.equal(b.group, null);
  assert.equal(b.models, null);
  assert.deepEqual(b.notes, ["pricing_unavailable"]);
  assert.equal("modeVerified" in b, false, "ratios 响应不再返回语义含歧义的 modeVerified");
  assert.equal(f.calls.filter((c) => c.path === "/api/pricing").length, 0);
});

// ---- 管理令牌失效时回退到调用者的访问令牌 ----

const MANAGE_AUTH = `Bearer ${OWNER}`;
const AT_AUTH = `Bearer ${ACCESS_TOKEN}`;
const authIsManage = (init) => init.headers?.Authorization === MANAGE_AUTH;

test("ratios(full)：管理令牌 401 + 有效访问令牌 → 回退取分组与 pricing", async () => {
  const f = stub(
    handlers({
      "/api/token/42": (q, n, init) => (authIsManage(init)
        ? new Response("{}", { status: 401 })
        : J({ success: true, data: { id: 42, user_id: 7, name: "my-key", group: "vip" } })),
      "/api/token/search": (q, n, init) => (authIsManage(init)
        ? new Response("{}", { status: 401 })
        : new Response("nope", { status: 404 })),
      "/api/pricing": (q, n, init) => (authIsManage(init)
        ? new Response("{}", { status: 401 })
        : J(PRICING)),
    }),
  );
  const res = await handleApi(req("/api/ratios", { accessToken: ACCESS_TOKEN }), fullEnv(f));
  assert.equal(res.status, 200);
  const b = await body(res);
  assert.equal(b.mode, "full");
  assert.equal("modeVerified" in b, false, "ratios 响应不再返回语义含歧义的 modeVerified");
  assert.deepEqual(b.notes, []);
  assert.deepEqual(b.group, { name: "vip", ratio: 0.052 });
  assert.deepEqual(b.models.map((m) => m.name), ["a-model", "deepseek-v4-pro", "image-per-call", "video-per-call"]);
  // 回退路径确实跑了：/api/user/self 校验归属、令牌详情与 pricing 各一次
  assert.equal(f.calls.filter((c) => c.path === "/api/user/self" && c.auth === AT_AUTH).length, 1);
  assert.equal(f.calls.filter((c) => c.path === "/api/token/42" && c.auth === AT_AUTH).length, 1);
  assert.equal(f.calls.filter((c) => c.path === "/api/pricing" && c.auth === AT_AUTH).length, 1);
  // 每个上游端点每种令牌最多请求一次
  for (const path of ["/api/token/42", "/api/token/search", "/api/pricing", "/api/user/self"]) {
    for (const auth of [MANAGE_AUTH, AT_AUTH]) {
      assert.ok(f.calls.filter((c) => c.path === path && c.auth === auth).length <= 1, `${path} / ${auth}`);
    }
  }
  assert.ok(!JSON.stringify(b).includes(ACCESS_TOKEN));
  assert.ok(!JSON.stringify(b).includes(OWNER));
});

test("ratios(full)：管理令牌能读分组但 pricing 401 → 用访问令牌补 pricing", async () => {
  const f = stub(
    handlers({
      "/api/pricing": (q, n, init) => (authIsManage(init) ? new Response("{}", { status: 401 }) : J(PRICING)),
    }),
  );
  const b = await body(await handleApi(req("/api/ratios", { accessToken: ACCESS_TOKEN }), fullEnv(f)));
  assert.equal(b.mode, "full");
  assert.equal("modeVerified" in b, false, "ratios 响应不再返回语义含歧义的 modeVerified");
  assert.deepEqual(b.notes, []);
  assert.deepEqual(b.group, { name: "vip", ratio: 0.052 });
  assert.deepEqual(b.models.map((m) => m.name), ["a-model", "deepseek-v4-pro", "image-per-call", "video-per-call"]);
  assert.equal(f.calls.filter((c) => c.path === "/api/pricing" && c.auth === MANAGE_AUTH).length, 1);
  assert.equal(f.calls.filter((c) => c.path === "/api/pricing" && c.auth === AT_AUTH).length, 1);
  assert.equal(f.calls.filter((c) => c.path === "/api/token/42" && c.auth === AT_AUTH).length, 1);
});

test("ratios(full)：管理令牌与访问令牌都失效 → 保留原 notes，不追加访问令牌错误", async () => {
  const f = stub(
    handlers({
      "/api/token/42": () => new Response("{}", { status: 401 }),
      "/api/token/search": () => new Response("{}", { status: 401 }),
      "/api/user/self": () => new Response("{}", { status: 401 }),
    }),
  );
  const res = await handleApi(req("/api/ratios", { accessToken: ACCESS_TOKEN }), fullEnv(f));
  assert.equal(res.status, 200);
  const b = await body(res);
  assert.equal(b.group, null);
  assert.equal(b.models, null);
  assert.deepEqual(b.notes, ["pricing_unavailable"], "不把访问令牌的失败原因写进响应");
  assert.equal("modeVerified" in b, false, "ratios 响应不再返回语义含歧义的 modeVerified");
  assert.equal(f.calls.filter((c) => c.path === "/api/user/self").length, 1);
  assert.equal(f.calls.filter((c) => c.path === "/api/token/42" && c.auth === AT_AUTH).length, 0);
  assert.equal(f.calls.filter((c) => c.path === "/api/pricing").length, 0);
});

test("ratios(limited)：不请求 pricing，分组取最近日志行，models 为 null", async () => {
  const f = stub(handlers());
  const res = await handleApi(req("/api/ratios"), limitedEnv(f));
  assert.equal(res.status, 200);
  const b = await body(res);
  assert.equal(b.ok, true);
  assert.equal(b.mode, "limited");
  assert.equal("modeVerified" in b, false, "ratios 响应不再返回语义含歧义的 modeVerified");
  assert.deepEqual(b.group, { name: "vip", ratio: null });
  assert.equal(b.models, null);
  assert.deepEqual(b.notes, ["pricing_requires_auth"]);
  assert.equal(f.calls.filter((c) => c.path === "/api/pricing").length, 0);
  assert.equal(f.calls.filter((c) => c.path === "/api/token/").length, 0);
});

test("ratios(limited)：日志行没有分组 → group 为 null", async () => {
  const f = stub(handlers({ "/api/log/token": () => J({ success: true, data: [{ ...ROW, group: "" }] }) }));
  const b = await body(await handleApi(req("/api/ratios"), limitedEnv(f)));
  assert.equal(b.group, null);
  assert.deepEqual(b.notes, ["pricing_requires_auth"]);
});

// ---- limited + 访问令牌：站点不在 SITE_TOKENS 也能看倍率 ----

test("ratios(limited+访问令牌)：用它取精确分组与 pricing，返回模型倍率", async () => {
  const f = stub(handlers());
  const res = await handleApi(req("/api/ratios", { accessToken: ACCESS_TOKEN }), limitedEnv(f));
  assert.equal(res.status, 200);
  const b = await body(res);
  assert.equal(b.mode, "limited");
  assert.deepEqual(b.group, { name: "vip", ratio: 0.052 });
  assert.deepEqual(b.models.map((m) => m.name), ["a-model", "deepseek-v4-pro", "image-per-call", "video-per-call"]);
  assert.deepEqual(b.notes, []);
  // 访问令牌走 user/self、令牌详情与 pricing；sk 只用于解析身份
  assert.equal(f.calls.find((c) => c.path === "/api/user/self").auth, `Bearer ${ACCESS_TOKEN}`);
  assert.equal(f.calls.find((c) => c.path === "/api/token/42").auth, `Bearer ${ACCESS_TOKEN}`);
  assert.equal(f.calls.find((c) => c.path === "/api/pricing").auth, `Bearer ${ACCESS_TOKEN}`);
  assert.equal(f.calls.find((c) => c.path === "/api/log/token").auth, `Bearer ${SK}`);
  assert.ok(!JSON.stringify(b).includes(ACCESS_TOKEN));
  assert.ok(!JSON.stringify(b).includes(SK));
});

test("ratios(limited+访问令牌)：访问令牌无效 → 按原逻辑降级并带 note", async () => {
  const f = stub(handlers({ "/api/user/self": () => new Response("{}", { status: 401 }) }));
  const res = await handleApi(req("/api/ratios", { accessToken: ACCESS_TOKEN }), limitedEnv(f));
  assert.equal(res.status, 200);
  const b = await body(res);
  assert.equal(b.models, null);
  assert.deepEqual(b.group, { name: "vip", ratio: null });
  assert.deepEqual(b.notes, ["pricing_requires_auth", "access_token_invalid"]);
  assert.equal(f.calls.filter((c) => c.path === "/api/pricing").length, 0);
});

test("ratios(limited+访问令牌)：访问令牌属于别的账号 → 降级并带 mismatch note", async () => {
  const f = stub(handlers({ "/api/user/self": () => J({ success: true, data: { id: 8 } }) }));
  const b = await body(await handleApi(req("/api/ratios", { accessToken: ACCESS_TOKEN }), limitedEnv(f)));
  assert.equal(b.models, null);
  assert.deepEqual(b.notes, ["pricing_requires_auth", "access_token_mismatch"]);
  assert.equal(f.calls.filter((c) => c.path === "/api/token/42").length, 0);
});

// ---- 管理令牌失效透传（前端横幅判断依据） ----

test("session：管理令牌失效透传 limitedReason=token_unavailable", async () => {
  const f = stub(
    handlers({
      "/api/log/self": () => new Response("{}", { status: 401 }),
      "/api/log/self/export": () => new Response("{}", { status: 401 }),
    }),
  );
  const res = await handleApi(req("/api/session", { method: "POST" }), fullEnv(f));
  const b = await body(res);
  assert.equal(res.status, 200);
  assert.equal(b.mode, "limited");
  assert.equal(b.limitedReason, "token_unavailable");
});

// ---- 按次计费：quota_type=1 与 model_price>0 同等对待 ----

test("buildRatioModels：quota_type=1 的按次模型缺 model_price/completion_ratio 也进表", () => {
  const pricing = {
    data: [
      // new-api pricing 的 quota_type:1 = 按次计费；这类模型可能没有 model_price 与 completion_ratio
      { model_name: "count-model", quota_type: 1, model_price: 0, completion_ratio: null, enable_groups: ["vip"] },
      { model_name: "count-model-no-price", quota_type: 1, enable_groups: ["vip"] },
      // 非按次且缺 completion_ratio：仍按坏形状跳过（不按 1 静默）
      { model_name: "broken-not-peruse", model_ratio: 2, enable_groups: ["vip"] },
    ],
  };
  const models = buildRatioModels(pricing, "vip", 0.5);
  assert.deepEqual(models.map((m) => m.name), ["count-model", "count-model-no-price"]);
  for (const m of models) {
    assert.equal(m.perUse, true);
    assert.equal(m.input, null);
    assert.equal(m.output, null);
  }
});

// ---- New-Api-User：只随访问令牌调用附带 ----

test("New-Api-User：limited 访问令牌路径带 user id", async () => {
  const f = stub(handlers());
  const res = await handleApi(req("/api/ratios", { accessToken: ACCESS_TOKEN }), limitedEnv(f));
  assert.equal(res.status, 200);
  const atCalls = f.calls.filter((c) => c.auth === `Bearer ${ACCESS_TOKEN}`);
  assert.ok(atCalls.length >= 3, `访问令牌调用只有 ${atCalls.length} 次`);
  for (const c of atCalls) assert.equal(c.user, "7", `${c.path} 缺少 New-Api-User`);
});

test("New-Api-User：full 管理令牌路径不带该头", async () => {
  const f = stub(handlers());
  const b = await body(await handleApi(req("/api/ratios"), fullEnv(f)));
  assert.equal(b.mode, "full");
  const ownerCalls = f.calls.filter((c) => c.auth === `Bearer ${OWNER}`);
  assert.ok(ownerCalls.length >= 2);
  for (const c of ownerCalls) assert.equal(c.user, undefined, `${c.path} 不该带 New-Api-User`);
});

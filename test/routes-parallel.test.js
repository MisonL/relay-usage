// test/routes-parallel.test.js — 服务端并行化：能力探测与名字扫描同时发起，
// 且失败语义不变（任一 401 仍降级 limited；迟到的能力结果不覆盖降级后的 caps）。
// 注：ratios 的令牌详情 ∥ pricing 没有并行化——管理令牌失效时并行会多打一次 pricing，
// 与既有成本纪律（ratios.test.js 明确断言「不请求 pricing」）冲突，按需加载端点不值得。
import test from "node:test";
import assert from "node:assert/strict";
import { handleApi } from "../src/routes.js";
import { __clearIdentityCaches } from "../src/lib/identity.js";
import { __clearTokenNameCache } from "../src/lib/tokenname.js";
import { __clearShortCaches } from "../src/lib/shortcache.js";
import { fakeCache } from "./helpers/fake-cache.js";

const SITE = "https://acct.example.com";
const SK = "sk-demo-key";
const OWNER = "OWNER-ADMIN-TOKEN";

const J = (obj, status = 200, headers = {}) => new Response(JSON.stringify(obj), { status, headers });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// 带并发观测的站点桩：calls 在延迟前记录；overlap(a, b) 断言两个具体调用同时在路上。
function stub(handlers, { delay = 0 } = {}) {
  const calls = [];
  const active = [];
  const overlaps = [];
  const labelOf = (u) => {
    if (u.pathname === "/api/log/self") {
      if (u.searchParams.has("type")) return "self:type";
      if (u.searchParams.has("group")) return "self:group";
      if (u.searchParams.has("p")) return "self:page";
      return "self:sample";
    }
    if (u.pathname === "/api/log/self/export") return "self:export";
    if (u.pathname === "/api/token/search") return "search";
    return u.pathname;
  };
  const impl = async (url, init) => {
    const u = new URL(url);
    const label = labelOf(u);
    calls.push({ path: u.pathname, q: Object.fromEntries(u.searchParams), auth: init.headers?.Authorization });
    overlaps.push([label, ...active]);
    active.push(label);
    try {
      if (delay > 0) await sleep(delay);
      const h = handlers[u.pathname];
      if (!h) return new Response("nope", { status: 404 });
      return await h(u.searchParams, calls.length);
    } finally {
      active.splice(active.lastIndexOf(label), 1);
    }
  };
  impl.calls = calls;
  impl.overlap = (a, b) => overlaps.some(([mine, ...rest]) => (mine === a && rest.includes(b)) || (mine === b && rest.includes(a)));
  return impl;
}

const LOG_ROW = {
  created_at: 1764518400, type: 2, model_name: "deepseek-chat", group: "g1", quota: 1200,
  prompt_tokens: 100, completion_tokens: 50, use_time: 3, is_stream: true, request_id: "req-1",
  user_id: 7, username: "owner", ip: "10.0.0.9", token_id: 42, token_name: "my-key",
  other: JSON.stringify({ frt: 800, status_code: 200 }),
};

function defaultHandlers(extra = {}) {
  return {
    "/api/log/token": () => J({ success: true, data: [{ ...LOG_ROW }] }),
    "/api/log/self": (q) => {
      if (q.has("type") || q.has("group")) return J({ success: true, data: { items: [], page: 1, page_size: 1, total: 0 } });
      return J({ success: true, data: { items: [{ ...LOG_ROW }], page: Number(q.get("p") || 1), page_size: 100, total: 120 } });
    },
    "/api/log/self/export": () => new Response("no", { status: 404 }),
    "/api/log/self/stat": () => J({ success: true, data: { quota: 500000 } }),
    "/api/token/search": (q) => J({ success: true, data: { items: [{ name: q.get("keyword") }], total: 1 } }),
    "/api/usage/token/": () =>
      J({ success: true, data: { name: "my-key", total_granted: 5000000, total_used: 1000000, total_available: 4000000, unlimited_quota: false, expires_at: 0 } }),
    ...extra,
  };
}

const req = (path, { method = "GET", site = SITE, sk = SK } = {}) =>
  new Request(`https://worker.test${path}`, {
    method,
    headers: {
      ...(site !== null ? { "X-Strait-Site": site } : {}),
      ...(sk !== null ? { "X-Strait-Key": sk } : {}),
    },
  });

const fullEnv = (fetch) => ({ __fetch: fetch, SITE_TOKENS: JSON.stringify({ [SITE]: [{ token: OWNER, userId: 7 }] }) });
const body = async (res) => await res.json();

test.beforeEach(() => {
  __clearIdentityCaches();
  __clearTokenNameCache();
  __clearShortCaches();
});

// ---- session：能力探测 ∥ 名字扫描 ----

test("session(full) 冷路径：能力探测与名字扫描并行，响应字段不变", async () => {
  const f = stub(defaultHandlers(), { delay: 10 });
  const res = await handleApi(req("/api/session", { method: "POST" }), fullEnv(f));
  assert.equal(res.status, 200);
  const b = await body(res);
  assert.equal(b.mode, "full");
  assert.equal(b.modeVerified, true);
  assert.equal(b.nameStatus, "ok");
  assert.equal(b.capabilities.pageSizeMax, 100);
  assert.deepEqual(b.capabilities.filters, { scope: "detail", type: true, group: true });
  // identity 1 + export 1 + 样本 1 + type 1 + group 1 + 名字扫描 1
  assert.equal(f.calls.length, 6);
  assert.ok(f.overlap("search", "self:export"), "名字扫描与能力探测应同时在路上");
  assert.ok(f.overlap("self:export", "self:sample"), "export 探测与样本页应同时在路上");
  assert.ok(f.overlap("self:type", "self:group"), "type 与 group 探测应同时在路上");
});

test("session 跨 isolate 热缓存：清掉 L1 后 identity/能力/名字全从 Cache API 命中，零上游", async () => {
  const fake = fakeCache();
  await handleApi(req("/api/session", { method: "POST" }), { ...fullEnv(stub(defaultHandlers())), __cache: fake });
  __clearShortCaches(); // 模拟换了 isolate：L1 没了，Cache API 还在
  const dead = stub({});
  const b = await body(await handleApi(req("/api/session", { method: "POST" }), { ...fullEnv(dead), __cache: fake }));
  assert.equal(b.mode, "full");
  assert.equal(b.modeVerified, true);
  assert.equal(b.nameStatus, "ok");
  assert.equal(b.capabilities.pageSizeMax, 100);
  assert.equal(dead.calls.length, 0, "热缓存路径不得再打上游");
});

test("session 并行后能力探测 401：仍降级 limited，零新增上游不重复探测", async () => {
  const f = stub(
    defaultHandlers({
      "/api/log/self": () => new Response("{}", { status: 401 }),
      "/api/log/self/export": () => new Response("{}", { status: 401 }),
    }),
  );
  const env = fullEnv(f);
  const res = await handleApi(req("/api/session", { method: "POST" }), env);
  assert.equal(res.status, 200);
  const b = await body(res);
  assert.equal(b.mode, "limited");
  assert.equal(b.limitedReason, "token_unavailable");
  assert.equal(b.modeVerified, true);
  assert.equal(b.nameStatus, null, "降级后的会话不再声明名字状态");
  assert.equal(b.capabilities.pageSizeMax, null);
  assert.equal(b.capabilities.tokenKind, null);
  const n = f.calls.length;
  const b2 = await body(await handleApi(req("/api/session", { method: "POST" }), env));
  assert.equal(b2.mode, "limited");
  assert.equal(f.calls.length, n, "identity / 能力负缓存 / 名字缓存都命中，零新增上游");
});

test("session 并行后名字扫描 401：降级先发生，迟到的能力结果不得覆盖 limited caps", async () => {
  // 能力探测故意放慢：确保名字扫描的 401 先让请求降级，能力结果后到，走守卫分支。
  const slowProbes = {
    "/api/log/self": async (q) => {
      await sleep(20);
      if (q.has("type") || q.has("group")) return J({ success: true, data: { items: [], page: 1, page_size: 1, total: 0 } });
      return J({ success: true, data: { items: [{ ...LOG_ROW }], page: 1, page_size: 100, total: 120 } });
    },
    "/api/log/self/export": async () => {
      await sleep(20);
      return new Response("no", { status: 404 });
    },
    "/api/token/search": () => new Response("{}", { status: 401 }),
  };
  const b = await body(await handleApi(req("/api/session", { method: "POST" }), fullEnv(stub(defaultHandlers(slowProbes)))));
  assert.equal(b.mode, "limited");
  assert.equal(b.limitedReason, "token_unavailable");
  assert.equal(b.nameStatus, null);
  assert.equal(b.capabilities.pageSizeMax, null, "迟到的 full 能力不能覆盖 limited caps");
});

test("logs(full)：能力探测与名字扫描并行后再取明细页", async () => {
  const f = stub(defaultHandlers(), { delay: 10 });
  const b = await body(await handleApi(req("/api/logs?p=1"), fullEnv(f)));
  assert.equal(b.mode, "full");
  assert.equal(b.rows.length, 1);
  assert.ok(f.overlap("search", "self:export"), "名字扫描与能力探测应同时在路上");
  // 页面请求必须在能力探测之后：page_size 用探测到的 100，且与探测不重叠
  assert.equal(f.calls.filter((c) => c.path === "/api/log/self" && c.q.p === "1").length, 1);
  assert.ok(!f.overlap("self:page", "self:sample"), "明细页要等样本页探测完再发");
});

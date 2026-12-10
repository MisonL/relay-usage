// test/routes.test.js — 两级模式路由层：凭据、SSRF、模式判定、数据端点同构、错误纪律。
import test from "node:test";
import assert from "node:assert/strict";
import { handleApi } from "../src/routes.js";
import { __clearIdentityCaches } from "../src/lib/identity.js";
import { __clearTokenNameCache } from "../src/lib/tokenname.js";
import { __clearShortCaches, __setShortCacheClockForTests } from "../src/lib/shortcache.js";

const SITE = "https://acct.example.com";
const SK = "sk-demo-key";
const OWNER = "OWNER-ADMIN-TOKEN";

const J = (obj, status = 200, headers = {}) => new Response(JSON.stringify(obj), { status, headers });

// 按上游 pathname 分派的站点桩。
function stub(handlers) {
  const calls = [];
  const impl = async (url, init) => {
    const u = new URL(url);
    calls.push({ path: u.pathname, q: Object.fromEntries(u.searchParams), auth: init.headers?.Authorization, redirect: init.redirect });
    const h = handlers[u.pathname];
    if (!h) return new Response("nope", { status: 404 });
    return h(u.searchParams, calls.length);
  };
  impl.calls = calls;
  return impl;
}

const LOG_ROW = {
  created_at: 1764518400, type: 2, model_name: "deepseek-chat", group: "g1", quota: 1200,
  prompt_tokens: 100, completion_tokens: 50, use_time: 3, is_stream: true, request_id: "req-1",
  user_id: 7, username: "owner", ip: "10.0.0.9", token_id: 42, token_name: "my-key",
  other: JSON.stringify({ frt: 800, status_code: 200 }),
};

// 默认站点：/api/log/token 有一行；/api/log/self 真分页 100/页 total 120；无 export；stat 有值。
function defaultHandlers(extra = {}) {
  return {
    "/api/log/token": () => J({ success: true, data: [{ ...LOG_ROW }] }),
    "/api/log/self": (q) => {
      if (q.has("type") || q.has("group")) return J({ success: true, data: { items: [], page: 1, page_size: 1, total: 0 } });
      return J({ success: true, data: { items: [{ ...LOG_ROW }], page: Number(q.get("p") || 1), page_size: 100, total: 120 } });
    },
    "/api/log/self/export": () => new Response("no", { status: 404 }),
    "/api/log/self/stat": () => J({ success: true, data: { quota: 500000, rpm: 0, tpm: 0 } }),
    "/api/token/search": (q) => J({ success: true, data: { items: [{ name: q.get("keyword") }], total: 1 } }),
    "/api/usage/token/": () =>
      J({ success: true, data: { name: "my-key", total_granted: 5000000, total_used: 1000000, total_available: 4000000, unlimited_quota: false, expires_at: 0, allow_ips: "secret" } }),
    ...extra,
  };
}

const req = (path, { method = "GET", site = SITE, sk = SK, headers = {} } = {}) =>
  new Request(`https://worker.test${path}`, {
    method,
    headers: { ...(site !== null ? { "X-Strait-Site": site } : {}), ...(sk !== null ? { "X-Strait-Key": sk } : {}), ...headers },
  });

const fullEnv = (fetch) => ({ __fetch: fetch, SITE_TOKENS: JSON.stringify({ [SITE]: [{ token: OWNER, userId: 7 }] }) });
const limitedEnv = (fetch) => ({ __fetch: fetch });

const body = async (res) => await res.json();

test.beforeEach(() => {
  __clearIdentityCaches();
  __clearTokenNameCache();
  __clearShortCaches(); // 额度短缓存也清掉，避免上一个用例的响应被下一个用例命中
});

// ---- 基础纪律 ----

test("GET /api/health 无需凭据", async () => {
  const res = await handleApi(req("/api/health", { site: null, sk: null }), limitedEnv(stub({})));
  assert.equal(res.status, 200);
  assert.deepEqual(await body(res), { ok: true });
});

test("缺站点或令牌 → 401 missing_credential，不打上游", async () => {
  const f = stub(defaultHandlers());
  let res = await handleApi(req("/api/logs", { sk: null }), limitedEnv(f));
  assert.equal(res.status, 401);
  assert.deepEqual(await body(res), { error: "missing_credential" });
  res = await handleApi(req("/api/logs", { site: null }), limitedEnv(f));
  assert.equal(res.status, 401);
  assert.equal(f.calls.length, 0);
});

test("SSRF 站点 → 400 invalid_site，不回显输入", async () => {
  for (const bad of ["https://127.0.0.1", "http://x.com", "https://169.254.169.254", "not a url", "https://x.com:8443"]) {
    const res = await handleApi(req("/api/logs", { site: bad }), limitedEnv(stub(defaultHandlers())));
    assert.equal(res.status, 400, bad);
    const b = await res.text();
    assert.equal(b, '{"error":"invalid_site"}');
  }
});

test("未知 API 路径 404；方法不符 405", async () => {
  let res = await handleApi(req("/api/whatever"), limitedEnv(stub(defaultHandlers())));
  assert.equal(res.status, 404);
  assert.deepEqual(await body(res), { error: "not_found" });
  res = await handleApi(req("/api/logs", { method: "POST" }), limitedEnv(stub(defaultHandlers())));
  assert.equal(res.status, 405);
  assert.deepEqual(await body(res), { error: "method_not_allowed" });
  res = await handleApi(req("/api/session", { method: "GET" }), limitedEnv(stub(defaultHandlers())));
  assert.equal(res.status, 405);
});

test("响应一律 no-store，不发 CORS 头，不发 Set-Cookie", async () => {
  const res = await handleApi(req("/api/health"), limitedEnv(stub({})));
  assert.equal(res.headers.get("cache-control"), "no-store");
  assert.equal(res.headers.get("access-control-allow-origin"), null);
  assert.equal(res.headers.get("set-cookie"), null);
});

// ---- POST /api/session ----

test("session：无 SITE_TOKENS → limited，不探测 /api/log/self", async () => {
  const f = stub(defaultHandlers());
  const res = await handleApi(req("/api/session", { method: "POST" }), limitedEnv(f));
  assert.equal(res.status, 200);
  const b = await body(res);
  assert.equal(b.ok, true);
  assert.equal(b.mode, "limited");
  assert.equal(b.tokenName, "my-key");
  assert.equal(b.tokenId, 42);
  assert.equal(b.limitedReason, "no_config");
  assert.equal(b.modeVerified, true, "limited 由配置直接确定，算验证过");
  assert.equal(b.capabilities.pageSizeMax, null);
  assert.equal(b.site, SITE);
  assert.ok(!f.calls.some((c) => c.path.startsWith("/api/log/self")));
  assert.ok(!JSON.stringify(b).includes(SK));
});

test("session：SITE_TOKENS 账号匹配 → full，带能力探测", async () => {
  const f = stub(defaultHandlers());
  const res = await handleApi(req("/api/session", { method: "POST" }), fullEnv(f));
  const b = await body(res);
  assert.equal(b.mode, "full");
  assert.equal(b.limitedReason, null);
  assert.equal(b.modeVerified, true, "能力探测成功即验证过管理令牌");
  assert.equal(b.nameStatus, "ok");
  assert.equal(b.capabilities.exportRoute, false);
  assert.equal(b.capabilities.pageSizeMax, 100);
  assert.deepEqual(b.capabilities.filters, { scope: "detail", type: true, group: true });
  assert.equal(b.capabilities.tokenKind, "legacy");
  // 探测走的是管理令牌的 Authorization
  const probe = f.calls.find((c) => c.path === "/api/log/self");
  assert.equal(probe.auth, `Bearer ${OWNER}`);
  const ident = f.calls.find((c) => c.path === "/api/log/token");
  assert.equal(ident.auth, `Bearer ${SK}`);
  assert.ok(!JSON.stringify(b).includes(OWNER));
});

test("session(full)：密钥名重名/查不到时 nameStatus 进响应，前端据此提示", async () => {
  for (const [items, expected] of [
    [[{ name: "my-key" }, { name: "my-key" }], "duplicate"],
    [[{ name: "old-name" }], "missing"],
  ]) {
    __clearIdentityCaches();
    __clearTokenNameCache();
    const f = stub(defaultHandlers({ "/api/token/search": () => J({ success: true, data: { items, total: items.length } }) }));
    const b = await body(await handleApi(req("/api/session", { method: "POST" }), fullEnv(f)));
    assert.equal(b.nameStatus, expected);
    assert.ok(!JSON.stringify(b).includes("OWNER"));
  }
});

test("session：同站不同 user_id → limited(account_mismatch)，不碰管理令牌", async () => {
  const f = stub(defaultHandlers());
  const res = await handleApi(
    req("/api/session", { method: "POST" }),
    { __fetch: f, SITE_TOKENS: JSON.stringify({ [SITE]: [{ token: OWNER, userId: 999 }] }) },
  );
  assert.equal(res.status, 200);
  const b = await body(res);
  assert.equal(b.mode, "limited");
  assert.equal(b.limitedReason, "account_mismatch");
  assert.ok(!f.calls.some((c) => c.path.startsWith("/api/log/self")));
});

test("session：SITE_TOKENS 非法 JSON → 全部 limited，服务不炸", async () => {
  const f = stub(defaultHandlers());
  const res = await handleApi(req("/api/session", { method: "POST" }), { __fetch: f, SITE_TOKENS: "{broken" });
  assert.equal(res.status, 200);
  assert.equal((await body(res)).mode, "limited");
});

test("session：管理令牌失效 → 降级 limited(token_unavailable)，负缓存不再重复探测", async () => {
  const f = stub(
    defaultHandlers({
      "/api/log/self": () => new Response("{}", { status: 401 }),
      "/api/log/self/export": () => new Response("{}", { status: 401 }),
    }),
  );
  const res = await handleApi(req("/api/session", { method: "POST" }), fullEnv(f));
  const b = await body(res);
  assert.equal(b.mode, "limited");
  assert.equal(b.limitedReason, "token_unavailable");
  // identity 1 + 能力探测 2（export 与样本页并行发，任一 401 即降级）+ 名字扫描 1 = 4 次
  const n1 = f.calls.length;
  assert.equal(n1, 4, `首个 401 session 应打 4 次上游，实际 ${n1}`);
  const res2 = await handleApi(req("/api/session", { method: "POST" }), fullEnv(f));
  assert.equal((await body(res2)).mode, "limited");
  assert.equal(f.calls.length, n1); // identity 与能力都命中缓存，零新增上游调用
});

test("session：名字扫描与能力探测同时 401 → 降级 limited，否定结果都进缓存", async () => {
  const f = stub(
    defaultHandlers({
      "/api/log/self": () => new Response("{}", { status: 401 }),
      "/api/log/self/export": () => new Response("{}", { status: 401 }),
      "/api/token/search": () => new Response("{}", { status: 401 }),
    }),
  );
  const env = fullEnv(f);
  const res = await handleApi(req("/api/session", { method: "POST" }), env);
  assert.equal(res.status, 200);
  const b = await body(res);
  assert.equal(b.mode, "limited");
  assert.equal(b.limitedReason, "token_unavailable");
  assert.equal(b.nameStatus, null);
  assert.equal(b.capabilities.pageSizeMax, null);
  // identity 1 + export 1 + 样本页 1 + 名字扫描 1
  assert.equal(f.calls.length, 4);
  const n = f.calls.length;
  const b2 = await body(await handleApi(req("/api/session", { method: "POST" }), env));
  assert.equal(b2.mode, "limited");
  assert.equal(f.calls.length, n, "两条 401 路径的负缓存都应生效，零新增上游");
});

test("session：管理令牌 401 负缓存 60 秒后过期，令牌恢复后重新探测回 full", async () => {
  let now = 1_000_000;
  __setShortCacheClockForTests(() => now);
  try {
    const state = { failing: true };
    const healthy = defaultHandlers();
    const f = stub({
      ...healthy,
      "/api/log/self": (q) => (state.failing ? new Response("{}", { status: 401 }) : healthy["/api/log/self"](q)),
      "/api/log/self/export": () => (state.failing ? new Response("{}", { status: 401 }) : new Response("no", { status: 404 })),
      "/api/token/search": (q) =>
        state.failing ? new Response("{}", { status: 401 }) : J({ success: true, data: { items: [{ name: q.get("keyword") }], total: 1 } }),
    });
    const env = fullEnv(f);
    const b1 = await body(await handleApi(req("/api/session", { method: "POST" }), env));
    assert.equal(b1.mode, "limited");
    assert.equal(b1.limitedReason, "token_unavailable");
    const calls1 = f.calls.length;
    // 59 秒内仍是负缓存窗口：不重复探测
    now += 59_000;
    const b2 = await body(await handleApi(req("/api/session", { method: "POST" }), env));
    assert.equal(b2.mode, "limited");
    assert.equal(f.calls.length, calls1, "60 秒负缓存内不得重复探测");
    // 61 秒后过期：管理令牌已恢复，重新探测应回到 full
    now += 2_000;
    state.failing = false;
    const b3 = await body(await handleApi(req("/api/session", { method: "POST" }), env));
    assert.equal(b3.mode, "full");
    assert.equal(b3.modeVerified, true);
    assert.equal(b3.nameStatus, "ok");
    assert.ok(f.calls.length > calls1, "负缓存过期后应重新探测上游");
  } finally {
    __setShortCacheClockForTests(null);
  }
});

test("session(full)：搜索结果超过 100 项时最多扫 2 页，冷路径上游 ≤8 且不报错", async () => {
  // 常见子串关键词：total 500、每页 100，名字都不是精确匹配
  const searchPage = () =>
    J({ success: true, data: { items: Array.from({ length: 100 }, (_, i) => ({ id: i, name: `x${i}` })), total: 500 } });
  const f = stub(defaultHandlers({ "/api/token/search": searchPage }));
  const res = await handleApi(req("/api/session", { method: "POST" }), fullEnv(f));
  assert.equal(res.status, 200);
  const b = await body(res);
  assert.equal(b.nameStatus, "unknown"); // 扫不完 → 保守 unknown（不写 complete=1）
  assert.ok(f.calls.length <= 8, `上游调用 ${f.calls.length} 次，超过冷路径预算`);
  assert.equal(f.calls.filter((c) => c.path === "/api/token/search").length, 2);
});

test("session(full)：名字扫描遇到一次 429 重试仍不超预算、不 5xx", async () => {
  let searchCount = 0;
  const search = () => {
    searchCount += 1;
    if (searchCount === 1) return new Response("{}", { status: 429, headers: { "retry-after": "0" } });
    return J({ success: true, data: { items: Array.from({ length: 100 }, (_, i) => ({ id: i, name: `x${i}` })), total: 500 } });
  };
  const f = stub(defaultHandlers({ "/api/token/search": search }));
  const res = await handleApi(req("/api/session", { method: "POST" }), fullEnv(f));
  assert.equal(res.status, 200);
  const b = await body(res);
  assert.equal(b.mode, "full");
  assert.equal(b.nameStatus, "unknown");
  assert.equal(searchCount, 3, "429 重试一次后继续扫第 2 页");
  assert.ok(f.calls.length <= 8, `上游调用 ${f.calls.length} 次，超过冷路径预算`);
});

test("session：sk 无任何日志 → 409 no_data_yet", async () => {
  const f = stub(defaultHandlers({ "/api/log/token": () => J({ success: true, data: [] }) }));
  const res = await handleApi(req("/api/session", { method: "POST" }), limitedEnv(f));
  assert.equal(res.status, 409);
  assert.deepEqual(await body(res), { error: "no_data_yet" });
});

test("session：sk 无效 → 401 unauthorized", async () => {
  const f = stub(defaultHandlers({ "/api/log/token": () => new Response("{}", { status: 401 }) }));
  const res = await handleApi(req("/api/session", { method: "POST" }), limitedEnv(f));
  assert.equal(res.status, 401);
  assert.deepEqual(await body(res), { error: "unauthorized" });
});

// ---- GET /api/quota ----

test("quota：两模式同构，字段裁剪，sk 走头", async () => {
  for (const env of [limitedEnv(stub(defaultHandlers())), fullEnv(stub(defaultHandlers()))]) {
    const res = await handleApi(req("/api/quota"), env);
    assert.equal(res.status, 200);
    const b = await body(res);
    assert.deepEqual(b, { ok: true, name: "my-key", granted: 5000000, used: 1000000, available: 4000000, unlimited: false, expiresAt: 0 });
    assert.ok(!JSON.stringify(b).includes("secret"));
    assert.ok(!JSON.stringify(b).includes(SK));
  }
});

// ---- GET /api/summary ----

test("summary(full)：stat 带 token_name 与本地日窗口", async () => {
  const f = stub(defaultHandlers());
  const res = await handleApi(req("/api/summary?day=2026-12-01&offset=480"), fullEnv(f));
  const b = await body(res);
  assert.equal(b.day, "2026-12-01");
  assert.equal(b.quota, 500000);
  assert.equal(b.usd, 1);
  assert.equal(b.mode, "full");
  assert.equal(b.partial, false);
  const stat = f.calls.find((c) => c.path === "/api/log/self/stat");
  const start = Math.floor(Date.parse("2026-12-01T00:00:00Z") / 1000) - 480 * 60;
  assert.equal(stat.q.token_name, "my-key");
  assert.equal(stat.q.start_timestamp, String(start));
  assert.equal(stat.q.end_timestamp, String(start + 86399));
  assert.equal(stat.auth, `Bearer ${OWNER}`);
});

test("summary(limited)：按 sk 行聚合并标注 partial", async () => {
  const row = (ts, q) => ({ ...LOG_ROW, created_at: ts, quota: q });
  const start = Math.floor(Date.parse("2026-12-01T00:00:00Z") / 1000) - 480 * 60;
  const f = stub(
    defaultHandlers({
      "/api/log/token": () =>
        J({ success: true, data: [row(start, 100), row(start - 1, 50), row(start + 86399, 7), row(start + 90000, 9)] }),
    }),
  );
  const res = await handleApi(req("/api/summary?day=2026-12-01&offset=480"), limitedEnv(f));
  const b = await body(res);
  assert.equal(b.quota, 107);
  assert.equal(b.usd, 107 / 500000);
  assert.equal(b.mode, "limited");
  assert.equal(b.partial, true);
  assert.equal(b.coverage.scope, "recent_1000");
  assert.equal(b.coverage.from, start - 1);
  assert.equal(b.coverage.to, start + 90000);
});

test("summary：day 格式非法 → 400 invalid_param", async () => {
  const res = await handleApi(req("/api/summary?day=2026-12-1"), fullEnv(stub(defaultHandlers())));
  assert.equal(res.status, 400);
  assert.deepEqual(await body(res), { error: "invalid_param" });
});

test("summary：日历上不存在的日期一律 400（含 2 月 30 日、13 月、非闰年 2 月 29 日）", async () => {
  for (const day of ["2026-02-30", "2026-13-01", "2025-02-29"]) {
    for (const path of [`/api/summary?day=${day}`, `/api/logs?day=${day}`]) {
      const res = await handleApi(req(path), limitedEnv(stub(defaultHandlers())));
      assert.equal(res.status, 400, `${path}`);
      assert.deepEqual(await body(res), { error: "invalid_param" }, `${path}`);
    }
  }
  // 闰年的 2 月 29 日是合法日期
  const ok = await handleApi(req("/api/summary?day=2024-02-29"), limitedEnv(stub(defaultHandlers())));
  assert.equal(ok.status, 200);
});

// ---- GET /api/logs ----

test("logs(full)：真分页、字段裁剪、复校与 coverage", async () => {
  const f = stub(defaultHandlers());
  const res = await handleApi(req("/api/logs?p=2&modelName=deepseek-chat"), fullEnv(f));
  const b = await body(res);
  assert.equal(b.mode, "full");
  assert.equal(b.page, 2);
  assert.equal(b.pageSize, 100);
  assert.equal(b.total, 120);
  assert.equal(b.coverage.scope, "all_history");
  assert.equal(b.rows.length, 1);
  assert.deepEqual(Object.keys(b.rows[0]).sort(), Object.keys({ ...trimShape() }).sort());
  const self = f.calls.find((c) => c.path === "/api/log/self" && c.q.p === "2");
  assert.equal(self.q.token_name, "my-key");
  assert.equal(self.q.model_name, "deepseek-chat");
  assert.equal(self.q.page_size, "100");
  assert.equal(self.auth, `Bearer ${OWNER}`);
  assert.ok(!JSON.stringify(b).includes(SK));
});
function trimShape() {
  return { created_at: 0, type: 0, model_name: "", group: "", quota: 0, prompt_tokens: 0, completion_tokens: 0, use_time: 0, is_stream: false, request_id: "", frt: 0, status_code: 0 };
}

test("logs(full)：行复校不过 → 500 impl_error，不放行", async () => {
  const f = stub(
    defaultHandlers({
      "/api/log/self": (q) => {
        if (q.has("type") || q.has("group")) return J({ success: true, data: { items: [], page: 1, page_size: 1, total: 0 } });
        return J({ success: true, data: { items: [{ ...LOG_ROW, token_name: "别的钥匙" }], page: 1, page_size: 100, total: 1 } });
      },
    }),
  );
  const res = await handleApi(req("/api/logs?p=1"), fullEnv(f));
  assert.equal(res.status, 500);
  assert.deepEqual(await body(res), { error: "impl_error" });
});

test("logs(full)：token_id 不一致也复校", async () => {
  const f = stub(
    defaultHandlers({
      "/api/log/self": (q) => {
        if (q.has("type") || q.has("group")) return J({ success: true, data: { items: [], page: 1, page_size: 1, total: 0 } });
        return J({ success: true, data: { items: [{ ...LOG_ROW, token_id: 999 }], page: 1, page_size: 100, total: 1 } });
      },
    }),
  );
  const res = await handleApi(req("/api/logs?p=1"), fullEnv(f));
  assert.equal(res.status, 500);
});

test("logs(limited)：回传最近行并标注 coverage，管理令牌路径不出现", async () => {
  const row = (ts) => ({ ...LOG_ROW, created_at: ts });
  const f = stub(defaultHandlers({ "/api/log/token": () => J({ success: true, data: [row(300), row(100)] }) }));
  const res = await handleApi(req("/api/logs"), limitedEnv(f));
  const b = await body(res);
  assert.equal(b.mode, "limited");
  assert.equal(b.page, 1);
  assert.equal(b.total, 2);
  assert.deepEqual(b.coverage, { scope: "recent_1000", rows: 2, from: 100, to: 300, capped: false });
  assert.ok(!f.calls.some((c) => c.path.startsWith("/api/log/self")));
});

test("logs(limited)：modelName 在服务端二次过滤", async () => {
  const f = stub(
    defaultHandlers({
      "/api/log/token": () => J({ success: true, data: [{ ...LOG_ROW }, { ...LOG_ROW, model_name: "other" }] }),
    }),
  );
  const res = await handleApi(req("/api/logs?modelName=deepseek-chat"), limitedEnv(f));
  const b = await body(res);
  assert.equal(b.rows.length, 1);
});

test("logs：管理令牌失效降级时响应带 limitedReason（前端横幅与文案依据）", async () => {
  const f = stub(
    defaultHandlers({
      "/api/log/self": () => new Response("{}", { status: 401 }),
      "/api/log/self/export": () => new Response("{}", { status: 401 }),
    }),
  );
  const b = await body(await handleApi(req("/api/logs"), fullEnv(f)));
  assert.equal(b.mode, "limited");
  assert.equal(b.limitedReason, "token_unavailable");
  assert.equal(b.modeVerified, true, "能力探测到 401 本身就是对 mode 的验证");
});

// ---- GET /api/export ----

test("export(full)：满页给 next，短页收尾", async () => {
  const mk = (n) => Array.from({ length: n }, (_, i) => ({ ...LOG_ROW, request_id: `r${i}` }));
  const f = stub(
    defaultHandlers({
      "/api/log/self": (q) => {
        if (q.has("type") || q.has("group")) return J({ success: true, data: { items: [], page: 1, page_size: 1, total: 0 } });
        const p = Number(q.get("p") || 1);
        const items = p === 1 ? mk(100) : mk(20);
        return J({ success: true, data: { items, page: p, page_size: 100, total: 120 } });
      },
    }),
  );
  let b = await body(await handleApi(req("/api/export?p=1"), fullEnv(f)));
  assert.deepEqual(Object.keys(b).sort(), ["mode", "next", "rows", "pageSize", "total", "limitedReason", "modeVerified"].sort());
  assert.equal(b.next, 2);
  assert.equal(b.rows.length, 100);
  b = await body(await handleApi(req("/api/export?p=2"), fullEnv(f)));
  assert.equal(b.next, null);
});

test("export：tokenName 与会话不符 → 400 invalid_token_name；一致或缺省放行", async () => {
  const f = stub(defaultHandlers());
  const res = await handleApi(req("/api/export?p=1&tokenName=%E5%88%AB%E4%BA%BA"), limitedEnv(f));
  assert.equal(res.status, 400);
  assert.deepEqual(await body(res), { error: "invalid_token_name" });
  const ok = await handleApi(req("/api/export?p=1&tokenName=my-key"), limitedEnv(f));
  assert.equal(ok.status, 200);
});

test("export(limited)：1000 条内分块，超出即 next=null", async () => {
  const rows = Array.from({ length: 5 }, (_, i) => ({ ...LOG_ROW, request_id: `x${i}` }));
  const f = stub(defaultHandlers({ "/api/log/token": () => J({ success: true, data: rows }) }));
  const b = await body(await handleApi(req("/api/export?p=1"), limitedEnv(f)));
  assert.equal(b.rows.length, 5);
  assert.equal(b.next, null);
  assert.equal(b.mode, "limited");
});

// ---- 错误映射与预算 ----

test("上游 429 → 429 rate_limited；超时 → 504 timeout", async () => {
  __clearIdentityCaches();
  const f429 = stub(defaultHandlers({ "/api/log/token": () => new Response("x", { status: 429, headers: { "retry-after": "0" } }) }));
  const res = await handleApi(req("/api/logs"), limitedEnv(f429));
  assert.equal(res.status, 429);
  assert.equal(res.headers.get("retry-after"), null); // Retry-After: 0 不是有效退避，不写头
  assert.deepEqual(await body(res), { error: "rate_limited" });

  const fTo = stub(defaultHandlers({ "/api/log/token": () => { const e = new Error("timed out"); e.name = "TimeoutError"; throw e; } }));
  const res2 = await handleApi(req("/api/logs"), limitedEnv(fTo));
  assert.equal(res2.status, 504);
  assert.equal(res2.headers.get("retry-after"), null); // 非 429 不带 Retry-After
  assert.deepEqual(await body(res2), { error: "timeout" });
});

// summary（limited）先由身份解析打一次 /api/log/token，取数时再打一次：
// 让第二次起连续 429（第一次 Retry-After: 0 → 立即重试，不真实 sleep），
// 最终响应的头由 finalHeader 决定。
async function summaryAfter429(finalHeader) {
  __clearIdentityCaches();
  const base = defaultHandlers();
  let calls = 0;
  const f = stub({
    ...base,
    "/api/log/token": () => {
      calls += 1;
      if (calls === 1) return base["/api/log/token"]();
      if (calls === 2) return new Response("", { status: 429, headers: { "retry-after": "0" } });
      return new Response("", { status: 429, headers: finalHeader === null ? {} : { "retry-after": finalHeader } });
    },
  });
  return await handleApi(req("/api/summary?day=2026-12-01"), limitedEnv(f));
}

test("429 透传上游 Retry-After：最终响应的秒数写进 Worker 响应头", async () => {
  const res = await summaryAfter429("3");
  assert.equal(res.status, 429);
  assert.equal(res.headers.get("retry-after"), "3");
  assert.equal(res.headers.get("cache-control"), "no-store");
  assert.deepEqual(await body(res), { error: "rate_limited" });
});

test("429（身份解析层）同样透传 Retry-After：第一次 0、第二次 3 → 响应头 3", async () => {
  // 身份解析把 UpstreamError 包成 IdentityError；429 的秒数必须跟着传，否则首个上游调用
  // 被限流时浏览器仍只能按默认退避。
  __clearIdentityCaches();
  let n = 0;
  const f = stub(defaultHandlers({
    "/api/log/token": () => (++n === 1
      ? new Response("", { status: 429, headers: { "retry-after": "0" } })
      : new Response("", { status: 429, headers: { "retry-after": "3" } })),
  }));
  const res = await handleApi(req("/api/logs"), limitedEnv(f));
  assert.equal(res.status, 429);
  assert.equal(res.headers.get("retry-after"), "3");
  assert.deepEqual(await body(res), { error: "rate_limited" });
});

test("429 不透传无意义的 Retry-After：最终缺头/HTTP-date/0 不写，超上限按 60", async () => {
  // 最终无头 → 沿用第一次的 0（0 不写头）
  let res = await summaryAfter429(null);
  assert.equal(res.status, 429);
  assert.equal(res.headers.get("retry-after"), null);
  assert.deepEqual(await body(res), { error: "rate_limited" });
  // 最终是 HTTP-date → 忽略
  res = await summaryAfter429("Wed, 21 Oct 2015 07:28:00 GMT");
  assert.equal(res.status, 429);
  assert.equal(res.headers.get("retry-after"), null);
  // 超上限按 60 截断（整数秒）
  res = await summaryAfter429("3600");
  assert.equal(res.status, 429);
  assert.equal(res.headers.get("retry-after"), "60");
  assert.deepEqual(await body(res), { error: "rate_limited" });
});

test("单次调用上游子请求预算（默认 10，可测覆盖）耗尽 → 503 budget_exhausted（不冒充限流）", async () => {
  const f = stub(defaultHandlers());
  const res = await handleApi(req("/api/summary?day=2026-12-01"), { ...limitedEnv(f), __maxSubrequests: 1 });
  assert.equal(res.status, 503); // identity 1 次后预算耗尽：独立错误码，前端据此逐日补齐而不是退避
  assert.equal(res.headers.get("retry-after"), null); // 预算耗尽不是限流，不写退避头
  assert.deepEqual(await body(res), { error: "budget_exhausted" });
});

test("ratios：身份解析 429 时同样透传 Retry-After（errRes 共用路径）", async () => {
  __clearIdentityCaches();
  let n = 0;
  const f = stub(
    defaultHandlers({
      "/api/log/token": () =>
        ++n === 1
          ? new Response("", { status: 429, headers: { "retry-after": "0" } })
          : new Response("", { status: 429, headers: { "retry-after": "4" } }),
    }),
  );
  const res = await handleApi(req("/api/ratios"), limitedEnv(f));
  assert.equal(res.status, 429);
  assert.equal(res.headers.get("retry-after"), "4");
  assert.deepEqual(await body(res), { error: "rate_limited" });
});

test("错误路径也绝不回显凭据（全端点扫描）", async () => {
  const f = stub({
    "/api/log/token": () => new Response("{}", { status: 401 }),
    "/api/log/self": () => new Response("{}", { status: 401 }),
    "/api/log/self/export": () => new Response("{}", { status: 401 }),
    "/api/log/self/stat": () => new Response("{}", { status: 401 }),
    "/api/usage/token/": () => new Response("{}", { status: 401 }),
  });
  const cases = [
    ["/api/session", "POST"], ["/api/quota", "GET"], ["/api/summary?day=2026-12-01", "GET"],
    ["/api/logs", "GET"], ["/api/export?p=1", "GET"],
  ];
  for (const [path, method] of cases) {
    __clearIdentityCaches();
    const res = await handleApi(req(path, { method, sk: "sk-SENTINEL-1234" }), fullEnv(f));
    const text = await res.text();
    assert.ok(!text.includes("SENTINEL"), `${path}: ${text}`);
    assert.ok(!text.includes("OWNER"), `${path}: ${text}`);
    assert.equal(res.headers.get("set-cookie"), null);
  }
});

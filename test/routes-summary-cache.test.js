// test/routes-summary-cache.test.js — /api/summary 缓存感知：今天实时、闭日缓存优先、
// 6 小时 TTL、上游失败回退 stale、无 DB 退化。桩与请求写法沿用 test/routes.test.js。
import test from "node:test";
import assert from "node:assert/strict";
import { handleApi } from "../src/routes.js";
import { __clearIdentityCaches } from "../src/lib/identity.js";
import { __clearTokenNameCache } from "../src/lib/tokenname.js";
import { __clearShortCaches } from "../src/lib/shortcache.js";
import { localDayString } from "../src/lib/day.js";

const SITE = "https://acct.example.com";
const SK = "sk-demo-key";
const OWNER = "OWNER-ADMIN-TOKEN";

const J = (obj, status = 200, headers = {}) => new Response(JSON.stringify(obj), { status, headers });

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
      J({ success: true, data: { name: "my-key", total_granted: 5000000, total_used: 1000000, total_available: 4000000, unlimited_quota: false, expires_at: 0 } }),
    ...extra,
  };
}

const req = (path, { method = "GET", site = SITE, sk = SK } = {}) =>
  new Request(`https://worker.test${path}`, {
    method,
    headers: { ...(site !== null ? { "X-Strait-Site": site } : {}), ...(sk !== null ? { "X-Strait-Key": sk } : {}) },
  });

const fullEnv = (fetch) => ({ __fetch: fetch, SITE_TOKENS: JSON.stringify({ [SITE]: [{ token: OWNER, userId: 7 }] }) });
const limitedEnv = (fetch) => ({ __fetch: fetch });
const body = async (res) => await res.json();

// 内存假 D1：daily 读取按 readDaily 的绑定参数 [site, tokenId, offsetMin, day] 键控，
// 只有 JSON.stringify(args) 完全一致的查询才命中；dayRow 供 log_rows 的 COUNT/SUM 查询；
// 写入记录到 writes。
function memDb({ daily = null, dayRow = { n: 0, q: 0 } } = {}) {
  const dailyGet = (args) => {
    if (!daily) return null;
    const key = JSON.stringify(args);
    return Object.prototype.hasOwnProperty.call(daily, key) ? daily[key] : null;
  };
  const writes = [];
  const db = {
    prepare(sql) {
      const stmt = {
        sql,
        args: [],
        bind(...args) {
          stmt.args = args;
          return stmt;
        },
        async first() {
          if (sql.includes("FROM daily")) return dailyGet(stmt.args);
          if (sql.includes("SUM(quota)")) return dayRow;
          return null;
        },
        async run() {
          writes.push({ sql, args: stmt.args });
          return { meta: { changes: 1 } };
        },
        async all() {
          return { results: [], meta: {} };
        },
      };
      return stmt;
    },
    async batch(stmts) {
      writes.push(...stmts.map((s) => ({ sql: s.sql, args: s.args })));
      return [];
    },
  };
  return { DB: db, writes };
}

const now = () => Math.floor(Date.now() / 1000);
const DAILY_ROW = (over = {}) => ({
  quota: 777, rows: 4, prompt_tokens: 10, completion_tokens: 20, cache_tokens: 0, complete: 1, synced_at: now() - 100,
  ...over,
});
// 键控 daily 种子：只对 [site, tokenId, offsetMin, day] 完全匹配的读取返回该行。
const dailyAt = (row, { site = SITE, uid = 7, tokenId = 42, offsetMin = 480, day = "2026-12-01" } = {}) => ({
  [JSON.stringify([site, uid, tokenId, offsetMin, day])]: row,
});
const dailyWrites = (writes) => writes.filter((w) => w.sql.includes("INSERT INTO daily"));
const statCalls = (f) => f.calls.filter((c) => c.path === "/api/log/self/stat");

// 预热身份与能力缓存（对应真实页面先调 /api/session），之后清空调用记录。
async function prime(env, method = "POST") {
  await handleApi(req("/api/session", { method }), env);
  env.__fetch.calls.length = 0;
}

// ---- 密钥名归属检查（full）----

test("重名密钥（duplicate）：summary 直接 409 ambiguous_token_name，一次 stat 都不打", async () => {
  const f = stub(
    defaultHandlers({
      "/api/token/search": () => J({ success: true, data: { items: [{ name: "my-key" }, { name: "my-key" }], total: 2 } }),
    }),
  );
  const res = await handleApi(req("/api/summary?day=2026-12-01&offset=480"), fullEnv(f));
  assert.equal(res.status, 409);
  assert.deepEqual(await body(res), { error: "ambiguous_token_name" });
  assert.equal(statCalls(f).length, 0);
});

test("重名在搜索第 2 页：summary 也 409，一次 stat 都不打", async () => {
  const f = stub(
    defaultHandlers({
      "/api/token/search": () => J({ success: true, data: { items: [{ name: "my-key" }], total: 2 } }), // 两页各一个同名
    }),
  );
  const res = await handleApi(req("/api/summary?day=2026-12-01&offset=480"), fullEnv(f));
  assert.equal(res.status, 409);
  assert.deepEqual(await body(res), { error: "ambiguous_token_name" });
  assert.equal(statCalls(f).length, 0);
  assert.equal(f.calls.filter((c) => c.path === "/api/token/search").length, 2, "应扫到第 2 页才发现重名");
});

test("名字校验 401 降级：complete=1 缓存也标不完整并带 name_check_unavailable", async () => {
  const f = stub(defaultHandlers({ "/api/token/search": () => new Response("{}", { status: 401 }) }));
  const db = memDb({ daily: dailyAt(DAILY_ROW()) });
  const res = await handleApi(req("/api/summary?day=2026-12-01&offset=480"), { ...fullEnv(f), DB: db.DB });
  assert.equal(res.status, 200);
  const b = await body(res);
  assert.equal(b.source, "cache");
  assert.equal(b.quota, 777); // 值仍可展示
  assert.equal(b.complete, false, "名字校验不可用时不能再声明完整");
  assert.equal(b.warning, "name_check_unavailable");
  // 本请求确实观测到管理令牌 401 降级：mode 带 limited+原因，modeVerified=true，
  // 前端据此显示横幅；值本身仍按不完整处理。
  assert.equal(b.mode, "limited");
  assert.equal(b.limitedReason, "token_unavailable");
  assert.equal(b.modeVerified, true);
});

test("401 降级后命中新鲜 partial 缓存：modeVerified=true 且带 limitedReason", async () => {
  const f = stub(defaultHandlers({ "/api/token/search": () => new Response("{}", { status: 401 }) }));
  const db = memDb({ daily: dailyAt(DAILY_ROW({ complete: 0, quota: 321, synced_at: now() - 60 })) });
  const res = await handleApi(req("/api/summary?day=2026-12-01&offset=480"), { ...fullEnv(f), DB: db.DB });
  assert.equal(res.status, 200);
  const b = await body(res);
  assert.equal(b.source, "cache");
  assert.equal(b.mode, "limited");
  assert.equal(b.limitedReason, "token_unavailable");
  assert.equal(b.modeVerified, true, "本请求观测到降级，缓存响应可以参与前端模式改写");
  assert.equal(b.quota, 321);
  assert.equal(statCalls(f).length, 0);
});

test("名字校验 401 降级后的实时结果同样带 name_check_unavailable", async () => {
  const f = stub(defaultHandlers({ "/api/token/search": () => new Response("{}", { status: 401 }) }));
  const b = await body(await handleApi(req("/api/summary?day=2026-12-01&offset=0"), fullEnv(f)));
  assert.equal(b.mode, "limited");
  assert.equal(b.complete, false);
  assert.equal(b.warning, "name_check_unavailable");
});

test("改名（missing）：summary complete=false + warning，且不写 daily", async () => {
  const f = stub(
    defaultHandlers({
      "/api/token/search": () => J({ success: true, data: { items: [{ name: "old-name" }], total: 1 } }),
      "/api/log/self/stat": () => J({ success: true, data: { quota: 0 } }),
    }),
  );
  const db = memDb();
  const res = await handleApi(req("/api/summary?day=2026-12-01&offset=480"), { ...fullEnv(f), DB: db.DB });
  assert.equal(res.status, 200);
  const b = await body(res);
  assert.equal(b.complete, false);
  assert.equal(b.warning, "stale_token_name");
  assert.equal(b.quota, 0);
  assert.equal(dailyWrites(db.writes).length, 0);
});

test("名字检查 unknown：照常展示、无 warning，但只写 complete=0", async () => {
  const f = stub(defaultHandlers({ "/api/token/search": () => J({ error: "unexpected shape" }) }));
  const db = memDb();
  const res = await handleApi(req("/api/summary?day=2026-12-01&offset=480"), { ...fullEnv(f), DB: db.DB });
  assert.equal(res.status, 200);
  const b = await body(res);
  assert.equal(b.complete, false);
  assert.equal("warning" in b, false);
  const w = dailyWrites(db.writes);
  assert.equal(w.length, 1);
  assert.equal(w[0].args[10], 0); // complete=0
});

test("名字检查通过（ok）：闭日 complete=1", async () => {
  const f = stub(defaultHandlers());
  const db = memDb();
  const b = await body(await handleApi(req("/api/summary?day=2026-12-01&offset=480"), { ...fullEnv(f), DB: db.DB }));
  assert.equal(b.complete, true);
  assert.equal(dailyWrites(db.writes)[0].args[10], 1);
});

test("缓存命中路径不重复调用名字检查（5 分钟缓存）", async () => {
  const f = stub(defaultHandlers());
  const env = { ...fullEnv(f), DB: memDb({ daily: dailyAt(DAILY_ROW()) }).DB };
  const searchCalls = () => f.calls.filter((c) => c.path === "/api/token/search").length;
  let b = await body(await handleApi(req("/api/summary?day=2026-12-01&offset=480"), env));
  assert.equal(b.source, "cache");
  assert.equal(searchCalls(), 1);
  b = await body(await handleApi(req("/api/summary?day=2026-12-01&offset=480"), env));
  assert.equal(b.source, "cache");
  assert.equal(searchCalls(), 1);
});

// ---- stat=0 与缓存明细的矛盾（改名/幻觉 0 的二次防线）----

test("stat=0 但 D1 明细有非零消耗：complete=false + warning cache_contradiction，不写 daily", async () => {
  const f = stub(defaultHandlers({ "/api/log/self/stat": () => J({ success: true, data: { quota: 0 } }) }));
  const db = memDb({ dayRow: { n: 5, q: 120 } });
  const res = await handleApi(req("/api/summary?day=2026-12-01&offset=480"), { ...fullEnv(f), DB: db.DB });
  assert.equal(res.status, 200);
  const b = await body(res);
  assert.equal(b.complete, false);
  assert.equal(b.warning, "cache_contradiction");
  assert.equal(dailyWrites(db.writes).length, 0);
});

test("stat=0 且 D1 明细无行（或全为 0）：标 zero、complete=false，daily 只写 complete=0", async () => {
  for (const dayRow of [{ n: 0, q: 0 }, { n: 3, q: 0 }]) {
    __clearIdentityCaches();
    __clearTokenNameCache();
    __clearShortCaches(); // 两次迭代模拟两次独立请求：清掉摘要短缓存
    const f = stub(defaultHandlers({ "/api/log/self/stat": () => J({ success: true, data: { quota: 0 } }) }));
    const db = memDb({ dayRow });
    const b = await body(await handleApi(req("/api/summary?day=2026-12-01&offset=480"), { ...fullEnv(f), DB: db.DB }));
    assert.equal(b.complete, false, JSON.stringify(dayRow));
    assert.equal(b.zero, true, JSON.stringify(dayRow));
    assert.equal("warning" in b, false);
    // 无法区分「真零」与「改名且无明细缓存」：缓存行只能标不完整，6 小时后重查
    const w = dailyWrites(db.writes);
    assert.equal(w.length, 1);
    assert.equal(w[0].args[10], 0);
  }
});

test("非零 stat 不标 zero，闭日仍 complete=1", async () => {
  const f = stub(defaultHandlers());
  const db = memDb();
  const b = await body(await handleApi(req("/api/summary?day=2026-12-01&offset=480"), { ...fullEnv(f), DB: db.DB }));
  assert.equal(b.complete, true);
  assert.equal("zero" in b, false);
  assert.equal(dailyWrites(db.writes)[0].args[10], 1);
});

test.beforeEach(() => {
  __clearIdentityCaches();
  __clearTokenNameCache();
  __clearShortCaches();
});

test("成本：full 缓存命中 = 仅 identity 1 次上游（summary 不再探测能力）", async () => {
  const f = stub(defaultHandlers());
  const env = { ...fullEnv(f), DB: memDb({ daily: dailyAt(DAILY_ROW()) }).DB };
  await prime(env);
  __clearIdentityCaches(); // 模拟 identity/caps 缓存过期；页面会话期间的名字状态仍热
  const b = await body(await handleApi(req("/api/summary?day=2026-12-01&offset=480"), env));
  assert.equal(b.source, "cache");
  assert.equal(f.calls.length, 1);
  assert.equal(f.calls[0].path, "/api/log/token");
});

test("成本：summary 冷 live full = identity + stat 2 次上游", async () => {
  const f = stub(defaultHandlers());
  const env = { ...fullEnv(f), DB: memDb().DB };
  await prime(env);
  __clearIdentityCaches();
  const b = await body(await handleApi(req("/api/summary?day=2026-12-01&offset=480"), env));
  assert.equal(b.source, "live");
  assert.equal(f.calls.length, 2);
  assert.deepEqual(f.calls.map((c) => c.path).sort(), ["/api/log/self/stat", "/api/log/token"]);
});

test("成本：limited 缓存命中 = 仅 identity 1 次上游", async () => {
  const f = stub(defaultHandlers());
  const env = { ...limitedEnv(f), DB: memDb({ daily: dailyAt(DAILY_ROW({ complete: 0, quota: 42, synced_at: now() - 60 })) }).DB };
  const b = await body(await handleApi(req("/api/summary?day=2026-12-01&offset=480"), env));
  assert.equal(b.source, "cache");
  assert.equal(f.calls.length, 1);
  assert.equal(f.calls[0].path, "/api/log/token");
});

test("summary：stat 返回 unauthorized → 本次请求降级 limited（sk 最近 1000 条），不抛错", async () => {
  const inWindow = 1796083200 + 100; // 2026-12-01T00:01:40Z，offset=0 窗口内
  const rows = [
    { ...LOG_ROW, created_at: inWindow, quota: 7 },
    { ...LOG_ROW, created_at: inWindow - 90000, quota: 999 }, // 窗口外
  ];
  const f = stub(
    defaultHandlers({
      "/api/log/token": () => J({ success: true, data: rows }),
      "/api/log/self/stat": () => new Response("{}", { status: 401 }),
    }),
  );
  const res = await handleApi(req("/api/summary?day=2026-12-01&offset=0"), fullEnv(f));
  assert.equal(res.status, 200);
  const b = await body(res);
  assert.equal(b.mode, "limited");
  assert.equal(b.limitedReason, "token_unavailable");
  assert.equal(b.partial, true);
  assert.equal(b.quota, 7);
  assert.equal(b.source, "live");
});

test("401 降级的请求不写完整缓存：windowCoversDay 为真也 complete=false、daily=0", async () => {
  const start = Math.floor(Date.parse("2026-12-01T00:00:00Z") / 1000);
  const mkRows = (n) => Array.from({ length: n }, (_, i) => ({ ...LOG_ROW, created_at: start + i, quota: 1 }));
  const f = stub(
    defaultHandlers({
      "/api/log/token": () => J({ success: true, data: mkRows(999) }), // 999 行窗口覆盖整日
      "/api/log/self/stat": () => new Response("{}", { status: 401 }),
    }),
  );
  const db = memDb();
  const res = await handleApi(req("/api/summary?day=2026-12-01&offset=0"), { ...fullEnv(f), DB: db.DB });
  assert.equal(res.status, 200);
  const b = await body(res);
  assert.equal(b.mode, "limited");
  assert.equal(b.limitedReason, "token_unavailable");
  assert.equal(b.complete, false, "降级路径视为未验证，不能标完整");
  const w = dailyWrites(db.writes);
  assert.equal(w.length, 1);
  assert.equal(w[0].args[10], 0); // 不写 complete=1
});

test("quota 与 /api/logs?day= 不探测能力：full 配置下只有身份 / 纯缓存的调用", async () => {
  // quota：identity + /api/usage/token/，无任何 /api/log/self 探测
  const f = stub(defaultHandlers());
  await handleApi(req("/api/quota"), fullEnv(f));
  assert.deepEqual(f.calls.map((c) => c.path).sort(), ["/api/log/token", "/api/usage/token/"]);
  assert.ok(!f.calls.some((c) => c.path.startsWith("/api/log/self")));

  // logs?day=：identity 后纯 D1，无能力探测
  __clearIdentityCaches();
  const f2 = stub(defaultHandlers());
  const env2 = { ...fullEnv(f2), DB: memDb({ logTotal: 1, logRows: [{ ...LOG_ROW }] }).DB };
  await handleApi(req("/api/logs?day=2026-12-01&offset=0"), env2);
  assert.deepEqual(f2.calls.map((c) => c.path), ["/api/log/token"]);
});

test("summary(full)：搜索结果超过 200 项时仍 200（identity+2 页+stat ≤10），complete=false", async () => {
  // 常见子串关键词：total 500、每页 100，名字都不是精确匹配 → 扫不完 → unknown
  const searchPage = () =>
    J({ success: true, data: { items: Array.from({ length: 100 }, (_, i) => ({ id: i, name: `x${i}` })), total: 500 } });
  const f = stub(defaultHandlers({ "/api/token/search": searchPage }));
  const res = await handleApi(req("/api/summary?day=2026-12-01&offset=480"), fullEnv(f));
  assert.equal(res.status, 200);
  const b = await body(res);
  assert.equal(b.source, "live");
  assert.equal(b.complete, false); // unknown 保守标不完整
  assert.equal(b.quota, 500000); // stat 仍然打成功，不因预算耗尽变 bad_response
  assert.ok(f.calls.length <= 10, `上游调用 ${f.calls.length} 次，超过单请求预算`);
  assert.equal(f.calls.filter((c) => c.path === "/api/token/search").length, 2);
});

test("闭日无缓存：source=live，full 完整，写 daily", async () => {
  const f = stub(defaultHandlers());
  const db = memDb();
  const res = await handleApi(req("/api/summary?day=2026-12-01&offset=480"), { ...fullEnv(f), DB: db.DB });
  assert.equal(res.status, 200);
  const b = await body(res);
  assert.equal(b.source, "live");
  assert.equal(b.complete, true);
  assert.equal(b.mode, "full");
  assert.equal(b.quota, 500000);
  assert.equal(b.syncedAt >= now() - 5, true);
  const w = dailyWrites(db.writes);
  assert.equal(w.length, 1);
  assert.deepEqual(w[0].args.slice(0, 5), [SITE, 7, 42, 480, "2026-12-01"]);
  assert.equal(w[0].args[10], 1); // complete=1
});

test("闭日缓存 complete=1：直接回缓存，零上游调用", async () => {
  const f = stub(defaultHandlers());
  const db = memDb({ daily: dailyAt(DAILY_ROW()) });
  const env = { ...fullEnv(f), DB: db.DB };
  await prime(env);
  const res = await handleApi(req("/api/summary?day=2026-12-01&offset=480"), env);
  const b = await body(res);
  assert.equal(res.status, 200);
  assert.equal(b.source, "cache");
  assert.equal(b.complete, true);
  assert.equal(b.quota, 777);
  assert.equal(b.usd, 777 / 500000);
  assert.equal(b.modeVerified, false, "未观测到降级的缓存命中不得参与前端模式改写");
  assert.equal(f.calls.length, 0);
  assert.equal(dailyWrites(db.writes).length, 0);
});

test("daily 缓存按参数键控：offset / tokenId / site 任一不一致都 miss，回源 stat", async () => {
  const cases = [
    ["offset 不一致", dailyAt(DAILY_ROW(), { offsetMin: 480 }), "/api/summary?day=2026-12-01&offset=0"],
    ["tokenId 不一致", dailyAt(DAILY_ROW(), { tokenId: 43 }), "/api/summary?day=2026-12-01&offset=480"],
    ["site 不一致", dailyAt(DAILY_ROW(), { site: "https://other.example.com" }), "/api/summary?day=2026-12-01&offset=480"],
  ];
  for (const [label, daily, path] of cases) {
    __clearIdentityCaches();
    __clearTokenNameCache();
    __clearShortCaches(); // 三个 case 是三次独立请求：清掉摘要短缓存
    const f = stub(defaultHandlers());
    const env = { ...fullEnv(f), DB: memDb({ daily }).DB };
    await prime(env);
    const b = await body(await handleApi(req(path), env));
    assert.equal(b.source, "live", label);
    assert.equal(b.quota, 500000, `${label}：应为 stat 权威值，而不是种子里的 777`);
    assert.equal(statCalls(f).length, 1, label);
  }
});

test("full 不吃不完整缓存：limited 写下的 partial 日必须回源 stat 并覆盖为 complete=1", async () => {
  const day = "2026-12-01";
  const start = Math.floor(Date.parse("2026-12-01T00:00:00Z") / 1000) - 480 * 60;
  const mkRows = (n) => Array.from({ length: n }, (_, i) => ({ ...LOG_ROW, created_at: start + i, quota: 1 }));

  // 第一步：limited 拉满 1000 行、窗口下界不早于日界 → 写 complete=0
  const f1 = stub(defaultHandlers({ "/api/log/token": () => J({ success: true, data: mkRows(1000) }) }));
  const db1 = memDb();
  const b1 = await body(await handleApi(req(`/api/summary?day=${day}&offset=480`), { ...limitedEnv(f1), DB: db1.DB }));
  assert.equal(b1.source, "live");
  assert.equal(b1.complete, false);
  assert.equal(dailyWrites(db1.writes).length, 1);
  assert.equal(dailyWrites(db1.writes)[0].args[10], 0);

  // 第二步：full 请求看到同一日 complete=0 的新鲜缓存，也必须回源拿权威 stat
  __clearIdentityCaches();
  const f2 = stub(defaultHandlers());
  const db2 = memDb({ daily: dailyAt(DAILY_ROW({ complete: 0, quota: 999, synced_at: now() - 60 })) });
  const env2 = { ...fullEnv(f2), DB: db2.DB };
  await prime(env2);
  const b2 = await body(await handleApi(req(`/api/summary?day=${day}&offset=480`), env2));
  assert.equal(b2.source, "live");
  assert.equal(b2.complete, true);
  assert.equal(b2.quota, 500000);
  assert.equal(statCalls(f2).length, 1);
  const w = dailyWrites(db2.writes);
  assert.equal(w.length, 1);
  assert.equal(w[0].args[10], 1); // 覆盖为 complete=1
});

test("limited：闭日缓存 complete=0 且在 6 小时内回缓存不回源", async () => {
  const f = stub(defaultHandlers());
  const env = { ...limitedEnv(f), DB: memDb({ daily: dailyAt(DAILY_ROW({ complete: 0, quota: 123, synced_at: now() - 3600 })) }).DB };
  await prime(env);
  const b = await body(await handleApi(req("/api/summary?day=2026-12-01&offset=480"), env));
  assert.equal(b.source, "cache");
  assert.equal(b.complete, false);
  assert.equal(b.quota, 123);
  assert.equal(f.calls.length, 0);
});

test("闭日缓存 complete=0 但超过 6 小时：回源，source=live", async () => {
  const f = stub(defaultHandlers());
  const db = memDb({ daily: dailyAt(DAILY_ROW({ complete: 0, synced_at: now() - 7 * 3600 })) });
  const env = { ...fullEnv(f), DB: db.DB };
  await prime(env);
  const b = await body(await handleApi(req("/api/summary?day=2026-12-01&offset=480"), env));
  assert.equal(b.source, "live");
  assert.equal(b.quota, 500000);
  assert.equal(statCalls(f).length, 1);
  assert.equal(dailyWrites(db.writes).length, 1);
});

test("闭日缓存 complete=0 且 synced_at 在未来（时钟异常）：不命中 TTL，回源", async () => {
  const f = stub(defaultHandlers());
  const env = { ...limitedEnv(f), DB: memDb({ daily: dailyAt(DAILY_ROW({ complete: 0, quota: 123, synced_at: now() + 3600 })) }).DB };
  await prime(env);
  const b = await body(await handleApi(req("/api/summary?day=2026-12-01&offset=480"), env));
  assert.equal(b.source, "live");
  assert.ok(f.calls.length > 0, "未来 synced_at 不能当作新鲜缓存");
});

test("回源失败且有缓存：limited 回 stale；full 不接受不完整缓存，按原错误码", async () => {
  const timeout = () => {
    const e = new Error("timed out");
    e.name = "TimeoutError";
    throw e;
  };

  // limited：identity 成功后回源失败 → stale（缓存兜底）
  let calls = 0;
  const logToken = () => {
    calls += 1;
    if (calls === 1) return J({ success: true, data: [{ ...LOG_ROW }] });
    return timeout();
  };
  const f = stub(defaultHandlers({ "/api/log/token": logToken }));
  const env = { ...limitedEnv(f), DB: memDb({ daily: dailyAt(DAILY_ROW({ complete: 0, quota: 456, synced_at: now() - 7 * 3600 })) }).DB };
  await prime(env);
  const res = await handleApi(req("/api/summary?day=2026-12-01&offset=480"), env);
  assert.equal(res.status, 200);
  const b = await body(res);
  assert.equal(b.source, "stale");
  assert.equal(b.staleReason, "timeout");
  assert.equal(b.quota, 456);
  assert.equal(b.complete, false);

  // full：缓存不完整（complete=0）时不能拿它兜底，按原错误返回
  __clearIdentityCaches();
  __clearTokenNameCache();
  const f2 = stub(defaultHandlers({ "/api/log/self/stat": timeout }));
  const env2 = { ...fullEnv(f2), DB: memDb({ daily: dailyAt(DAILY_ROW({ complete: 0, quota: 456, synced_at: now() - 7 * 3600 })) }).DB };
  await prime(env2);
  const res2 = await handleApi(req("/api/summary?day=2026-12-01&offset=480"), env2);
  assert.equal(res2.status, 504);
  assert.deepEqual(await body(res2), { error: "timeout" });

  // 无缓存同样按原错误码
  __clearIdentityCaches();
  __clearTokenNameCache();
  const f3 = stub(defaultHandlers({ "/api/log/self/stat": timeout }));
  const env3 = { ...fullEnv(f3), DB: memDb().DB };
  await prime(env3);
  const res3 = await handleApi(req("/api/summary?day=2026-12-01&offset=480"), env3);
  assert.equal(res3.status, 504);
  assert.deepEqual(await body(res3), { error: "timeout" });
});

test("今天：即使有 complete=1 缓存也回源，complete=false", async () => {
  const f = stub(defaultHandlers());
  const today = localDayString(now(), 0);
  const env = { ...fullEnv(f), DB: memDb({ daily: dailyAt(DAILY_ROW(), { offsetMin: 0, day: today }) }).DB };
  await prime(env);
  const b = await body(await handleApi(req(`/api/summary?day=${today}&offset=0`), env));
  assert.equal(b.source, "live");
  assert.equal(b.complete, false);
  assert.equal(statCalls(f).length, 1);
});

test("今天：只回源不写 daily（闭日才 write-through）", async () => {
  const f = stub(defaultHandlers());
  const db = memDb();
  const today = localDayString(now(), 0);
  const env = { ...fullEnv(f), DB: db.DB };
  await prime(env);
  const res = await handleApi(req(`/api/summary?day=${today}&offset=0`), env);
  assert.equal(res.status, 200);
  assert.equal((await body(res)).source, "live");
  assert.equal(dailyWrites(db.writes).length, 0);
});

test("limited 完整性：999 行 → complete=true；1000 行且下界不早于日界 → false", async () => {
  const start = Math.floor(Date.parse("2026-12-01T00:00:00Z") / 1000);
  const mkRows = (n) => Array.from({ length: n }, (_, i) => ({ ...LOG_ROW, created_at: start + i, quota: 1 }));
  for (const [n, expected] of [[999, true], [1000, false]]) {
    __clearIdentityCaches();
    __clearShortCaches(); // 两次迭代模拟两个独立请求：清掉摘要短缓存
    const f = stub(defaultHandlers({ "/api/log/token": () => J({ success: true, data: mkRows(n) }) }));
    const res = await handleApi(req("/api/summary?day=2026-12-01&offset=0"), limitedEnv(f));
    const b = await body(res);
    assert.equal(res.status, 200, `n=${n}`);
    assert.equal(b.mode, "limited");
    assert.equal(b.complete, expected, `n=${n}`);
    assert.equal(b.quota, n);
  }
});

test("无 DB 绑定：行为与现在一致（source=live、不写库、不报错）", async () => {
  const f = stub(defaultHandlers());
  const res = await handleApi(req("/api/summary?day=2026-12-01&offset=0"), limitedEnv(f));
  assert.equal(res.status, 200);
  const b = await body(res);
  assert.equal(b.source, "live");
  assert.equal(b.mode, "limited");
  assert.equal(b.quota, 0); // defaultHandlers 的行不在 2026-12-01 窗口内
  assert.equal("staleReason" in b, false);
});

test("缓存读失败只降级为无缓存，不改变主结果与状态码", async () => {
  const f = stub(defaultHandlers());
  const brokenDb = {
    prepare() {
      throw new Error("d1 is down");
    },
  };
  const res = await handleApi(req("/api/summary?day=2026-12-01&offset=480"), { ...fullEnv(f), DB: brokenDb });
  assert.equal(res.status, 200);
  const b = await body(res);
  assert.equal(b.source, "live");
  assert.equal(b.quota, 500000);
});

test("safeCache 只记 label 与错误类型，不记错误原文（可能含敏感内容）", async () => {
  const f = stub(defaultHandlers());
  const brokenDb = {
    prepare() {
      const e = new Error("SENTINEL-CONN-STRING-password=hunter2");
      e.name = "DbError";
      throw e;
    },
  };
  const warnings = [];
  const orig = console.warn;
  console.warn = (...a) => warnings.push(a.join(" "));
  try {
    const res = await handleApi(req("/api/summary?day=2026-12-01&offset=480"), { ...fullEnv(f), DB: brokenDb });
    assert.equal(res.status, 200);
  } finally {
    console.warn = orig;
  }
  assert.ok(warnings.length > 0, "应有 warn 输出");
  assert.ok(warnings.every((w) => !w.includes("SENTINEL")), warnings.join("\n"));
  assert.ok(warnings.some((w) => w.includes("readDaily") && w.includes("DbError")), warnings.join("\n"));
});

// ---- 缓存响应的 modeVerified：limited 由配置直接确定，full 缓存仍不可信 ----

test("静态 limited 站点命中缓存：modeVerified=true（mode 是本请求可确认的事实）", async () => {
  const f = stub(defaultHandlers());
  const db = memDb({ daily: dailyAt(DAILY_ROW()) });
  const env = { ...limitedEnv(f), DB: db.DB };
  await prime(env);
  const res = await handleApi(req("/api/summary?day=2026-12-01&offset=480"), env);
  const b = await body(res);
  assert.equal(res.status, 200);
  assert.equal(b.source, "cache");
  assert.equal(b.mode, "limited");
  assert.equal(b.limitedReason, "no_config");
  assert.equal(b.modeVerified, true, "未配置管理令牌时 limited 由配置直接确定，不是缓存猜测");
  assert.equal(f.calls.length, 0);
});

test("full 未降级命中 complete 缓存：modeVerified 仍为 false（缓存值不是本请求验证的）", async () => {
  const f = stub(defaultHandlers());
  const db = memDb({ daily: dailyAt(DAILY_ROW()) });
  const env = { ...fullEnv(f), DB: db.DB };
  await prime(env);
  const res = await handleApi(req("/api/summary?day=2026-12-01&offset=480"), env);
  const b = await body(res);
  assert.equal(res.status, 200);
  assert.equal(b.source, "cache");
  assert.equal(b.mode, "full");
  assert.equal(b.modeVerified, false, "未观测到降级的缓存命中不得参与前端模式改写");
});

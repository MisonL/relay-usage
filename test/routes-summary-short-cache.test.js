// test/routes-summary-short-cache.test.js — /api/summary 的两级短缓存（2026-12-09 二次优化）：
// 今日/回源日 10 秒（原样返回 source:"live" 与原 syncedAt）、闭日零消耗 60 秒
// （仍 complete=false、仍不写 complete=1）、键含 site/tokenId/offset/day/mode、
// 异常路径不缓存、命中 0 上游 0 D1 写、名字/降级覆盖不被缓存抬高。
// 桩与请求写法沿用 test/routes-summary-cache.test.js。
import test from "node:test";
import assert from "node:assert/strict";
import { handleApi } from "../src/routes.js";
import { __clearIdentityCaches } from "../src/lib/identity.js";
import { __clearTokenNameCache } from "../src/lib/tokenname.js";
import { __clearShortCaches, __setShortCacheClockForTests } from "../src/lib/shortcache.js";
import { localDayString } from "../src/lib/day.js";
import { fakeCache } from "./helpers/fake-cache.js";
import { openD1 } from "./helpers/sqlite-d1.js";

const SITE = "https://acct.example.com";
const SK = "sk-demo-key";
const OWNER = "OWNER-ADMIN-TOKEN";

const J = (obj, status = 200, headers = {}) => new Response(JSON.stringify(obj), { status, headers });

function stub(handlers) {
  const calls = [];
  const impl = async (url, init) => {
    const u = new URL(url);
    calls.push({ path: u.pathname, q: Object.fromEntries(u.searchParams), auth: init.headers?.Authorization });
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
const now = () => Math.floor(Date.now() / 1000);
const statCalls = (f) => f.calls.filter((c) => c.path === "/api/log/self/stat");

// 内存假 D1：daily 读取按 [site, tokenId, offsetMin, day] 键控；SUM(quota) 返回 dayRow；
// 写入记录到 writes（不模拟写后再读）。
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

const dailyWrites = (writes) => writes.filter((w) => w.sql.includes("INSERT INTO daily"));

async function prime(env, method = "POST") {
  await handleApi(req("/api/session", { method }), env);
  env.__fetch.calls.length = 0;
}

test.beforeEach(() => {
  __clearIdentityCaches();
  __clearTokenNameCache();
  __clearShortCaches();
  __setShortCacheClockForTests(null);
});

// ---- 今日 10 秒 ----

test("今日 summary：10 秒内第二次请求零上游，原样返回 source=live 与原 syncedAt", async () => {
  const f = stub(defaultHandlers());
  const env = fullEnv(f);
  await prime(env);
  const today = localDayString(now(), 0);
  const path = `/api/summary?day=${today}&offset=0`;
  const b1 = await body(await handleApi(req(path), env));
  assert.equal(b1.source, "live");
  assert.equal(b1.mode, "full");
  assert.equal(statCalls(f).length, 1);
  const b2 = await body(await handleApi(req(path), env));
  assert.deepEqual(b2, b1, "命中应原样返回缓存响应体（含 syncedAt）");
  assert.equal(statCalls(f).length, 1, "10 秒内不得重复回源");
});

test("10 秒到期后重新回源，syncedAt 更新", async () => {
  let clockNow = 1_000_000;
  __setShortCacheClockForTests(() => clockNow);
  const f = stub(defaultHandlers());
  const env = fullEnv(f);
  await prime(env);
  const today = localDayString(now(), 0);
  const path = `/api/summary?day=${today}&offset=0`;
  const b1 = await body(await handleApi(req(path), env));
  assert.equal(statCalls(f).length, 1);
  clockNow += 10_001;
  const b2 = await body(await handleApi(req(path), env));
  assert.equal(statCalls(f).length, 2, "10 秒后应重新回源");
  assert.ok(b2.syncedAt >= b1.syncedAt);
});

test("短缓存键包含 offset 与 day：不同偏移各自回源，互不串数据", async () => {
  const f = stub(defaultHandlers());
  const env = fullEnv(f);
  await prime(env);
  const today = localDayString(now(), 0);
  const b0 = await body(await handleApi(req(`/api/summary?day=${today}&offset=0`), env));
  const b60 = await body(await handleApi(req(`/api/summary?day=${today}&offset=60`), env));
  assert.equal(b0.mode, "full");
  assert.equal(b60.mode, "full");
  assert.equal(statCalls(f).length, 2, "不同 offset 的窗口不同，不能共用缓存");
  const s0 = f.calls.filter((c) => c.path === "/api/log/self/stat")[0];
  const s60 = f.calls.filter((c) => c.path === "/api/log/self/stat")[1];
  assert.notEqual(s0.q.start_timestamp, s60.q.start_timestamp);
});

test("短缓存键包含 mode：full 的缓存不会返回给 limited 请求", async () => {
  const f = stub(defaultHandlers());
  const envFull = fullEnv(f);
  await prime(envFull);
  const envLimited = limitedEnv(f);
  const today = localDayString(now(), 0);
  const path = `/api/summary?day=${today}&offset=0`;
  const b1 = await body(await handleApi(req(path), envFull));
  assert.equal(b1.mode, "full");
  const rowsBefore = f.calls.filter((c) => c.path === "/api/log/token").length;
  const b2 = await body(await handleApi(req(path), envLimited));
  assert.equal(b2.mode, "limited");
  assert.equal(f.calls.filter((c) => c.path === "/api/log/token").length, rowsBefore + 1, "limited 必须自己回源");
});

// ---- 闭日零消耗 60 秒 ----

// 修复轮 3 追加：用真实 SQLite 执行 writeDaily，让 ?n 占位与 bind 顺序真正被验证
// （假 D1 只记录参数，SQL 写错列/少绑定不会暴露）。complete 必须落成 0。
test("闭日零消耗：60 秒内只回源一次，仍 complete=false、daily 只写一条 complete=0（真实 SQL）", async () => {
  let clockNow = 1_000_000;
  __setShortCacheClockForTests(() => clockNow);
  try {
    const f = stub(defaultHandlers({ "/api/log/self/stat": () => J({ success: true, data: { quota: 0 } }) }));
    const { DB, raw } = openD1();
    const env = { ...fullEnv(f), DB };
    await prime(env);
    const path = "/api/summary?day=2026-12-01&offset=480";
    const dailyRows = () => raw.prepare("SELECT COUNT(*) AS n, MAX(complete) AS complete FROM daily").get();
    const b1 = await body(await handleApi(req(path), env));
    assert.equal(b1.source, "live");
    assert.equal(b1.zero, true);
    assert.equal(b1.complete, false, "真零消耗仍不能声明完整");
    assert.equal(statCalls(f).length, 1);
    const d1 = dailyRows();
    assert.equal(d1.n, 1, "写一条 daily");
    assert.equal(d1.complete, 0, "daily 只能写 complete=0（真实 SQL 校验占位与 bind 顺序）");
    const row = raw.prepare("SELECT site, uid, token_id, tz_offset, day, quota, synced_at FROM daily").get();
    assert.deepEqual(
      { site: row.site, uid: row.uid, token_id: row.token_id, tz_offset: row.tz_offset, day: row.day, quota: row.quota },
      { site: SITE, uid: 7, token_id: 42, tz_offset: 480, day: "2026-12-01", quota: 0 },
      "bind 顺序错位会在这里暴露",
    );

    clockNow += 30_000; // 超过 10 秒摘要短缓存，仍在 60 秒零消耗窗口内
    // 同键 upsert 两次行数仍是 1，行数不能证明「命中不写 D1」：用 total_changes() 统计
    // 真实写入语句数，命中路径必须零变化。
    const changesBefore = raw.prepare("SELECT total_changes() AS n").get().n;
    const b2 = await body(await handleApi(req(path), env));
    assert.deepEqual(b2, b1);
    assert.equal(statCalls(f).length, 1, "零消耗 60 秒内不再回源");
    assert.equal(dailyRows().n, 1);
    assert.equal(raw.prepare("SELECT total_changes() AS n").get().n, changesBefore, "命中路径不得发生任何 D1 写（total_changes 不变）");

    clockNow += 31_000;
    const b3 = await body(await handleApi(req(path), env));
    assert.equal(b3.zero, true);
    assert.equal(statCalls(f).length, 2, "60 秒到期后重新回源");
    // 同一 (site, uid, token_id, tz_offset, day) 是 upsert：仍只有一行，complete 保持 0
    assert.equal(dailyRows().n, 1);
    assert.equal(dailyRows().complete, 0, "重写仍是 complete=0");
  } finally {
    __setShortCacheClockForTests(null);
  }
});

test("闭日非零回源也进 10 秒短缓存：第二次零上游零 D1 写", async () => {
  const f = stub(defaultHandlers());
  const db = memDb();
  const env = { ...fullEnv(f), DB: db.DB };
  await prime(env);
  const path = "/api/summary?day=2026-12-01&offset=480";
  const b1 = await body(await handleApi(req(path), env));
  assert.equal(b1.source, "live");
  assert.equal(b1.complete, true);
  assert.equal(statCalls(f).length, 1);
  assert.equal(dailyWrites(db.writes).length, 1);
  const b2 = await body(await handleApi(req(path), env));
  assert.deepEqual(b2, b1);
  assert.equal(statCalls(f).length, 1);
  assert.equal(dailyWrites(db.writes).length, 1);
});

test("stat=0 但与 D1 明细矛盾：不写零消耗缓存，10 秒后照常回源", async () => {
  let clockNow = 1_000_000;
  __setShortCacheClockForTests(() => clockNow);
  const f = stub(defaultHandlers({ "/api/log/self/stat": () => J({ success: true, data: { quota: 0 } }) }));
  const env = { ...fullEnv(f), DB: memDb({ dayRow: { n: 5, q: 120 } }).DB };
  await prime(env);
  const path = "/api/summary?day=2026-12-01&offset=480";
  const b1 = await body(await handleApi(req(path), env));
  assert.equal(b1.warning, "cache_contradiction");
  assert.equal("zero" in b1, false);
  clockNow += 11_000;
  const b2 = await body(await handleApi(req(path), env));
  assert.equal(b2.warning, "cache_contradiction");
  assert.equal(statCalls(f).length, 2, "矛盾结果不能进 60 秒零消耗缓存");
});

// F1（修复轮 2）：矛盾结果在 10 秒短缓存命中时也必须保留 warning 且 complete=false，
// 不能被命中路径的「full 按本次窗口重算」洗成完整（只降不升）。
test("矛盾结果 10 秒内二次请求：complete=false + warning 保持，缓存不能把它洗成完整", async () => {
  const clockNow = { now: 1_000_000 };
  __setShortCacheClockForTests(() => clockNow.now);
  try {
    const f = stub(defaultHandlers({ "/api/log/self/stat": () => J({ success: true, data: { quota: 0 } }) }));
    const env = { ...fullEnv(f), DB: memDb({ dayRow: { n: 5, q: 120 } }).DB };
    await prime(env);
    const path = "/api/summary?day=2026-12-01&offset=480";
    const b1 = await body(await handleApi(req(path), env));
    assert.equal(b1.warning, "cache_contradiction");
    assert.equal(b1.complete, false);
    clockNow.now += 2_000; // 仍在 10 秒 TTL 内
    const b2 = await body(await handleApi(req(path), env));
    assert.equal(b2.source, "live", "仍由 10 秒短缓存应答");
    assert.equal(b2.warning, "cache_contradiction", "矛盾判定不得在命中时消失");
    assert.equal(b2.complete, false, "命中缓存不得把矛盾结果抬成 complete=true");
    assert.equal(statCalls(f).length, 1, "10 秒内命中缓存，不重复回源");
  } finally {
    __setShortCacheClockForTests(null);
  }
});

// ---- 可靠性与覆盖 ----

test("异常路径不缓存：连续两次上游 5xx 都重新回源", async () => {
  const f = stub(defaultHandlers({ "/api/log/self/stat": () => new Response("{}", { status: 500 }) }));
  const env = fullEnv(f);
  await prime(env);
  const path = "/api/summary?day=2026-12-01&offset=480";
  let res = await handleApi(req(path), env);
  assert.equal(res.status, 502);
  res = await handleApi(req(path), env);
  assert.equal(res.status, 502);
  assert.equal(statCalls(f).length, 2);
});

test("短缓存读写故障静默回退：请求仍 200", async () => {
  const fake = fakeCache({ matchThrows: true, putThrows: true });
  const f = stub(defaultHandlers());
  const env = { ...fullEnv(f), __cache: fake };
  await prime(env);
  const today = localDayString(now(), 0);
  const res = await handleApi(req(`/api/summary?day=${today}&offset=0`), env);
  assert.equal(res.status, 200);
  assert.equal((await body(res)).source, "live");
});

test("名字检查从 ok 变 missing：10 秒命中仍强制 complete=false + warning", async () => {
  let missing = false;
  const f = stub(
    defaultHandlers({
      "/api/token/search": (q) =>
        J({ success: true, data: { items: [{ name: missing ? "old-name" : q.get("keyword") }], total: 1 } }),
    }),
  );
  const env = fullEnv(f); // 无 D1：闭日也只能走短缓存
  await prime(env);
  const path = "/api/summary?day=2026-12-01&offset=480";
  const b1 = await body(await handleApi(req(path), env));
  assert.equal(b1.complete, true);
  missing = true;
  __clearTokenNameCache();
  const b2 = await body(await handleApi(req(path), env));
  assert.equal(b2.source, "live", "仍由短缓存应答");
  assert.equal(b2.complete, false, "缓存不能把可信度标注抬高");
  assert.equal(b2.warning, "stale_token_name");
  assert.equal(statCalls(f).length, 1);
});

test("名字从 missing 恢复为 ok：命中 10 秒短缓存也不得继续带 stale_token_name，complete 重算", async () => {
  let missing = true;
  const f = stub(
    defaultHandlers({
      "/api/token/search": (q) =>
        J({ success: true, data: { items: [{ name: missing ? "old-name" : q.get("keyword") }], total: 1 } }),
    }),
  );
  const env = fullEnv(f);
  const path = "/api/summary?day=2026-12-01&offset=480";
  const b1 = await body(await handleApi(req(path), env));
  assert.equal(b1.complete, false);
  assert.equal(b1.warning, "stale_token_name");
  missing = false;
  __clearTokenNameCache();
  const b2 = await body(await handleApi(req(path), env));
  assert.equal(b2.source, "live", "仍由短缓存应答");
  assert.equal(statCalls(f).length, 1, "命中缓存不回源");
  assert.equal(b2.warning, undefined, "写入时 missing 留下的 warning 不得沿用");
  assert.equal(b2.complete, true, "名字恢复 ok 后，闭日 full 条目按本次口径重算为完整");
});

test("trend 批量缓存：full 且名字 missing 时不读不写，ok→missing 不得继续 complete:true", async () => {
  let missing = false;
  const fake = fakeCache();
  const f = stub(
    defaultHandlers({
      "/api/token/search": (q) =>
        J({ success: true, data: { items: [{ name: missing ? "old-name" : q.get("keyword") }], total: 1 } }),
    }),
  );
  const clockNow = { now: 1_000_000 };
  __setShortCacheClockForTests(() => clockNow.now);
  try {
    const env = { ...fullEnv(f), DB: memDb().DB, __cache: fake };
    await prime(env);
    const end = new Date(Date.parse(`${localDayString(now(), 480)}T00:00:00Z`) - 86400000).toISOString().slice(0, 10);
    const path = `/api/trend?days=2&offset=480&end=${end}`;
    const b1 = await body(await handleApi(req(path), env));
    assert.equal(b1.mode, "full");
    assert.ok([...fake.store.keys()].some((k) => k.includes("/v1/trend-batch/")), "ok 名字时写批量缓存");
    // ok→missing：10 秒内再来必须绕过批量缓存（名字可信度变了），重新回源且不标完整
    missing = true;
    __clearTokenNameCache();
    __clearShortCaches("summary-short", "summary-zero"); // 只验证批量缓存这一层
    fake.store.clear();
    const statBefore = statCalls(f).length;
    const b2 = await body(await handleApi(req(path), env));
    assert.ok(statCalls(f).length > statBefore, "missing 时不得命中批量缓存");
    for (const e of b2.series) {
      if (e.error) continue;
      assert.equal(e.complete, false, "ok→missing 不得继续 complete:true");
      assert.equal(e.warning, "stale_token_name");
    }
    assert.ok(![...fake.store.keys()].some((k) => k.includes("/v1/trend-batch/")), "missing 时不写批量缓存");
  } finally {
    __setShortCacheClockForTests(null);
  }
});

test("logs 首页缓存：full 名字 missing 时绕过缓存回源（ok 时写入的缓存不喂给 missing）", async () => {
  let missing = false;
  const f = stub(
    defaultHandlers({
      "/api/token/search": (q) =>
        J({ success: true, data: { items: [{ name: missing ? "old-name" : q.get("keyword") }], total: 1 } }),
    }),
  );
  const env = fullEnv(f); // 无 DB：只看短缓存
  const pages = () => f.calls.filter((c) => c.path === "/api/log/self" && c.q.token_name).length;
  const b1 = await body(await handleApi(req("/api/logs?p=1"), env));
  assert.equal(b1.rows.length, 1);
  assert.equal(pages(), 1);
  // 同名 15 秒内再请求（名字仍 ok）：命中首页缓存
  await handleApi(req("/api/logs?p=1"), env);
  assert.equal(pages(), 1, "ok 状态命中首页缓存");
  missing = true;
  __clearTokenNameCache();
  await handleApi(req("/api/logs?p=1"), env);
  assert.equal(pages(), 2, "missing 时必须绕过缓存回源");
});

test("短缓存键与值都不含明文凭据（sk / 管理令牌）", async () => {
  const fake = fakeCache();
  const f = stub(defaultHandlers());
  const env = { ...fullEnv(f), DB: memDb().DB, __cache: fake };
  await prime(env);
  await handleApi(req("/api/summary?day=2026-12-01&offset=480"), env);
  await handleApi(req("/api/logs?p=1"), env);
  // end 只能是客户端今天 ±1 天：取 offset 480 的昨天（闭日）
  const end = new Date(Date.parse(`${localDayString(now(), 480)}T00:00:00Z`) - 86400000).toISOString().slice(0, 10);
  await handleApi(req(`/api/trend?days=2&offset=480&end=${end}`), env);
  assert.ok(fake.store.size > 0);
  const dump = JSON.stringify([...fake.store.entries()]);
  assert.ok(!dump.includes(SK), "缓存键/值里不允许出现明文 sk");
  assert.ok(!dump.includes(OWNER), "缓存键/值里不允许出现管理令牌");
  for (const key of fake.store.keys()) {
    assert.match(key, /^https:\/\/relay-usage-shortcache\.invalid\/v1\/[a-z0-9-]+\/[0-9a-f]{64}(?:\|[\d*]+)?$/, key);
  }
});

test("降级后的 limited 请求不复用 full 键的缓存（mode 进键）", async () => {
  const f = stub(defaultHandlers());
  const env = fullEnv(f);
  await prime(env);
  const path = "/api/summary?day=2026-12-01&offset=480";
  const b1 = await body(await handleApi(req(path), env));
  assert.equal(b1.mode, "full");
  assert.equal(b1.complete, true);
  // 管理令牌失效：名字扫描未命中缓存时 401 → 本次降级 limited
  __clearTokenNameCache();
  f.calls.length = 0;
  const f2 = stub(
    defaultHandlers({
      "/api/token/search": () => new Response("{}", { status: 401 }),
      "/api/log/token": () => J({ success: true, data: [{ ...LOG_ROW }] }),
    }),
  );
  const env2 = { ...env, __fetch: f2 };
  const b2 = await body(await handleApi(req(path), env2));
  assert.equal(b2.mode, "limited");
  assert.equal(b2.limitedReason, "token_unavailable");
  assert.equal(b2.complete, false, "降级请求不能吃 full 的完整缓存");
  assert.ok(f2.calls.length > 0, "降级请求必须自己回源");
});

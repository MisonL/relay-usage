// test/routes-logs-dedup.test.js — full 明细首页写库去重（2026-12-09）：
// 回源页首行 rowKey 与 D1 最新行一致时跳过写库；有新行必须写；D1 读取失败退回写库；
// 读失败不影响响应。用假时钟越过 15 秒首页短缓存，单独验证写库路径。
import test from "node:test";
import assert from "node:assert/strict";
import { handleApi } from "../src/routes.js";
import { __clearIdentityCaches } from "../src/lib/identity.js";
import { __clearTokenNameCache } from "../src/lib/tokenname.js";
import { __clearShortCaches, __setShortCacheClockForTests } from "../src/lib/shortcache.js";

const SITE = "https://acct.example.com";
const SK = "sk-demo-key";
const OWNER = "OWNER-ADMIN-TOKEN";

const J = (obj, status = 200) => new Response(JSON.stringify(obj), { status });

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
  id: 11, created_at: 1764518400, type: 2, model_name: "deepseek-chat", group: "g1", quota: 1200,
  prompt_tokens: 100, completion_tokens: 50, use_time: 3, is_stream: true, request_id: "req-1",
  user_id: 7, token_id: 42, token_name: "my-key",
  other: JSON.stringify({ status_code: 200 }),
};

function defaultHandlers(extra = {}) {
  return {
    "/api/log/token": () => J({ success: true, data: [{ ...LOG_ROW }] }),
    "/api/log/self": (q) => {
      if (q.has("type") || q.has("group")) return J({ success: true, data: { items: [], page: 1, page_size: 1, total: 0 } });
      return J({ success: true, data: { items: [{ ...LOG_ROW }], page: Number(q.get("p") || 1), page_size: 100, total: 1 } });
    },
    "/api/log/self/export": () => new Response("no", { status: 404 }),
    "/api/log/self/stat": () => J({ success: true, data: { quota: 0 } }),
    "/api/token/search": (q) => J({ success: true, data: { items: [{ name: q.get("keyword") }], total: 1 } }),
    "/api/usage/token/": () => J({ success: true, data: {} }),
    ...extra,
  };
}

const req = (path) =>
  new Request(`https://worker.test${path}`, { headers: { "X-Strait-Site": SITE, "X-Strait-Key": SK } });
const fullEnv = (fetch, extra = {}) => ({ __fetch: fetch, SITE_TOKENS: JSON.stringify({ [SITE]: [{ token: OWNER, userId: 7 }] }), ...extra });
const body = async (res) => await res.json();

// 内存假 D1：latest 供 readLatestRow 返回 {ts, row_key}；latestThrows 模拟读失败；
// existing 是 rowExists 点查能命中的 rowKey 集合（模拟 D1 里已有哪些行）。
function memDb({ latest = null, latestThrows = false, existing = [] } = {}) {
  const writes = [];
  const firsts = [];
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
          firsts.push({ sql, args: stmt.args });
          if (sql.includes("ORDER BY created_at DESC, row_key DESC LIMIT 1")) {
            if (latestThrows) throw new Error("d1 read failed");
            return latest;
          }
          if (sql.includes("SELECT 1 AS hit")) {
            return existing.includes(String(stmt.args[3])) ? { hit: 1 } : null;
          }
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
  return { DB: db, writes, firsts };
}

const rowWrites = (writes) => writes.filter((w) => w.sql.includes("INSERT INTO log_rows"));

// 越过 15 秒首页短缓存：clock 前进后再请求，确保每次请求都真的回源+走写库路径。
function advance(clock, ms) {
  clock.now += ms;
}

test.beforeEach(() => {
  __clearIdentityCaches();
  __clearTokenNameCache();
  __clearShortCaches();
  __setShortCacheClockForTests(null);
});

test("同一页第二次请求不再写库（首行 rowKey 与 D1 最新行一致）", async () => {
  const clock = { now: 1_000_000 };
  __setShortCacheClockForTests(() => clock.now);
  const f = stub(defaultHandlers());
  const db = memDb();
  const env = fullEnv(f, { DB: db.DB });
  let res = await handleApi(req("/api/logs?p=1"), env);
  assert.equal(res.status, 200);
  assert.equal(rowWrites(db.writes).length, 1, "首次请求应写库");
  assert.ok(db.firsts.some((q) => q.sql.includes("ORDER BY created_at DESC, row_key DESC LIMIT 1")), "先去 D1 查最新行");
  // 模拟 D1 里已经有这一行：最新 rowKey = req-1
  const db2 = memDb({ latest: { ts: LOG_ROW.created_at, row_key: "req-1" } });
  advance(clock, 16_000);
  res = await handleApi(req("/api/logs?p=1"), { ...env, DB: db2.DB });
  assert.equal(res.status, 200);
  assert.equal((await body(res)).rows.length, 1);
  assert.equal(rowWrites(db2.writes).length, 0, "同一页没有新行时跳过写库");
});

test("首行是新行时必须写库", async () => {
  const clock = { now: 1_000_000 };
  __setShortCacheClockForTests(() => clock.now);
  const f = stub(defaultHandlers());
  const db = memDb({ latest: { ts: LOG_ROW.created_at - 5000, row_key: "old-req" } });
  const env = fullEnv(f, { DB: db.DB });
  await handleApi(req("/api/logs?p=1"), env);
  assert.equal(rowWrites(db.writes).length, 1, "首行与 D1 最新行不同，必须写");
  // 再请求一次（越过缓存）：D1 最新行仍是 old-req → 仍要写（真实环境靠 ON CONFLICT 去重）
  advance(clock, 16_000);
  await handleApi(req("/api/logs?p=1"), env);
  assert.equal(rowWrites(db.writes).length, 2);
});

test("D1 读失败不影响响应，退回写库", async () => {
  const clock = { now: 1_000_000 };
  __setShortCacheClockForTests(() => clock.now);
  const warnings = [];
  const orig = console.warn;
  console.warn = (...a) => warnings.push(a.join(" "));
  try {
    const f = stub(defaultHandlers());
    const db = memDb({ latestThrows: true });
    const res = await handleApi(req("/api/logs?p=1"), fullEnv(f, { DB: db.DB }));
    assert.equal(res.status, 200);
    assert.equal((await body(res)).rows.length, 1);
    assert.equal(rowWrites(db.writes).length, 1, "读失败要退回原写库路径");
    assert.ok(warnings.some((w) => w.includes("readLatestRow")), "读失败应留下 warn");
  } finally {
    console.warn = orig;
  }
});

// 有状态的假 D1：batch 写入会把「最新行」记到 state（模拟真实 D1 的可读回写）。
// 读最新行时先在「读屏障」等待：两个并发读必须都到齐才一起返回（快照在读之前取），
// 确定性地复现「两个请求都读到旧水位」的竞态；串行化后只有一个读，屏障按超时兜底返回。
function statefulDb({ barrierMs = 30 } = {}) {
  const state = { latest: null };
  const writes = [];
  let pending = [];
  const barrier = () =>
    new Promise((resolve) => {
      const timer = setTimeout(resolve, barrierMs);
      pending.push(() => {
        clearTimeout(timer);
        resolve();
      });
      if (pending.length >= 2) {
        const all = pending;
        pending = [];
        for (const release of all) release();
      }
    });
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
          if (sql.includes("ORDER BY created_at DESC, row_key DESC LIMIT 1")) {
            const snapshot = state.latest; // 快照在读屏障之前：并发读都看到写之前的水位
            await barrier();
            return snapshot ? { ts: snapshot.ts, row_key: snapshot.rowKey } : null;
          }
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
      writes.push(...stmts.map((st) => ({ sql: st.sql, args: st.args })));
      for (const st of stmts) {
        if (!st.sql.includes("INSERT INTO log_rows")) continue;
        const ts = Number(st.args[4]);
        const rowKey = String(st.args[3]);
        if (!state.latest || ts > state.latest.ts || (ts === state.latest.ts && rowKey > state.latest.rowKey)) {
          state.latest = { ts, rowKey };
        }
      }
      return [];
    },
  };
  return { DB: db, writes, state };
}

test("两个并发 p=1 请求：模块级 in-flight 串行化，只发生一次写库", async () => {
  const f = stub(defaultHandlers());
  const db = statefulDb();
  const env = fullEnv(f, { DB: db.DB });
  const [r1, r2] = await Promise.all([
    handleApi(req("/api/logs?p=1"), env),
    handleApi(req("/api/logs?p=1"), env),
  ]);
  assert.equal(r1.status, 200);
  assert.equal(r2.status, 200);
  assert.equal(rowWrites(db.writes).length, 1, "两个并发首页请求只应产生一次 batch（第二个等第一个写完后按新水位跳过）");
});

test("串行化不牺牲新行：并发后第一行变化的下一次请求仍要写库", async () => {
  const clock = { now: 1_000_000 };
  __setShortCacheClockForTests(() => clock.now);
  const f = stub(defaultHandlers());
  const db = statefulDb();
  const env = fullEnv(f, { DB: db.DB });
  await Promise.all([handleApi(req("/api/logs?p=1"), env), handleApi(req("/api/logs?p=1"), env)]);
  assert.equal(rowWrites(db.writes).length, 1);
  // 新行出现：首行 rowKey 变化 → 必须写
  const db2 = statefulDb();
  db2.state.latest = { ts: LOG_ROW.created_at - 1000, rowKey: "older-req" };
  advance(clock, 16_000);
  await handleApi(req("/api/logs?p=1"), { ...env, DB: db2.DB });
  assert.equal(rowWrites(db2.writes).length, 1, "首行是新行时必须写库");
});

test("导出与 p>1 不做首行去重（照常写库）", async () => {
  const f = stub(defaultHandlers());
  const db = memDb({ latest: { ts: LOG_ROW.created_at, row_key: "req-1" } });
  const env = fullEnv(f, { DB: db.DB });
  await handleApi(req("/api/logs?p=2"), env);
  assert.equal(rowWrites(db.writes).length, 1, "p=2 不去重");
  assert.ok(!db.firsts.some((q) => q.sql.includes("ORDER BY created_at DESC, row_key DESC LIMIT 1")), "p=2 不查最新行");
  const db2 = memDb({ latest: { ts: LOG_ROW.created_at, row_key: "req-1" } });
  await handleApi(req("/api/export?p=1"), fullEnv(stub(defaultHandlers()), { DB: db2.DB }));
  assert.equal(rowWrites(db2.writes).length, 1, "导出不去重");
});

// ---- F3（修复轮 2）：首行匹配只说明页首写过，尾部缺失必须补写 ----

// 多行首页：req-1（最新）… req-3（最旧）。
const PAGE_ROWS = ["req-1", "req-2", "req-3"].map((id, i) => ({
  ...LOG_ROW,
  request_id: id,
  created_at: LOG_ROW.created_at - i * 10,
}));
const pageHandlers = () => ({
  "/api/log/self": (q) => {
    if (q.has("type") || q.has("group")) return J({ success: true, data: { items: [], page: 1, page_size: 1, total: 0 } });
    return J({ success: true, data: { items: PAGE_ROWS, page: 1, page_size: 100, total: PAGE_ROWS.length } });
  },
});

test("上次批写只落了首行（后续批次失败）：下次首页首行匹配也要补写尾部", async () => {
  const clock = { now: 1_000_000 };
  __setShortCacheClockForTests(() => clock.now);
  const f = stub(defaultHandlers(pageHandlers()));
  // D1 里只有首行 req-1（模拟上次 writeLogRows 第一批成功后失败）：
  // latest 匹配首行，但本页最旧行 req-3 不在 D1 → 必须补写。
  const db = memDb({ latest: { ts: LOG_ROW.created_at, row_key: "req-1" }, existing: ["req-1"] });
  const env = fullEnv(f, { DB: db.DB });
  await handleApi(req("/api/logs?p=1"), env);
  assert.equal(rowWrites(db.writes).length, PAGE_ROWS.length, "尾部缺失时不得跳过写库（整页 3 行都要补写）");
  assert.ok(db.firsts.some((q) => q.sql.includes("SELECT 1 AS hit")), "必须点查本页最旧行是否已入库");
});

test("整页都在 D1（首行匹配最新行且最旧行存在）：照常跳过写库", async () => {
  const clock = { now: 1_000_000 };
  __setShortCacheClockForTests(() => clock.now);
  const f = stub(defaultHandlers(pageHandlers()));
  const db = memDb({ latest: { ts: LOG_ROW.created_at, row_key: "req-1" }, existing: ["req-1", "req-3"] });
  const env = fullEnv(f, { DB: db.DB });
  await handleApi(req("/api/logs?p=1"), env);
  assert.equal(rowWrites(db.writes).length, 0, "整页已入库时跳过写库");
  // 越过首页短缓存再请求一次：仍跳过（不是只有第一次命中才去重）
  advance(clock, 16_000);
  await handleApi(req("/api/logs?p=1"), env);
  assert.equal(rowWrites(db.writes).length, 0);
});

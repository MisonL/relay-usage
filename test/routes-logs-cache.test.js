// test/routes-logs-cache.test.js — 明细入库与 /api/logs?day= 纯缓存回读：
// live 每页写入原始行、?day= 零上游调用、modelName 进 SQL、无缓存/无 DB 回 source:"none"。
import test from "node:test";
import assert from "node:assert/strict";
import { handleApi } from "../src/routes.js";
import { __clearIdentityCaches } from "../src/lib/identity.js";
import { __clearTokenNameCache } from "../src/lib/tokenname.js";
import { openD1 } from "./helpers/sqlite-d1.js";
import { __clearShortCaches } from "../src/lib/shortcache.js";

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
  id: 11, created_at: 1764518400, type: 2, model_name: "deepseek-chat", group: "g1", quota: 1200,
  prompt_tokens: 100, completion_tokens: 50, use_time: 3, is_stream: true, request_id: "req-1",
  user_id: 7, username: "owner", token_id: 42, token_name: "my-key",
  other: JSON.stringify({ frt: 800, status_code: 200, cache_tokens: 30, request_path: "/v1/chat/completions" }),
};

function defaultHandlers(extra = {}) {
  return {
    "/api/log/token": () => J({ success: true, data: [{ ...LOG_ROW }] }),
    "/api/log/self": (q) => {
      if (q.has("type") || q.has("group")) return J({ success: true, data: { items: [], page: 1, page_size: 1, total: 0 } });
      return J({ success: true, data: { items: [{ ...LOG_ROW }], page: Number(q.get("p") || 1), page_size: 100, total: 120 } });
    },
    "/api/log/self/export": () => new Response("no", { status: 404 }),
    "/api/log/self/stat": () => J({ success: true, data: { quota: 0 } }),
    "/api/token/search": (q) => J({ success: true, data: { items: [{ name: q.get("keyword") }], total: 1 } }),
    "/api/usage/token/": () => J({ success: true, data: { name: "my-key", total_granted: 0, total_used: 0, total_available: 0, unlimited_quota: false, expires_at: 0 } }),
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

// 内存假 D1：daily 读取按 readDaily 的绑定参数 [site, tokenId, offsetMin, day] 键控；
// COUNT 返回 logTotal；明细列表按 LIMIT/OFFSET 从 logRows 切页（越界返回空页）；
// MAX(created_at) 返回 maxTs（水位）。batchThrows 模拟写库失败。
function memDb({ daily = null, logTotal = 0, logRows = [], maxTs = null, batchThrows = false } = {}) {
  const dailyGet = (args) => {
    if (!daily) return null;
    const key = JSON.stringify(args);
    return Object.prototype.hasOwnProperty.call(daily, key) ? daily[key] : null;
  };
  const writes = [];
  const reads = [];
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
          if (sql.includes("FROM daily")) return dailyGet(stmt.args);
          if (sql.includes("MAX(created_at)")) return maxTs === null ? null : { ts: maxTs };
          if (sql.includes("COUNT(*)")) return { n: logTotal };
          return null;
        },
        async run() {
          writes.push({ sql, args: stmt.args });
          return { meta: { changes: 1 } };
        },
        async all() {
          reads.push({ sql, args: stmt.args });
          // 末两个绑定是 pageSize、offset：模拟真实 D1 的 LIMIT/OFFSET。
          const offset = Number(stmt.args[stmt.args.length - 1]) || 0;
          const limit = Number(stmt.args[stmt.args.length - 2]);
          const page = offset >= logRows.length ? [] : logRows.slice(offset, Number.isFinite(limit) ? offset + limit : undefined);
          return { results: page, meta: {} };
        },
      };
      return stmt;
    },
    async batch(stmts) {
      if (batchThrows) throw new Error("d1 batch failed");
      writes.push(...stmts.map((s) => ({ sql: s.sql, args: s.args })));
      return [];
    },
  };
  return { DB: db, writes, reads, firsts };
}

const rowWrites = (writes) => writes.filter((w) => w.sql.includes("INSERT INTO log_rows"));

async function prime(env, method = "POST") {
  await handleApi(req("/api/session", { method }), env);
  env.__fetch.calls.length = 0;
}

const D1_ROW = {
  created_at: 1764518400, type: 2, model_name: "deepseek-chat", grp: "g1", quota: 1200,
  prompt_tokens: 100, completion_tokens: 50, cache_tokens: 30, use_time: 3, is_stream: 1,
  path: "/v1/chat/completions", status_code: 200,
};

// 键控 daily 种子：只对 [site, tokenId, offsetMin, day] 完全匹配的读取返回该行。
const dailyAt = (row, { site = SITE, uid = 7, tokenId = 42, offsetMin = 480, day = "2026-12-01" } = {}) => ({
  [JSON.stringify([site, uid, tokenId, offsetMin, day])]: row,
});

test.beforeEach(() => {
  __clearIdentityCaches();
  __clearTokenNameCache();
  // 首页 15 秒短缓存也要清：不同用例共用同一 site/sk/日，跨用例命中会吞掉本应发生的 D1 写。
  __clearShortCaches();
});

test("live(full)：两页各写库一次，用的是含 request_id 的原始行", async () => {
  const f = stub(defaultHandlers());
  const db = memDb();
  const env = { ...fullEnv(f), DB: db.DB };
  await handleApi(req("/api/logs?p=1"), env);
  await handleApi(req("/api/logs?p=2"), env);
  const writes = rowWrites(db.writes);
  assert.equal(writes.length, 2);
  for (const w of writes) {
    assert.match(w.sql, /ON CONFLICT\(site, uid, token_id, row_key\) DO NOTHING/);
    assert.equal(w.args[0], SITE);
    assert.equal(w.args[1], 7); // uid
    assert.equal(w.args[2], 42);
    assert.equal(w.args[3], "req-1"); // trimLogRow 会丢掉 request_id，能写进去说明用的是原始行
  }
});

test("live(full)：分页/导出不使用水位，早于最新窗口的旧行也入库", async () => {
  const f = stub(defaultHandlers());
  const db = memDb({ maxTs: 2000000000 });
  const env = { ...fullEnv(f), DB: db.DB };
  await handleApi(req("/api/logs?p=2"), env);
  assert.equal(rowWrites(db.writes).length, 1, "full 分页即使行很旧也要入库");
  assert.ok(!db.firsts.some((q) => q.sql.includes("MAX(created_at)")), "full 明细不应查水位");

  const db2 = memDb({ maxTs: 2000000000 });
  await handleApi(req("/api/export?p=2"), { ...fullEnv(stub(defaultHandlers())), DB: db2.DB });
  assert.equal(rowWrites(db2.writes).length, 1, "full 导出同样不使用水位");
});

test("live(limited)：重复请求按水位去重，不再产生新 batch", async () => {
  const f = stub(defaultHandlers());
  const db = memDb({ maxTs: 2000000000 });
  await handleApi(req("/api/logs"), { ...limitedEnv(f), DB: db.DB });
  assert.ok(db.firsts.some((q) => q.sql.includes("MAX(created_at)")), "limited 明细应先查水位");
  assert.equal(rowWrites(db.writes).length, 0);
});

test("export(limited)：切片不使用水位，旧分片也入库", async () => {
  const rows = Array.from({ length: 5 }, (_, i) => ({ ...LOG_ROW, id: 100 + i, request_id: `x${i}` }));
  const db = memDb({ maxTs: 2000000000 });
  const env = { ...limitedEnv(stub(defaultHandlers({ "/api/log/token": () => J({ success: true, data: rows }) }))), DB: db.DB };
  await handleApi(req("/api/export?p=1"), env);
  assert.equal(rowWrites(db.writes).length, 5);
});

test("真实 SQLite：full 第 1、2 页各 100 行都落库（水位不误伤老页）", async () => {
  const mk = (base, tsBase) =>
    Array.from({ length: 100 }, (_, i) => ({ ...LOG_ROW, request_id: `p${base}-${i}`, created_at: tsBase + i }));
  const f = stub(
    defaultHandlers({
      "/api/log/self": (q) => {
        if (q.has("type") || q.has("group")) return J({ success: true, data: { items: [], page: 1, page_size: 1, total: 0 } });
        const p = Number(q.get("p") || 1);
        // 第 2 页是更早的历史行（比第 1 页早约 100 天）
        return J({ success: true, data: { items: p === 2 ? mk(2, 1600000000) : mk(1, 1700000000), page: p, page_size: 100, total: 200 } });
      },
    }),
  );
  const { DB, raw } = openD1();
  const env = { ...fullEnv(f), DB };
  await handleApi(req("/api/logs?p=1"), env);
  await handleApi(req("/api/logs?p=2"), env);
  const n = raw.prepare("SELECT COUNT(*) AS n FROM log_rows WHERE site = ? AND token_id = ?").get(SITE, 42);
  assert.equal(Number(n.n), 200, "两页共 200 行都应入库");
});

test("冷缓存 full /api/logs：页面请求遇到一次 429 重试后仍 200，总上游 ≤10", async () => {
  let pageCalls = 0;
  const self = (q) => {
    if (q.get("token_name")) {
      pageCalls += 1;
      if (pageCalls === 1) return new Response("{}", { status: 429, headers: { "retry-after": "0" } });
      return J({ success: true, data: { items: [{ ...LOG_ROW }], page: Number(q.get("p") || 1), page_size: 100, total: 1 } });
    }
    if (q.has("type") || q.has("group")) return J({ success: true, data: { items: [], page: 1, page_size: 1, total: 0 } });
    return J({ success: true, data: { items: [{ ...LOG_ROW }], page: 1, page_size: 100, total: 1 } });
  };
  const f = stub(defaultHandlers({ "/api/log/self": self }));
  const res = await handleApi(req("/api/logs?p=1"), fullEnv(f)); // 冷缓存：identity + 能力探测 + 名字扫描都现跑
  assert.equal(res.status, 200);
  const b = await body(res);
  assert.equal(b.rows.length, 1);
  assert.equal(pageCalls, 2, "429 后应重试一次");
  assert.ok(f.calls.length <= 10, `上游调用 ${f.calls.length} 次，超过单请求预算`);
});

test("full 明细/导出加同名密钥门禁：duplicate → 409，不调用 /api/log/self", async () => {
  const dup = () => J({ success: true, data: { items: [{ name: "my-key" }, { name: "my-key" }], total: 2 } });
  const f = stub(defaultHandlers({ "/api/token/search": dup }));
  const env = { ...fullEnv(f) };
  await prime(env); // 预热 identity/caps/名字缓存，门禁应命中缓存
  let res = await handleApi(req("/api/logs?p=1"), env);
  assert.equal(res.status, 409);
  assert.deepEqual(await body(res), { error: "ambiguous_token_name" });
  res = await handleApi(req("/api/export?p=1"), env);
  assert.equal(res.status, 409);
  assert.deepEqual(await body(res), { error: "ambiguous_token_name" });
  assert.ok(!f.calls.some((c) => c.path.startsWith("/api/log/self")), "拒答前不应拉明细");
});

test("重名在搜索第 2 页：/api/logs 与 /api/export 都 409，不拉明细", async () => {
  const secondPageDup = () => J({ success: true, data: { items: [{ name: "my-key" }], total: 2 } }); // 两页各一个同名
  for (const path of ["/api/logs?p=1", "/api/export?p=1"]) {
    __clearIdentityCaches();
    __clearTokenNameCache();
    const f = stub(defaultHandlers({ "/api/token/search": secondPageDup }));
    const res = await handleApi(req(path), fullEnv(f)); // 冷缓存：名字扫描必须现跑 2 页
    assert.equal(res.status, 409, path);
    assert.deepEqual(await body(res), { error: "ambiguous_token_name" }, path);
    assert.ok(!f.calls.some((c) => c.path === "/api/log/self" && c.q.token_name), `${path}: 拒答前不应拉明细`);
    assert.equal(f.calls.filter((c) => c.path === "/api/token/search").length, 2, `${path}: 应扫到第 2 页`);
  }
});

test("live(limited)：明细成功返回后同样入库", async () => {
  const f = stub(defaultHandlers());
  const db = memDb();
  const env = { ...limitedEnv(f), DB: db.DB };
  await handleApi(req("/api/logs"), env);
  assert.equal(rowWrites(db.writes).length, 1);
});

test("?day=：只读 D1，零上游调用，行形状与 live 一致", async () => {  const f = stub(defaultHandlers());
  const db = memDb({ logTotal: 3, logRows: [{ ...D1_ROW }] });
  const env = { ...limitedEnv(f), DB: db.DB };
  await prime(env);
  const res = await handleApi(req("/api/logs?day=2026-12-01&offset=480&p=1"), env);
  assert.equal(res.status, 200);
  const b = await body(res);
  assert.equal(f.calls.length, 0);
  assert.equal(b.source, "cache");
  assert.equal(b.day, "2026-12-01");
  assert.equal(b.mode, "limited");
  assert.equal(b.page, 1);
  assert.equal(b.pageSize, 50);
  assert.equal(b.total, 3);
  assert.deepEqual(b.coverage, { scope: "cached_day", rows: 3 });
  assert.deepEqual(b.rows, [
    {
      created_at: 1764518400, type: 2, model_name: "deepseek-chat", group: "g1", quota: 1200,
      prompt_tokens: 100, completion_tokens: 50, cache_tokens: 30, use_time: 3, is_stream: true,
      request_path: "/v1/chat/completions", status_code: 200,
    },
  ]);
  const list = db.reads.find((r) => r.sql.includes("FROM log_rows"));
  const start = Math.floor(Date.parse("2026-12-01T00:00:00Z") / 1000) - 480 * 60;
  assert.deepEqual(list.args, [SITE, 7, 42, start, start + 86399, 50, 0]);
});

test("?day=(full)：纯缓存回读标 modeVerified:false，不参与前端模式改写", async () => {
  const f = stub(defaultHandlers());
  const db = memDb({ logTotal: 1, logRows: [{ ...D1_ROW }] });
  const env = { ...fullEnv(f), DB: db.DB };
  await prime(env);
  const b = await body(await handleApi(req("/api/logs?day=2026-12-01&offset=480&p=1"), env));
  assert.equal(b.source, "cache");
  assert.equal(b.mode, "full");
  assert.equal(b.modeVerified, false, "纯缓存回读没有验证过管理令牌");
  assert.equal(f.calls.length, 0);
});

test("?day= + modelName：过滤条件下推进 SQL", async () => {
  const f = stub(defaultHandlers());
  const db = memDb({ logTotal: 1, logRows: [{ ...D1_ROW }] });
  const env = { ...limitedEnv(f), DB: db.DB };
  await prime(env);
  const b = await body(await handleApi(req("/api/logs?day=2026-12-01&offset=480&p=2&modelName=deepseek-chat"), env));
  assert.equal(b.source, "cache");
  const list = db.reads.find((r) => r.sql.includes("FROM log_rows"));
  assert.match(list.sql, /model_name = \?6/);
  assert.equal(list.args[5], "deepseek-chat");
  assert.equal(list.args[6], 50);
  assert.equal(list.args[7], 50); // page 2 offset
});

test("?day= 无缓存：source=none，不冒充空数据也不回错误码", async () => {
  const f = stub(defaultHandlers());
  const env = { ...limitedEnv(f), DB: memDb({ logTotal: 0, logRows: [] }).DB };
  await prime(env);
  const res = await handleApi(req("/api/logs?day=2026-12-01&offset=0"), env);
  assert.equal(res.status, 200);
  const b = await body(res);
  assert.equal(b.source, "none");
  assert.deepEqual(b.rows, []);
  assert.equal(b.total, 0);
  assert.deepEqual(b.coverage, { scope: "cached_day", rows: 0 });
});

test("?day= 无 DB 绑定：同样 source=none，不报错", async () => {
  const f = stub(defaultHandlers());
  const env = limitedEnv(f);
  await prime(env);
  const res = await handleApi(req("/api/logs?day=2026-12-01&offset=0"), env);
  assert.equal(res.status, 200);
  const b = await body(res);
  assert.equal(b.source, "none");
  assert.equal(b.total, 0);
});

test("?day= 缓存读失败：source=error（HTTP 200），与「确实没有行」的 none 可区分", async () => {
  const f = stub(defaultHandlers());
  const brokenDb = {
    prepare() {
      throw new Error("d1 is down");
    },
  };
  const env = { ...limitedEnv(f), DB: brokenDb };
  await prime(env);
  const res = await handleApi(req("/api/logs?day=2026-12-01&offset=0"), env);
  assert.equal(res.status, 200);
  const b = await body(res);
  assert.equal(b.source, "error");
  assert.deepEqual(b.rows, []);
  assert.equal(b.total, 0);
});

test("export：full 页与 limited 切块成功后都入库", async () => {
  const f = stub(defaultHandlers());
  const db = memDb();
  const env = { ...fullEnv(f), DB: db.DB };
  await handleApi(req("/api/export?p=1"), env);
  assert.equal(rowWrites(db.writes).length, 1);

  const rows = Array.from({ length: 5 }, (_, i) => ({ ...LOG_ROW, id: 100 + i, request_id: `x${i}` }));
  const f2 = stub(defaultHandlers({ "/api/log/token": () => J({ success: true, data: rows }) }));
  const db2 = memDb();
  await handleApi(req("/api/export?p=1"), { ...limitedEnv(f2), DB: db2.DB });
  assert.equal(rowWrites(db2.writes).length, 5);
});

test("?day=：读取同日 daily 行给出 complete 与 rowsComplete（行数一致性）", async () => {
  const f = stub(defaultHandlers());
  const daily = { quota: 0, rows: 3, prompt_tokens: 0, completion_tokens: 0, cache_tokens: 0, complete: 1, synced_at: 100 };
  const full = { ...limitedEnv(f), DB: memDb({ daily: dailyAt(daily), logTotal: 3, logRows: [{ ...D1_ROW }] }).DB };
  await prime(full);
  let b = await body(await handleApi(req("/api/logs?day=2026-12-01&offset=480&p=1"), full));
  assert.equal(b.source, "cache");
  assert.equal(b.complete, true);
  assert.equal(b.rowsComplete, true); // daily.rows=3 === total=3

  __clearIdentityCaches();
  const f2 = stub(defaultHandlers());
  const partial = { ...limitedEnv(f2), DB: memDb({ daily: dailyAt({ ...daily, complete: 0 }), logTotal: 3, logRows: [{ ...D1_ROW }] }).DB };
  await prime(partial);
  b = await body(await handleApi(req("/api/logs?day=2026-12-01&offset=480&p=1"), partial));
  assert.equal(b.complete, false);
  assert.equal(b.rowsComplete, false, "配额不完整时行也不能标完整");

  __clearIdentityCaches();
  const f3 = stub(defaultHandlers());
  const noDaily = { ...limitedEnv(f3), DB: memDb({ daily: null, logTotal: 3, logRows: [{ ...D1_ROW }] }).DB };
  await prime(noDaily);
  b = await body(await handleApi(req("/api/logs?day=2026-12-01&offset=480&p=1"), noDaily));
  assert.equal(b.complete, false);
  assert.equal(b.rowsComplete, false);

  // full 的 daily 不记行数（rows=0）→ 行完整性一律 false；行数与 total 对不上也是 false
  for (const badDaily of [{ ...daily, rows: 0 }, { ...daily, rows: 2 }]) {
    __clearIdentityCaches();
    __clearTokenNameCache();
    const fx = stub(defaultHandlers());
    const envx = { ...limitedEnv(fx), DB: memDb({ daily: dailyAt(badDaily), logTotal: 3, logRows: [{ ...D1_ROW }] }).DB };
    await prime(envx);
    b = await body(await handleApi(req("/api/logs?day=2026-12-01&offset=480&p=1"), envx));
    assert.equal(b.rowsComplete, false, JSON.stringify(badDaily));
  }

  // limited 恰好 1000 行触顶、complete=0：行数与 total 对齐也不能冒充满行
  __clearIdentityCaches();
  __clearTokenNameCache();
  const f4 = stub(defaultHandlers());
  const capped = { ...daily, rows: 1000, complete: 0 };
  const envCap = { ...limitedEnv(f4), DB: memDb({ daily: dailyAt(capped), logTotal: 1000, logRows: [{ ...D1_ROW }] }).DB };
  await prime(envCap);
  b = await body(await handleApi(req("/api/logs?day=2026-12-01&offset=480&p=1"), envCap));
  assert.equal(b.rowsComplete, false, "1000 行且 complete=0 时不能标行完整");
});

test("?day= daily 按参数键控：seed 只有 offset=480 时，offset=0 的请求不命中", async () => {
  const f = stub(defaultHandlers());
  const daily = { quota: 0, rows: 3, prompt_tokens: 0, completion_tokens: 0, cache_tokens: 0, complete: 1, synced_at: 100 };
  const env = { ...limitedEnv(f), DB: memDb({ daily: dailyAt(daily), logTotal: 3, logRows: [{ ...D1_ROW }] }).DB };
  await prime(env);
  const b = await body(await handleApi(req("/api/logs?day=2026-12-01&offset=0&p=1"), env));
  assert.equal(b.source, "cache"); // 行本身仍来自 log_rows
  assert.equal(b.complete, false, "偏移不同的 daily 不能被当成同一天的缓存");
  assert.equal(b.rowsComplete, false);
});

test("?day= 超页：p=999 返回空页，但 total 与 source=cache 保持不变", async () => {
  const f = stub(defaultHandlers());
  const rows = Array.from({ length: 3 }, (_, i) => ({ ...D1_ROW, created_at: D1_ROW.created_at + i }));
  const env = { ...limitedEnv(f), DB: memDb({ logTotal: 3, logRows: rows }).DB };
  await prime(env);
  const b = await body(await handleApi(req("/api/logs?day=2026-12-01&offset=480&p=999"), env));
  assert.equal(b.source, "cache");
  assert.deepEqual(b.rows, []);
  assert.equal(b.total, 3);
  assert.equal(b.page, 999);
});

test("写库失败不影响响应：DB.batch 抛错时 /api/logs 与 /api/export 仍 200 且带行", async () => {
  const orig = console.warn;
  const warnings = [];
  console.warn = (...a) => warnings.push(a.join(" "));
  try {
    const f = stub(defaultHandlers());
    const env = { ...fullEnv(f), DB: memDb({ batchThrows: true }).DB };
    await prime(env);
    let res = await handleApi(req("/api/logs?p=1"), env);
    assert.equal(res.status, 200);
    let b = await body(res);
    assert.equal(b.rows.length, 1);
    assert.equal(b.rows[0].model_name, "deepseek-chat");

    __clearIdentityCaches();
    __clearTokenNameCache();
    const f2 = stub(defaultHandlers());
    const env2 = { ...fullEnv(f2), DB: memDb({ batchThrows: true }).DB };
    await prime(env2);
    res = await handleApi(req("/api/export?p=1"), env2);
    assert.equal(res.status, 200);
    b = await body(res);
    assert.equal(b.rows.length, 1);
    assert.equal(b.next, null);
    assert.ok(warnings.some((w) => w.includes("writeLogRows")), "写库失败应留下 warn，不能静默吞掉");
  } finally {
    console.warn = orig;
  }
});

test("?day= 的 day 非法 → 400 invalid_param，不查库", async () => {
  const f = stub(defaultHandlers());
  const db = memDb();
  const env = { ...limitedEnv(f), DB: db.DB };
  await prime(env);
  const res = await handleApi(req("/api/logs?day=2026-12-1&offset=0"), env);
  assert.equal(res.status, 400);
  assert.deepEqual(await body(res), { error: "invalid_param" });
  assert.equal(db.reads.length, 0);
});

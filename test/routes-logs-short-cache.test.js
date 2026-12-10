// test/routes-logs-short-cache.test.js — /api/logs 首页（p=1）15 秒短缓存（2026-12-09）：
// 命中直接返回原响应体、不再回源也不再写 D1；p>1 不缓存；键含 mode 与 modelName；
// 名字门禁先于缓存；异常路径不缓存；缓存故障静默回退。
import test from "node:test";
import assert from "node:assert/strict";
import { handleApi } from "../src/routes.js";
import { __clearIdentityCaches } from "../src/lib/identity.js";
import { __clearTokenNameCache } from "../src/lib/tokenname.js";
import { __clearShortCaches, __setShortCacheClockForTests } from "../src/lib/shortcache.js";
import { fakeCache } from "./helpers/fake-cache.js";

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
    "/api/log/self/stat": () => J({ success: true, data: { quota: 0 } }),
    "/api/token/search": (q) => J({ success: true, data: { items: [{ name: q.get("keyword") }], total: 1 } }),
    "/api/usage/token/": () =>
      J({ success: true, data: { name: "my-key", total_granted: 0, total_used: 0, total_available: 0, unlimited_quota: false, expires_at: 0 } }),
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

// 内存假 D1：latest 供 readLatestRow（无则 null）；batch 写入记录到 writes。
function memDb({ latest = null } = {}) {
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
          if (sql.includes("ORDER BY created_at DESC, row_key DESC LIMIT 1")) return latest;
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

const rowWrites = (writes) => writes.filter((w) => w.sql.includes("INSERT INTO log_rows"));
const pageCalls = (f) => f.calls.filter((c) => c.path === "/api/log/self" && c.q.token_name).length;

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

test("full 首页 15 秒缓存：第二次零上游、零 D1 写，响应原样", async () => {
  const f = stub(defaultHandlers());
  const db = memDb();
  const env = { ...fullEnv(f), DB: db.DB };
  await prime(env);
  const b1 = await body(await handleApi(req("/api/logs?p=1"), env));
  assert.equal(b1.rows.length, 1);
  assert.equal(pageCalls(f), 1);
  assert.equal(rowWrites(db.writes).length, 1);
  const b2 = await body(await handleApi(req("/api/logs?p=1"), env));
  assert.deepEqual(b2, b1);
  assert.equal(pageCalls(f), 1, "15 秒内不得重复回源");
  assert.equal(rowWrites(db.writes).length, 1, "命中路径不得写 D1");
});

test("15 秒到期后重新回源并写库", async () => {
  let clockNow = 1_000_000;
  __setShortCacheClockForTests(() => clockNow);
  const f = stub(defaultHandlers());
  const db = memDb();
  const env = { ...fullEnv(f), DB: db.DB };
  await prime(env);
  await handleApi(req("/api/logs?p=1"), env);
  assert.equal(pageCalls(f), 1);
  clockNow += 15_001;
  await handleApi(req("/api/logs?p=1"), env);
  assert.equal(pageCalls(f), 2, "15 秒后应重新回源");
});

test("p>1 不进首页缓存：两次 p=2 都回源", async () => {
  const f = stub(defaultHandlers());
  const env = { ...fullEnv(f), DB: memDb().DB };
  await prime(env);
  await handleApi(req("/api/logs?p=2"), env);
  await handleApi(req("/api/logs?p=2"), env);
  assert.equal(pageCalls(f), 2);
});

test("缓存键含 modelName：筛选与不筛选各自回源", async () => {
  const f = stub(defaultHandlers());
  const env = { ...fullEnv(f), DB: memDb().DB };
  await prime(env);
  await handleApi(req("/api/logs?p=1"), env);
  await handleApi(req("/api/logs?p=1&modelName=deepseek-chat"), env);
  assert.equal(pageCalls(f), 2);
  const filtered = f.calls.filter((c) => c.path === "/api/log/self" && c.q.model_name === "deepseek-chat");
  assert.equal(filtered.length, 1);
});

test("缓存键含 mode：full 的首页缓存不会返回给 limited 请求", async () => {
  const f = stub(defaultHandlers());
  const envFull = fullEnv(f);
  await prime(envFull);
  const envLimited = limitedEnv(f);
  const b1 = await body(await handleApi(req("/api/logs?p=1"), envFull));
  assert.equal(b1.mode, "full");
  const managedBefore = f.calls.filter((c) => c.path === "/api/log/self" && c.q.token_name).length;
  const tokenBefore = f.calls.filter((c) => c.path === "/api/log/token").length;
  const b2 = await body(await handleApi(req("/api/logs?p=1"), envLimited));
  assert.equal(b2.mode, "limited");
  assert.equal(f.calls.filter((c) => c.path === "/api/log/self" && c.q.token_name).length, managedBefore, "limited 不应打管理令牌接口");
  assert.equal(f.calls.filter((c) => c.path === "/api/log/token").length, tokenBefore + 1, "limited 必须自己取数");
});

test("limited 首页同样缓存：第二次请求零上游", async () => {
  const f = stub(defaultHandlers());
  const env = { ...limitedEnv(f), DB: memDb().DB };
  await prime(env);
  await handleApi(req("/api/logs"), env);
  const tokenCalls = f.calls.filter((c) => c.path === "/api/log/token").length;
  await handleApi(req("/api/logs"), env);
  assert.equal(f.calls.filter((c) => c.path === "/api/log/token").length, tokenCalls, "命中不再取数");
});

test("异常路径不缓存：上游 5xx 连续两次都回源", async () => {
  const f = stub(
    defaultHandlers({
      "/api/log/self": (q) => (q.has("token_name") ? new Response("{}", { status: 500 }) : J({ success: true, data: { items: [], page: 1, page_size: 1, total: 0 } })),
    }),
  );
  const env = { ...fullEnv(f), DB: memDb().DB };
  await prime(env);
  let res = await handleApi(req("/api/logs?p=1"), env);
  assert.equal(res.status, 502);
  res = await handleApi(req("/api/logs?p=1"), env);
  assert.equal(res.status, 502);
  assert.equal(pageCalls(f), 2);
});

test("名字门禁先于缓存：重名密钥即使首页有缓存也 409", async () => {
  let dup = false;
  const f = stub(
    defaultHandlers({
      "/api/token/search": (q) =>
        dup
          ? J({ success: true, data: { items: [{ name: "my-key" }, { name: "my-key" }], total: 2 } })
          : J({ success: true, data: { items: [{ name: q.get("keyword") }], total: 1 } }),
    }),
  );
  const env = { ...fullEnv(f), DB: memDb().DB };
  await prime(env);
  await handleApi(req("/api/logs?p=1"), env); // 写入首页缓存
  dup = true;
  __clearTokenNameCache();
  const res = await handleApi(req("/api/logs?p=1"), env);
  assert.equal(res.status, 409);
  assert.deepEqual(await body(res), { error: "ambiguous_token_name" });
});

test("缓存读写故障静默回退：请求仍 200", async () => {
  const fake = fakeCache({ matchThrows: true, putThrows: true });
  const f = stub(defaultHandlers());
  const env = { ...fullEnv(f), DB: memDb().DB, __cache: fake };
  await prime(env);
  const res = await handleApi(req("/api/logs?p=1"), env);
  assert.equal(res.status, 200);
  assert.equal((await body(res)).rows.length, 1);
});

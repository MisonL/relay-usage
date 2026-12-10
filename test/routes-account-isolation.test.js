// test/routes-account-isolation.test.js — 数据缓存按账号隔离（2026-12-09 修复轮 1 F1）。
// 同站点两个账号（userId 7 / 8）使用同号 tokenId 42：summary / logs / trend 的短缓存
// 与 D1 缓存都必须按 userId 隔离，B 不得读到 A 的数据（source 仍是 live 的假象更不允许）。
// tokenId 非整数时短路：既不读写短缓存，也不碰 D1。
import test from "node:test";
import assert from "node:assert/strict";
import { handleApi } from "../src/routes.js";
import { __clearIdentityCaches } from "../src/lib/identity.js";
import { __clearTokenNameCache } from "../src/lib/tokenname.js";
import { __clearShortCaches, __setShortCacheClockForTests, sha256Hex, writeCache } from "../src/lib/shortcache.js";
import { dayWindowLocal, localDayString } from "../src/lib/day.js";
import { fakeCache } from "./helpers/fake-cache.js";
import { openD1 } from "./helpers/sqlite-d1.js";

const SITE = "https://acct.example.com";
const OWNER_A = "OWNER-TOKEN-A";
const OWNER_B = "OWNER-TOKEN-B";

const J = (obj, status = 200) => new Response(JSON.stringify(obj), { status });

function stub(handlers) {
  const calls = [];
  const impl = async (url, init) => {
    const u = new URL(url);
    calls.push({ path: u.pathname, q: Object.fromEntries(u.searchParams), auth: init.headers?.Authorization });
    const h = handlers[u.pathname];
    if (!h) return new Response("nope", { status: 404 });
    return h(u.searchParams, init);
  };
  impl.calls = calls;
  return impl;
}

// 身份调用带调用者 sk（Bearer sk-a），其余上游调用带管理令牌（Bearer OWNER-TOKEN-A）。
const isA = (init) => /sk-a\b|OWNER-TOKEN-A/.test(String(init.headers?.Authorization || ""));
const nameOf = (init) => (isA(init) ? "key-a" : "key-b");
const rowOf = (init, over = {}) => ({
  created_at: 1764518400, type: 2, model_name: "deepseek-chat", group: "g1", quota: 1200,
  prompt_tokens: 100, completion_tokens: 50, use_time: 3, is_stream: true, request_id: `req-${nameOf(init)}`,
  user_id: isA(init) ? 7 : 8, token_id: 42, token_name: nameOf(init),
  other: JSON.stringify({ status_code: 200 }),
  ...over,
});

// 每个账号有自己的管理令牌与数据：stat 的 quota、明细行的 quota 都按账号区分。
function handlers(state, extra = {}) {
  return {
    "/api/log/token": (q, init) =>
      J({ success: true, data: [{ user_id: isA(init) ? 7 : 8, token_id: 42, token_name: nameOf(init), created_at: 1 }] }),
    "/api/log/self": (q, init) => {
      if (q.has("type") || q.has("group")) return J({ success: true, data: { items: [], page: 1, page_size: 1, total: 0 } });
      return J({ success: true, data: { items: [rowOf(init, { quota: isA(init) ? state.quotaA : state.quotaB })], page: 1, page_size: 100, total: 1 } });
    },
    "/api/log/self/export": () => new Response("no", { status: 404 }),
    "/api/log/self/stat": (q, init) => J({ success: true, data: { quota: isA(init) ? state.quotaA : state.quotaB } }),
    "/api/token/search": (q, init) => J({ success: true, data: { items: [{ name: nameOf(init) }], total: 1 } }),
    "/api/usage/token/": (q, init) =>
      J({ success: true, data: { name: nameOf(init), total_granted: 1, total_used: 0, total_available: 1, unlimited_quota: false, expires_at: 0 } }),
    ...extra,
  };
}

const SITE_TOKENS = JSON.stringify({ [SITE]: [{ token: OWNER_A, userId: 7 }, { token: OWNER_B, userId: 8 }] });

const req = (path, sk) =>
  new Request(`https://worker.test${path}`, { headers: { "X-Strait-Site": SITE, "X-Strait-Key": sk } });
const body = async (res) => await res.json();
const count = (f, path) => f.calls.filter((c) => c.path === path).length;

test.beforeEach(() => {
  __clearIdentityCaches();
  __clearTokenNameCache();
  __clearShortCaches();
  __setShortCacheClockForTests(null);
});

test("summary 短缓存按 userId 隔离：同号 tokenId 的两个账号各自回源", async () => {
  const state = { quotaA: 111, quotaB: 222 };
  const f = stub(handlers(state));
  const env = { __fetch: f, __cache: fakeCache(), SITE_TOKENS };
  const path = "/api/summary?day=2026-12-01&offset=480";
  const a = await body(await handleApi(req(path, "sk-a"), env));
  assert.equal(a.quota, 111);
  const b = await body(await handleApi(req(path, "sk-b"), env));
  assert.equal(b.quota, 222, "B 不得命中 A 的 summary 短缓存");
  assert.equal(count(f, "/api/log/self/stat"), 2, "两个账号必须各自回源");
  // 各自再请求一次：各命中自己的缓存
  await handleApi(req(path, "sk-a"), env);
  await handleApi(req(path, "sk-b"), env);
  assert.equal(count(f, "/api/log/self/stat"), 2, "各自命中自己的缓存，不互相顶掉");
});

test("logs 首页短缓存按 userId 隔离：B 看到的是自己的明细", async () => {
  const state = { quotaA: 1, quotaB: 2 };
  const f = stub(handlers(state));
  const env = { __fetch: f, __cache: fakeCache(), SITE_TOKENS };
  const a = await body(await handleApi(req("/api/logs?p=1", "sk-a"), env));
  assert.equal(a.rows[0].quota, 1);
  const pagesBefore = count(f, "/api/log/self");
  const b = await body(await handleApi(req("/api/logs?p=1", "sk-b"), env));
  assert.equal(b.rows[0].quota, 2, "B 不得命中 A 的明细首页缓存");
  assert.ok(count(f, "/api/log/self") > pagesBefore, "B 必须自己回源");
});

test("trend 批量缓存按 userId 隔离", async () => {
  const state = { quotaA: 11, quotaB: 22 };
  const f = stub(handlers(state));
  const env = { __fetch: f, __cache: fakeCache(), SITE_TOKENS };
  const end = new Date(Date.parse(`${localDayString(Math.floor(Date.now() / 1000), 480)}T00:00:00Z`) - 86400000).toISOString().slice(0, 10);
  const path = `/api/trend?days=2&offset=480&end=${end}`;
  const a = await body(await handleApi(req(path, "sk-a"), env));
  assert.equal(a.series.at(-1).quota, 11);
  const statsBefore = count(f, "/api/log/self/stat");
  const b = await body(await handleApi(req(path, "sk-b"), env));
  assert.equal(b.series.at(-1).quota, 22, "B 不得命中 A 的批量缓存");
  assert.ok(count(f, "/api/log/self/stat") > statsBefore, "B 必须自己回源");
});

test("D1 daily / log_rows 按 uid 隔离：B 读不到 A 写下的缓存", async () => {
  const { DB, raw } = openD1();
  const state = { quotaA: 500, quotaB: 600 };
  // created_at 落在 2026-12-01（offset 480）窗口内
  const day = "2026-12-01";
  const ts = dayWindowLocal(day, 480).startSec + 100;
  const f = stub(
    handlers(state, {
      "/api/log/self": (q, init) => {
        if (q.has("type") || q.has("group")) return J({ success: true, data: { items: [], page: 1, page_size: 1, total: 0 } });
        return J({ success: true, data: { items: [rowOf(init, { created_at: ts, request_id: `req-${nameOf(init)}` })], page: Number(q.get("p") || 1), page_size: 100, total: 1 } });
      },
    }),
  );
  const env = { __fetch: f, DB, SITE_TOKENS };
  // A：明细首页写入 log_rows（uid=7）
  await handleApi(req("/api/logs?p=1", "sk-a"), env);
  const rowsA = raw.prepare("SELECT uid FROM log_rows").all();
  assert.deepEqual(rowsA.map((r) => r.uid), [7], "A 的行只能带 uid=7");
  // A 的按日回读命中缓存；B 同一天必须没有缓存
  const a = await body(await handleApi(req(`/api/logs?day=${day}&offset=480`, "sk-a"), env));
  assert.equal(a.source, "cache");
  assert.equal(a.total, 1);
  const b = await body(await handleApi(req(`/api/logs?day=${day}&offset=480`, "sk-b"), env));
  assert.equal(b.source, "none", "B 不得读到 A 的 D1 明细");
  assert.equal(b.total, 0);
  // 闭日 summary：A 回源写 daily（uid=7），B 再请求必须自己回源（D1 读不到 A 的行）
  const statBefore = count(f, "/api/log/self/stat");
  const sumA = await body(await handleApi(req(`/api/summary?day=${day}&offset=480`, "sk-a"), env));
  assert.equal(sumA.source, "live");
  assert.equal(sumA.quota, 500);
  const sumB = await body(await handleApi(req(`/api/summary?day=${day}&offset=480`, "sk-b"), env));
  assert.equal(sumB.source, "live", "B 不得命中 A 的 D1 摘要缓存");
  assert.equal(sumB.quota, 600);
  assert.ok(count(f, "/api/log/self/stat") >= statBefore + 2, "B 必须自己回源");
  const uids = raw.prepare("SELECT DISTINCT uid FROM daily ORDER BY uid").all().map((r) => r.uid);
  assert.deepEqual(uids, [7, 8], "两个账号各写各的 daily 行");
});

test("tokenId 非整数：禁用短缓存与 D1，绝不落入 none 桶", async () => {
  const { DB, raw } = openD1();
  const state = { quotaA: 111, quotaB: 222 };
  const f = stub(
    handlers(state, {
      // 身份行不带 token_id：tokenId 解析为 null
      "/api/log/token": (q, init) => J({ success: true, data: [{ user_id: isA(init) ? 7 : 8, token_name: nameOf(init), created_at: 1 }] }),
    }),
  );
  const fake = fakeCache();
  const env = { __fetch: f, __cache: fake, DB, SITE_TOKENS };
  const path = "/api/summary?day=2026-12-01&offset=480";
  const a = await body(await handleApi(req(path, "sk-a"), env));
  assert.equal(a.quota, 111);
  state.quotaA = 999;
  const a2 = await body(await handleApi(req(path, "sk-a"), env));
  assert.equal(a2.quota, 999, "tokenId 非法时不得读写短缓存");
  assert.equal(count(f, "/api/log/self/stat"), 2, "两次都必须回源");
  assert.equal([...fake.store.keys()].filter((k) => k.includes("/summary-")).length, 0, "不得写入任何摘要短缓存");
  assert.equal(raw.prepare("SELECT COUNT(*) AS n FROM daily").get().n, 0, "不得写 D1");
  assert.equal(raw.prepare("SELECT COUNT(*) AS n FROM log_rows").get().n, 0, "不得写 D1 明细");
});

// F5（修复轮 2）：summary-zero 的读取同样受 owner 门控。tokenId 非法时，即使缓存里恰好
// 存在一个用 "null" tokenId 算出的零消耗条目（伪造/历史残留），也绝不能读出来当结果。
test("owner 非法时 zero 短缓存不读：伪造的零消耗条目不得冒充本次结果", async () => {
  const f = stub(
    handlers(
      { quotaA: 111, quotaB: 222 },
      {
        "/api/log/token": (q, init) => J({ success: true, data: [{ user_id: isA(init) ? 7 : 8, token_name: nameOf(init), created_at: 1 }] }),
      },
    ),
  );
  const fake = fakeCache();
  const env = { __fetch: f, __cache: fake, SITE_TOKENS };
  // 与 routes.summaryCacheKey 同构：kind|origin|userId|tokenId|offset|day|mode（tokenId 为 null）
  const digest = await sha256Hex(`summary-zero|${SITE}|7|null|480|2026-12-01|full`);
  await writeCache(env, "summary-zero", digest, {
    day: "2026-12-01", quota: 0, zero: true, complete: false, partial: false, mode: "full", source: "live", syncedAt: 1,
  }, 60_000);
  const res = await handleApi(req("/api/summary?day=2026-12-01&offset=480", "sk-a"), env);
  const b = await body(res);
  assert.notEqual(b.zero, true, "owner 非法时不得命中 zero 短缓存");
  assert.equal(b.quota, 111, "必须回源拿真实额度");
  assert.equal(count(f, "/api/log/self/stat"), 1, "必须真的回源");
});

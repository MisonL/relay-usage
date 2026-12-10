// test/routes-trend.test.js — GET /api/trend 批量趋势（2026-12-09）：
// 复用单日 summary 规则（今天回源、闭日先读 D1、缺的回源并 write-through）；
// series 旧→新；单日失败成占位不拖垮整批；上游 429 整请求 429 + Retry-After；
// 预算耗尽（budget_exhausted）与上游限流区分；10 秒批量短缓存（含错误不写）；
// 身份/名字只解析一次；上游预算不超 MAX_SUBREQUESTS；offsets 逐日切窗口（跨 DST）。
import test from "node:test";
import assert from "node:assert/strict";
import { handleApi } from "../src/routes.js";
import { __clearIdentityCaches } from "../src/lib/identity.js";
import { __clearTokenNameCache } from "../src/lib/tokenname.js";
import { __clearShortCaches, __setShortCacheClockForTests } from "../src/lib/shortcache.js";
import { dayWindowLocal, localDayString } from "../src/lib/day.js";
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
    "/api/usage/token/": () => J({ success: true, data: { name: "my-key", total_granted: 0, total_used: 0, total_available: 0, unlimited_quota: false, expires_at: 0 } }),
    ...extra,
  };
}

const req = (path, { method = "GET" } = {}) =>
  new Request(`https://worker.test${path}`, {
    method,
    headers: { "X-Strait-Site": SITE, "X-Strait-Key": SK },
  });

const fullEnv = (fetch) => ({ __fetch: fetch, SITE_TOKENS: JSON.stringify({ [SITE]: [{ token: OWNER, userId: 7 }] }) });
const limitedEnv = (fetch) => ({ __fetch: fetch });
const body = async (res) => await res.json();
const now = () => Math.floor(Date.now() / 1000);
const statCalls = (f) => f.calls.filter((c) => c.path === "/api/log/self/stat");
const minusDays = (day, n) => new Date(Date.parse(`${day}T00:00:00Z`) - n * 86400000).toISOString().slice(0, 10);
const plusDays = (day, n) => minusDays(day, -n);
// 服务端只接受「客户端今天 ±1 天」的 end：取昨天（闭日），正好保留闭日 D1/写回语义。
const TODAY_480 = () => localDayString(now(), 480);
const END = () => minusDays(TODAY_480(), 1);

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

const DAILY_ROW = (over = {}) => ({
  quota: 777, rows: 4, prompt_tokens: 10, completion_tokens: 20, cache_tokens: 0, complete: 1, synced_at: now() - 100,
  ...over,
});
const dailyAt = (row, { site = SITE, uid = 7, tokenId = 42, offsetMin = 480, day } = {}) => ({
  [JSON.stringify([site, uid, tokenId, offsetMin, day])]: row,
});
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

// ---- 基本形状与规则 ----

test("trend(full)：闭日读 D1、缺的回源，series 旧→新且条目形状正确", async () => {
  const end = END();
  const d1 = minusDays(end, 2);
  const d2 = minusDays(end, 1);
  const f = stub(defaultHandlers());
  const daily = {
    ...dailyAt(DAILY_ROW(), { day: d1 }),
    ...dailyAt(DAILY_ROW({ quota: 888 }), { day: d2 }),
  };
  const db = memDb({ daily });
  const env = { ...fullEnv(f), DB: db.DB };
  await prime(env);
  const res = await handleApi(req(`/api/trend?days=3&offset=480&end=${end}`), env);
  assert.equal(res.status, 200);
  const b = await body(res);
  assert.equal(b.mode, "full");
  assert.equal(b.limitedReason, null);
  assert.equal(b.modeVerified, true);
  assert.deepEqual(b.series.map((e) => e.day), [d1, d2, end]);
  assert.equal(b.series[0].source, "cache");
  assert.equal(b.series[0].quota, 777);
  assert.equal(b.series[1].source, "cache");
  assert.equal(b.series[1].quota, 888);
  assert.equal(b.series[2].source, "live");
  assert.equal(b.series[2].quota, 500000);
  assert.equal(b.series[2].complete, true);
  for (const e of b.series) {
    assert.equal("mode" in e, false, "模式信息只在顶层");
    assert.equal("limitedReason" in e, false);
    assert.equal("modeVerified" in e, false);
  }
  assert.equal(statCalls(f).length, 1, "闭日缓存命中不回源");
  assert.ok(!JSON.stringify(b).includes(SK));
  assert.ok(!JSON.stringify(b).includes(OWNER));
  // 回源的闭日 write-through（end 是昨天，闭日）
  assert.equal(dailyWrites(db.writes).length, 1);
});

test("trend：days/end/offset/offsets 参数校验（含日历日与 end 窗口）", async () => {
  const end = END();
  const today = TODAY_480();
  const bad = [
    "/api/trend",
    `/api/trend?days=0&end=${end}`,
    `/api/trend?days=32&end=${end}`,
    `/api/trend?days=abc&end=${end}`,
    "/api/trend?days=7",
    "/api/trend?days=7&end=2026-02-30",
    "/api/trend?days=7&end=2026-13-01",
    `/api/trend?days=7&end=${end}&offset=999`,
    `/api/trend?days=7&end=${end}&offset=1.5`,
    // end 必须在客户端今天 ±1 天之内（按 end 自己的 offset 计算）
    `/api/trend?days=7&end=${minusDays(today, 3)}&offset=480`,
    `/api/trend?days=7&end=${plusDays(today, 2)}&offset=480`,
    // offsets：长度必须等于 days、每项为 -840..840 的整数
    `/api/trend?days=7&end=${end}&offsets=480`,
    `/api/trend?days=2&end=${end}&offsets=480,abc`,
    `/api/trend?days=2&end=${end}&offsets=480,900`,
    `/api/trend?days=2&end=${end}&offsets=480,1.5`,
    // 合法跨 DST 最多两个不同取值：更多取值会放大 L2 批量缓存键空间
    `/api/trend?days=3&end=${end}&offsets=480,60,0`,
  ];
  for (const path of bad) {
    const res = await handleApi(req(path), limitedEnv(stub(defaultHandlers())));
    assert.equal(res.status, 400, path);
    assert.deepEqual(await body(res), { error: "invalid_param" }, path);
  }
  // 两个取值（跨 DST 切换前后各一个）是合法的
  const ok = await handleApi(req(`/api/trend?days=3&end=${end}&offsets=480,480,60`), limitedEnv(stub(defaultHandlers())));
  assert.equal(ok.status, 200, "两个不同 offset 取值必须允许");
});

test("trend(limited)：按最近 1000 条聚合，顶层 mode=limited", async () => {
  const f = stub(defaultHandlers());
  const b = await body(await handleApi(req(`/api/trend?days=2&offset=480&end=${END()}`), limitedEnv(f)));
  assert.equal(b.mode, "limited");
  assert.equal(b.limitedReason, "no_config");
  assert.equal(b.modeVerified, true);
  assert.equal(b.series.length, 2);
  for (const e of b.series) assert.equal(e.partial, true);
});

// ---- offsets（跨 DST 逐日窗口） ----

test("trend：offsets 逐日切窗口（跨 DST），每天用自己的偏移", async () => {
  const f = stub(defaultHandlers());
  const env = { ...fullEnv(f), DB: memDb().DB };
  await prime(env);
  const end = TODAY_480(); // 末端 offset 480 → end 就是客户端今天
  const prev = minusDays(end, 1);
  const res = await handleApi(req(`/api/trend?days=2&offsets=60,480&end=${end}`), env);
  assert.equal(res.status, 200);
  const b = await body(res);
  assert.deepEqual(b.series.map((e) => e.day), [prev, end]);
  const starts = statCalls(f).map((c) => Number(c.q.start_timestamp)).sort((a, b2) => a - b2);
  const expected = [dayWindowLocal(prev, 60).startSec, dayWindowLocal(end, 480).startSec].sort((a, b2) => a - b2);
  assert.deepEqual(starts, expected, "每天必须按自己的 offset 切窗口");
});

test("trend：批量缓存键包含 offsets，单 offset 请求不复用 offsets 的结果", async () => {
  const fake = fakeCache();
  const f = stub(defaultHandlers());
  const env = { ...fullEnv(f), DB: memDb().DB, __cache: fake };
  await prime(env);
  const end = TODAY_480();
  await handleApi(req(`/api/trend?days=2&offsets=60,480&end=${end}`), env);
  const stats1 = statCalls(f).length;
  assert.ok(stats1 >= 2, "offsets 请求逐日回源");
  // 同一批天的单 offset 请求：窗口不同、缓存键不同，必须重新回源
  await handleApi(req(`/api/trend?days=2&offset=480&end=${end}`), env);
  assert.ok(statCalls(f).length > stats1, "不同 offsets 的批量结果不得共用缓存");
  // 再发一次相同 offsets：命中批量缓存（先清掉逐日摘要短缓存，确保命中的是批量缓存）
  __clearShortCaches("summary-short", "summary-zero");
  const stats2 = statCalls(f).length;
  await handleApi(req(`/api/trend?days=2&offsets=60,480&end=${end}`), env);
  assert.equal(statCalls(f).length, stats2, "相同 offsets 在 10 秒内命中批量缓存");
});

// ---- 单日失败与降级 ----

test("trend：单日超时只标记该天错误，其他天继续", async () => {
  const end = END();
  const badDay = minusDays(end, 1);
  const badStart = dayWindowLocal(badDay, 480).startSec;
  const f = stub(
    defaultHandlers({
      "/api/log/self/stat": (q) => {
        if (Number(q.get("start_timestamp")) === badStart) {
          const e = new Error("timed out");
          e.name = "TimeoutError";
          throw e;
        }
        return J({ success: true, data: { quota: 100 } });
      },
    }),
  );
  const env = { ...fullEnv(f), DB: memDb().DB };
  await prime(env);
  const res = await handleApi(req(`/api/trend?days=3&offset=480&end=${end}`), env);
  assert.equal(res.status, 200);
  const b = await body(res);
  const bad = b.series.find((e) => e.day === badDay);
  assert.deepEqual(bad, { day: badDay, error: "timeout" });
  assert.equal(b.series.find((e) => e.day === minusDays(end, 2)).quota, 100);
  assert.equal(b.series.find((e) => e.day === end).quota, 100);
});

test("trend(full)：stat 401 → 本次降级 limited，后续天按 limited 继续", async () => {
  const f = stub(defaultHandlers({ "/api/log/self/stat": () => new Response("{}", { status: 401 }) }));
  const env = { ...fullEnv(f), DB: memDb().DB };
  await prime(env);
  const b = await body(await handleApi(req(`/api/trend?days=2&offset=480&end=${END()}`), env));
  assert.equal(b.mode, "limited");
  assert.equal(b.limitedReason, "token_unavailable");
  assert.equal(b.modeVerified, true);
  for (const e of b.series) {
    assert.equal(e.partial, true);
    assert.equal(e.complete, false);
  }
});

test("trend：批量中途 401 降级后，已完成的全量条目按 limited 重新解析，语义一致", async () => {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const end = END();
  const newestStart = dayWindowLocal(end, 480).startSec;
  // 最新天先按 full 完成（慢 20ms），更早的天立刻 401 触发降级：降级后不能残留 full 语义。
  const f = stub(
    defaultHandlers({
      "/api/log/self/stat": async (q) => {
        if (Number(q.get("start_timestamp")) === newestStart) {
          await sleep(20);
          return J({ success: true, data: { quota: 777 } });
        }
        return new Response("{}", { status: 401 });
      },
    }),
  );
  const env = { ...fullEnv(f), DB: memDb().DB };
  await prime(env);
  const b = await body(await handleApi(req(`/api/trend?days=3&offset=480&end=${end}`), env));
  assert.equal(b.mode, "limited");
  assert.equal(b.modeVerified, true);
  for (const e of b.series) {
    if (e.error) continue;
    assert.equal(e.partial, true, `条目 ${e.day} 不得残留 full-only 的 partial:false`);
    assert.equal(e.complete, false, `条目 ${e.day} 不得残留 complete:true`);
    assert.notEqual(e.coverage && e.coverage.scope, "all_history", `条目 ${e.day} 不得残留全历史 coverage`);
  }
  // 最新天虽然先按 full 完成，但降级后必须按 limited 路径重新解析
  assert.ok(f.calls.some((c) => c.path === "/api/log/token"), "应按 limited 路径重新取数");
});

test("trend：同名密钥 → 409 整请求拒绝，零 stat", async () => {
  const f = stub(
    defaultHandlers({
      "/api/token/search": () => J({ success: true, data: { items: [{ name: "my-key" }, { name: "my-key" }], total: 2 } }),
    }),
  );
  const res = await handleApi(req(`/api/trend?days=3&offset=480&end=${END()}`), fullEnv(f));
  assert.equal(res.status, 409);
  assert.deepEqual(await body(res), { error: "ambiguous_token_name" });
  assert.equal(statCalls(f).length, 0);
  assert.equal(f.calls.filter((c) => c.path === "/api/token/search").length, 1, "名字扫描只做一次");
});

test("trend：sk 无效 → 401 unauthorized", async () => {
  const f = stub(defaultHandlers({ "/api/log/token": () => new Response("{}", { status: 401 }) }));
  const res = await handleApi(req(`/api/trend?days=3&offset=480&end=${END()}`), limitedEnv(f));
  assert.equal(res.status, 401);
  assert.deepEqual(await body(res), { error: "unauthorized" });
});

// ---- 429 与预算 ----

test("trend：上游 429 → 整请求 429 + Retry-After（errRes 契约）", async () => {
  const env = fullEnv(
    stub(
      defaultHandlers({
        "/api/log/self/stat": () => J({ success: true, data: { quota: 1 } }),
      }),
    ),
  );
  await prime(env);
  let n = 0;
  env.__fetch = stub(
    defaultHandlers({
      "/api/log/self/stat": () =>
        ++n === 1
          ? new Response("", { status: 429, headers: { "retry-after": "0" } })
          : new Response("", { status: 429, headers: { "retry-after": "3" } }),
    }),
  );
  const res = await handleApi(req(`/api/trend?days=3&offset=480&end=${END()}`), env);
  assert.equal(res.status, 429);
  assert.equal(res.headers.get("retry-after"), "3");
  assert.deepEqual(await body(res), { error: "rate_limited" });
});

test("trend：单请求上游预算封顶——超预算的天按 budget_exhausted 占位（不冒充限流），最新天优先", async () => {
  const f = stub(defaultHandlers());
  const env = { ...fullEnv(f), DB: memDb().DB };
  await prime(env);
  const end = END();
  const b = await body(await handleApi(req(`/api/trend?days=30&offset=480&end=${end}`), env));
  assert.equal(b.series.length, 30);
  assert.ok(f.calls.length <= 10, `上游调用 ${f.calls.length} 次，超过单请求预算`);
  const newest = b.series[b.series.length - 1];
  assert.equal(newest.day, end);
  assert.equal("error" in newest, false, "最新天优先，不能被预算拖成错误");
  assert.ok(b.series.some((e) => e.error === "budget_exhausted"), "超出预算的天应给出 budget_exhausted 占位");
  assert.equal(b.series[0].error, "budget_exhausted", "最早的天最后处理");
  assert.ok(!b.series.some((e) => e.error === "rate_limited"), "预算耗尽不得冒充上游限流");
});

test("预算耗尽作为普通错误返回 503 budget_exhausted（无 Retry-After 头）", async () => {
  const env = { ...limitedEnv(stub(defaultHandlers())), __maxSubrequests: 1 };
  const res = await handleApi(req(`/api/summary?day=${END()}&offset=480`), env);
  assert.equal(res.status, 503);
  assert.deepEqual(await body(res), { error: "budget_exhausted" });
  assert.equal(res.headers.get("retry-after"), null, "预算耗尽不是限流，不能带退避头");
});

// ---- 批量短缓存 ----

test("trend：批量结果 10 秒短缓存；清掉每日摘要缓存后仍从批量缓存命中", async () => {
  let clockNow = 1_000_000;
  __setShortCacheClockForTests(() => clockNow);
  const fake = fakeCache();
  const f = stub(defaultHandlers());
  const env = { ...fullEnv(f), DB: memDb().DB, __cache: fake };
  await prime(env);
  const path = `/api/trend?days=2&offset=480&end=${END()}`;
  await handleApi(req(path), env);
  const stats1 = statCalls(f).length;
  assert.equal(stats1, 2, "两天都回源");
  assert.ok([...fake.store.keys()].some((k) => k.includes("/v1/trend-batch/")), "应写入批量缓存");
  __clearShortCaches("summary-short", "summary-zero");
  clockNow += 5_000;
  const b2 = await body(await handleApi(req(path), env));
  assert.equal(statCalls(f).length, stats1, "批量缓存在 10 秒内命中");
  assert.equal(b2.series.length, 2);
  assert.equal(b2.mode, "full");
  clockNow += 6_000; // 累计 11 秒
  await handleApi(req(path), env);
  assert.equal(statCalls(f).length, stats1 + 2, "10 秒后重新回源");
});

test("trend：series 含错误时不写批量缓存，下次重试失败天", async () => {
  const end = END();
  const badStart = dayWindowLocal(minusDays(end, 1), 480).startSec;
  const fake = fakeCache();
  const f = stub(
    defaultHandlers({
      "/api/log/self/stat": (q) => {
        if (Number(q.get("start_timestamp")) === badStart) {
          const e = new Error("timed out");
          e.name = "TimeoutError";
          throw e;
        }
        return J({ success: true, data: { quota: 42 } });
      },
    }),
  );
  const env = { ...fullEnv(f), DB: memDb().DB, __cache: fake };
  await prime(env);
  const path = `/api/trend?days=2&offset=480&end=${end}`;
  const b1 = await body(await handleApi(req(path), env));
  assert.equal(b1.series.find((e) => e.day === minusDays(end, 1)).error, "timeout");
  assert.ok(![...fake.store.keys()].some((k) => k.includes("/trend-batch/")), "有错误不得写批量缓存");
  const before = statCalls(f).length;
  await handleApi(req(path), env);
  assert.ok(statCalls(f).length > before, "失败天需要重新回源");
});

test("trend：矛盾日整批不写批量缓存；10 秒内二次请求经单日缓存服务，warning 与 complete=false 保持", async () => {
  const clockNow = { now: 1_000_000 };
  __setShortCacheClockForTests(() => clockNow.now);
  try {
    const fake = fakeCache();
    const f = stub(defaultHandlers({ "/api/log/self/stat": () => J({ success: true, data: { quota: 0 } }) }));
    const env = { ...fullEnv(f), DB: memDb({ dayRow: { n: 5, q: 120 } }).DB, __cache: fake };
    await prime(env);
    const path = `/api/trend?days=1&offset=480&end=${END()}`;
    const b1 = await body(await handleApi(req(path), env));
    const e1 = b1.series[0];
    assert.equal(e1.warning, "cache_contradiction");
    assert.equal(e1.complete, false);
    assert.ok(![...fake.store.keys()].some((k) => k.includes("/trend-batch/")), "矛盾条目不得写进批量缓存");
    clockNow.now += 2_000; // 仍在 10 秒 TTL 内：批量缓存没有再写，由单日 summary 短缓存服务
    const b2 = await body(await handleApi(req(path), env));
    const e2 = b2.series[0];
    assert.equal(e2.warning, "cache_contradiction", "命中缓存不得丢掉矛盾判定");
    assert.equal(e2.complete, false, "命中缓存不得把矛盾结果抬成 complete=true");
    assert.equal(statCalls(f).length, 1, "单日缓存在 10 秒内命中，不重复回源");
  } finally {
    __setShortCacheClockForTests(null);
  }
});

test("trend：并发降级竞态——晚结算的 full 天不会把响应体写进 limited 键", async () => {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const end = END();
  const newestStart = dayWindowLocal(end, 480).startSec;
  // end（最新，先派发）的 stat 慢返回成功；前一天立刻 401 → 先降级。
  const f = stub(
    defaultHandlers({
      "/api/log/self/stat": async (q) => {
        if (Number(q.get("start_timestamp")) === newestStart) {
          await sleep(20);
          return J({ success: true, data: { quota: 777 } });
        }
        return new Response("{}", { status: 401 });
      },
    }),
  );
  const env = { ...fullEnv(f), DB: memDb().DB };
  await prime(env);
  const b = await body(await handleApi(req(`/api/trend?days=2&offset=480&end=${end}`), env));
  assert.equal(b.mode, "limited", "前一天的 401 让整个请求降级");
  const newest = b.series.find((e) => e.day === end);
  assert.equal("error" in newest, false);
  // 本请求已观测到降级：晚结算的 full 数据也按未验证处理（保守，不标完整）。
  assert.equal(newest.complete, false);
  // 之后一个 limited 的 summary 请求绝不能命中 full 缓存体（mode 串键会把横幅冲掉）
  const f2 = stub(defaultHandlers());
  const b2 = await body(await handleApi(req(`/api/summary?day=${end}&offset=480`), { __fetch: f2 }));
  assert.equal(b2.mode, "limited");
  assert.equal(b2.source, "live");
  // 命中 limited 自己（重新解析时写入）的缓存是允许的；full 键的缓存体是 partial:false，
  // 绝不能出现在 limited 响应里。
  assert.equal(b2.partial, true, "不得返回 full-only 语义的缓存体");
});

test("trend：冷缓存 7 天（identity 1 + 名字扫描 1 + 7 stat）不超过单请求预算", async () => {
  const f = stub(defaultHandlers());
  const res = await handleApi(req(`/api/trend?days=7&offset=480&end=${END()}`), { ...fullEnv(f), DB: memDb().DB });
  assert.equal(res.status, 200);
  const b = await body(res);
  assert.equal(b.series.filter((e) => e.error).length, 0, "7 天全部成功，不该被预算截断");
  assert.ok(f.calls.length <= 10, `上游调用 ${f.calls.length} 次，超过单请求预算`);
  assert.equal(statCalls(f).length, 7);
});

test("trend：end 为当地今天时今天回源、modeVerified 与 source 语义不变", async () => {
  const f = stub(defaultHandlers());
  const env = fullEnv(f);
  await prime(env);
  const today = localDayString(now(), 0);
  const b = await body(await handleApi(req(`/api/trend?days=1&offset=0&end=${today}`), env));
  assert.equal(b.series.length, 1);
  assert.equal(b.series[0].day, today);
  assert.equal(b.series[0].source, "live");
  assert.equal(b.series[0].complete, false);
  assert.equal(statCalls(f).length, 1);
});

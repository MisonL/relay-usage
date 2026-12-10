// test/tokenname.test.js — 密钥名归属检查（/api/token/search）：
// 精确计数、翻页扫全、扫不完降 unknown、401 抛 IdentityError、5 分钟缓存不重复打上游。
import test from "node:test";
import assert from "node:assert/strict";
import { inspectTokenName, __clearTokenNameCache } from "../src/lib/tokenname.js";
import { IdentityError } from "../src/lib/identity.js";
import { __setShortCacheClockForTests } from "../src/lib/shortcache.js";
import { fakeCache } from "./helpers/fake-cache.js";

const SITE = new URL("https://acct.example.com");
const OWNER = "OWNER-ADMIN-TOKEN";
const J = (obj, status = 200) => new Response(JSON.stringify(obj), { status });

function stub(handler) {
  const calls = [];
  const impl = async (url, init) => {
    const u = new URL(url);
    calls.push({ path: u.pathname, q: Object.fromEntries(u.searchParams), auth: init.headers?.Authorization });
    return handler(u.searchParams, calls.length);
  };
  impl.calls = calls;
  return impl;
}

const env = (fetch) => ({ __fetch: fetch });
const pageOf = (items, total) => J({ success: true, data: { items, total } });

test.beforeEach(() => __clearTokenNameCache());

test("ok：恰好一个同名密钥，分页只查一页；参数与令牌正确", async () => {
  const f = stub(() => pageOf([{ name: "my-key" }], 1));
  const out = await inspectTokenName(env(f), SITE, OWNER, "my-key");
  assert.deepEqual(out, { status: "ok" });
  assert.equal(f.calls.length, 1);
  const c = f.calls[0];
  assert.equal(c.path, "/api/token/search");
  assert.equal(c.q.keyword, "my-key");
  assert.equal(c.q.p, "1");
  assert.equal(c.q.page_size, "100");
  assert.equal(c.auth, `Bearer ${OWNER}`);
});

test("duplicate：同页出现两个同名密钥", async () => {
  const f = stub(() => pageOf([{ name: "my-key" }, { name: "my-key" }], 2));
  assert.deepEqual(await inspectTokenName(env(f), SITE, OWNER, "my-key"), { status: "duplicate" });
});

test("missing：扫完全部结果仍无精确同名", async () => {
  const f = stub(() => pageOf([{ name: "old-name" }, { name: "MY-KEY" }], 2));
  assert.deepEqual(await inspectTokenName(env(f), SITE, OWNER, "my-key"), { status: "missing" });
});

test("翻页：total 150，第一页一个精确命中，扫满第二页才判 ok", async () => {
  const f = stub((q) =>
    q.get("p") === "1" ? pageOf([{ name: "my-key" }, ...Array.from({ length: 99 }, () => ({ name: "x" }))], 150) : pageOf(Array.from({ length: 50 }, () => ({ name: "y" })), 150),
  );
  assert.deepEqual(await inspectTokenName(env(f), SITE, OWNER, "my-key"), { status: "ok" });
  assert.deepEqual(f.calls.map((c) => c.q.p), ["1", "2"]);
});

test("翻页：第二页再出现同名 → duplicate", async () => {
  const f = stub((q) =>
    q.get("p") === "1"
      ? pageOf([{ name: "my-key" }, ...Array.from({ length: 99 }, () => ({ name: "x" }))], 150)
      : pageOf([{ name: "my-key" }, ...Array.from({ length: 49 }, () => ({ name: "y" }))], 150),
  );
  assert.deepEqual(await inspectTokenName(env(f), SITE, OWNER, "my-key"), { status: "duplicate" });
});

test("上游钳制 page_size=50：total 150 时翻满 3 页，第 3 页的同名也判 duplicate", async () => {
  const f = stub((q) => {
    const p = Number(q.get("p"));
    if (p === 1) return pageOf([{ name: "my-key" }, ...Array.from({ length: 49 }, (_, i) => ({ name: `x${i}` }))], 150);
    if (p === 2) return pageOf(Array.from({ length: 50 }, () => ({ name: "y" })), 150);
    return pageOf([{ name: "my-key" }, ...Array.from({ length: 49 }, () => ({ name: "z" }))], 150);
  });
  assert.deepEqual(await inspectTokenName(env(f), SITE, OWNER, "my-key", { maxPages: 3 }), { status: "duplicate" });
  assert.deepEqual(f.calls.map((c) => c.q.p), ["1", "2", "3"]);
});

test("短页但 total 未扫满：maxPages 截断时返回 unknown，而不是误判 missing", async () => {
  const f = stub(() => pageOf(Array.from({ length: 50 }, () => ({ name: "x" })), 150));
  // total=150、每页 50（上游钳制），maxPages=2 只能扫 100 条 → unknown
  assert.deepEqual(await inspectTokenName(env(f), SITE, OWNER, "my-key", { maxPages: 2 }), { status: "unknown" });
  assert.equal(f.calls.length, 2);
});

test("total 已知但中途空页：scanned < total → unknown", async () => {
  const f = stub((q) => (q.get("p") === "1" ? pageOf(Array.from({ length: 100 }, () => ({ name: "x" })), 150) : pageOf([], 150)));
  assert.deepEqual(await inspectTokenName(env(f), SITE, OWNER, "my-key"), { status: "unknown" });
});

test("扫不完（total 超过 200 项）→ unknown，且最多只请求 2 页（单请求预算内）", async () => {
  const f = stub(() => pageOf(Array.from({ length: 100 }, () => ({ name: "x" })), 500));
  assert.deepEqual(await inspectTokenName(env(f), SITE, OWNER, "my-key"), { status: "unknown" });
  assert.equal(f.calls.length, 2); // MAX_PAGES=2：最多扫 200 个模糊匹配
});

test("缓存按 maxPages 隔离：maxPages=1 的 ok 不会满足 maxPages=2 的查询", async () => {
  let phase = 1;
  const f = stub(() => (phase === 1 ? pageOf([{ name: "my-key" }], 1) : pageOf([{ name: "my-key" }], 2))); // 第二阶段两页各一个同名
  assert.deepEqual(await inspectTokenName(env(f), SITE, OWNER, "my-key", { maxPages: 1 }), { status: "ok" });
  phase = 2;
  assert.deepEqual(await inspectTokenName(env(f), SITE, OWNER, "my-key", { maxPages: 2 }), { status: "duplicate" });
  assert.equal(f.calls.length, 3); // 第一次 1 页 + 第二次 2 页
});

test("duplicate 是确定性事实：跨 maxPages 复用缓存，不重复扫", async () => {
  const f = stub(() => pageOf([{ name: "my-key" }, { name: "my-key" }], 2));
  assert.deepEqual(await inspectTokenName(env(f), SITE, OWNER, "my-key", { maxPages: 2 }), { status: "duplicate" });
  assert.deepEqual(await inspectTokenName(env(f), SITE, OWNER, "my-key", { maxPages: 1 }), { status: "duplicate" });
  assert.equal(f.calls.length, 1);
});

test("total 与 items 矛盾（items 多于 total）→ unknown，不判 ok/missing", async () => {
  const f = stub(() => pageOf(Array.from({ length: 100 }, () => ({ name: "x" })), 10));
  assert.deepEqual(await inspectTokenName(env(f), SITE, OWNER, "my-key"), { status: "unknown" });
});

test("翻页间已扫行数超过 total → unknown，不判 missing", async () => {
  const f = stub((q) =>
    q.get("p") === "1"
      ? pageOf(Array.from({ length: 100 }, () => ({ name: "x" })), 150)
      : pageOf(Array.from({ length: 100 }, () => ({ name: "x" })), 150),
  );
  assert.deepEqual(await inspectTokenName(env(f), SITE, OWNER, "my-key"), { status: "unknown" });
});

test("响应形状不符或上游 5xx → unknown，不抛错", async () => {
  for (const h of [() => J({ foo: "bar" }), () => new Response("boom", { status: 500 })]) {
    __clearTokenNameCache();
    const out = await inspectTokenName(env(stub(h)), SITE, OWNER, "my-key");
    assert.deepEqual(out, { status: "unknown" });
  }
});

test("管理令牌 401 → 抛 IdentityError unauthorized", async () => {
  const f = stub(() => new Response("{}", { status: 401 }));
  await assert.rejects(
    () => inspectTokenName(env(f), SITE, OWNER, "my-key"),
    (e) => e instanceof IdentityError && e.code === "unauthorized",
  );
});

test("5 分钟缓存：同名重复检查只打一次上游；换名字或换令牌重新查", async () => {
  const f = stub((q) => pageOf([{ name: q.get("keyword") }], 1));
  await inspectTokenName(env(f), SITE, OWNER, "my-key");
  await inspectTokenName(env(f), SITE, OWNER, "my-key");
  assert.equal(f.calls.length, 1);
  await inspectTokenName(env(f), SITE, OWNER, "other-key");
  assert.equal(f.calls.length, 2);
  await inspectTokenName(env(f), SITE, "OTHER-TOKEN", "my-key");
  assert.equal(f.calls.length, 3);
});

test("keyword 原样传参（空格、中文都由 URL 编码承载）", async () => {
  const f = stub(() => pageOf([{ name: "我的 密钥" }], 1));
  assert.deepEqual(await inspectTokenName(env(f), SITE, OWNER, "我的 密钥"), { status: "ok" });
  assert.equal(f.calls[0].q.keyword, "我的 密钥");
});

// ---- single-flight：同键并发只扫一次上游 ----

test("single-flight：同键并发共享一次扫描，两个调用拿到同一结果", async () => {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const f = stub(async () => {
    await sleep(10); // 让两个调用都进入在途状态
    return pageOf([{ name: "my-key" }], 1);
  });
  const [a, b] = await Promise.all([
    inspectTokenName(env(f), SITE, OWNER, "my-key"),
    inspectTokenName(env(f), SITE, OWNER, "my-key"),
  ]);
  assert.deepEqual(a, { status: "ok" });
  assert.deepEqual(b, { status: "ok" });
  assert.equal(f.calls.length, 1, "同键并发只允许一次上游扫描");
});

test("single-flight：并发 401 两个调用都收到 IdentityError，上游只打一次", async () => {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const f = stub(async () => {
    await sleep(10);
    return new Response("{}", { status: 401 });
  });
  const results = await Promise.allSettled([
    inspectTokenName(env(f), SITE, OWNER, "my-key"),
    inspectTokenName(env(f), SITE, OWNER, "my-key"),
  ]);
  assert.equal(results[0].status, "rejected");
  assert.equal(results[1].status, "rejected");
  for (const r of results) {
    assert.ok(r.reason instanceof IdentityError && r.reason.code === "unauthorized");
  }
  assert.equal(f.calls.length, 1);
  // 负缓存语义不变：后续调用直接 401，不再打上游
  await assert.rejects(() => inspectTokenName(env(f), SITE, OWNER, "my-key"), (e) => e instanceof IdentityError && e.code === "unauthorized");
  assert.equal(f.calls.length, 1);
});

// ---- Cache API（跨 isolate）与 401 负缓存 ----

test("Cache API 跨 isolate：清掉 L1 后同名检查不再打上游", async () => {
  const fake = fakeCache();
  await inspectTokenName({ ...env(stub(() => pageOf([{ name: "my-key" }], 1))), __cache: fake }, SITE, OWNER, "my-key");
  __clearTokenNameCache(); // 模拟换了 isolate：L1 没了，L2 还在
  const dead = stub(() => new Response("{}", { status: 500 }));
  const out = await inspectTokenName({ ...env(dead), __cache: fake }, SITE, OWNER, "my-key");
  assert.deepEqual(out, { status: "ok" });
  assert.equal(dead.calls.length, 0);
  const dump = JSON.stringify([...fake.store.entries()]);
  assert.ok(!dump.includes(OWNER), "缓存键/值里不允许出现管理令牌明文");
  assert.ok(!dump.includes("my-key"), "缓存键/值里不允许出现令牌名明文");
});

test("401 负缓存 60 秒：第二次不再打上游，TTL 到点后重新探测", async () => {
  let now = 1_000_000;
  __setShortCacheClockForTests(() => now);
  try {
    const fake = fakeCache();
    const f = stub(() => new Response("{}", { status: 401 }));
    const e = { ...env(f), __cache: fake };
    await assert.rejects(
      () => inspectTokenName(e, SITE, OWNER, "my-key"),
      (err) => err instanceof IdentityError && err.code === "unauthorized",
    );
    const n = f.calls.length;
    await assert.rejects(
      () => inspectTokenName(e, SITE, OWNER, "my-key"),
      (err) => err instanceof IdentityError && err.code === "unauthorized",
    );
    assert.equal(f.calls.length, n, "负缓存后不再打上游");
    const headers = [...fake.store.values()][0].headers;
    assert.equal(headers["cache-control"], "max-age=60");
    now += 61_000;
    await assert.rejects(() => inspectTokenName(e, SITE, OWNER, "my-key"), () => true);
    assert.equal(f.calls.length, n + 1, "60 秒后重新探测");
  } finally {
    __setShortCacheClockForTests(null);
  }
});

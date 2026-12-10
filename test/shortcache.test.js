// test/shortcache.test.js — 两级短缓存：L1 内存 + L2 Cache API。
// 覆盖命中/过期/故障静默回退，以及缓存键只有固定合成 origin + 命名空间 + SHA-256 摘要的约束。
import test from "node:test";
import assert from "node:assert/strict";
import { readCache, writeCache, sha256Hex, __clearShortCaches, __setShortCacheClockForTests, __shortCacheSize } from "../src/lib/shortcache.js";
import { fakeCache } from "./helpers/fake-cache.js";

const DIGEST = "a".repeat(64); // 合成摘要：只验证存放位置，不代表真实哈希输入
const ENV = {};

test.beforeEach(() => {
  __clearShortCaches();
  __setShortCacheClockForTests(null);
});

test("L1 命中：写后读不走 Cache API", async () => {
  const fake = fakeCache();
  await writeCache({ __cache: fake }, "quota", DIGEST, { n: 1 }, 30_000);
  const before = fake.stats.match;
  const hit = await readCache({ __cache: fake }, "quota", DIGEST);
  assert.deepEqual(hit, { n: 1 });
  assert.equal(fake.stats.match, before); // L1 直接命中
});

test("L2 命中：清掉 L1（模拟另一个 isolate）后仍能读到并回填 L1", async () => {
  const fake = fakeCache();
  await writeCache({ __cache: fake }, "id", DIGEST, { userId: 7 }, 300_000);
  __clearShortCaches(); // 只清 L1
  const hit = await readCache({ __cache: fake }, "id", DIGEST);
  assert.deepEqual(hit, { userId: 7 });
  const matches = fake.stats.match;
  assert.deepEqual(await readCache({ __cache: fake }, "id", DIGEST), { userId: 7 });
  assert.equal(fake.stats.match, matches); // 第二次由 L1 回填命中
});

test("过期：TTL 到点后视为未命中（即使 Cache API 还回旧值）", async () => {
  let now = 1_000_000;
  __setShortCacheClockForTests(() => now);
  const fake = fakeCache();
  await writeCache({ __cache: fake }, "quota", DIGEST, { n: 1 }, 30_000);
  now += 30_001;
  assert.equal(await readCache({ __cache: fake }, "quota", DIGEST), null);
  __clearShortCaches(); // 再看 L2 的 exp 兜底
  assert.equal(await readCache({ __cache: fake }, "quota", DIGEST), null);
});

test("TTL 写进 Cache-Control：30 秒 / 60 秒 / 300 秒按秒向上取整", async () => {
  for (const [ms, sec] of [[30_000, 30], [60_000, 60], [300_000, 300], [1_500, 2]]) {
    __clearShortCaches();
    const fake = fakeCache();
    await writeCache({ __cache: fake }, "cap", DIGEST, { ok: true }, ms);
    const stored = [...fake.store.values()][0];
    assert.equal(stored.headers["cache-control"], `max-age=${sec}`, `${ms}ms`);
  }
});

test("Cache API 读故障：静默回退为未命中，不抛错", async () => {
  const fake = fakeCache({ matchThrows: true });
  assert.equal(await readCache({ __cache: fake }, "quota", DIGEST), null);
});

test("Cache API 写故障：不抛错，L1 仍可用", async () => {
  const fake = fakeCache({ putThrows: true });
  await writeCache({ __cache: fake }, "quota", DIGEST, { n: 2 }, 30_000); // 不抛
  assert.deepEqual(await readCache({ __cache: fake }, "quota", DIGEST), { n: 2 });
});

test("没有 Cache API（Node 测试环境）：L1 单独工作", async () => {
  await writeCache(ENV, "quota", DIGEST, { n: 3 }, 30_000);
  assert.deepEqual(await readCache(ENV, "quota", DIGEST), { n: 3 });
});

test("缓存键：固定合成 origin + 版本盐 + 命名空间 + 64 位十六进制摘要，不含任何明文输入", async () => {
  const fake = fakeCache();
  await writeCache({ __cache: fake }, "quota", DIGEST, { n: 1 }, 30_000);
  const key = [...fake.store.keys()][0];
  assert.equal(key, `https://relay-usage-shortcache.invalid/v1/quota/${DIGEST}`);
  const body = [...fake.store.values()][0].body;
  assert.ok(!key.includes("sk-"), "键里不允许出现明文 sk");
  assert.ok(!key.includes("acct.example.com"), "上游 origin 只进摘要，不进键");
  assert.ok(!body.includes("sk-"), "缓存值里不允许出现明文 sk");
});

test("命名空间隔离：不同 ns 的同摘要互不可见", async () => {
  const fake = fakeCache();
  await writeCache({ __cache: fake }, "quota", DIGEST, { n: 1 }, 30_000);
  assert.equal(await readCache({ __cache: fake }, "id", DIGEST), null);
});

test("sha256Hex：稳定、只含十六进制、不同输入不同摘要", async () => {
  const a = await sha256Hex("id|https://acct.example.com|sk-demo");
  const b = await sha256Hex("id|https://acct.example.com|sk-demo");
  const c = await sha256Hex("id|https://acct.example.com|sk-other");
  assert.equal(a, b);
  assert.notEqual(a, c);
  assert.match(a, /^[0-9a-f]{64}$/);
  assert.ok(!a.includes("sk-demo"));
});

// ---- L1 上限（F8）：长活 isolate 的进程内 Map 不得只增不减 ----

test("L1 上限：超过 1000 条先清过期、再按插入顺序淘汰最旧；L2 仍可兜底", async () => {
  const fake = fakeCache();
  const env = { __cache: fake };
  const ttl = 60_000;
  const clock = { now: 1_000 };
  __setShortCacheClockForTests(() => clock.now);
  try {
    // 先塞一条会过期的旧项，再塞满到上限：过期项应被优先清掉，而不是挤掉有效项。
    await writeCache(env, "cap", "expired", { n: -1 }, 1);
    clock.now += 10; // 让 expired 项过期
    for (let i = 0; i < 1000; i++) await writeCache(env, "cap", `k${i}`, { n: i }, ttl);
    assert.ok(__shortCacheSize() <= 1000, `L1 大小必须有上界，实际 ${__shortCacheSize()}`);
    // 过期项已被清掉
    assert.equal(await readCache(env, "cap", "expired"), null);
    // 再写一条新的：最旧的有效项（k0）被淘汰，但 L2 仍能读到它
    await writeCache(env, "cap", "k-new", { n: 999 }, ttl);
    assert.ok(__shortCacheSize() <= 1000);
    clock.now += 0;
    __clearShortCaches("cap"); // 清 L1（模拟换了 isolate），只剩 L2
    assert.deepEqual(await readCache(env, "cap", "k0"), { n: 0 }, "被 L1 淘汰的项仍可从 L2 命中");
  } finally {
    __setShortCacheClockForTests(null);
  }
});

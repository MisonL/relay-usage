// test/routes-quota-cache.test.js — GET /api/quota 的 30 秒短缓存：
// 命中零上游、按 site+tokenId 隔离、失败不缓存、故障静默回退、值里无凭据。
import test from "node:test";
import assert from "node:assert/strict";
import { handleApi } from "../src/routes.js";
import { __clearIdentityCaches } from "../src/lib/identity.js";
import { __clearShortCaches, __setShortCacheClockForTests } from "../src/lib/shortcache.js";
import { fakeCache } from "./helpers/fake-cache.js";

const SITE = "https://acct.example.com";
const SK = "sk-demo-key";
const OWNER = "OWNER-ADMIN-TOKEN";

const J = (obj, status = 200) => new Response(JSON.stringify(obj), { status });

const QUOTA_DATA = {
  name: "my-key", total_granted: 5000000, total_used: 1000000, total_available: 4000000,
  unlimited_quota: false, expires_at: 0, allow_ips: "secret",
};

function stub(handlers) {
  const calls = [];
  const impl = async (url, init) => {
    const u = new URL(url);
    calls.push({ path: u.pathname, auth: init.headers?.Authorization });
    const h = handlers[u.pathname];
    if (!h) return new Response("nope", { status: 404 });
    return h(u.searchParams, init);
  };
  impl.calls = calls;
  return impl;
}

const handlers = (extra = {}) => ({
  "/api/log/token": () => J({ success: true, data: [{ user_id: 7, token_id: 42, token_name: "my-key", created_at: 1 }] }),
  "/api/usage/token/": () => J({ success: true, data: { ...QUOTA_DATA } }),
  ...extra,
});

const req = (sk = SK) =>
  new Request("https://worker.test/api/quota", { headers: { "X-Strait-Site": SITE, "X-Strait-Key": sk } });
const body = async (res) => await res.json();
const usageCalls = (f) => f.calls.filter((c) => c.path === "/api/usage/token/").length;

test.beforeEach(() => {
  __clearIdentityCaches();
  __clearShortCaches();
  __setShortCacheClockForTests(null);
});

test("30 秒缓存：第二次请求零上游，响应与首次一致", async () => {
  const fake = fakeCache();
  const f = stub(handlers());
  const env = { __fetch: f, __cache: fake };
  const b1 = await body(await handleApi(req(), env));
  assert.deepEqual(b1, { ok: true, name: "my-key", granted: 5000000, used: 1000000, available: 4000000, unlimited: false, expiresAt: 0 });
  assert.equal(f.calls.length, 2); // identity + usage
  const b2 = await body(await handleApi(req(), env));
  assert.deepEqual(b2, b1);
  assert.equal(f.calls.length, 2, "缓存命中不得再打上游");
});

test("30 秒到期后重新取额度（identity 仍在 5 分钟缓存内）", async () => {
  let now = Date.now();
  __setShortCacheClockForTests(() => now);
  try {
    const fake = fakeCache();
    const f = stub(handlers());
    const env = { __fetch: f, __cache: fake };
    await handleApi(req(), env);
    assert.equal(usageCalls(f), 1);
    now += 31_000;
    await handleApi(req(), env);
    assert.equal(usageCalls(f), 2, "额度缓存过期后应重新请求");
  } finally {
    __setShortCacheClockForTests(null);
  }
});

test("Cache API 跨 isolate：清掉 L1 后 identity 与 quota 都从 L2 命中，零上游", async () => {
  const fake = fakeCache();
  await handleApi(req(), { __fetch: stub(handlers()), __cache: fake });
  __clearShortCaches(); // 模拟换了 isolate
  const dead = stub({});
  const b = await body(await handleApi(req(), { __fetch: dead, __cache: fake }));
  assert.equal(b.ok, true);
  assert.equal(b.name, "my-key");
  assert.equal(dead.calls.length, 0);
});

test("失败不缓存：上游 500 → 502，下次请求重试上游", async () => {
  const fake = fakeCache();
  const f = stub(handlers({ "/api/usage/token/": () => new Response("{}", { status: 500 }) }));
  const env = { __fetch: f, __cache: fake };
  let res = await handleApi(req(), env);
  assert.equal(res.status, 502);
  assert.deepEqual(await body(res), { error: "bad_response" });
  res = await handleApi(req(), env);
  assert.equal(res.status, 502);
  assert.equal(usageCalls(f), 2, "失败结果不得进缓存");
});

test("缓存故障（读写都抛）静默回退：请求仍 200", async () => {
  const fake = fakeCache({ matchThrows: true, putThrows: true });
  const res = await handleApi(req(), { __fetch: stub(handlers()), __cache: fake });
  assert.equal(res.status, 200);
  assert.equal((await body(res)).ok, true);
});

test("缓存键与值都不含明文凭据：键只有 origin + 64 位摘要", async () => {
  const fake = fakeCache();
  const f = stub(handlers());
  await handleApi(req(), { __fetch: f, __cache: fake });
  const keys = [...fake.store.keys()];
  const quotaKey = keys.find((k) => k.includes("/quota/"));
  assert.ok(quotaKey, `缺少 quota 缓存键：${keys.join(",")}`);
  assert.match(quotaKey, /^https:\/\/relay-usage-shortcache\.invalid\/v1\/quota\/[0-9a-f]{64}$/);
  const dump = JSON.stringify([...fake.store.entries()]);
  assert.ok(!dump.includes(SK), "缓存键/值里不允许出现明文 sk");
  assert.ok(!dump.includes(OWNER), "缓存键/值里不允许出现管理令牌");
  assert.ok(!dump.includes("secret"), "上游响应里未裁剪的字段不得进缓存");
});

test("缓存按 site+tokenId 隔离：同 sk 换站点不会串数据", async () => {
  const fake = fakeCache();
  const f1 = stub(handlers());
  await handleApi(req(), { __fetch: f1, __cache: fake });
  const f2 = stub(handlers());
  const res = await handleApi(
    new Request("https://worker.test/api/quota", { headers: { "X-Strait-Site": "https://other.example.com", "X-Strait-Key": SK } }),
    { __fetch: f2, __cache: fake },
  );
  assert.equal(res.status, 200);
  assert.equal(usageCalls(f2), 1, "另一个站点必须自己取额度");
});

test("同站点两个账号的同号 tokenId：缓存按 userId 隔离，各自打上游", async () => {
  const fake = fakeCache();
  const isA = (init) => String(init.headers?.Authorization || "").includes("sk-a");
  const f = stub({
    "/api/log/token": (q, init) =>
      J({
        success: true,
        data: [{ user_id: isA(init) ? 7 : 8, token_id: 42, token_name: isA(init) ? "key-a" : "key-b", created_at: 1 }],
      }),
    "/api/usage/token/": (q, init) =>
      J({
        success: true,
        data: {
          ...QUOTA_DATA,
          name: isA(init) ? "key-a" : "key-b",
          total_granted: isA(init) ? 1000 : 2000,
          total_used: isA(init) ? 100 : 200,
          total_available: isA(init) ? 900 : 1800,
        },
      }),
  });
  const env = { __fetch: f, __cache: fake };
  const a = await body(await handleApi(req("sk-a"), env));
  const b = await body(await handleApi(req("sk-b"), env));
  assert.equal(a.name, "key-a");
  assert.equal(b.name, "key-b", "另一账号的同号 tokenId 不得读到别人的额度缓存");
  assert.equal(a.available, 900);
  assert.equal(b.available, 1800);
  assert.equal(usageCalls(f), 2, "不同 userId 必须各自请求上游");
  // 各自的第二次请求仍命中自己的缓存：键合并不会让两账号互相顶掉
  await handleApi(req("sk-a"), env);
  await handleApi(req("sk-b"), env);
  assert.equal(usageCalls(f), 2);
});

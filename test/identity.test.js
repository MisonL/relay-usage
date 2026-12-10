// test/identity.test.js — 两级模式：sk 身份解析、SITE_TOKENS 配置、能力探测与缓存。
import test from "node:test";
import assert from "node:assert/strict";
import {
  resolveIdentity,
  parseSiteTokens,
  pickSiteToken,
  detectCapabilities,
  IdentityError,
  __clearIdentityCaches,
} from "../src/lib/identity.js";
import { fakeCache } from "./helpers/fake-cache.js";

const site = new URL("https://acct.example.com");

// 按 pathname+query 顺序分派的假 fetch；calls 记录每次调用。
// delay > 0 时每次调用先挂起；overlap(a, b) 断言 a 与 b 确实同时在路上（按 path+query 分类）。
function fakeFetch(routes, { delay = 0 } = {}) {
  const calls = [];
  const active = [];
  const overlaps = [];
  const labelOf = (u) => {
    if (u.pathname === "/api/log/self") {
      if (u.searchParams.has("type")) return "self:type";
      if (u.searchParams.has("group")) return "self:group";
      return "self:sample";
    }
    if (u.pathname === "/api/log/self/export") return "self:export";
    if (u.pathname === "/api/token/search") return "search";
    return u.pathname;
  };
  const impl = async (url, init) => {
    const u = new URL(url);
    const q = u.searchParams;
    const label = labelOf(u);
    calls.push({ pathname: u.pathname, query: Object.fromEntries(q), headers: init.headers, redirect: init.redirect });
    overlaps.push([label, ...active]);
    active.push(label);
    try {
      if (delay > 0) await new Promise((r) => setTimeout(r, delay));
      for (const r of routes) {
        if (r.pathname === u.pathname && (!r.when || r.when(q))) {
          const res = typeof r.res === "function" ? r.res() : r.res;
          return res instanceof Response ? res : new Response(JSON.stringify(res), { status: 200 });
        }
      }
      return new Response("not found", { status: 404 });
    } finally {
      active.splice(active.lastIndexOf(label), 1);
    }
  };
  impl.calls = calls;
  impl.overlap = (a, b) => overlaps.some(([mine, ...rest]) => (mine === a && rest.includes(b)) || (mine === b && rest.includes(a)));
  return impl;
}
const envFor = (impl) => ({ STRAIT_BASE_URL: "https://acct.example.com", __fetch: impl });

// 能力探测的站点桩：export 默认 404；样本页 100/页、total 500、1 行数据；
// type/group 探测页默认空（= 过滤生效）。
function capRoutes({ exportRes, sample, typeProbe, groupProbe } = {}) {
  return [
    { pathname: "/api/log/self/export", res: exportRes ?? new Response("no", { status: 404 }) },
    {
      pathname: "/api/log/self",
      when: (q) => q.has("type"),
      res: typeProbe ?? { success: true, data: { items: [], page: 1, page_size: 1, total: 0 } },
    },
    {
      pathname: "/api/log/self",
      when: (q) => q.has("group"),
      res: groupProbe ?? { success: true, data: { items: [], page: 1, page_size: 1, total: 0 } },
    },
    {
      pathname: "/api/log/self",
      res: sample ?? { success: true, data: { items: [{ id: 1, type: 2, group: "g1" }], page: 1, page_size: 100, total: 500 } },
    },
  ];
}

test.beforeEach(() => __clearIdentityCaches());

// ---- resolveIdentity ----

test("resolveIdentity 取首行身份并只走请求头", async () => {
  const impl = fakeFetch([
    { pathname: "/api/log/token", res: { success: true, data: [{ user_id: 7, token_id: 42, token_name: "my-key", ip: "1.2.3.4" }] } },
  ]);
  const id = await resolveIdentity(envFor(impl), site, "sk-demo");
  assert.deepEqual(id, { userId: 7, tokenId: 42, tokenName: "my-key" });
  assert.equal(impl.calls[0].headers.Authorization, "Bearer sk-demo");
  assert.equal(impl.calls[0].redirect, "manual");
  assert.ok(!impl.calls[0].pathname.includes("sk-demo"));
});

test("resolveIdentity 支持 data.items 形状", async () => {
  const impl = fakeFetch([
    { pathname: "/api/log/token", res: { success: true, data: { items: [{ user_id: 3, token_id: 9, token_name: "k3" }] } } },
  ]);
  const id = await resolveIdentity(envFor(impl), site, "sk-x");
  assert.deepEqual(id, { userId: 3, tokenId: 9, tokenName: "k3" });
});

test("resolveIdentity 无行报 no_data_yet，且失败不入缓存", async () => {
  const impl = fakeFetch([{ pathname: "/api/log/token", res: { success: true, data: [] } }]);
  await assert.rejects(() => resolveIdentity(envFor(impl), site, "sk-a"), (e) => e instanceof IdentityError && e.code === "no_data_yet");
  await assert.rejects(() => resolveIdentity(envFor(impl), site, "sk-a"), () => true);
  assert.equal(impl.calls.length, 2); // 失败不缓存，重试真打上游
});

test("resolveIdentity 401 报 unauthorized", async () => {
  const impl = fakeFetch([{ pathname: "/api/log/token", res: new Response("{}", { status: 401 }) }]);
  await assert.rejects(() => resolveIdentity(envFor(impl), site, "sk-bad"), (e) => e.code === "unauthorized");
});

test("resolveIdentity 429 报 rate_limited", async () => {
  const impl = fakeFetch([{ pathname: "/api/log/token", res: new Response("{}", { status: 429, headers: { "retry-after": "0" } }) }]);
  await assert.rejects(() => resolveIdentity(envFor(impl), site, "sk"), (e) => e.code === "rate_limited");
});

test("resolveIdentity 非 new-api 形状报 bad_response", async () => {
  const impl = fakeFetch([{ pathname: "/api/log/token", res: { someRandomPage: true } }]);
  await assert.rejects(() => resolveIdentity(envFor(impl), site, "sk"), (e) => e.code === "bad_response");
});

test("resolveIdentity 首行缺 user_id 报 bad_response", async () => {
  const impl = fakeFetch([{ pathname: "/api/log/token", res: { success: true, data: [{ token_id: 1 }] } }]);
  await assert.rejects(() => resolveIdentity(envFor(impl), site, "sk"), (e) => e.code === "bad_response");
});

test("resolveIdentity 成功结果按站点+sk摘要缓存，换 sk 独立", async () => {
  const impl = fakeFetch([
    { pathname: "/api/log/token", res: { success: true, data: [{ user_id: 1, token_id: 2, token_name: "n" }] } },
  ]);
  const e = envFor(impl);
  await resolveIdentity(e, site, "sk-cache");
  await resolveIdentity(e, site, "sk-cache");
  assert.equal(impl.calls.length, 1); // 第二次命中缓存
  await resolveIdentity(e, site, "sk-other");
  assert.equal(impl.calls.length, 2); // 不同 sk 独立解析
});

// ---- SITE_TOKENS 配置 ----

test("parseSiteTokens 数组结构 + pickSiteToken 精确匹配取第一个", () => {
  const raw = JSON.stringify({
    "https://a.example": [
      { token: "T7", userId: 7 },
      { token: "T7dup", userId: 7 },
      { token: "T8", userId: "8" }, // 字符串数字归一化
      { userId: 9 }, // 无 token，跳过
      { token: "T", userId: null }, // 无 userId，跳过
    ],
  });
  const m = parseSiteTokens(raw);
  assert.deepEqual(pickSiteToken(m, "https://a.example", 7), { token: "T7", userId: 7 }); // 重复 user_id 取第一项（未定义行为）
  assert.deepEqual(pickSiteToken(m, "https://a.example", 8), { token: "T8", userId: 8 });
  assert.equal(pickSiteToken(m, "https://a.example", 9), null);
  assert.equal(pickSiteToken(m, "https://a.example", 10), null);
});

test("parseSiteTokens 对缺失/非法 JSON/非数组值一律给空表，不抛错", () => {
  assert.deepEqual(parseSiteTokens(undefined), {});
  assert.deepEqual(parseSiteTokens(""), {});
  assert.deepEqual(parseSiteTokens("{not json"), {});
  assert.deepEqual(parseSiteTokens("[1,2]"), {}); // 顶层非对象
  assert.deepEqual(parseSiteTokens(JSON.stringify({ "https://a.example": { token: "T", userId: 1 } })), {}); // 对象形不是数组 → 未配置
  const m = parseSiteTokens(JSON.stringify({ "https://b.example": [] }));
  assert.equal(pickSiteToken(m, "https://b.example", 1), null);
});

test("pickSiteToken 忽略非整数 userId 查询", () => {
  const m = parseSiteTokens(JSON.stringify({ "https://a.example": [{ token: "T", userId: 7 }] }));
  assert.equal(pickSiteToken(m, "https://a.example", null), null);
  assert.equal(pickSiteToken(m, "https://a.example", undefined), null);
  assert.equal(pickSiteToken(m, "https://a.example", "7"), null); // 不做字符串宽松匹配
});

// ---- detectCapabilities ----

test("能力探测：无 export 路由、page_size 回传 100、过滤生效", async () => {
  const impl = fakeFetch(capRoutes());
  const caps = await detectCapabilities(envFor(impl), site, "OWNER-TOKEN-32CHARS-aaaaaaaaaaaaaaaa");
  assert.equal(caps.tokenKind, "legacy");
  assert.equal(caps.exportRoute, false);
  assert.equal(caps.pageSizeMax, 100);
  assert.equal(caps.totalCap, null);
  assert.deepEqual(caps.filters, { scope: "detail", type: true, group: true });
  assert.equal(impl.calls.length, 4); // export 1 + 样本 1 + type 1 + group 1
  const sampleCall = impl.calls.find((c) => c.pathname === "/api/log/self" && !c.query.type && !c.query.group);
  assert.equal(sampleCall.query.page_size, "500");
  assert.equal(sampleCall.headers.Authorization, "Bearer OWNER-TOKEN-32CHARS-aaaaaaaaaaaaaaaa");
});

test("能力探测：export 存在（200 但非 JSON 流也算）", async () => {
  const impl = fakeFetch(capRoutes({ exportRes: new Response('{"a":1}\n{"a":2}', { status: 200 }) }));
  const caps = await detectCapabilities(envFor(impl), site, "OWNER");
  assert.equal(caps.exportRoute, true);
});

test("能力探测：过滤无效（探测值仍返回他类行）→ filters false", async () => {
  const mixed = { success: true, data: { items: [{ id: 2, type: 2, group: "g1" }], page: 1, page_size: 1, total: 500 } };
  const impl = fakeFetch(capRoutes({ typeProbe: mixed, groupProbe: mixed }));
  const caps = await detectCapabilities(envFor(impl), site, "OWNER");
  assert.deepEqual(caps.filters, { scope: "detail", type: false, group: false });
});

test("能力探测：账号无日志时 filters 判 false（不可证实）", async () => {
  const impl = fakeFetch(capRoutes({ sample: { success: true, data: { items: [], page: 1, page_size: 100, total: 0 } } }));
  const caps = await detectCapabilities(envFor(impl), site, "OWNER");
  assert.deepEqual(caps.filters, { scope: "detail", type: false, group: false });
});

test("能力探测：total 恰为 10000 时报 totalCap=10000", async () => {
  const impl = fakeFetch(
    capRoutes({ sample: { success: true, data: { items: [{ id: 1 }], page: 1, page_size: 100, total: 10000 } } }),
  );
  const caps = await detectCapabilities(envFor(impl), site, "OWNER");
  assert.equal(caps.totalCap, 10000);
});

test("能力探测：page_size 回传异常时回退默认 100", async () => {
  const impl = fakeFetch(
    capRoutes({ sample: { success: true, data: { items: [{ id: 1 }], page: 1, page_size: 0, total: 1 } } }),
  );
  const caps = await detectCapabilities(envFor(impl), site, "OWNER");
  assert.equal(caps.pageSizeMax, 100);
});

test("能力探测：nap_ 前缀令牌判 pat", async () => {
  const impl = fakeFetch(capRoutes());
  const caps = await detectCapabilities(envFor(impl), site, "nap_secret");
  assert.equal(caps.tokenKind, "pat");
});

test("能力探测：管理令牌 401 抛 unauthorized（路由层据此降级 limited）", async () => {
  const impl = fakeFetch(capRoutes({ sample: new Response("{}", { status: 401 }) }));
  await assert.rejects(() => detectCapabilities(envFor(impl), site, "DEAD"), (e) => e.code === "unauthorized");
});

test("能力探测：探测子请求 429 时降级不炸", async () => {
  const rate = new Response("{}", { status: 429, headers: { "retry-after": "0" } });
  const impl = fakeFetch(capRoutes({ exportRes: rate, typeProbe: rate, groupProbe: rate }));
  const caps = await detectCapabilities(envFor(impl), site, "OWNER");
  assert.equal(caps.exportRoute, false);
  assert.deepEqual(caps.filters, { scope: "detail", type: false, group: false });
});

test("能力探测：成功结果缓存；管理令牌 401 负缓存后仍如实报错", async () => {
  const impl = fakeFetch(capRoutes());
  const e = envFor(impl);
  await detectCapabilities(e, site, "OWNER");
  const n1 = impl.calls.length;
  await detectCapabilities(e, site, "OWNER");
  assert.equal(impl.calls.length, n1); // 命中缓存
  await detectCapabilities(e, site, "OWNER2");
  assert.equal(impl.calls.length, n1 + 4); // 不同令牌独立探测

  const dead = fakeFetch(capRoutes({ sample: new Response("{}", { status: 401 }) }));
  const ed = envFor(dead);
  await assert.rejects(() => detectCapabilities(ed, site, "DEAD"), (e2) => e2.code === "unauthorized");
  await assert.rejects(() => detectCapabilities(ed, site, "DEAD"), (e2) => e2.code === "unauthorized");
  assert.equal(dead.calls.length, 2); // 第二轮命中负缓存：仍报 unauthorized，但不再打上游
});

// ---- Cache API（跨 isolate 短缓存）与并行探测 ----

test("能力探测并行：export 与样本页同时、type 与 group 同时", async () => {
  const impl = fakeFetch(capRoutes(), { delay: 10 });
  const caps = await detectCapabilities(envFor(impl), site, "OWNER");
  assert.equal(impl.calls.length, 4); // export + 样本 + type + group
  assert.equal(caps.pageSizeMax, 100);
  assert.deepEqual(caps.filters, { scope: "detail", type: true, group: true });
  assert.ok(impl.overlap("self:export", "self:sample"), "export 探测与样本页应同时在路上");
  assert.ok(impl.overlap("self:type", "self:group"), "type 与 group 探测应同时在路上");
});

test("能力探测并行后任一探测 401：仍抛 unauthorized，并写 60 秒负缓存", async () => {
  const fake = fakeCache();
  const impl = fakeFetch(capRoutes({ typeProbe: new Response("{}", { status: 401 }) }));
  const e = { ...envFor(impl), __cache: fake };
  await assert.rejects(() => detectCapabilities(e, site, "DEAD"), (err) => err instanceof IdentityError && err.code === "unauthorized");
  const n = impl.calls.length;
  await assert.rejects(() => detectCapabilities(e, site, "DEAD"), (err) => err.code === "unauthorized");
  assert.equal(impl.calls.length, n, "负缓存后不再打上游");
  const headers = [...fake.store.values()][0].headers;
  assert.equal(headers["cache-control"], "max-age=60");
});

test("能力探测正向缓存 5 分钟：Cache API 条目 max-age=300", async () => {
  const fake = fakeCache();
  await detectCapabilities({ ...envFor(fakeFetch(capRoutes())), __cache: fake }, site, "OWNER", { userId: 7 });
  const headers = [...fake.store.values()][0].headers;
  assert.equal(headers["cache-control"], "max-age=300");
});

test("能力探测：Cache API 跨 isolate 命中（清掉 L1 后零上游），键里无令牌明文", async () => {
  const fake = fakeCache();
  await detectCapabilities({ ...envFor(fakeFetch(capRoutes())), __cache: fake }, site, "OWNER", { userId: 7 });
  __clearIdentityCaches(); // 模拟换了 isolate：L1 没了，L2 还在
  const dead = fakeFetch([{ pathname: "/api/log/self", res: new Response("{}", { status: 500 }) }]);
  const caps = await detectCapabilities({ ...envFor(dead), __cache: fake }, site, "OWNER", { userId: 7 });
  assert.equal(dead.calls.length, 0);
  assert.equal(caps.pageSizeMax, 100);
  const dump = JSON.stringify([...fake.store.entries()]);
  assert.ok(!dump.includes("OWNER"), "缓存键/值里不允许出现管理令牌明文");
});

test("能力探测：Cache API 故障时静默回退到上游", async () => {
  const impl = fakeFetch(capRoutes());
  const caps = await detectCapabilities(
    { ...envFor(impl), __cache: fakeCache({ matchThrows: true, putThrows: true }) },
    site,
    "OWNER",
  );
  assert.equal(caps.pageSizeMax, 100);
  assert.equal(impl.calls.length, 4);
});

test("resolveIdentity：Cache API 跨 isolate 命中（清掉 L1 后零上游）", async () => {
  const fake = fakeCache();
  const first = await resolveIdentity(
    { ...envFor(fakeFetch([{ pathname: "/api/log/token", res: { success: true, data: [{ user_id: 7, token_id: 42, token_name: "my-key" }] } }])), __cache: fake },
    site,
    "sk-l2",
  );
  assert.deepEqual(first, { userId: 7, tokenId: 42, tokenName: "my-key" });
  __clearIdentityCaches();
  const dead = fakeFetch([]);
  const second = await resolveIdentity({ ...envFor(dead), __cache: fake }, site, "sk-l2");
  assert.deepEqual(second, first);
  assert.equal(dead.calls.length, 0);
  const dump = JSON.stringify([...fake.store.entries()]);
  assert.ok(!dump.includes("sk-l2"), "缓存键/值里不允许出现明文 sk");
});

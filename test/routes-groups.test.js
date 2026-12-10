// test/routes-groups.test.js — 分组切换：双凭据校验、分组白名单、只改 group 的回写、凭据不外泄。
import test from "node:test";
import assert from "node:assert/strict";
import { handleApi } from "../src/routes.js";
import { __clearIdentityCaches } from "../src/lib/identity.js";

const SITE = "https://acct.example.com";
const SK = "sk-demo-key";
const AT = "USER-ACCESS-TOKEN";
const OWNER = "OWNER-ADMIN-TOKEN";

const J = (obj, status = 200, headers = {}) => new Response(JSON.stringify(obj), { status, headers });

function stub(handlers) {
  const calls = [];
  const impl = async (url, init = {}) => {
    const u = new URL(url);
    calls.push({
      path: u.pathname,
      q: Object.fromEntries(u.searchParams),
      auth: init.headers?.Authorization,
      user: init.headers?.["New-Api-User"],
      method: init.method || "GET",
      body: typeof init.body === "string" ? JSON.parse(init.body) : null,
    });
    const h = handlers[u.pathname];
    if (!h) return new Response("nope", { status: 404 });
    return h(u.searchParams, calls.length, init);
  };
  impl.calls = calls;
  return impl;
}

const ROW = {
  created_at: 1764518400, type: 2, model_name: "deepseek-chat", group: "vip", quota: 1200,
  user_id: 7, token_id: 42, token_name: "my-key",
};

// GET /api/token/{id} 的完整对象：只有可写字段会被回写，key/used_quota 等绝不能进 PUT。
const TOKEN = {
  id: 42,
  user_id: 7,
  key: "sk-masked-value",
  name: "my-key",
  group: "vip",
  expired_time: -1,
  remain_quota: 12345,
  unlimited_quota: false,
  model_limits_enabled: false,
  model_limits: "",
  allow_ips: "1.2.3.4",
  cross_group_retry: false,
  used_quota: 500,
  created_time: 111,
  accessed_time: 222,
};

const GROUPS = {
  default: { desc: "默认", ratio: 1 },
  vip: { desc: "特惠", ratio: 0.052 },
  vip2: { desc: "更优惠", ratio: 0.04 },
  auto: { desc: "自动", ratio: "auto" },
};

function handlers(extra = {}) {
  return {
    "/api/log/token": () => J({ success: true, data: [{ ...ROW }] }),
    "/api/user/self": () => J({ success: true, data: { id: 7, username: "owner" } }),
    "/api/token/42": () => J({ success: true, data: { ...TOKEN } }),
    "/api/user/self/groups": () => J({ success: true, data: GROUPS }),
    "/api/token/": () => J({ success: true, message: "" }),
    ...extra,
  };
}

const req = (path, { method = "GET", site = SITE, sk = SK, at = AT, body } = {}) =>
  new Request(`https://worker.test${path}`, {
    method,
    headers: {
      ...(site !== null ? { "X-Strait-Site": site } : {}),
      ...(sk !== null ? { "X-Strait-Key": sk } : {}),
      ...(at !== null ? { "X-Strait-Access-Token": at } : {}),
      ...(body !== undefined ? { "content-type": "application/json" } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });

const env = (fetch) => ({ __fetch: fetch });
const body = async (res) => await res.json();

test.beforeEach(() => __clearIdentityCaches());

// ---- GET /api/groups ----

test("groups：双凭据校验通过后返回当前分组与分组列表", async () => {
  const f = stub(handlers());
  const res = await handleApi(req("/api/groups"), env(f));
  assert.equal(res.status, 200);
  const b = await body(res);
  assert.deepEqual(b, {
    ok: true,
    currentGroup: "vip",
    groups: [
      { name: "auto", ratio: null, desc: "自动" },
      { name: "default", ratio: 1, desc: "默认" },
      { name: "vip", ratio: 0.052, desc: "特惠" },
      { name: "vip2", ratio: 0.04, desc: "更优惠" },
    ],
    canSwitch: true,
  });
  // sk 只解析身份；账号校验、令牌读取与分组列表都走访问令牌
  assert.equal(f.calls.find((c) => c.path === "/api/log/token").auth, `Bearer ${SK}`);
  assert.equal(f.calls.find((c) => c.path === "/api/user/self").auth, `Bearer ${AT}`);
  assert.equal(f.calls.find((c) => c.path === "/api/token/42").auth, `Bearer ${AT}`);
  assert.equal(f.calls.find((c) => c.path === "/api/user/self/groups").auth, `Bearer ${AT}`);
  assert.ok(!JSON.stringify(b).includes(AT));
  assert.ok(!JSON.stringify(b).includes(SK));
  assert.ok(!JSON.stringify(b).includes(OWNER));
});

test("groups：缺访问令牌 → missing_credential，不打上游", async () => {
  const f = stub(handlers());
  const res = await handleApi(req("/api/groups", { at: null }), env(f));
  assert.equal(res.status, 200);
  assert.deepEqual(await body(res), { ok: false, reason: "missing_credential" });
  assert.equal(f.calls.length, 0);
});

test("groups：访问令牌属于别的账号 → access_token_mismatch，不读令牌详情", async () => {
  const f = stub(handlers({ "/api/user/self": () => J({ success: true, data: { id: 8 } }) }));
  const b = await body(await handleApi(req("/api/groups"), env(f)));
  assert.deepEqual(b, { ok: false, reason: "access_token_mismatch" });
  assert.equal(f.calls.filter((c) => c.path === "/api/token/42").length, 0);
});

test("groups：分组名两侧空格被忽略，trim 后重名只保留第一条", async () => {
  const f = stub(handlers({
    "/api/user/self/groups": () => J({ success: true, data: {
      " vip ": { desc: "带空格", ratio: 0.052 },
      vip: { desc: "重复", ratio: 0.9 },
      "  ": { desc: "空名", ratio: 1 },
    } }),
  }));
  const b = await body(await handleApi(req("/api/groups"), env(f)));
  assert.deepEqual(b.groups, [{ name: "vip", ratio: 0.052, desc: "带空格" }]);
});

test("groups：访问令牌 401 → access_token_invalid", async () => {
  const f = stub(handlers({ "/api/user/self": () => new Response("{}", { status: 401 }) }));
  const b = await body(await handleApi(req("/api/groups"), env(f)));
  assert.deepEqual(b, { ok: false, reason: "access_token_invalid" });
});

test("groups：上游 429 → ok:false reason=rate_limited，并透传 Retry-After（与 errRes 同口径）", async () => {
  let n = 0;
  const f = stub(
    handlers({
      "/api/log/token": () =>
        ++n === 1
          ? new Response("", { status: 429, headers: { "retry-after": "0" } })
          : new Response("", { status: 429, headers: { "retry-after": "3" } }),
    }),
  );
  const res = await handleApi(req("/api/groups"), env(f));
  assert.equal(res.status, 200, "分组端点保持 HTTP 200 + ok 标志");
  assert.equal(res.headers.get("retry-after"), "3");
  // JSON 里同时带 retryAfterMs（毫秒，已按 60 秒封顶）：前端优先读它，响应头保留兼容
  assert.deepEqual(await body(res), { ok: false, reason: "rate_limited", retryAfterMs: 3000 });
});

test("groups：访问令牌 403（PAT scope 不足）→ access_denied", async () => {
  const f = stub(handlers({ "/api/user/self": () => new Response("{}", { status: 403 }) }));
  const b = await body(await handleApi(req("/api/groups"), env(f)));
  assert.deepEqual(b, { ok: false, reason: "access_denied" });
});

test("groups：令牌不存在或 id 对不上 → token_not_found", async () => {
  for (const handler of [
    () => new Response("{}", { status: 404 }),
    () => J({ success: true, data: { ...TOKEN, id: 999 } }),
  ]) {
    __clearIdentityCaches();
    const f = stub(handlers({ "/api/token/42": handler }));
    const b = await body(await handleApi(req("/api/groups"), env(f)));
    assert.deepEqual(b, { ok: false, reason: "token_not_found" });
  }
});

test("groups：方法不符 → method_not_allowed", async () => {
  const res = await handleApi(req("/api/groups", { method: "POST" }), env(stub(handlers())));
  assert.deepEqual(await body(res), { ok: false, reason: "method_not_allowed" });
});

// ---- PUT /api/group ----

test("group(PUT)：成功回写只改 group，保留其它可写字段，不带 key/used_quota", async () => {
  const f = stub(handlers());
  const res = await handleApi(req("/api/group", { method: "PUT", body: { group: "vip2" } }), env(f));
  assert.equal(res.status, 200);
  const b = await body(res);
  assert.deepEqual(b, { ok: true, group: "vip2" });

  const put = f.calls.find((c) => c.path === "/api/token/" && c.method === "PUT");
  assert.ok(put, "没有发出 PUT /api/token/");
  assert.equal(put.auth, `Bearer ${AT}`);
  assert.deepEqual(put.body, {
    id: 42,
    name: "my-key",
    expired_time: -1,
    remain_quota: 12345,
    unlimited_quota: false,
    model_limits_enabled: false,
    model_limits: "",
    allow_ips: "1.2.3.4",
    cross_group_retry: false,
    group: "vip2",
  });
  assert.equal(put.body.key, undefined);
  assert.equal(put.body.used_quota, undefined);
  assert.equal(put.body.created_time, undefined);
  assert.equal(put.body.user_id, undefined);
  assert.ok(!JSON.stringify(b).includes(AT));
  assert.ok(!JSON.stringify(b).includes(SK));
});

test("group(PUT)：目标分组不在站点分组列表 → invalid_group，不发 PUT", async () => {
  const f = stub(handlers());
  const res = await handleApi(req("/api/group", { method: "PUT", body: { group: "not-exist" } }), env(f));
  assert.equal(res.status, 200);
  assert.deepEqual(await body(res), { ok: false, reason: "invalid_group" });
  assert.equal(f.calls.filter((c) => c.method === "PUT").length, 0);
});

test("group(PUT)：站点提供 auto 时允许切到 auto", async () => {
  const f = stub(handlers());
  const b = await body(await handleApi(req("/api/group", { method: "PUT", body: { group: "auto" } }), env(f)));
  assert.deepEqual(b, { ok: true, group: "auto" });
  assert.equal(f.calls.find((c) => c.method === "PUT").body.group, "auto");
});

test("group(PUT)：令牌快照在分组白名单之后读取，PUT 使用最新快照", async () => {
  let tokenReads = 0;
  const f = stub(handlers({
    "/api/token/42": () => {
      tokenReads += 1;
      return J({ success: true, data: { ...TOKEN, remain_quota: tokenReads === 1 ? 111 : 222 } });
    },
  }));
  // 先走一次 GET /api/groups（读令牌 #1）；PUT 必须重新读（#2）并用 #2 的快照回写
  await handleApi(req("/api/groups"), env(f));
  const b = await body(await handleApi(req("/api/group", { method: "PUT", body: { group: "vip2" } }), env(f)));
  assert.deepEqual(b, { ok: true, group: "vip2" });
  const put = f.calls.find((c) => c.path === "/api/token/" && c.method === "PUT");
  assert.equal(put.body.remain_quota, 222, "PUT 用了更早的令牌快照");
  // 同一次 PUT 调用里：分组列表先于令牌快照，令牌快照先于 PUT
  const groupsIdx = f.calls.map((c) => c.path).lastIndexOf("/api/user/self/groups");
  const tokenIdx = f.calls.map((c) => c.path).lastIndexOf("/api/token/42");
  const putIdx = f.calls.indexOf(put);
  assert.ok(groupsIdx < tokenIdx && tokenIdx < putIdx, "读取顺序应为 groups → token → PUT");
});

test("group(PUT)：访问令牌 403 → access_denied，不写令牌", async () => {
  const f = stub(handlers({ "/api/user/self": () => new Response("{}", { status: 403 }) }));
  const b = await body(await handleApi(req("/api/group", { method: "PUT", body: { group: "vip2" } }), env(f)));
  assert.deepEqual(b, { ok: false, reason: "access_denied" });
  assert.equal(f.calls.filter((c) => c.method === "PUT").length, 0);
});

test("group(PUT)：空分组/坏 JSON → invalid_param；上游 success:false → update_failed", async () => {
  let res = await handleApi(req("/api/group", { method: "PUT", body: { group: "  " } }), env(stub(handlers())));
  assert.deepEqual(await body(res), { ok: false, reason: "invalid_param" });

  const badJson = new Request("https://worker.test/api/group", {
    method: "PUT",
    headers: { "X-Strait-Site": SITE, "X-Strait-Key": SK, "X-Strait-Access-Token": AT, "content-type": "application/json" },
    body: "{oops",
  });
  res = await handleApi(badJson, env(stub(handlers())));
  assert.deepEqual(await body(res), { ok: false, reason: "invalid_param" });

  __clearIdentityCaches();
  const f = stub(handlers({ "/api/token/": () => J({ success: false, message: "no" }) }));
  res = await handleApi(req("/api/group", { method: "PUT", body: { group: "vip2" } }), env(f));
  assert.deepEqual(await body(res), { ok: false, reason: "update_failed" });
});

test("group：缺少任一凭据都不打上游，也不回显凭据", async () => {
  for (const opts of [{ at: null }, { sk: null }, { site: null }]) {
    const f = stub(handlers());
    const res = await handleApi(req("/api/group", { method: "PUT", body: { group: "vip2" }, ...opts }), env(f));
    const text = await res.text();
    assert.deepEqual(JSON.parse(text), { ok: false, reason: "missing_credential" });
    assert.equal(f.calls.length, 0);
    assert.ok(!text.includes(AT));
    assert.ok(!text.includes(SK));
  }
});

// ---- 请求体限额：不信任 Content-Length（PUT /api/group 是唯一请求体入口） ----

test("group(PUT)：无 Content-Length 的超大请求体必须按 invalid_param 拒绝", async () => {
  const f = stub(handlers());
  // group 本身合法（≤64），超限的是同一个 JSON 里的其他字段：只按 content-length
  // 判断会放行任意大的请求体，真实字节数必须自己数。
  const res = await handleApi(
    req("/api/group", { method: "PUT", body: { group: "vip2", pad: "x".repeat(5000) } }),
    env(f),
  );
  // 分组端点统一 HTTP 200 + ok 标志（前端按 reason 出文案）
  assert.equal(res.status, 200);
  assert.deepEqual(await body(res), { ok: false, reason: "invalid_param" });
  assert.equal(f.calls.length, 0, "超限请求体不得进入身份解析或上游调用");
});

test("group(PUT)：chunked（流式、无 Content-Length）请求体按真实字节数拒绝", async () => {
  const payload = JSON.stringify({ group: "vip2", pad: "x".repeat(5000) });
  const bytes = new TextEncoder().encode(payload);
  const mid = Math.floor(bytes.length / 2);
  const stream = new ReadableStream({
    start(controller) {
      controller.enqueue(bytes.slice(0, mid));
      controller.enqueue(bytes.slice(mid));
      controller.close();
    },
  });
  const request = new Request(`https://worker.test/api/group`, {
    method: "PUT",
    headers: {
      "X-Strait-Site": SITE,
      "X-Strait-Key": SK,
      "X-Strait-Access-Token": AT,
      "content-type": "application/json",
    },
    body: stream,
    duplex: "half",
  });
  const f = stub(handlers());
  const res = await handleApi(request, env(f));
  assert.equal(res.status, 200);
  assert.deepEqual(await body(res), { ok: false, reason: "invalid_param" });
  assert.equal(f.calls.length, 0);
});

// ---- 老版 new-api 的 New-Api-User 请求头：只随访问令牌调用附带 ----

test("New-Api-User：/api/groups 的访问令牌调用带 user id，sk 调用不带", async () => {
  const f = stub(handlers());
  const b = await body(await handleApi(req("/api/groups"), env(f)));
  assert.equal(b.ok, true);
  const atCalls = f.calls.filter((c) => c.auth === `Bearer ${AT}`);
  assert.ok(atCalls.length >= 3, `访问令牌调用只有 ${atCalls.length} 次`);
  for (const c of atCalls) assert.equal(c.user, "7", `${c.path} 缺少 New-Api-User`);
  // sk 解析身份是调用者自己的密钥，不是登录态接口，不能带这个头
  const skCalls = f.calls.filter((c) => c.auth === `Bearer ${SK}`);
  assert.ok(skCalls.length >= 1);
  for (const c of skCalls) assert.equal(c.user, undefined, `${c.path} 不该带 New-Api-User`);
});

test("New-Api-User：PUT /api/group 的每个访问令牌调用都带 user id", async () => {
  const f = stub(handlers());
  const b = await body(await handleApi(req("/api/group", { method: "PUT", body: { group: "vip2" } }), env(f)));
  assert.deepEqual(b, { ok: true, group: "vip2" });
  const atCalls = f.calls.filter((c) => c.auth === `Bearer ${AT}`);
  assert.ok(atCalls.length >= 4, "user/self + groups + token 快照 + PUT 都应走访问令牌");
  for (const c of atCalls) assert.equal(c.user, "7", `${c.path} 缺少 New-Api-User`);
});

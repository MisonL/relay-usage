// test/upstream.test.js
import test from "node:test";
import assert from "node:assert/strict";
import { upstreamJson, UpstreamError } from "../src/upstream.js";

const env = (impl, token = "TEST-TOKEN") => ({ STRAIT_ACCESS_TOKEN: token, STRAIT_BASE_URL: "https://up.test", __fetch: impl });

test("Authorization 一律带 Bearer 前缀（上游 sk 端点只认 Bearer）", async () => {
  let seen;
  const envx = env(async (url, init) => { seen = init.headers.Authorization; return new Response(JSON.stringify({ data: { ok: 1 } }), { status: 200 }); });
  await upstreamJson(envx, "/api/log/self", { query: { p: 1 } });
  assert.equal(seen, "Bearer TEST-TOKEN");
});

test("上游裸值 401、Bearer 200：一律 Bearer 才能通过", async () => {
  // 复刻上游实测：Authorization: sk-xxx -> 401 {"message":"Invalid Bearer token"}
  const impl = async (url, init) => {
    const auth = init.headers.Authorization || "";
    if (!auth.startsWith("Bearer ")) {
      return new Response(JSON.stringify({ message: "Invalid Bearer token" }), { status: 401 });
    }
    return new Response(JSON.stringify({ code: true, data: [{ ok: 1 }] }), { status: 200 });
  };
  const envx = env(impl);
  const j = await upstreamJson(envx, "/api/log/token", { token: "sk-real-key" });
  assert.deepEqual(j, { code: true, data: [{ ok: 1 }] });
});

test("401 抛 unauthorized", async () => {
  const envx = env(async () => new Response("{}", { status: 401 }));
  await assert.rejects(() => upstreamJson(envx, "/api/log/self"), (e) => e instanceof UpstreamError && e.kind === "unauthorized");
});

test("429 按 Retry-After 重试一次后成功", async () => {
  let n = 0;
  const envx = env(async () => (++n === 1 ? new Response("", { status: 429, headers: { "retry-after": "0" } }) : new Response(JSON.stringify({ data: [] }), { status: 200 })));
  const j = await upstreamJson(envx, "/api/log/self");
  assert.deepEqual(j, { data: [] });
  assert.equal(n, 2);
});

test("429 最终响应的 Retry-After 秒数带进 UpstreamError（第一次 0，第二次 3）", async () => {
  let n = 0;
  const envx = env(async () => (++n === 1
    ? new Response("", { status: 429, headers: { "retry-after": "0" } })
    : new Response("", { status: 429, headers: { "retry-after": "3" } })));
  await assert.rejects(
    () => upstreamJson(envx, "/api/log/self"),
    (e) => e instanceof UpstreamError && e.kind === "rate_limited" && e.retryAfterSec === 3,
  );
});

test("Retry-After 解析口径：最终缺头沿用第一次；HTTP-date / 负数忽略；上限 60", async () => {
  const twice = (firstHeader, finalHeader) => {
    let n = 0;
    return env(async () => (++n === 1
      ? new Response("", { status: 429, headers: firstHeader === null ? {} : { "retry-after": firstHeader } })
      : new Response("", { status: 429, headers: finalHeader === null ? {} : { "retry-after": finalHeader } })));
  };
  // 最终响应没带这个头 → 沿用第一次的值（第一次是 0，说明上游让立刻重试）
  await assert.rejects(() => upstreamJson(twice("0", null), "/api/log/self"), (e) => e.retryAfterSec === 0);
  // 最终是 HTTP-date → 按「忽略」处理，不退回第一次的值
  await assert.rejects(
    () => upstreamJson(twice("0", "Wed, 21 Oct 2015 07:28:00 GMT"), "/api/log/self"),
    (e) => e.retryAfterSec === null,
  );
  // 负数不是合法的秒数
  await assert.rejects(() => upstreamJson(twice("0", "-5"), "/api/log/self"), (e) => e.retryAfterSec === null);
  // 超过上限按 60 截断
  await assert.rejects(() => upstreamJson(twice("0", "3600"), "/api/log/self"), (e) => e.retryAfterSec === 60);
});

test("redirect 用 manual，不跨 host 跟随", async () => {
  let seenInit;
  const envx = env(async (url, init) => { seenInit = init; return new Response(JSON.stringify({ data: 1 }), { status: 200 }); });
  await upstreamJson(envx, "/api/log/self");
  assert.equal(seenInit.redirect, "manual");
});

test("query 按固定参数名拼接，token 可覆盖为朋友的 sk", async () => {
  let seenUrl, seenAuth;
  const envx = env(async (url, init) => {
    seenUrl = String(url); seenAuth = init.headers.Authorization;
    return new Response(JSON.stringify({ data: 1 }), { status: 200 });
  });
  await upstreamJson(envx, "/api/log/token", { query: { a: 1, b: undefined }, token: "sk-friend" });
  assert.ok(seenUrl.startsWith("https://up.test/api/log/token?a=1"), seenUrl);
  assert.ok(!seenUrl.includes("b="));
  assert.equal(seenAuth, "Bearer sk-friend");
});

test("超时映射 timeout，错误信息不含响应体", async () => {
  const envx = env(async () => { const e = new Error("The operation was timed out"); e.name = "TimeoutError"; throw e; });
  await assert.rejects(
    () => upstreamJson(envx, "/api/log/self"),
    (e) => e instanceof UpstreamError && e.kind === "timeout" && !String(e.message).includes("secret"),
  );
});

test("子请求预算耗尽（BudgetError）映射为 budget_exhausted：status 0、无 Retry-After", async () => {
  const envx = env(async () => {
    const e = new Error("subrequest budget exceeded");
    e.name = "BudgetError";
    throw e;
  });
  await assert.rejects(() => upstreamJson(envx, "/api/log/self"), (e) =>
    e instanceof UpstreamError && e.kind === "budget_exhausted" && e.status === 0 && e.retryAfterSec === null);
});

test("非 JSON 响应抛 bad_response", async () => {
  const envx = env(async () => new Response("<html>server error token=SECRET</html>", { status: 200 }));
  await assert.rejects(() => upstreamJson(envx, "/api/log/self"), (e) => e instanceof UpstreamError && e.kind === "bad_response" && !String(e.message).includes("SECRET"));
});

test("PUT + body：带 method、JSON Content-Type 与序列化后的请求体", async () => {
  let seen;
  const envx = env(async (url, init) => {
    seen = { url: String(url), method: init.method, headers: { ...init.headers }, body: init.body };
    return new Response(JSON.stringify({ success: true }), { status: 200 });
  });
  const payload = { id: 42, name: "my-key", group: "vip" };
  const json = await upstreamJson(envx, "/api/token/", { token: "AT", method: "PUT", body: payload });
  assert.deepEqual(json, { success: true });
  assert.equal(seen.method, "PUT");
  assert.equal(seen.headers["Content-Type"], "application/json");
  assert.equal(seen.headers.Authorization, "Bearer AT");
  assert.deepEqual(JSON.parse(seen.body), payload);
  // 默认仍是 GET，且不带请求体
  let getInit;
  const envGet = env(async (url, init) => { getInit = init; return new Response(JSON.stringify({ data: 1 }), { status: 200 }); });
  await upstreamJson(envGet, "/api/log/self");
  assert.equal(getInit.method, "GET");
  assert.equal(getInit.body, undefined);
  assert.equal(getInit.headers["Content-Type"], undefined);
});

test("New-Api-User：只有显式传 userId 才附带，缺省不带", async () => {
  let seen;
  const envx = env(async (url, init) => {
    seen = { ...init.headers };
    return new Response(JSON.stringify({ data: 1 }), { status: 200 });
  });
  await upstreamJson(envx, "/api/user/self", { token: "AT", userId: 7 });
  assert.equal(seen["New-Api-User"], "7");
  assert.equal(seen.Authorization, "Bearer AT");
  // 未传 userId：不凭空发这个头（管理令牌自己的 user id 未知，传错反而 401）
  await upstreamJson(envx, "/api/user/self", { token: "AT" });
  assert.equal(seen["New-Api-User"], undefined);
  // 非整数/空值同样不发
  await upstreamJson(envx, "/api/user/self", { token: "AT", userId: null });
  assert.equal(seen["New-Api-User"], undefined);
});

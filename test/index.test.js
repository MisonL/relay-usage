// test/index.test.js — 入口：安全头覆盖所有响应；/api/* 占位不回显请求信息。
import test from "node:test";
import assert from "node:assert/strict";
import worker from "../src/index.js";

const assets = (status = 200, body = "<html>page</html>") => ({
  ASSETS: { fetch: async () => new Response(body, { status, headers: { "content-type": "text/html; charset=utf-8" } }) },
});

const CSP = "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'";

function assertSecurityHeaders(res) {
  assert.equal(res.headers.get("Content-Security-Policy"), CSP);
  assert.equal(res.headers.get("X-Content-Type-Options"), "nosniff");
  assert.equal(res.headers.get("Referrer-Policy"), "no-referrer");
  assert.equal(res.headers.get("Access-Control-Allow-Origin"), null); // 不发任何 CORS 头
}

test("页面响应带安全头", async () => {
  const res = await worker.fetch(new Request("https://usage.test/"), assets());
  assert.equal(res.status, 200);
  assertSecurityHeaders(res);
});

test("assets 404 也带安全头", async () => {
  const res = await worker.fetch(new Request("https://usage.test/missing.png"), assets(404, ""));
  assert.equal(res.status, 404);
  assertSecurityHeaders(res);
});

test("GET /api/health 返回 ok，不含旧令牌模型字段", async () => {
  const res = await worker.fetch(new Request("https://usage.test/api/health"), assets());
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.deepEqual(body, { ok: true });
  assertSecurityHeaders(res);
});

test("缺站点头的 /api/logs 走 401，不回显路径、参数与请求头", async () => {
  const res = await worker.fetch(
    new Request("https://usage.test/api/logs?token_name=%E6%BA%90&secret=abc", {
      headers: { "X-Strait-Key": "sk-should-not-echo" },
    }),
    assets(),
  );
  assert.equal(res.status, 401);
  const text = await res.text();
  assert.deepEqual(JSON.parse(text), { error: "missing_credential" });
  assert.ok(!text.includes("sk-should-not-echo"));
  assertSecurityHeaders(res);
});

test("内网站点头走 400 invalid_site，不回显主机名", async () => {
  const res = await worker.fetch(
    new Request("https://usage.test/api/logs", {
      headers: { "X-Strait-Key": "sk-x", "X-Strait-Site": "https://metadata-host.internal" },
    }),
    assets(),
  );
  assert.equal(res.status, 400);
  const text = await res.text();
  assert.deepEqual(JSON.parse(text), { error: "invalid_site" });
  assert.ok(!text.includes("metadata-host"));
});

test("未知 /api 路径 404，固定响应体", async () => {
  const res = await worker.fetch(new Request("https://usage.test/api/whatever"), assets());
  assert.equal(res.status, 404);
  assert.deepEqual(await res.json(), { error: "not_found" });
  assertSecurityHeaders(res);
});

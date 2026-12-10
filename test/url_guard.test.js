// test/url_guard.test.js — SSRF 站点校验：只放行 https:443、含点非 IP 主机名，错误不泄露输入。
import test from "node:test";
import assert from "node:assert/strict";
import { validateSiteUrl, isForbiddenHost, SiteUrlError } from "../src/lib/url_guard.js";

const bad = [
  "http://x.com",
  "https://127.0.0.1",
  "https://10.0.0.5",
  "https://[::1]",
  "https://169.254.169.254",
  "https://foo.local",
  "https://foo.localhost",
  "https://user:pw@x.com",
  "https://x.com:8443",
  "https://localhost",
];
for (const u of bad) {
  test(`拒绝 ${u}`, () => {
    assert.throws(() => validateSiteUrl(u), (e) => e instanceof SiteUrlError);
  });
}

// 计划外补充：部分点分、纯数字、公网 IP 字面量、路径/查询/片段、空串与乱码。
const alsoBad = [
  "https://127.1",
  "https://2130706433",
  "https://203.0.113.5",
  "https://[fd12:3456::1]",
  "https://0.0.0.0",
  "https://172.16.0.1",
  "https://172.32.0.1", // 公网，但仍是 IP 字面量
  "https://x.com/path",
  "https://x.com/?q=1",
  "https://x.com/#frag",
  "ftp://x.com",
  "",
  "   ",
  "not a url",
  "https://",
  "https://x..com",
];
for (const u of alsoBad) {
  test(`拒绝 ${JSON.stringify(u)}`, () => {
    assert.throws(() => validateSiteUrl(u), (e) => e instanceof SiteUrlError);
  });
}

test("拒绝的 reason code 按计划分类", () => {
  const code = (u) => {
    try {
      validateSiteUrl(u);
      return null;
    } catch (e) {
      return e.code;
    }
  };
  assert.equal(code("http://x.com"), "invalid_scheme");
  assert.equal(code("https://x.com:8443"), "invalid_port");
  assert.equal(code("https://user:pw@x.com"), "userinfo");
  assert.equal(code("https://127.0.0.1"), "private_host");
  assert.equal(code("https://169.254.169.254"), "private_host");
  assert.equal(code("https://[::1]"), "private_host");
  assert.equal(code("https://[fd12::1]"), "private_host");
  assert.equal(code("https://203.0.113.5"), "ip_literal");
  assert.equal(code("https://foo.local"), "invalid_host");
  assert.equal(code("https://foo.localhost"), "invalid_host");
  assert.equal(code("https://a.b.localhost"), "invalid_host");
  assert.equal(code("https://localhost"), "invalid_host");
  assert.equal(code("https://x.com/path"), "invalid_host");
  assert.equal(code("garbage"), "invalid_host");
});

test("错误消息不回显输入内容", () => {
  for (const u of ["https://user:pw@secret-host.internal", "https://10.1.2.3"]) {
    try {
      validateSiteUrl(u);
      assert.fail("应当抛错");
    } catch (e) {
      assert.ok(!e.message.includes("secret-host"), e.message);
      assert.ok(!e.message.includes("pw"), e.message);
      assert.ok(!e.message.includes("10.1.2.3"), e.message);
    }
  }
});

test("接受正常站点并去掉尾斜杠", () => {
  assert.equal(validateSiteUrl("https://api.example.com/").origin, "https://api.example.com");
});

test("接受：显式 443、大写主机、子域、前后空白", () => {
  assert.equal(validateSiteUrl("https://x.com:443").origin, "https://x.com");
  assert.equal(validateSiteUrl("https://API.Example.COM").hostname, "api.example.com");
  assert.equal(validateSiteUrl("  https://a.b.example.io/  ").origin, "https://a.b.example.io");
});

test("isForbiddenHost", () => {
  assert.equal(isForbiddenHost("localhost"), true);
  assert.equal(isForbiddenHost("foo.localhost"), true);
  assert.equal(isForbiddenHost("a.b.localhost"), true);
  assert.equal(isForbiddenHost("foo.local"), true);
  assert.equal(isForbiddenHost("svc.internal"), true);
  assert.equal(isForbiddenHost("127.0.0.1"), true);
  assert.equal(isForbiddenHost("[::1]"), true);
  assert.equal(isForbiddenHost("203.0.113.5"), true); // IP 字面量一律禁
  assert.equal(isForbiddenHost("singlelabel"), true); // 无点
  assert.equal(isForbiddenHost("api.example.com"), false);
});

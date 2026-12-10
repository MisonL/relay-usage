// test/profiles.test.js — 多站点多密钥档案的纯函数与存储封装（public/profiles.js，无 DOM）。
import test from "node:test";
import assert from "node:assert/strict";
import {
  ACTIVE_KEY,
  PROFILES_KEY,
  addProfile,
  clearProfileAccessToken,
  decideRollback,
  isConnectedProfile,
  loadActiveId,
  loadProfiles,
  maskKey,
  migrateLegacy,
  newProfileId,
  normalizeSite,
  parseProfiles,
  pickNextActive,
  removeProfile,
  saveActiveId,
  saveProfileState,
  saveProfiles,
  serializeProfiles,
  storedAccessTokenFor,
} from "../public/profiles.js";

const T0 = 1_700_000_000_000;

// 记录型假存储：与 localStorage 同形（getItem/setItem/removeItem）。
function fakeStorage(initial = {}) {
  const map = new Map(Object.entries(initial));
  return {
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => { map.set(k, String(v)); },
    removeItem: (k) => { map.delete(k); },
  };
}

function throwingStorage() {
  return {
    getItem() { throw new Error("storage denied"); },
    setItem() { throw new Error("storage denied"); },
    removeItem() { throw new Error("storage denied"); },
  };
}

const invalidSite = (e) => e instanceof Error && e.message === "invalid_site";

test("normalizeSite: 接受 https origin，去掉尾斜杠、默认端口与大小写", () => {
  assert.equal(normalizeSite("https://api.example.com"), "https://api.example.com");
  assert.equal(normalizeSite("https://api.example.com/"), "https://api.example.com");
  assert.equal(normalizeSite("  https://API.Example.COM/  "), "https://api.example.com");
  assert.equal(normalizeSite("https://api.example.com:443"), "https://api.example.com");
});

test("normalizeSite: 拒绝 http/其他协议、路径、查询、片段、端口、userinfo、非 URL", () => {
  const bad = [
    "http://x.com",
    "ftp://x.com",
    "https://x.com/path",
    "https://x.com/?q=1",
    "https://x.com/#frag",
    "https://x.com:8443",
    "https://user:pw@x.com",
    "https://user@x.com",
    "",
    "   ",
    "not-a-url",
    "https://",
  ];
  for (const raw of bad) {
    assert.throws(() => normalizeSite(raw), invalidSite, `应当拒绝 ${JSON.stringify(raw)}`);
  }
});

test("normalizeSite: 拒绝 IP 字面量（含 0x/八进制/十进制变体）、localhost、*.localhost、内网名、尾点与空标签", () => {
  const bad = [
    "https://0x7f.0.0.0x1",
    "https://0177.0.0.1",
    "https://1.2.3",
    "https://127.0.0.1",
    "https://0x7f000001",
    "https://2130706433",
    "https://127.1",
    "https://[::1]",
    "https://[::ffff:127.0.0.1]",
    "https://localhost",
    "https://foo.localhost",
    "https://a.b.localhost",
    "https://foo.local",
    "https://foo.internal",
    "https://example.com.",
    "https://a..b.com",
    "https://internal",
  ];
  for (const raw of bad) {
    assert.throws(() => normalizeSite(raw), invalidSite, `应当拒绝 ${JSON.stringify(raw)}`);
  }
});

test("normalizeSite: 接受带子域的正常站点（不被新规则误伤）", () => {
  assert.equal(normalizeSite("https://api.example.com"), "https://api.example.com");
  assert.equal(normalizeSite("https://a.b.example.co.uk"), "https://a.b.example.co.uk");
  assert.equal(normalizeSite("https://example.museum"), "https://example.museum");
});

test("clearProfileAccessToken: 只清目标档案的访问令牌，保留 sk 与其他档案", () => {
  const list = [
    { id: "a", site: "https://a.example.com", key: "sk-a", accessToken: "at-a", label: "A" },
    { id: "b", site: "https://b.example.com", key: "sk-b", accessToken: "at-b" },
  ];
  const next = clearProfileAccessToken(list, "a");
  assert.equal(next[0].accessToken, "");
  assert.equal(next[0].key, "sk-a");
  assert.equal(next[0].label, "A");
  assert.equal(next[1].accessToken, "at-b");
  // 不修改入参
  assert.equal(list[0].accessToken, "at-a");
  // 找不到 id / 空列表原样返回
  assert.deepEqual(clearProfileAccessToken(list, "zzz"), list);
  assert.deepEqual(clearProfileAccessToken(null, "a"), []);
});

test("addProfile: label 为空白时不覆盖已有 label（视为未提供）", () => {
  const first = addProfile([], { site: "https://a.example.com", key: "sk-aaaa1234", label: "保留我" }, T0);
  const second = addProfile(first, { site: "https://a.example.com", key: "sk-aaaa1234", label: "   " }, T0 + 1);
  assert.equal(second[0].label, "保留我");
  // 新建时空白 label 同样按未提供处理，落库为空字符串
  const created = addProfile([], { site: "https://b.example.com", key: "sk-bbbb", label: " \t " }, T0);
  assert.equal(created[0].label, "");
});

test("decideRollback: 只有连接前已连接才回滚（删除当前档案后的空会话不回滚）", () => {
  assert.equal(decideRollback(true), true);
  assert.equal(decideRollback(false), false);
  assert.equal(decideRollback(undefined), false);
});

test("isConnectedProfile: 只认本页会话档案，不认其他标签页写入的 activeId", () => {
  assert.equal(isConnectedProfile("a", "a", true), true);
  assert.equal(isConnectedProfile("a", "b", true), false); // activeId=b 但本页会话仍是 a
  assert.equal(isConnectedProfile("a", "a", false), false); // 未连接
  assert.equal(isConnectedProfile(null, null, true), false);
  assert.equal(isConnectedProfile("", "", true), false);
  assert.equal(isConnectedProfile(undefined, "a", true), false);
  assert.equal(isConnectedProfile("a", undefined, true), false);
});

test("addProfile: crypto.randomUUID 不可用时回退生成 id", () => {
  assert.match(newProfileId({}), /^p-/);
  const list = addProfile(
    [],
    { site: "https://a.example.com", key: "sk-aaaa1234" },
    T0,
    () => newProfileId({}),
  );
  assert.equal(list.length, 1);
  assert.match(list[0].id, /^p-/);
});

test("addProfile: 新建档案字段完整，时间用注入的 now", () => {
  const list = addProfile([], { site: "https://a.example.com", key: "sk-aaaa1234", label: "主力" }, T0);
  assert.equal(list.length, 1);
  const p = list[0];
  assert.equal(typeof p.id, "string");
  assert.ok(p.id.length > 0);
  assert.deepEqual(
    { site: p.site, key: p.key, label: p.label, tokenName: p.tokenName, mode: p.mode, createdAt: p.createdAt, lastUsedAt: p.lastUsedAt },
    { site: "https://a.example.com", key: "sk-aaaa1234", label: "主力", tokenName: "", mode: "", createdAt: T0, lastUsedAt: T0 },
  );
});

test("addProfile: 同 site+key 去重，更新 label 与 lastUsedAt，id/createdAt 保留", () => {
  const first = addProfile([], { site: "https://a.example.com", key: "sk-aaaa1234", label: "旧名" }, T0);
  const id = first[0].id;
  const second = addProfile(first, { site: "https://a.example.com", key: "sk-aaaa1234", label: "新名" }, T0 + 5000);
  assert.equal(second.length, 1);
  assert.equal(second[0].id, id);
  assert.equal(second[0].label, "新名");
  assert.equal(second[0].createdAt, T0);
  assert.equal(second[0].lastUsedAt, T0 + 5000);
  // 纯函数：不修改传入的列表
  assert.equal(first.length, 1);
  assert.equal(first[0].label, "旧名");
  assert.equal(first[0].lastUsedAt, T0);
});

test("addProfile: 未提供 label 时保留原备注名", () => {
  const first = addProfile([], { site: "https://a.example.com", key: "sk-aaaa1234", label: "保留我" }, T0);
  const second = addProfile(first, { site: "https://a.example.com", key: "sk-aaaa1234" }, T0 + 1);
  assert.equal(second[0].label, "保留我");
});

test("addProfile: 同站点不同密钥、不同站点同密钥都是新档案", () => {
  let list = addProfile([], { site: "https://a.example.com", key: "sk-1" }, T0);
  list = addProfile(list, { site: "https://a.example.com", key: "sk-2" }, T0);
  list = addProfile(list, { site: "https://b.example.com", key: "sk-1" }, T0);
  assert.equal(list.length, 3);
});

test("removeProfile: 按 id 移除；未知 id 不动列表", () => {
  let list = addProfile([], { site: "https://a.example.com", key: "sk-1" }, T0);
  list = addProfile(list, { site: "https://b.example.com", key: "sk-2" }, T0);
  const keep = list[1].id;
  assert.deepEqual(removeProfile(list, list[0].id).map((p) => p.id), [keep]);
  assert.equal(removeProfile(list, "no-such-id").length, 2);
  assert.deepEqual(removeProfile([], "x"), []);
});

test("pickNextActive: 选最近使用，排除被删项；无候选返回 null", () => {
  const list = [
    { id: "a", lastUsedAt: 100, createdAt: 1 },
    { id: "b", lastUsedAt: 300, createdAt: 2 },
    { id: "c", lastUsedAt: 200, createdAt: 3 },
  ];
  assert.equal(pickNextActive(list, "b"), "c");
  assert.equal(pickNextActive(list, "zzz"), "b");
  assert.equal(pickNextActive([], "a"), null);
  assert.equal(pickNextActive([{ id: "a", lastUsedAt: 5 }], "a"), null);
});

test("parseProfiles: 坏 JSON/非数组/空值一律 []", () => {
  assert.deepEqual(parseProfiles("not json"), []);
  assert.deepEqual(parseProfiles(""), []);
  assert.deepEqual(parseProfiles(null), []);
  assert.deepEqual(parseProfiles(undefined), []);
  assert.deepEqual(parseProfiles('{"site":"x"}'), []);
  assert.deepEqual(parseProfiles('"hi"'), []);
  assert.deepEqual(parseProfiles("123"), []);
});

test("parseProfiles: 丢弃缺 site/key 的项，缺省字段补空", () => {
  const raw = JSON.stringify([
    { id: "1", site: "https://a.example.com", key: "sk-1" },
    { site: "https://b.example.com" },
    { key: "sk-3" },
    null,
    { id: "4", site: "https://d.example.com", key: "sk-4", label: "备注" },
  ]);
  const list = parseProfiles(raw);
  assert.equal(list.length, 2);
  assert.equal(list[0].site, "https://a.example.com");
  assert.equal(list[0].tokenName, "");
  assert.equal(list[0].mode, "");
  assert.equal(list[1].label, "备注");
});

test("parseProfiles: 站点按 normalizeSite 规范化，非法站点整项丢弃", () => {
  const raw = JSON.stringify([
    { id: "1", site: "HTTPS://A.Example.com/", key: "sk-1" },
    { id: "2", site: "http://b.example.com", key: "sk-2" },
    { id: "3", site: "https://1.2.3.4", key: "sk-3" },
    { id: "4", site: "https://c.example.com/path", key: "sk-4" },
    { id: "5", site: "https://d.example.com", key: "sk-5" },
  ]);
  const list = parseProfiles(raw);
  assert.deepEqual(list.map((p) => p.site), ["https://a.example.com", "https://d.example.com"]);
  assert.deepEqual(list.map((p) => p.id), ["1", "5"]);
});

test("parseProfiles: 缺 id 的项生成确定性 id，同一内容多次解析一致，且不含 key 片段", () => {
  const raw = JSON.stringify([{ site: "https://a.example.com", key: "sk-1234567890abcd" }]);
  const first = parseProfiles(raw);
  const second = parseProfiles(raw);
  assert.equal(first.length, 1);
  // 只有 auto- + 16 位哈希十六进制；key 本身不可能以这种形态出现在 id 里
  assert.match(first[0].id, /^auto-[0-9a-f]{16}$/);
  assert.equal(first[0].id, second[0].id);
  assert.ok(!first[0].id.includes("sk-"));
  // 显式字符串 id 原样保留
  const withId = parseProfiles(JSON.stringify([{ id: "keep-me", site: "https://a.example.com", key: "sk-1" }]));
  assert.equal(withId[0].id, "keep-me");
});

test("parseProfiles: 不同 site 或 key 得到不同 id，规范化后相同的 site+key 得到相同 id", () => {
  const raw = JSON.stringify([
    { site: "https://a.example.com", key: "sk-1" },
    { site: "https://a.example.com", key: "sk-2" },
    { site: "https://b.example.com", key: "sk-1" },
  ]);
  const ids = parseProfiles(raw).map((p) => p.id);
  assert.equal(new Set(ids).size, 3);
  const again = parseProfiles(JSON.stringify([{ site: "HTTPS://A.Example.com/", key: "sk-1" }]));
  assert.equal(again[0].id, ids[0]); // normalizeSite 后 site+key 相同 → 确定性 id 相同
});

test("addProfile: 访问令牌可选保存；空白不清掉已保存的令牌", () => {
  const first = addProfile([], { site: "https://a.example.com", key: "sk-aaaa1234", accessToken: "at-secret-1" }, T0);
  assert.equal(first[0].accessToken, "at-secret-1");
  // 未提供（空串）时保留旧令牌
  const second = addProfile(first, { site: "https://a.example.com", key: "sk-aaaa1234", accessToken: "" }, T0 + 1);
  assert.equal(second[0].accessToken, "at-secret-1");
  // 提供新令牌时更新
  const third = addProfile(second, { site: "https://a.example.com", key: "sk-aaaa1234", accessToken: "at-secret-2" }, T0 + 2);
  assert.equal(third[0].accessToken, "at-secret-2");
  // 不带字段的新档案落空串
  assert.equal(addProfile([], { site: "https://b.example.com", key: "sk-b" }, T0)[0].accessToken, "");
});

test("parseProfiles/serializeProfiles: 访问令牌往返保留；旧档案补空串", () => {
  const list = addProfile([], { site: "https://a.example.com", key: "sk-1234567890abcd", accessToken: "at-keep" }, T0);
  assert.equal(parseProfiles(serializeProfiles(list))[0].accessToken, "at-keep");
  const legacy = parseProfiles(JSON.stringify([{ id: "1", site: "https://a.example.com", key: "sk-1" }]));
  assert.equal(legacy[0].accessToken, "");
});

test("serializeProfiles → parseProfiles 往返一致", () => {
  const list = addProfile([], { site: "https://a.example.com", key: "sk-1234567890abcd", label: "测试" }, T0);
  assert.deepEqual(parseProfiles(serializeProfiles(list)), list);
});

test("maskKey: 固定 sk-… 前缀 + 后四位；长度 <12 的 key 不显示任何片段", () => {
  assert.equal(maskKey("sk-1234567890abcd"), "sk-…abcd");
  assert.equal(maskKey("1234567890ab"), "sk-…90ab"); // 12 位，刚好可露末四位
  assert.equal(maskKey("12345678901"), "sk-…"); // 11 位
  assert.equal(maskKey("12345678"), "sk-…");
  assert.equal(maskKey("abcd"), "sk-…");
  assert.equal(maskKey(""), "sk-…");
});

test("migrateLegacy: 空列表且新旧值齐全时生成一条规范化档案", () => {
  const list = migrateLegacy({ legacySite: "HTTPS://Old.Example.com/", legacySk: "sk-legacy-9999", list: [] }, T0);
  assert.equal(list.length, 1);
  assert.equal(list[0].site, "https://old.example.com");
  assert.equal(list[0].key, "sk-legacy-9999");
  assert.equal(list[0].lastUsedAt, T0);
});

test("migrateLegacy: 非空列表、缺值、非法站点都不迁移", () => {
  const existing = addProfile([], { site: "https://a.example.com", key: "sk-1" }, T0);
  assert.equal(migrateLegacy({ legacySite: "https://b.example.com", legacySk: "sk-2", list: existing }, T0), existing);
  assert.deepEqual(migrateLegacy({ legacySite: "https://b.example.com", legacySk: "", list: [] }, T0), []);
  assert.deepEqual(migrateLegacy({ legacySite: null, legacySk: "sk-2", list: [] }, T0), []);
  assert.deepEqual(migrateLegacy({ legacySite: "http://b.example.com", legacySk: "sk-2", list: [] }, T0), []);
});

test("load/saveProfiles 与 active 走注入的存储，键名固定", () => {
  const store = fakeStorage();
  const list = addProfile([], { site: "https://a.example.com", key: "sk-1234567890abcd", label: "主" }, T0);
  saveProfiles(list, store);
  saveActiveId(list[0].id, store);
  assert.equal(PROFILES_KEY, "strait.v2.profiles");
  assert.equal(ACTIVE_KEY, "strait.v2.active");
  assert.equal(store.getItem(PROFILES_KEY), serializeProfiles(list));
  assert.deepEqual(loadProfiles(store), list);
  assert.equal(loadActiveId(store), list[0].id);
  saveActiveId(null, store);
  assert.equal(store.getItem(ACTIVE_KEY), null);
  assert.equal(loadActiveId(store), null);
});

test("存储不可用/抛错时读写安全降级：读档案返回 null，坏 JSON 当空列表", () => {
  const bad = throwingStorage();
  assert.equal(loadProfiles(bad), null);
  assert.equal(loadProfiles(null), null);
  assert.equal(loadActiveId(bad), null);
  assert.doesNotThrow(() => saveProfiles([], bad));
  assert.doesNotThrow(() => saveActiveId("x", bad));
  assert.deepEqual(loadProfiles(fakeStorage()), []); // 存储可读但没有键 = 空列表
  assert.deepEqual(loadProfiles(fakeStorage({ [PROFILES_KEY]: "{oops" })), []);
  assert.equal(loadActiveId(fakeStorage({ [ACTIVE_KEY]: "" })), null);
});

test("saveProfiles/saveActiveId: 成功返回 true，无存储或写入抛错返回 false", () => {
  const store = fakeStorage();
  assert.equal(saveProfiles([], store), true);
  assert.equal(saveActiveId("id-1", store), true);
  assert.equal(saveActiveId(null, store), true);
  // storage 为空
  assert.equal(saveProfiles([], null), false);
  assert.equal(saveActiveId(null, null), false);
  assert.equal(saveActiveId("id-1", undefined), false);
  // setItem / removeItem 抛错
  const bad = throwingStorage();
  assert.equal(saveProfiles([], bad), false);
  assert.equal(saveActiveId("id-1", bad), false);
  assert.equal(saveActiveId(null, bad), false);
  const removeFails = {
    getItem() { return null; },
    setItem() {},
    removeItem() { throw new Error("storage denied"); },
  };
  assert.equal(saveActiveId("id-1", removeFails), true);
  assert.equal(saveActiveId(null, removeFails), false);
});

test("saveProfileState: 两步分别报告成功/失败，部分成功不被当成整体失败", () => {
  assert.deepEqual(saveProfileState([], null, fakeStorage()), { profilesSaved: true, activeSaved: true });
  // 无 storage
  assert.deepEqual(saveProfileState([], null, null), { profilesSaved: false, activeSaved: false });
  // 全部抛错
  assert.deepEqual(saveProfileState([], null, throwingStorage()), { profilesSaved: false, activeSaved: false });
  // 档案表写成功、active 清空失败（部分成功）
  const activeFails = {
    getItem() { return null; },
    setItem() {},
    removeItem() { throw new Error("storage denied"); },
  };
  assert.deepEqual(saveProfileState([], null, activeFails), { profilesSaved: true, activeSaved: false });
  // 档案表写失败时不再写 active：删除失败不能改掉下次自动连接目标
  const writes = [];
  const profilesFails = {
    getItem() { return null; },
    setItem(k) { writes.push(k); if (k === PROFILES_KEY) throw new Error("storage denied"); },
    removeItem(k) { writes.push("rm:" + k); },
  };
  assert.deepEqual(saveProfileState([], "id-1", profilesFails), { profilesSaved: false, activeSaved: false });
  assert.deepEqual(writes, [PROFILES_KEY]); // 没有碰 ACTIVE_KEY
});

// ---- 连接成功回写：访问令牌以最新存储为准（其他标签页清掉的不能复活） ----

test("storedAccessTokenFor: 回写以最新存储记录为准，不复活其他标签页清掉的访问令牌", () => {
  const SITE = "https://a.example.com";
  const memory = { id: "p1", site: SITE, key: "sk-1", accessToken: "AT-OLD" };
  // 连接期间另一标签页清除了该档案的访问令牌：最新记录没有，写回也必须没有
  assert.equal(storedAccessTokenFor([{ id: "p1", site: SITE, key: "sk-1", accessToken: "" }], memory), "");
  assert.equal(storedAccessTokenFor([{ id: "p1", site: SITE, key: "sk-1" }], memory), "");
  // 最新记录换了新的访问令牌：以最新为准，不拿旧值覆盖
  assert.equal(storedAccessTokenFor([{ id: "p1", site: SITE, key: "sk-1", accessToken: "AT-NEW" }], memory), "AT-NEW");
});

test("storedAccessTokenFor: 新增档案或读不到存储时保留本次输入", () => {
  const SITE = "https://a.example.com";
  const input = { id: "p2", site: SITE, key: "sk-2", accessToken: "AT-INPUT" };
  // 最新列表里没有这条档案（新增/仅内存）：维持原有新增逻辑
  assert.equal(storedAccessTokenFor([], input), "AT-INPUT");
  assert.equal(storedAccessTokenFor(null, input), "AT-INPUT");
  // 表单里没填访问令牌：不凭空造出令牌
  assert.equal(storedAccessTokenFor([], { id: "p3", site: SITE, key: "sk-3" }), "");
});

test("storedAccessTokenFor: 表单连接传的是无 id 临时对象，用户刚输入的访问令牌不被存储旧值覆盖", () => {
  const SITE = "https://a.example.com";
  // 连接屏/档案对话框表单：{site, key, accessToken} 没有 id，即使存储里已有同 site+key
  // 的档案（访问令牌为空），也不能把用户这次输入的令牌丢掉。
  const typed = { site: SITE, key: "sk-1", accessToken: "AT-TYPED" };
  assert.equal(storedAccessTokenFor([{ id: "p1", site: SITE, key: "sk-1", accessToken: "" }], typed), "AT-TYPED");
  // 表单没填访问令牌时保留空值（addProfile 不会因此清掉已存令牌）
  assert.equal(storedAccessTokenFor([{ id: "p1", site: SITE, key: "sk-1", accessToken: "AT-OLD" }], { site: SITE, key: "sk-1" }), "");
});

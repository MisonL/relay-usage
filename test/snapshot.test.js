// test/snapshot.test.js — 首屏快照（SWR）v3 分区块模型（public/snapshot.js，无 DOM）：
// 白名单序列化（绝不含 sk / accessToken）、逐区块 TTL 与时间戳隔离、freshness 取最旧、
// 区块保存不互相污染、v2 及更旧丢弃、损坏/空字符串可清，以及 app.js / index.html 的接线守卫。
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  SNAPSHOT_KEY,
  SNAPSHOT_VERSION,
  SNAPSHOT_MAX_TREND_ENTRIES,
  clearSnapshot,
  clearSnapshotForProfile,
  loadSnapshot,
  parseSnapshot,
  saveSnapshotSection,
  snapshotFreshness,
  snapshotNoteState,
  snapshotNoteText,
  snapshotSessionWritable,
  snapshotUsable,
  snapshotWatchdogSlow,
} from "../public/snapshot.js";

const NOW = 1_700_000_000_000;
const HOUR = 3600 * 1000;

// 记录型假存储：与 localStorage 同形（getItem/setItem/removeItem）。
function fakeStorage(initial = {}) {
  const map = new Map(Object.entries(initial));
  return {
    map,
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

const META = { profileId: "p-1", site: "https://acct.example.com", today: "2026-12-09", mode: "full" };

const QUOTA = { name: "my-key", granted: 5000000, used: 1000000, available: 4000000, unlimited: false, expiresAt: 0 };
const LOGS = {
  page: 1, pageSize: 100, total: 120, source: "live",
  rows: [{ created_at: 1764518400, type: 2, model_name: "deepseek-chat", group: "g1", quota: 1200, prompt_tokens: 1, completion_tokens: 2, is_stream: true }],
};
const RATIOS = {
  ok: true, mode: "full", fetchedAt: 1765000000, sourceSite: "https://acct.example.com", notes: [],
  group: { name: "default", ratio: 1 },
  models: [{ name: "deepseek-chat", input: 1, output: 2, perUse: false }],
};

// 一份完整的 v3 原始快照（parseSnapshot 可直接接受）。时间戳相对 NOW 可控。
function rawSnapshot(overrides = {}) {
  return {
    v: 3,
    profileId: "p-1",
    site: "https://acct.example.com",
    today: "2026-12-09",
    mode: "full",
    limitedReason: null,
    modeVerified: true,
    tokenName: "my-key",
    quota: QUOTA,
    quotaAt: NOW - 60_000,
    logs: LOGS,
    logsAt: NOW - 50_000,
    trend: {
      "480:2026-12-08": {
        day: "2026-12-08", quota: 100, usd: 0.0002, complete: true, partial: false,
        coverage: { scope: "all_history" }, source: "cache", syncedAt: Math.floor((NOW - 90_000) / 1000),
      },
    },
    trendAt: NOW - 40_000,
    trendDays: 7,
    ratios: RATIOS,
    ratiosAt: NOW - 30_000,
    savedAt: NOW - 30_000,
    ...overrides,
  };
}

const seed = (overrides = {}) => fakeStorage({ [SNAPSHOT_KEY]: JSON.stringify(rawSnapshot(overrides)) });
const read = (storage) => JSON.parse(storage.getItem(SNAPSHOT_KEY));

// ---- schema 与解析 ----

test("parseSnapshot：只接受 v3；v2/v1、损坏 JSON、缺字段一律 null", () => {
  const ok = parseSnapshot(JSON.stringify(rawSnapshot()));
  assert.equal(ok.v, SNAPSHOT_VERSION);
  assert.equal(ok.profileId, "p-1");
  assert.equal(ok.quota.name, "my-key");
  assert.equal(ok.logs.rows.length, 1);
  assert.ok(ok.trend["480:2026-12-08"]);
  assert.equal(ok.trendDays, 7);

  assert.equal(parseSnapshot(JSON.stringify({ ...rawSnapshot(), v: 2 })), null, "v2 及更旧直接丢弃");
  assert.equal(parseSnapshot(JSON.stringify({ ...rawSnapshot(), v: 1 })), null);
  assert.equal(parseSnapshot("{broken"), null);
  assert.equal(parseSnapshot("[]"), null);
  assert.equal(parseSnapshot("null"), null);
  assert.equal(parseSnapshot(""), null);
  assert.equal(parseSnapshot(undefined), null);
  assert.equal(parseSnapshot(JSON.stringify({ ...rawSnapshot(), today: "12-09" })), null, "today 必须是 YYYY-MM-DD");
  assert.equal(parseSnapshot(JSON.stringify({ ...rawSnapshot(), profileId: "" })), null);
  assert.equal(parseSnapshot(JSON.stringify({ ...rawSnapshot(), site: "" })), null);
});

// ---- 区块保存：只动自己，其他区块原样保留 ----

test("saveSnapshotSection(quota)：只更新 quota 与 quotaAt，logs/trend/ratios 的值和时间戳原样保留", () => {
  const storage = seed();
  const before = read(storage);
  const nextQuota = { name: "my-key", granted: 9000, used: 1, available: 8999, unlimited: false, expiresAt: 0 };
  assert.equal(saveSnapshotSection("quota", nextQuota, META, storage), true);
  const after = read(storage);
  assert.deepEqual(after.quota, nextQuota);
  assert.ok(after.quotaAt > before.quotaAt, "quotaAt 必须刷新");
  assert.deepEqual(after.logs, before.logs, "logs 值不得被 quota 保存改动");
  assert.equal(after.logsAt, before.logsAt, "logsAt 不得被 quota 保存刷新");
  assert.deepEqual(after.trend, before.trend, "trend 值不得被 quota 保存改动");
  assert.equal(after.trendAt, before.trendAt, "trendAt 不得被 quota 保存刷新");
  assert.equal(after.trendDays, before.trendDays);
  assert.deepEqual(after.ratios, before.ratios);
  assert.equal(after.ratiosAt, before.ratiosAt);
  assert.equal(after.mode, "full");
  assert.equal(after.savedAt, Math.max(after.quotaAt, after.logsAt, after.trendAt, after.ratiosAt), "savedAt 兼容字段取最大");
});

test("saveSnapshotSection(logs/ratios)：各自只更新自己的区块与时间戳", () => {
  const storage = seed();
  const before = read(storage);
  assert.equal(saveSnapshotSection("logs", { ...LOGS, total: 7 }, META, storage), true);
  let after = read(storage);
  assert.equal(after.logs.total, 7);
  assert.ok(after.logsAt > before.logsAt);
  assert.equal(after.quotaAt, before.quotaAt);
  assert.equal(after.trendAt, before.trendAt);

  assert.equal(saveSnapshotSection("ratios", { ...RATIOS, fetchedAt: 1 }, META, storage), true);
  after = read(storage);
  assert.equal(after.ratios.fetchedAt, 1);
  assert.ok(after.ratiosAt > before.ratiosAt);
  assert.equal(after.logs.total, 7, "ratios 保存不得回退 logs");
  assert.equal(after.quotaAt, before.quotaAt);
});

test("saveSnapshotSection(trend)：过滤 error、保留 source:snapshot、截 31 条，只动 trend 区块", () => {
  const storage = seed();
  const before = read(storage);
  const trend = {};
  // 40 个连续日期（2026-10-01 起）：按 day 倒序截前 31 条
  for (let i = 0; i < 40; i++) {
    const d = new Date(Date.UTC(2026, 9, 1 + i));
    const day = d.toISOString().slice(0, 10);
    trend[`480:${day}`] = { day, quota: i + 1 };
  }
  trend["480:2026-12-04"] = { error: "超时" }; // error 占位不得写入
  trend["480:2026-12-03"] = { day: "2026-12-03", quota: 5, source: "snapshot", syncedAt: Math.floor((NOW - 2 * HOUR) / 1000) };
  assert.equal(saveSnapshotSection("trend", { trendDays: 14, trend }, META, storage), true);
  const after = read(storage);
  assert.equal(Object.keys(after.trend).length, SNAPSHOT_MAX_TREND_ENTRIES, "超过 31 条截断");
  assert.equal(after.trend["480:2026-12-04"], undefined, "error 条目不写入");
  assert.equal(after.trend["480:2026-12-03"].source, "snapshot", "快照旧天保留（syncedAt 让提示时间诚实）");
  assert.ok(after.trend["480:2026-11-09"], "保留的是最新 31 天");
  assert.equal(after.trend["480:2026-10-01"], undefined, "最旧的天被截掉");
  assert.equal(after.trendDays, 14);
  assert.ok(after.trendAt > before.trendAt);
  assert.equal(after.quotaAt, before.quotaAt, "trend 保存不得刷新 quota");
  assert.equal(after.logsAt, before.logsAt, "trend 保存不得刷新 logs");
});

test("saveSnapshotSection：失败/空区块不写，旧区块与时间戳原样保留", () => {
  const storage = seed();
  const before = storage.getItem(SNAPSHOT_KEY);
  assert.equal(saveSnapshotSection("quota", null, META, storage), false);
  assert.equal(saveSnapshotSection("logs", { rows: [] }, META, storage), false);
  assert.equal(saveSnapshotSection("ratios", null, META, storage), false);
  assert.equal(saveSnapshotSection("trend", { trend: { "480:2026-12-08": { error: "超时" } } }, META, storage), false, "全失败的趋势区块不写");
  assert.equal(saveSnapshotSection("trend", { trend: {} }, META, storage), false);
  assert.equal(storage.getItem(SNAPSHOT_KEY), before, "失败的保存不得改动存储");

  // 空存储上的失败保存也不留空壳
  const empty = fakeStorage();
  assert.equal(saveSnapshotSection("quota", null, META, empty), false);
  assert.equal(empty.getItem(SNAPSHOT_KEY), null);
});

test("saveSnapshotSection：档案/站点/日期/mode 不匹配的旧快照按空基线（不带别人的区块）", () => {
  const storage = seed();
  assert.equal(saveSnapshotSection("quota", QUOTA, { ...META, profileId: "p-2" }, storage), true);
  let after = read(storage);
  assert.equal(after.profileId, "p-2");
  assert.equal(after.logs, null, "换档案后不得携带别人的 logs");
  assert.equal(after.logsAt, 0);
  assert.deepEqual(after.trend, {});
  assert.equal(after.ratios, null);

  const storage2 = seed(); // mode: full
  assert.equal(saveSnapshotSection("quota", QUOTA, { ...META, mode: "limited" }, storage2), true);
  const after2 = read(storage2);
  assert.equal(after2.mode, "limited");
  assert.equal(after2.logs, null, "mode 不匹配不得携带另一模式的区块");

  const corrupt = fakeStorage({ [SNAPSHOT_KEY]: "{broken" });
  assert.equal(saveSnapshotSection("quota", QUOTA, META, corrupt), true, "损坏快照按空基线继续写");
  assert.equal(read(corrupt).quota.name, "my-key");
});

// ---- 逐区块 TTL 与 freshness ----

test("snapshotUsable：逐区块 24h TTL，过期区块置 null，其余区块不受影响", () => {
  const snap = parseSnapshot(JSON.stringify(rawSnapshot({
    logsAt: NOW - 25 * HOUR, // 过期
    ratios: null, ratiosAt: 0, // 空区块
  })));
  const opts = { ...META, now: NOW };
  const usable = snapshotUsable(snap, opts);
  assert.ok(usable, "还有新鲜区块就要返回快照");
  assert.equal(usable.logs, null, "过期区块置 null");
  assert.equal(usable.logsAt, 0);
  assert.deepEqual(usable.quota, QUOTA, "新鲜区块保留");
  assert.ok(usable.trend["480:2026-12-08"]);
  assert.equal(usable.ratios, null);

  const allStale = parseSnapshot(JSON.stringify(rawSnapshot({
    quotaAt: NOW - 25 * HOUR,
    logsAt: NOW - 25 * HOUR,
    trendAt: NOW - 25 * HOUR,
    ratiosAt: NOW - 25 * HOUR,
  })));
  assert.equal(snapshotUsable(allStale, opts), null, "全部区块过期返回 null");

  // 1 分钟时钟偏差容忍：未来 30 秒内仍算新鲜，未来 2 分钟过期
  const future = parseSnapshot(JSON.stringify(rawSnapshot({ quotaAt: NOW + 30_000 })));
  assert.ok(snapshotUsable(future, opts));
  const tooFuture = parseSnapshot(JSON.stringify(rawSnapshot({
    quotaAt: NOW + 2 * 60_000, logsAt: NOW + 2 * 60_000, trendAt: NOW + 2 * 60_000, ratiosAt: NOW + 2 * 60_000,
  })));
  assert.equal(snapshotUsable(tooFuture, opts), null, "超出时钟偏差的未来时间戳同样按过期处理");
});

test("snapshotUsable：档案/站点/日期/mode 不匹配与版本不符一律丢弃", () => {
  const snap = parseSnapshot(JSON.stringify(rawSnapshot()));
  const opts = { ...META, now: NOW };
  assert.ok(snapshotUsable(snap, opts));
  assert.equal(snapshotUsable(snap, { ...opts, profileId: "p-2" }), null, "跨档案");
  assert.equal(snapshotUsable(snap, { ...opts, site: "https://other.example.com" }), null, "跨站点");
  assert.equal(snapshotUsable(snap, { ...opts, today: "2026-12-10" }), null, "跨天");
  assert.equal(snapshotUsable(snap, { ...opts, mode: "limited" }), null, "mode 不匹配整份丢弃");
  assert.equal(snapshotUsable({ ...snap, v: 2 }, opts), null);
  assert.equal(snapshotUsable(null, opts), null);
});

test("snapshotFreshness：取各非空区块 *At 与 trend 条目 syncedAt 的最旧值", () => {
  // trend 条目 syncedAt 比所有 *At 都旧 → 提示时间用条目同步时间
  const snap = parseSnapshot(JSON.stringify(rawSnapshot()));
  assert.equal(snapshotFreshness(snap), NOW - 90_000);

  // 条目没有 syncedAt → 回退 trendAt
  const noSynced = parseSnapshot(JSON.stringify(rawSnapshot({
    quotaAt: NOW - 10_000, logsAt: NOW - 10_000, ratiosAt: NOW - 10_000,
    trend: { "480:2026-12-08": { day: "2026-12-08", quota: 1 } },
    trendAt: NOW - 100_000,
  })));
  assert.equal(snapshotFreshness(noSynced), NOW - 100_000);

  // 空区块不参与：quota 为 null 时它的旧 quotaAt 不得拉低 freshness
  const emptyQuota = parseSnapshot(JSON.stringify(rawSnapshot({ quota: null, quotaAt: NOW - 100 * HOUR })));
  assert.equal(snapshotFreshness(emptyQuota), NOW - 90_000);

  assert.equal(snapshotFreshness(null), null);
  assert.equal(snapshotFreshness(parseSnapshot(JSON.stringify(rawSnapshot({ quota: null, logs: null, trend: {}, ratios: null })))), null, "没有任何区块返回 null");
});

// ---- 读取 / 清除 / 凭据白名单 ----

test("loadSnapshot：返回逐区块裁剪后的 v3；v2、损坏、存储异常、存储缺失都当没有", () => {
  const storage = seed({ logsAt: NOW - 25 * HOUR });
  const opts = { ...META, now: NOW };
  const snap = loadSnapshot(opts, storage);
  assert.ok(snap);
  assert.equal(snap.logs, null, "过期区块在读取时就被裁掉");
  assert.ok(snap.quota);
  assert.equal(loadSnapshot({ ...opts, profileId: "p-2" }, storage), null);
  assert.equal(loadSnapshot({ ...opts, mode: "limited" }, storage), null);
  assert.equal(loadSnapshot(opts, throwingStorage()), null);
  assert.equal(loadSnapshot(opts, null), null);

  const v2 = fakeStorage({ [SNAPSHOT_KEY]: JSON.stringify({ ...rawSnapshot(), v: 2 }) });
  assert.equal(loadSnapshot(opts, v2), null, "v2 快照不加载");
});

test("clearSnapshot / clearSnapshotForProfile：损坏与空字符串可清，别人的快照保留", () => {
  const storage = seed();
  assert.equal(clearSnapshot(storage), true);
  assert.equal(storage.getItem(SNAPSHOT_KEY), null);
  assert.equal(clearSnapshot(throwingStorage()), false);
  assert.equal(clearSnapshot(null), false);

  const other = seed();
  assert.equal(clearSnapshotForProfile("p-2", other), false, "别的档案不得清掉 p-1 的快照");
  assert.ok(other.map.has(SNAPSHOT_KEY));
  assert.equal(clearSnapshotForProfile("", other), false);
  assert.equal(clearSnapshotForProfile(null, other), false);
  assert.equal(clearSnapshotForProfile("p-1", other), true);
  assert.equal(other.getItem(SNAPSHOT_KEY), null, "removeItem 后读取必须是 null（不留空串）");
  assert.equal(clearSnapshotForProfile("p-1", other), false, "已经没有快照时返回 false");
  assert.equal(clearSnapshotForProfile("p-1", throwingStorage()), false);

  // v2 旧快照：不通过 parseSnapshot，但原始 JSON 的 profileId 仍可核对
  const v2 = fakeStorage({ [SNAPSHOT_KEY]: JSON.stringify({ ...rawSnapshot(), v: 2 }) });
  assert.equal(clearSnapshotForProfile("p-2", v2), false, "v2 属于别人时保留");
  assert.equal(clearSnapshotForProfile("p-1", v2), true, "v2 属于本档案时删除");

  const broken = fakeStorage({ [SNAPSHOT_KEY]: "{broken-json" });
  assert.equal(clearSnapshotForProfile("p-1", broken), true, "损坏快照直接清掉");
  assert.equal(broken.getItem(SNAPSHOT_KEY), null);

  const emptyStr = fakeStorage({ [SNAPSHOT_KEY]: "" });
  assert.equal(clearSnapshotForProfile("p-1", emptyStr), true, "空字符串同样清掉");
  assert.equal(emptyStr.getItem(SNAPSHOT_KEY), null);

  const noId = fakeStorage({ [SNAPSHOT_KEY]: JSON.stringify({ v: 3, trend: {} }) });
  assert.equal(clearSnapshotForProfile("p-1", noId), true, "没有 profileId 的垃圾数据清掉");
});

test("凭据哨兵：区块和 meta 里的 sk / accessToken 一律被白名单丢弃", () => {
  const storage = fakeStorage();
  assert.equal(saveSnapshotSection("quota", { ...QUOTA, sk: "sk-SENTINEL", accessToken: "AT-SENTINEL" }, { ...META, sk: "sk-META", accessToken: "AT-META" }, storage), true);
  assert.equal(saveSnapshotSection("logs", { ...LOGS, rows: [{ ...LOGS.rows[0], key: "sk-ROW", accessToken: "AT-ROW", other: "x" }] }, META, storage), true);
  assert.equal(saveSnapshotSection("trend", { trend: { "480:2026-12-08": { day: "2026-12-08", quota: 1, accessToken: "AT-TREND" } } }, META, storage), true);
  assert.equal(saveSnapshotSection("ratios", { ...RATIOS, accessToken: "AT-RATIOS", sk: "sk-RATIOS" }, META, storage), true);
  const raw = storage.getItem(SNAPSHOT_KEY);
  assert.ok(!raw.includes("SENTINEL"), "任何区块都不得写入哨兵凭据");
  assert.ok(!raw.includes("accessToken"), "不得出现 accessToken 字段");
  assert.ok(!raw.includes("sk-"), "不得出现 sk 字样");
  assert.equal(read(storage).logs.rows[0].other, undefined, "行内未知字段丢弃");
});

test("saveSnapshotSection：存储不可用 / 写失败 / 未知区块静默 false", () => {
  assert.equal(saveSnapshotSection("quota", QUOTA, META, throwingStorage()), false);
  assert.equal(saveSnapshotSection("quota", QUOTA, META, null), false);
  assert.equal(saveSnapshotSection("foo", QUOTA, META, fakeStorage()), false);
  assert.equal(saveSnapshotSection("quota", QUOTA, { ...META, profileId: "" }, fakeStorage()), false);
  assert.equal(saveSnapshotSection("quota", QUOTA, { ...META, today: "x" }, fakeStorage()), false);
});

// ---- 提示与看门狗（纯逻辑） ----

test("snapshotSessionWritable：断开/切换/换代/换档案一律不写", () => {
  const ok = { connected: true, switching: false, token: 1, currentToken: 1, profileId: "p-1", currentProfileId: "p-1" };
  assert.equal(snapshotSessionWritable(ok), true);
  assert.equal(snapshotSessionWritable({ ...ok, connected: false }), false, "断开不写");
  assert.equal(snapshotSessionWritable({ ...ok, switching: true }), false, "切换期间不写");
  assert.equal(snapshotSessionWritable({ ...ok, currentToken: 2 }), false, "旧会话的迟到响应不写");
  assert.equal(snapshotSessionWritable({ ...ok, token: null }), false);
  assert.equal(snapshotSessionWritable({ ...ok, currentProfileId: "p-2" }), false, "换档案不写");
  assert.equal(snapshotSessionWritable({ ...ok, profileId: "" }), false);
  assert.equal(snapshotSessionWritable(), false);
});

test("snapshotWatchdogSlow：只报告是否仍有来源在途，不改 pending、不记失败（幂等）", () => {
  const failures = snapshotNoteState();
  failures.fail("logs");
  const pending = new Set(["quota", "trend"]);
  assert.equal(snapshotWatchdogSlow(pending), true);
  assert.equal(pending.size, 2, "看门狗不得改动 pending（请求仍在跑）");
  assert.deepEqual(failures.sources, ["logs"], "不得把在途来源断言成失败");
  // 重复触发是 no-op：集合与失败来源都不变
  assert.equal(snapshotWatchdogSlow(pending), true);
  assert.equal(pending.size, 2);
  assert.deepEqual(failures.sources, ["logs"]);
  pending.clear();
  assert.equal(snapshotWatchdogSlow(pending), false, "全部结算后看门狗不再触发慢速态");
  assert.equal(snapshotWatchdogSlow(null), false);
});

test("snapshotNoteState：trend 恢复不吞掉 quota/logs 的失败", () => {
  const note = snapshotNoteState();
  assert.equal(note.failed, false);
  note.fail("trend");
  note.fail("quota");
  note.fail("logs");
  assert.equal(note.failed, true);
  assert.deepEqual(note.sources.sort(), ["logs", "quota", "trend"]);
  note.recover("trend"); // 手动 trend 成功/补齐成功：只清 trend
  assert.equal(note.failed, true, "quota/logs 的失败仍在");
  assert.deepEqual(note.sources.sort(), ["logs", "quota"]);
  note.recover("quota");
  note.recover("logs");
  assert.equal(note.failed, false);
  note.fail("logs");
  note.reset();
  assert.equal(note.failed, false);
  note.recover("other"); // 未知来源恢复是 no-op
  assert.equal(note.failed, false);
});

test("snapshotNoteText：正在更新 / 更新失败（带来源）/ 非法时间", () => {
  const at = new Date(2026, 11, 9, 8, 5).getTime(); // 本地 2026-12-09 08:05
  assert.equal(snapshotNoteText(at), "显示上次缓存（12-09 08:05），正在更新…");
  assert.equal(snapshotNoteText(at, { failed: true }), "更新失败，显示上次缓存（12-09 08:05）");
  assert.equal(
    snapshotNoteText(at, { failed: true, sources: ["quota", "logs"] }),
    "更新失败，显示上次缓存（12-09 08:05）；额度、明细未能更新",
  );
  assert.equal(
    snapshotNoteText(at, { failed: true, sources: ["unknown"] }),
    "更新失败，显示上次缓存（12-09 08:05）",
    "未知来源不追加描述",
  );
  assert.equal(
    snapshotNoteText(at, { slow: true }),
    "更新较慢，仍显示上次缓存（12-09 08:05），完成后会自动更新",
    "看门狗只切慢速态，不断言失败",
  );
  assert.equal(
    snapshotNoteText(at, { slow: true, failed: true, sources: ["trend"] }),
    "更新失败，显示上次缓存（12-09 08:05）；趋势未能更新",
    "真实失败优先于慢速态",
  );
  assert.equal(
    snapshotNoteText(at, { slow: true, sources: ["quota"] }),
    "额度未能更新；更新较慢，仍显示上次缓存（12-09 08:05），完成后会自动更新",
    "慢速态也要带上已结算的失败来源",
  );
  assert.equal(snapshotNoteText("not-a-time"), null);
});

// ---- app.js / index.html 接线守卫 ----

function appFnBody(source, name) {
  const start = source.indexOf(`function ${name}`);
  assert.notEqual(start, -1, `app.js 找不到 function ${name}`);
  const rest = source.slice(start + 1);
  const next = rest.match(/\n(?:async )?function /);
  return next ? rest.slice(0, next.index) : rest;
}

test("app.js：统一结算器整体移除，改为按区块保存", () => {
  const appJs = readFileSync(new URL("../public/app.js", import.meta.url), "utf8");
  for (const gone of [
    "snapshotSessionSettler", "snapshotSettle", "snapshotSettleTracker", "snapshotShouldSaveOnSettle",
    "scheduleSnapshotSave", "saveSnapshotNow", "state.snapshot.settle", "logsFromSnapshot",
    "trendListSaveAllowed", "trendRefillOutcome", "snapshotWatchdogExpire",
  ]) {
    assert.ok(!appJs.includes(gone), `不得残留结算期逻辑：${gone}`);
  }
  for (const fn of ["saveSnapshotSection", "snapshotSessionWritable", "snapshotFreshness", "snapshotWatchdogSlow", "snapshotNoteState"]) {
    assert.ok(appJs.includes(fn), `必须使用 snapshot.js 的 ${fn}`);
  }
});

test("app.js：首屏恢复先于加载；pending 三个来源 + 30 秒看门狗只切「较慢」", () => {
  const appJs = readFileSync(new URL("../public/app.js", import.meta.url), "utf8");
  const connect = appFnBody(appJs, "connectProfile");
  const sessionIdx = connect.indexOf('await api("/api/session", "POST", null, { timeoutMs: API_TIMEOUT_MS })');
  const restoreIdx = connect.indexOf("restoreSnapshot(saved)");
  assert.ok(sessionIdx >= 0, "必须走 /api/session");
  assert.ok(restoreIdx > sessionIdx, "不得在会话验证前展示快照");
  assert.ok(restoreIdx < connect.indexOf("loadQuota("), "快照必须先于首屏加载渲染");
  assert.match(connect, /if \(restored\) beginSnapshotFirstScreen\(\["quota", "logs", "trend"\]\);/);
  assert.match(connect, /loadQuota\(\{ keepSnapshot: restored \}\)\.catch\(\(e\) => \{[\s\S]*?console\.error\("首屏额度加载异常", e\);[\s\S]*?noteSnapshotResult\("quota", false\);/, "首轮 quota 加载必须 keepSnapshot、兜住意外拒绝并留日志");
  assert.match(connect, /loadLogs\(1, \{ keepSnapshot: restored \}\)\.catch\(\(e\) => \{[\s\S]*?console\.error\("首屏明细加载异常", e\);[\s\S]*?noteSnapshotResult\("logs", false\);/, "首轮明细加载兜住意外拒绝并留日志");
  assert.match(connect, /loadTrend\(restored \? state\.trend\.days : 7, \{ keepSnapshot: restored \}\)\.catch\(\(e\) => \{[\s\S]*?console\.error\("首屏趋势加载异常", e\);[\s\S]*?noteSnapshotResult\("trend", false\);/, "首轮趋势沿用恢复范围、兜住意外拒绝并留日志");
  assert.doesNotMatch(connect, /const settler|settler\.track/, "不再有结算器/track 闭包");
  assert.match(appJs, /const SNAPSHOT_WATCHDOG_MS = 30_000;/);
  const begin = appFnBody(appJs, "beginSnapshotFirstScreen");
  assert.match(begin, /snapshotNote\.pending = new Set\(sources\);/);
  assert.match(begin, /snapshotNote\.slow = false;/, "首屏开始复位慢速态");
  assert.match(begin, /if \(!snapshotWatchdogSlow\(snapshotNote\.pending\)\) return;/, "看门狗只检查是否仍有来源在途");
  assert.match(begin, /snapshotNote\.slow = true;[\s\S]*?renderSnapshotNote\(\);/, "在途时只切到「更新较慢」，不记失败、不清 pending");
  assert.doesNotMatch(begin, /failures\.fail/, "看门狗不得把在途来源断言成失败");
  assert.match(begin, /snapshotNote\.watchdog = setTimeout\([\s\S]*?\}, SNAPSHOT_WATCHDOG_MS\);/, "30 秒后触发一次");
});

test("app.js：提示生命周期（在途保持正在更新、慢速态、失败按来源、手动失败不污染）", () => {
  const appJs = readFileSync(new URL("../public/app.js", import.meta.url), "utf8");
  const render = appFnBody(appJs, "renderSnapshotNote");
  assert.match(render, /const settled = snapshotNote\.pending\.size === 0;/);
  assert.match(render, /if \(settled && !snapshotNote\.failures\.failed\) \{ hideSnapshotNote\(\); return; \}/, "全部完成且无失败：收掉提示");
  assert.match(render, /const failed = settled && snapshotNote\.failures\.failed;/, "在途时保持「正在更新…」，失败文案只在收口后出现");
  assert.match(render, /slow: !settled && snapshotNote\.slow/, "看门狗后转「更新较慢」文案");
  const result = appFnBody(appJs, "noteSnapshotResult");
  assert.match(result, /if \(!snapshotNote\.shownAt\) return;/);
  assert.match(result, /const wasPending = snapshotNote\.pending\.delete\(source\);/);
  assert.match(result, /if \(ok\) snapshotNote\.failures\.recover\(source\);/, "成功无条件恢复来源");
  assert.match(result, /else if \(wasPending\) snapshotNote\.failures\.fail\(source\);/, "手动刷新的失败不新增首屏失败来源");
  assert.match(result, /if \(snapshotNote\.pending\.size === 0\) snapshotNote\.slow = false;/, "全部结算后退出慢速态");
  const hide = appFnBody(appJs, "hideSnapshotNote");
  assert.match(hide, /snapshotNote\.pending\.clear\(\);/);
  assert.match(hide, /snapshotNote\.slow = false;/);
  assert.match(hide, /if \(!n\) return;/, "提示节点缺失（旧 HTML + 新 JS）必须安全返回");
  assert.match(hide, /clearTimeout\(snapshotNote\.watchdog\);/);
  assert.match(appFnBody(appJs, "resetDashboardState"), /hideSnapshotNote\(\);/, "断开/切换必须清掉首屏提示与看门狗");
});

test("app.js：每个加载成功只写自己的区块，写入前校验会话代际", () => {
  const appJs = readFileSync(new URL("../public/app.js", import.meta.url), "utf8");
  const quota = appFnBody(appJs, "loadQuota");
  assert.match(quota, /const dataToken = state\.dataToken;/, "捕获的是会话代际，不是范围序号");
  assert.match(quota, /const profileId = state\.sessionProfileId;/);
  assert.match(quota, /noteSnapshotResult\("quota", false\);/);
  assert.match(quota, /saveSnapshotFor\("quota", q, \{ dataToken, profileId \}\);/);
  assert.match(quota, /noteSnapshotResult\("quota", true\);/);
  const logs = appFnBody(appJs, "loadLogs");
  assert.match(logs, /const dataToken = state\.dataToken;/);
  assert.match(logs, /const profileId = state\.sessionProfileId;/);
  assert.match(logs, /state\.page === 1 && !state\.day && !state\.modelName && state\.logSource !== "error"/, "只存首屏视图（第 1 页、无筛选）");
  assert.match(logs, /saveSnapshotFor\("logs", /);
  assert.match(appFnBody(appJs, "loadRatios"), /saveSnapshotFor\("ratios", b, \{ dataToken, profileId \}\);/);
  const trend = appFnBody(appJs, "loadTrend");
  assert.match(trend, /const token = \+\+state\.trend\.token;/);
  assert.match(trend, /const dataToken = state\.dataToken;/, "趋势保存必须捕获会话代际（P1：不能拿 trend.token 顶替）");
  assert.match(trend, /saveTrendOutcome\(outcome, list, keyOf, dataToken, profileId, today\);/);
  const perDay = appFnBody(appJs, "loadTrendPerDay");
  assert.match(perDay, /if \(!dataToken\) throw new Error\("loadTrendPerDay 缺少 dataToken/, "会话代际必填：缺失时显式抛错");
  assert.match(perDay, /saveTrendOutcome\(outcome, list, keyOf, dataToken, profileId, today\);/);
  const guard = appFnBody(appJs, "saveSnapshotFor");
  assert.match(guard, /\{ dataToken, profileId, today \} = \{\}/, "保存参数用会话代际命名，today 可由趋势窗口冻结后传入");
  assert.match(guard, /if \(!snapshotSessionWritable\(\{[\s\S]*?currentToken: state\.dataToken,[\s\S]*?currentProfileId: state\.sessionProfileId,[\s\S]*?\}\)\) return false;/, "旧会话/换档案的迟到写入必须被拒");
  assert.ok(guard.indexOf("snapshotSessionWritable") < guard.indexOf("return saveSnapshotSection(section, value"), "校验先于写入");
});

test("app.js：趋势按本轮计数判保存；批量失败不写区块；只存当前范围", () => {
  const appJs = readFileSync(new URL("../public/app.js", import.meta.url), "utf8");
  const trend = appFnBody(appJs, "loadTrend");
  assert.match(trend, /let refreshedDays = 0;/);
  assert.match(trend, /const failedDays = new Set\(\);/);
  assert.match(trend, /: trendLoadOutcome\(list, keyOf, state\.trend\.map, \{ refreshedDays, failedDays: failedDays\.size \}\);/);
  assert.match(trend, /if \(fallback\) \{[\s\S]*?loadTrendPerDay\(list, today, keyOf, token, \{[\s\S]*?keepSnapshot, dataToken, profileId, offsetByDay, run: ctx,/);
  assert.match(trend, /loadTrendPerDay\(list, today, keyOf, token, \{[\s\S]*?plan: topUp,[\s\S]*?refreshedDays, failedDays,/, "补齐把批量计数作为起点");
  assert.match(trend, /if \(windowChanged\) \{[\s\S]*?return loadTrend\(state\.trend\.days \|\| 7, \{ keepSnapshot, run: ctx \}\);/, "窗口变化优先：按预算重载一次");
  assert.match(trend, /if \(state\.trend\.modeDirty\) \{[\s\S]*?return loadTrend\(state\.trend\.days \|\| 7, \{ keepSnapshot, run: ctx \}\);/, "模式变化：按预算重载一次");
  const save = appFnBody(appJs, "saveTrendOutcome");
  assert.match(save, /noteSnapshotResult\("trend", outcome\.ok\);/);
  assert.match(save, /if \(!outcome\.save\) return;/, "未刷新/失败一律不写趋势区块");
  assert.match(save, /body\.error\) continue;/, "错误占位不写入区块");
  assert.match(save, /for \(const day of Array\.isArray\(list\) \? list : \[\]\) \{[\s\S]*?const key = keyOf\(day\);/, "按当前 list 逐天用 keyOf 查 map（同一天的旧 offset 键不进区块）");
  assert.match(save, /saveSnapshotFor\("trend", \{ trendDays: state\.trend\.days \|\| 7, trend \}, \{ dataToken, profileId, today \}\);/);
  const perDay = appFnBody(appJs, "loadTrendPerDay");
  assert.match(perDay, /refreshedDays \+= 1;/, "逐日成功计入本轮刷新");
  assert.match(perDay, /trendLoadOutcome\(list, keyOf, state\.trend\.map, \{[\s\S]*?failedDays: failedDays\.size, fatal: fatalHit,/, "逐日路径按本轮计数判定");
  assert.doesNotMatch(perDay, /\bsave\b = true|allowSave: save/, "死参数 save 已删除");
  assert.match(perDay, /return loadTrend\(state\.trend\.days \|\| 7, \{ keepSnapshot, run: ctx \}\);/);
  const syncMode = appFnBody(appJs, "syncMode");
  assert.match(syncMode, /loadTrend\(state\.trend\.days \|\| 7\)/, "模式切换后按新模式重取");
  assert.match(syncMode, /state\.modeGen \+= 1;/, "模式变化必须推进模式代际");
});

test("saveSnapshotSection(logs)：rows 最多 200 条，超出截断", () => {
  const storage = fakeStorage();
  const rows = Array.from({ length: 300 }, (_, i) => ({ created_at: 1764518400 + i, quota: i }));
  assert.equal(saveSnapshotSection("logs", { ...LOGS, rows, total: 300 }, META, storage), true);
  assert.equal(read(storage).logs.rows.length, 200, "明细行超过 200 条要截断");
});

test("app.js / index.html：恢复、按档案清除与断开路径保持", () => {
  const appJs = readFileSync(new URL("../public/app.js", import.meta.url), "utf8");
  const restore = appFnBody(appJs, "restoreSnapshot");
  const connect = appFnBody(appJs, "connectProfile");
  assert.match(restore, /loadSnapshot\(\{ profileId: saved\.id, site: saved\.site, today, mode: state\.mode \}\)/);
  assert.match(restore, /trendApplySnapshot\(state\.trend\.map, usableTrend\)/, "快照条目必须标 source=snapshot（先按当前 keyOf 过滤可恢复条目）");
  assert.doesNotMatch(restore, /querySelectorAll\("\.range"\)/, "范围按钮由首屏 loadTrend 统一同步，restoreSnapshot 不再重复一份");
  assert.match(restore, /renderTrend\(trendDays\(state\.trend\.days, today\), \{ today \}\)/, "恢复的图表用冻结的 today 生成日期列表");
  assert.match(connect, /loadTrend\(restored \? state\.trend\.days : 7, \{ keepSnapshot: restored \}\)/, "首屏趋势沿用恢复出的范围");
  assert.match(restore, /if \(snap\.quota\) renderQuota\(snap\.quota\);/);
  assert.match(restore, /if \(snap\.ratios\) renderRatios\(snap\.ratios\);/);
  assert.match(restore, /snapshotFreshness\(\{ \.\.\.snap, trend: usableTrend \}\)/, "提示时间取最旧区块（用过滤后的 trend）");
  assert.match(appFnBody(appJs, "deleteProfile"), /clearSnapshotForProfile\(id\)/, "删除档案必须按 profileId 清快照");
  assert.match(appFnBody(appJs, "syncProfilesFromStorage"), /clearSnapshotForProfile\(state\.sessionProfileId\)/);
  assert.match(appFnBody(appJs, "recoverProfilesAfterPersistFailure"), /clearSnapshotForProfile\(state\.sessionProfileId\)/);
  const clearHandler = appJs.slice(appJs.indexOf('el("profiles-clear").addEventListener'));
  assert.match(clearHandler.slice(0, 2000), /clearSnapshot\(\)/, "清除全部档案必须删快照");
  const disconnect = appJs.slice(appJs.indexOf('el("disconnect-btn").addEventListener'));
  assert.doesNotMatch(disconnect.slice(0, 800), /clearSnapshot/, "断开本身保留快照");
  const html = readFileSync(new URL("../public/index.html", import.meta.url), "utf8");
  assert.match(html, /id="snapshot-note"/);
  const tag = html.slice(html.indexOf('id="snapshot-note"') - 200, html.indexOf('id="snapshot-note"') + 80);
  assert.match(tag, /role="status"/);
});

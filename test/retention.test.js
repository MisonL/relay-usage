// test/retention.test.js — 保留期清理：10 轮上限、删不满即停、cutoff 口径、无 DB no-op。
import test from "node:test";
import assert from "node:assert/strict";
import { runRetention } from "../src/retention.js";
import worker from "../src/index.js";
import { retentionCutoff } from "../src/lib/day.js";

// 假 D1：DELETE FROM log_rows 返回 logChanges，DELETE FROM daily 返回 dailyChanges。
function purgeDb({ logChanges = 5000, dailyChanges = 0 } = {}) {
  const calls = [];
  const db = {
    prepare(sql) {
      const stmt = {
        sql,
        args: [],
        bind(...args) {
          stmt.args = args;
          return stmt;
        },
        async run() {
          calls.push({ sql, args: stmt.args });
          const changes = sql.includes("DELETE FROM log_rows") ? logChanges : dailyChanges;
          return { meta: { changes } };
        },
      };
      return stmt;
    },
  };
  return { DB: db, calls };
}

const NOW = Math.floor(Date.parse("2026-12-05T03:15:00Z") / 1000);

test("每轮删满 5000：恰好 10 轮后停止", async () => {
  const fake = purgeDb({ logChanges: 5000, dailyChanges: 0 });
  const out = await runRetention({ DB: fake.DB, RETENTION_DAYS: "180" }, NOW);
  assert.deepEqual(out, { passes: 10, logRows: 50000, daily: 0 });
  assert.equal(fake.calls.filter((c) => c.sql.includes("DELETE FROM log_rows")).length, 10);
  assert.equal(fake.calls.filter((c) => c.sql.includes("DELETE FROM daily")).length, 10);
});

test("RETENTION_MAX_PASSES：env 配 3 时最多 3 轮；非法/越界回默认 10；上限 20（Free 50 查询/次）", async () => {
  for (const [raw, expected] of [["3", 3], [3, 3], ["abc", 10], ["0", 10], ["-1", 10], ["999", 20], [100, 20]]) {
    const fake = purgeDb({ logChanges: 5000, dailyChanges: 0 });
    const out = await runRetention({ DB: fake.DB, RETENTION_DAYS: "180", RETENTION_MAX_PASSES: raw }, NOW);
    assert.equal(out.passes, expected, String(raw));
    assert.equal(fake.calls.filter((c) => c.sql.includes("DELETE FROM log_rows")).length, expected, String(raw));
  }
});

test("Cron 入口 scheduled 捕获清理异常：记录错误但不向外抛", async () => {
  const db = {
    prepare() {
      throw new Error("d1 down");
    },
  };
  const orig = console.error;
  const errors = [];
  console.error = (...a) => errors.push(a.join(" "));
  try {
    await worker.scheduled({ scheduledTime: Date.now(), cron: "15 3 * * *" }, { DB: db }, { waitUntil: () => {} });
  } finally {
    console.error = orig;
  }
  assert.ok(errors.length > 0, "应记录错误");
});

test("删不满 5000：一轮即停", async () => {
  const fake = purgeDb({ logChanges: 4000, dailyChanges: 0 });
  const out = await runRetention({ DB: fake.DB, RETENTION_DAYS: "180" }, NOW);
  assert.deepEqual(out, { passes: 1, logRows: 4000, daily: 0 });
  assert.equal(fake.calls.length, 2);
});

test("cutoff 按 RETENTION_DAYS 计算并传进两条删除语句", async () => {
  for (const [raw, days] of [["30", 30], ["9999", 3650], ["abc", 180], [undefined, 180]]) {
    const fake = purgeDb({ logChanges: 0, dailyChanges: 0 });
    await runRetention({ DB: fake.DB, RETENTION_DAYS: raw }, NOW);
    const { dayCutoff, tsCutoff } = retentionCutoff(NOW, days);
    const logDel = fake.calls.find((c) => c.sql.includes("DELETE FROM log_rows"));
    const dailyDel = fake.calls.find((c) => c.sql.includes("DELETE FROM daily"));
    assert.deepEqual(logDel.args, [tsCutoff, 5000], String(raw));
    assert.deepEqual(dailyDel.args, [dayCutoff, 5000], String(raw));
  }
});

test("无 DB 绑定：no-op，不抛错", async () => {
  assert.deepEqual(await runRetention({}, NOW), { passes: 0, logRows: 0, daily: 0 });
  assert.deepEqual(await runRetention(null, NOW), { passes: 0, logRows: 0, daily: 0 });
});

test("Cron 入口 scheduled 存在且无 DB 时安全返回", async () => {
  assert.equal(typeof worker.scheduled, "function");
  await worker.scheduled({ scheduledTime: Date.now(), cron: "15 3 * * *" }, {}, { waitUntil: () => {} });
});

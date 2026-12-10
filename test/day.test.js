// test/day.test.js — 日窗口、本地日串、保留期纯函数（无 IO，node --test 直接导入）。
import test from "node:test";
import assert from "node:assert/strict";
import {
  dayWindowLocal,
  localDayString,
  isClosedDay,
  clampRetentionDays,
  retentionCutoff,
} from "../src/lib/day.js";

const utc = (iso) => Math.floor(Date.parse(iso) / 1000);

test("dayWindowLocal：offset=480 时 2026-12-05 从 UTC 前一天 16:00 起，整 86399 秒", () => {
  const w = dayWindowLocal("2026-12-05", 480);
  assert.equal(w.startSec, utc("2026-12-04T16:00:00Z"));
  assert.equal(w.endSec, w.startSec + 86399);
});

test("dayWindowLocal：offset=0 与负 offset（西半球）", () => {
  assert.equal(dayWindowLocal("2026-12-05", 0).startSec, utc("2026-12-05T00:00:00Z"));
  assert.equal(dayWindowLocal("2026-12-05", -300).startSec, utc("2026-12-05T05:00:00Z"));
});

test("localDayString：按 offset 归到本地日，边界两侧各差一秒", () => {
  const start = dayWindowLocal("2026-12-05", 480).startSec;
  assert.equal(localDayString(start, 480), "2026-12-05");
  assert.equal(localDayString(start - 1, 480), "2026-12-04");
  assert.equal(localDayString(start, 0), "2026-12-04");
});

test("isClosedDay：结束时间严格早于现在才算闭日", () => {
  assert.equal(isClosedDay(100, 101), true);
  assert.equal(isClosedDay(100, 100), false);
  assert.equal(isClosedDay(100, 99), false);
});

test("clampRetentionDays：非法/越界回默认或钳到边界", () => {
  assert.equal(clampRetentionDays("abc"), 180);
  assert.equal(clampRetentionDays(undefined), 180);
  assert.equal(clampRetentionDays(null), 180);
  assert.equal(clampRetentionDays(0), 180);
  assert.equal(clampRetentionDays(-5), 180);
  assert.equal(clampRetentionDays(9999), 3650);
  assert.equal(clampRetentionDays("30"), 30);
  assert.equal(clampRetentionDays(1), 1);
  assert.equal(clampRetentionDays(3650), 3650);
});

test("retentionCutoff：按 UTC 零点给出日界与秒界", () => {
  const now = utc("2026-12-05T03:15:00Z");
  const c = retentionCutoff(now, 180);
  assert.equal(c.dayCutoff, "2026-06-08");
  assert.equal(c.tsCutoff, utc("2026-06-08T00:00:00Z"));
  // 保留天数不同，cutoff 跟着走
  const c30 = retentionCutoff(now, 30);
  assert.equal(c30.dayCutoff, "2026-11-05");
  assert.equal(c30.tsCutoff, utc("2026-11-05T00:00:00Z"));
});

// 保留期清理（Cron 03:15 UTC 触发）：daily 按 day、log_rows 按 created_at 删除超出保留期的行。
// 每轮上限 5000 行、默认最多 10 轮，避免长事务；删不满一轮上限即停。
// RETENTION_MAX_PASSES（可选 vars，1–20）用于首次启用或积压较多时调大追赶轮数：
// D1 Free 档每次调用最多 50 次查询，一轮清理 = 2 条 DELETE，20 轮 = 40 次，留出余量。
import { clampRetentionDays, retentionCutoff } from "./lib/day.js";
import { dbEnabled, purgeOld } from "./db.js";

export const MAX_PASSES = 10;
export const MAX_PASSES_LIMIT = 20;
export const PURGE_LIMIT = 5000;

const numeric = (v) =>
  typeof v === "number" ? v : typeof v === "string" && v.trim() !== "" ? Number(v) : NaN;

// 非法/未配置回默认 10；上限 20（D1 Free 每次调用 50 查询，一轮 2 查询 → 40）。
export function resolveMaxPasses(raw) {
  const n = Math.floor(numeric(raw));
  if (!Number.isFinite(n) || n < 1) return MAX_PASSES;
  return Math.min(n, MAX_PASSES_LIMIT);
}

export async function runRetention(env, nowSec) {
  const out = { passes: 0, logRows: 0, daily: 0 };
  if (!dbEnabled(env)) return out;
  const maxPasses = resolveMaxPasses(env.RETENTION_MAX_PASSES);
  const { dayCutoff, tsCutoff } = retentionCutoff(nowSec, clampRetentionDays(env.RETENTION_DAYS));
  for (let i = 0; i < maxPasses; i++) {
    const r = await purgeOld(env, { dayCutoff, tsCutoff, limit: PURGE_LIMIT });
    out.passes += 1;
    out.logRows += r.logRows;
    out.daily += r.daily;
    if (r.logRows < PURGE_LIMIT && r.daily < PURGE_LIMIT) break;
  }
  return out;
}

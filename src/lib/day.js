// 日窗口、本地日串与保留期纯函数。
// 所有「天」按查看者时区切分：offset 为分钟、东为正（与 routes.dayWindow 同口径）。

export const DAY_SEC = 86400;
export const DEFAULT_RETENTION_DAYS = 180;
export const MAX_RETENTION_DAYS = 3650;

const numeric = (v) =>
  typeof v === "number" ? v : typeof v === "string" && v.trim() !== "" ? Number(v) : NaN;

// day 为 "YYYY-MM-DD"（该时区的本地日）；调用方负责格式校验。
export function dayWindowLocal(day, offsetMin) {
  const startSec = Math.floor(Date.parse(`${day}T00:00:00Z`) / 1000) - offsetMin * 60;
  return { startSec, endSec: startSec + 86399 };
}

export function localDayString(unixSec, offsetMin) {
  const d = new Date((numeric(unixSec) + offsetMin * 60) * 1000);
  const p = (n) => String(n).padStart(2, "0");
  return `${d.getUTCFullYear()}-${p(d.getUTCMonth() + 1)}-${p(d.getUTCDate())}`;
}

// 闭日 = 该日窗口已经结束（严格早于现在）。今天及未来一律不闭。
export function isClosedDay(endSec, nowSec) {
  return numeric(endSec) < numeric(nowSec);
}

// 非法/越界回默认 180；上限 3650。
export function clampRetentionDays(raw) {
  const n = Math.floor(numeric(raw));
  if (!Number.isFinite(n) || n < 1) return DEFAULT_RETENTION_DAYS;
  return Math.min(n, MAX_RETENTION_DAYS);
}

// 保留期起点：now 往前 days 天所在的 UTC 零点。
// daily 按 day < dayCutoff 删除，log_rows 按 created_at < tsCutoff 删除。
export function retentionCutoff(nowSec, days) {
  const tsCutoff = Math.floor((numeric(nowSec) - days * DAY_SEC) / DAY_SEC) * DAY_SEC;
  return { dayCutoff: localDayString(tsCutoff, 0), tsCutoff };
}

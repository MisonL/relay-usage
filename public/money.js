// 页面金额显示（纯函数，无 DOM，node --test 直接导入）。
// quota 整数单位：500000 quota = $1（与服务端 lib/quota.js 同一口径）。
export const QUOTA_PER_USD = 500000;

// 三段精度：0 → $0；|金额| < $0.01 → 6 位小数；其余 4 位小数。
// 用整数运算做四舍五入，避免 toFixed 的浮点尾差（0.81975.toFixed(4) 会给出 0.8197）。
export function formatUsdPrecise(quota) {
  const q = Number(quota);
  if (!Number.isFinite(q) || q === 0) return "$0";
  const sixDigits = Math.abs(q) < QUOTA_PER_USD / 100; // 严格小于 $0.01
  const scale = sixDigits ? 1e6 : 1e4;
  const units = Math.round((q * scale) / QUOTA_PER_USD);
  const sign = units < 0 ? "-" : "";
  const abs = Math.abs(units);
  const dp = sixDigits ? 6 : 4;
  return `${sign}$${Math.floor(abs / scale)}.${String(abs % scale).padStart(dp, "0")}`;
}

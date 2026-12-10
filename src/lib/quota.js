// 额度换算。QuotaPerUnit = 500000（new-api 源码常量，部署站实测一致）。
export const QUOTA_PER_USD = 500000;

export function quotaToUsd(quota) {
  return quota / QUOTA_PER_USD;
}

// $ + 4 位小数。用整数运算做四舍五入，避免浮点尾差（0.81975.toFixed(4) 会给出 0.8197）。
export function formatUsd(quota) {
  const units = Math.round((quota * 10000) / QUOTA_PER_USD); // 1e-4 USD
  const sign = units < 0 ? "-" : "";
  const abs = Math.abs(units);
  return `${sign}$${Math.floor(abs / 10000)}.${String(abs % 10000).padStart(4, "0")}`;
}

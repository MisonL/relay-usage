// 倍率换算（纯函数）。口径与 new-api /api/pricing 一致：
//   输入倍率 = 模型 model_ratio × 分组 group_ratio
//   输出倍率 = 输入倍率 × completion_ratio
// 只做展示换算，不参与任何计费结算。数值一律四舍五入到 4 位小数；
// 坏形状/非数字一律跳过或返回 null，不猜、不用默认值硬凑。

const DECIMALS = 4;
const FACTOR = 10 ** DECIMALS;

// 四舍五入到 4 位小数。EPSILON 抵消 0.23400000000000004 这类二进制尾巴，
// 避免 x.xxx5 附近的边界被浮点误差压到错误的一侧。
export function round4(n) {
  return Math.round((Number(n) + Number.EPSILON) * FACTOR) / FACTOR;
}

// 数字或数字字符串 → 有限数字；其余（含 null/空串/NaN）→ null。
// 注意不能用 Number(v)：Number(null) === 0，会把「缺失」误当成 0。
export function toFiniteNumber(v) {
  if (typeof v === "number") return Number.isFinite(v) ? v : null;
  if (typeof v === "string" && v.trim() !== "") {
    const n = Number(v);
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

// 从 pricing 响应里取模型数组：标准形状是 data[]，兼容 data.items[]。
export function pricingItemsOf(pricing) {
  if (!pricing || typeof pricing !== "object") return null;
  const d = pricing.data;
  if (Array.isArray(d)) return d;
  if (d && typeof d === "object" && Array.isArray(d.items)) return d.items;
  return null;
}

// 只保留 enable_groups 包含当前分组的模型；按 model_name 排序并去重（保留首次出现的值）。
// 按次计费（quota_type=1 或 model_price > 0）的项即使算不出 token 倍率也保留，由前端标注「按次」。
// 分组未知（groupName/groupRatio 为空）时返回 null：没有分组就算不出输入倍率。
export function buildRatioModels(pricing, groupName, groupRatio) {
  if (typeof groupName !== "string" || groupName === "") return null;
  if (typeof groupRatio !== "number" || !Number.isFinite(groupRatio)) return null;
  const items = pricingItemsOf(pricing);
  if (items === null) return null;

  const byName = new Map();
  for (const item of items) {
    if (!item || typeof item !== "object") continue;
    const name = typeof item.model_name === "string" ? item.model_name.trim() : "";
    if (name === "") continue;
    const groups = Array.isArray(item.enable_groups) ? item.enable_groups : [];
    if (!groups.includes(groupName)) continue;
    const modelRatio = toFiniteNumber(item.model_ratio);
    const completionRatio = toFiniteNumber(item.completion_ratio);
    // 按次计费的口径：new-api pricing 的 quota_type=1 就是按次；老站点只填 model_price>0。
    // 两者任一成立都算按次，不要求 completion_ratio（按次模型通常没有它）。
    const perUse = toFiniteNumber(item.quota_type) === 1 || toFiniteNumber(item.model_price) > 0;
    // 非按次计费的模型必须有可用的 completion_ratio：坏形状直接跳过，不按 1 静默。
    if (!perUse && completionRatio === null) continue;
    let input = null;
    let output = null;
    if (modelRatio !== null) {
      input = round4(modelRatio * groupRatio);
      // 输出倍率从未舍入的乘积一次算到位，避免「先舍入输入倍率再乘」造成二次误差。
      output = completionRatio === null ? null : round4(modelRatio * groupRatio * completionRatio);
    } else if (!perUse) {
      continue; // 既算不出倍率、也不是按次计费：没有可展示的信息
    }
    if (byName.has(name)) continue; // 去重保留首次出现
    byName.set(name, { name, modelRatio, completionRatio, input, output, perUse });
  }

  return [...byName.values()].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
}

// 在 /api/token/ 或 /api/token/search 的 items 里按 id 精确匹配，返回令牌配置的分组名。
// id 兼容数字与数字字符串；分组缺失或空串一律 null（不假设站点默认分组名）。
export function pickTokenGroup(items, tokenId) {
  if (!Number.isInteger(tokenId) || !Array.isArray(items)) return null;
  const hit = items.find((item) => item && Number(item.id) === tokenId);
  if (!hit || typeof hit.group !== "string") return null;
  const group = hit.group.trim();
  return group === "" ? null : group;
}

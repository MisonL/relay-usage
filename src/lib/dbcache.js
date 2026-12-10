// 入库纯函数：行键、白名单行映射、窗口聚合与「最近 1000 条」完整性判定。
// 只处理用量元数据；不解析、不保留 prompt/completion 正文。
import { parseOther } from "./logrow.js";
import { isClosedDay } from "./day.js";

export const RECENT_LOG_CAP = 1000; // /api/log/token 源码写死的上限

const numeric = (v) =>
  typeof v === "number" ? v : typeof v === "string" && v.trim() !== "" ? Number(v) : NaN;
const numOrNull = (v) => {
  const n = numeric(v);
  return Number.isFinite(n) ? n : null;
};
const finiteOr0 = (v) => {
  const n = numeric(v);
  return Number.isFinite(n) ? n : 0;
};
const strOrNull = (v) => (typeof v === "string" ? v : null);

// 去重键：request_id 优先，其次上游行 id（不对外暴露），最后用整行关键字段组合。
// created_at 非法且前两者都没有时无法得到稳定键，返回 null（该行不入库）。
export function rowKeyOf(row) {
  const r = row || {};
  if (typeof r.request_id === "string" && r.request_id !== "") return r.request_id;
  const id = numeric(r.id);
  if (Number.isFinite(id)) return `id:${id}`;
  const ts = numeric(r.created_at);
  if (!Number.isFinite(ts)) return null;
  return [ts, r.type, r.model_name, r.quota, r.prompt_tokens, r.completion_tokens]
    .map((v) => (v === undefined || v === null ? "" : String(v)))
    .join("|");
}

// 上游原始行 → log_rows 记录（只含迁移里的白名单列）。无法稳定入键或没有 token_id 时返回 null。
export function rowRecord(site, tokenId, row) {
  if (!Number.isInteger(tokenId)) return null;
  const r = row || {};
  const createdAt = numeric(r.created_at);
  if (!Number.isFinite(createdAt)) return null;
  const rowKey = rowKeyOf(r);
  if (rowKey === null) return null;
  const other = parseOther(r.other);
  return {
    site,
    token_id: tokenId,
    row_key: rowKey,
    created_at: createdAt,
    model_name: strOrNull(r.model_name),
    grp: strOrNull(r.group),
    quota: numOrNull(r.quota),
    prompt_tokens: numOrNull(r.prompt_tokens),
    completion_tokens: numOrNull(r.completion_tokens),
    cache_tokens: numOrNull(other.cache_tokens),
    use_time: numOrNull(r.use_time),
    is_stream: typeof r.is_stream === "boolean" ? (r.is_stream ? 1 : 0) : numOrNull(r.is_stream),
    type: numOrNull(r.type),
    path: strOrNull(other.request_path),
    status_code: numOrNull(other.status_code),
  };
}

// created_at 闭区间聚合；非法数字按 0（负 quota 是真实值，照加）。
export function summarizeRows(rows, startSec, endSec) {
  const agg = { quota: 0, rows: 0, prompt_tokens: 0, completion_tokens: 0, cache_tokens: 0 };
  for (const row of Array.isArray(rows) ? rows : []) {
    const ts = numeric(row && row.created_at);
    if (!Number.isFinite(ts) || ts < startSec || ts > endSec) continue;
    agg.rows += 1;
    agg.quota += finiteOr0(row.quota);
    agg.prompt_tokens += finiteOr0(row.prompt_tokens);
    agg.completion_tokens += finiteOr0(row.completion_tokens);
    agg.cache_tokens += finiteOr0(parseOther(row.other).cache_tokens);
  }
  return agg;
}

// limited 模式的「整日完整性」判定：非闭日永远 false；返回不足 1000 行说明窗口就是全量；
// 满 1000 行时，只有窗口下界早于日界（说明这天的行全在窗口里）才算完整。
export function windowCoversDay(rows, startSec, endSec, nowSec) {
  if (!isClosedDay(endSec, nowSec)) return false;
  const list = Array.isArray(rows) ? rows : [];
  if (list.length < RECENT_LOG_CAP) return true;
  let min = Infinity;
  for (const row of list) {
    const ts = numeric(row && row.created_at);
    if (Number.isFinite(ts) && ts < min) min = ts;
  }
  return min < startSec;
}

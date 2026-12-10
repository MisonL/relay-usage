// 日志行裁剪：白名单字段之外一律剔除（user_id/username/ip/channel*/token_id/upstream_request_id 等）。
const KEEP = [
  "created_at", "type", "model_name", "group", "quota",
  "prompt_tokens", "completion_tokens", "use_time", "is_stream", "request_id",
];
const KEEP_OTHER = [
  "cache_tokens", "cache_ratio", "frt", "model_ratio", "completion_ratio", "group_ratio",
  "reasoning_effort", "request_path", "status_code", "error_code", "error_type", "stream_status",
];

export function parseOther(raw) {
  if (raw && typeof raw === "object") return raw;
  if (typeof raw === "string" && raw !== "") {
    try {
      const v = JSON.parse(raw);
      return v && typeof v === "object" ? v : {};
    } catch {
      return {};
    }
  }
  return {};
}

export function trimLogRow(row) {
  const out = {};
  for (const k of KEEP) if (row[k] !== undefined) out[k] = row[k];
  const other = parseOther(row.other);
  for (const k of KEEP_OTHER) if (other[k] !== undefined) out[k] = other[k];
  return out;
}

// 分母为 0 返回 null（界面显示 "-"），其余取整百分比。
export function cachePercent(promptTokens, cacheTokens) {
  if (!promptTokens || promptTokens <= 0) return null;
  return Math.round((cacheTokens / promptTokens) * 100);
}

export function tokensPerSecond(completionTokens, useTime) {
  if (!useTime || useTime <= 0) return null;
  return Math.round((completionTokens / useTime) * 100) / 100;
}

// 上游非流式请求的 frt 为 -1000；<= 0 一律视为不可用。
export function firstTokenSeconds(frt) {
  if (!frt || frt <= 0) return null;
  return Math.round((frt / 1000) * 100) / 100;
}

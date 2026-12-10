// CSV 生成。规则：
// - 字符串值以 = + - @ 制表符 回车符 开头时前置单引号，中和电子表格公式注入；
//   数值列经服务端 Number 化后按字面写出，不做前缀（否则 -100 这类额度调整会变成文本）。
// - 含逗号/引号/换行的值按 RFC4180 加引号转义。
// - 表头固定，行来自 trimLogRow 的白名单形状。
import { QUOTA_PER_USD } from "./quota.js";
import { firstTokenSeconds } from "./logrow.js";

const FORMULA_PREFIX = /^[=+@\t\r-]/;

export function csvCell(value) {
  if (value === null || value === undefined) return "";
  if (typeof value === "string") {
    let v = FORMULA_PREFIX.test(value) ? "'" + value : value;
    if (/[",\n\r]/.test(v)) v = '"' + v.replaceAll('"', '""') + '"';
    return v;
  }
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  return csvCell(String(value));
}

const HEADER = "时间,模型,分组,输入tokens,输出tokens,缓存tokens,额度,美元,耗时秒,首字秒,是否流式,request_id,状态码";

function localTime(unixSeconds) {
  const d = new Date(unixSeconds * 1000);
  const p = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

// 美元列：与界面 formatUsd 同一整数舍入口径，但不带 $。
function usdCell(quota) {
  const units = Math.round((quota * 10000) / QUOTA_PER_USD);
  const abs = Math.abs(units);
  return `${units < 0 ? "-" : ""}${Math.floor(abs / 10000)}.${String(abs % 10000).padStart(4, "0")}`;
}

export function logsToCsv(rows) {
  const lines = [HEADER];
  for (const r of rows) {
    lines.push([
      r.created_at ? localTime(r.created_at) : "",
      csvCell(r.model_name),
      csvCell(r.group),
      csvCell(r.prompt_tokens),
      csvCell(r.completion_tokens),
      csvCell(r.cache_tokens),
      csvCell(r.quota),
      r.quota === undefined ? "" : usdCell(r.quota),
      csvCell(r.use_time),
      firstTokenSeconds(r.frt) ?? "",
      r.is_stream === undefined ? "" : String(r.is_stream),
      csvCell(r.request_id),
      csvCell(r.status_code),
    ].join(","));
  }
  return lines.join("\n") + "\n";
}

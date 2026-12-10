#!/usr/bin/env bash
# relay-usage 端点计时（部署前后对比用）：对已部署实例逐端点重复计时。
#
# 用法：
#   STRAIT_BENCH_BASE=https://<部署域名> \
#   STRAIT_BENCH_SITE=https://<上游站点> \
#   STRAIT_BENCH_KEY=<sk> \
#   scripts/bench.sh
#
# 可选环境变量：
#   STRAIT_BENCH_DAY           按日查询的日期（默认昨天，避免「今天永远实时」）
#   STRAIT_BENCH_OFFSET        时区偏移分钟（默认本机当天中午的偏移）
#   STRAIT_BENCH_RUNS          每个端点的采样次数（默认 3）
#   STRAIT_BENCH_ACCESS_TOKEN  站点访问令牌（仅 limited 模式的 /api/ratios 需要）
#
# 凭据纪律：只从环境变量读；通过 curl --config -（stdin）写请求头，不进命令行参数、
# 不落盘、不回显；输出只有端点、HTTP 状态与耗时，不打印响应体或请求头。
# 第 2 次起 quota 会命中 30 秒短缓存、身份/能力/名字会命中 5 分钟短缓存，
# 采样序列本身就能看出缓存命中的差别。
set -euo pipefail

BASE="${STRAIT_BENCH_BASE:-}"
SITE="${STRAIT_BENCH_SITE:-}"
KEY="${STRAIT_BENCH_KEY:-}"
ACCESS="${STRAIT_BENCH_ACCESS_TOKEN:-}"
RUNS="${STRAIT_BENCH_RUNS:-3}"

if [[ -z "$BASE" || -z "$SITE" || -z "$KEY" ]]; then
  echo "用法：STRAIT_BENCH_BASE=<部署基址> STRAIT_BENCH_SITE=<上游站点> STRAIT_BENCH_KEY=<sk> scripts/bench.sh" >&2
  exit 2
fi
BASE="${BASE%/}"
if ! [[ "$RUNS" =~ ^[1-9][0-9]*$ ]]; then
  echo "bench: STRAIT_BENCH_RUNS 必须是正整数" >&2
  exit 2
fi

# 凭据只允许单行、不含双引号：否则 curl config 会被破坏，也可能把内容带进错误输出。
for v in "$SITE" "$KEY" "$ACCESS"; do
  if [[ "$v" == *$'\n'* || "$v" == *$'\r'* || "$v" == *'"'* ]]; then
    echo "bench: 站点/密钥/访问令牌包含换行或双引号，拒绝继续" >&2
    exit 2
  fi
done

DAY="${STRAIT_BENCH_DAY:-$(node -e 'const d=new Date(); d.setDate(d.getDate()-1); const p=(n)=>String(n).padStart(2,"0"); console.log(`${d.getFullYear()}-${p(d.getMonth()+1)}-${p(d.getDate())}`)')}"
OFFSET="${STRAIT_BENCH_OFFSET:-$(node -e 'console.log(-new Date().getTimezoneOffset())')}"

# curl 配置从 stdin 读：请求头只出现在管道里，不出现在 ps 可见的命令行参数中。
curl_config() {
  printf 'header = "X-Strait-Site: %s"\n' "$SITE"
  printf 'header = "X-Strait-Key: %s"\n' "$KEY"
  if [[ -n "$ACCESS" ]]; then
    printf 'header = "X-Strait-Access-Token: %s"\n' "$ACCESS"
  fi
}

timed() { # label method path
  local label="$1" method="$2" path="$3" i out code secs sum=0
  for ((i = 0; i < RUNS; i++)); do
    out=$(curl_config | curl -sS -o /dev/null -w '%{http_code} %{time_total}' \
      --connect-timeout 10 --max-time 120 -X "$method" --config - "${BASE}${path}")
    code="${out%% *}"
    secs="${out##* }"
    sum=$(awk -v a="$sum" -v b="$secs" 'BEGIN { printf "%.6f", a + b }')
    printf '%-30s HTTP %s  %6.3fs  %s\n' "$label" "$code" "$secs" "$path"
  done
  printf '%-30s          %6.3fs  平均（%d 次）\n' "$label" \
    "$(awk -v s="$sum" -v n="$RUNS" 'BEGIN { printf "%.3f", s / n }')" "$RUNS"
}

echo "base=$BASE site=$SITE day=$DAY offset=$OFFSET runs=$RUNS"
echo
timed "health" GET "/api/health"
timed "session（先跑，预热短缓存）" POST "/api/session"
timed "quota（30s 短缓存）" GET "/api/quota"
timed "summary（按日）" GET "/api/summary?day=${DAY}&offset=${OFFSET}"
timed "logs（实时首页）" GET "/api/logs?p=1"
timed "logs（按日缓存）" GET "/api/logs?day=${DAY}&offset=${OFFSET}&p=1"
timed "ratios（按需加载）" GET "/api/ratios"
timed "export（首页切片）" GET "/api/export?p=1"

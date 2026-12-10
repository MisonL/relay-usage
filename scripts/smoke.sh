#!/usr/bin/env bash
# relay-usage 冒烟测试：scripts/smoke.sh <部署基址>
# 例：scripts/smoke.sh https://usage.example.com
set -euo pipefail

BASE="${1:?用法: scripts/smoke.sh <base-url>}"
BASE="${BASE%/}"
fails=0

req() { # 带超时的 curl
  curl -sS --connect-timeout 10 --max-time 30 "$@"
}

check() { # 名称 期望 实际
  if [[ "$3" == "$2" ]]; then
    echo "PASS  $1"
  else
    echo "FAIL  $1: expected [$2], got [$3]"
    fails=$((fails + 1))
  fi
}

check_contains() { # 名称 应含子串 实际
  if [[ "$3" == *"$2"* ]]; then
    echo "PASS  $1"
  else
    echo "FAIL  $1: [$3] does not contain [$2]"
    fails=$((fails + 1))
  fi
}

check_no_cors() { # 名称 响应头
  if printf '%s\n' "$2" | grep -qi '^access-control-allow-origin:'; then
    echo "FAIL  $1: must not send CORS headers"
    fails=$((fails + 1))
  else
    echo "PASS  $1"
  fi
}

# 1. 健康检查
body=$(req "$BASE/api/health")
check "GET /api/health body" '{"ok":true}' "$body"

# 2. 页面 200，且带安全头、无 CORS 头（生产由 public/_headers 下发）
code=$(req -o /dev/null -w '%{http_code}' "$BASE/")
check "GET / status" "200" "$code"
headers=$(req -o /dev/null -D - "$BASE/" | tr -d '\r')
csp=$(printf '%s\n' "$headers" | grep -i '^content-security-policy:' | tr '[:upper:]' '[:lower:]' || true)
check_contains "GET / CSP script-src" "script-src 'self'" "$csp"
check_contains "GET / CSP frame-ancestors" "frame-ancestors 'none'" "$csp"
check_contains "GET / nosniff" "x-content-type-options: nosniff" "$(printf '%s\n' "$headers" | tr '[:upper:]' '[:lower:]')"
check_contains "GET / no-referrer" "referrer-policy: no-referrer" "$(printf '%s\n' "$headers" | tr '[:upper:]' '[:lower:]')"
check_no_cors "GET / no CORS headers" "$headers"

# 3. 外部脚本 / 样式资产可达（页面不用内联 JS）
check "GET /app.js status" "200" "$(req -o /dev/null -w '%{http_code}' "$BASE/app.js")"
check "GET /style.css status" "200" "$(req -o /dev/null -w '%{http_code}' "$BASE/style.css")"

# 4. 缺凭据 → 401 固定错误体
body=$(req "$BASE/api/logs")
code=$(req -o /dev/null -w '%{http_code}' "$BASE/api/logs")
check "GET /api/logs 缺凭据 status" "401" "$code"
check "GET /api/logs 缺凭据 body" '{"error":"missing_credential"}' "$body"

# 5. SSRF 拒绝：内网 / 元数据 / IPv6 回环 / 非 https / 端口 / userinfo
for badsite in \
  "https://127.0.0.1" \
  "https://10.0.0.5" \
  "https://169.254.169.254" \
  "https://[::1]" \
  "https://foo.local" \
  "http://example.com" \
  "https://example.com:8443" \
  "https://user:pw@example.com" \
  "not-a-url" \
  "https://example.com/evil/path"; do
  body=$(req -H "X-Strait-Site: $badsite" -H "X-Strait-Key: sk-smoke-placeholder" "$BASE/api/logs")
  code=$(req -o /dev/null -w '%{http_code}' -H "X-Strait-Site: $badsite" -H "X-Strait-Key: sk-smoke-placeholder" "$BASE/api/logs")
  check "SSRF 拒绝 $badsite status" "400" "$code"
  check "SSRF 拒绝 $badsite body" '{"error":"invalid_site"}' "$body"
done

# 6. POST /api/session 同样先过 SSRF；伪造站点与非法方法
code=$(req -o /dev/null -w '%{http_code}' -X POST -H "X-Strait-Site: https://169.254.169.254" -H "X-Strait-Key: sk-smoke-placeholder" "$BASE/api/session")
check "POST /api/session SSRF status" "400" "$code"
code=$(req -o /dev/null -w '%{http_code}' "$BASE/api/session")
check "GET /api/session 方法不符 status" "405" "$code"

# 7. 未知 API 404，固定响应体
body=$(req "$BASE/api/definitely-not-an-endpoint")
code=$(req -o /dev/null -w '%{http_code}' "$BASE/api/definitely-not-an-endpoint")
check "GET /api/未知 status" "404" "$code"
check "GET /api/未知 body" '{"error":"not_found"}' "$body"

# 8. 未知页面 404 也带安全头（Worker 兜底路径）
headers=$(req -o /dev/null -D - "$BASE/definitely-not-a-page" | tr -d '\r')
check_contains "GET /404 CSP" "content-security-policy" "$(printf '%s\n' "$headers" | tr '[:upper:]' '[:lower:]')"

# 9. 真实凭据端到端（401/409/模式判定/数据）需人工准备 sk，建议配置后手动执行：
#    curl -H "X-Strait-Site: <site>" -H "X-Strait-Key: <sk>" -X POST <base>/api/session

echo
if [[ "$fails" -gt 0 ]]; then
  echo "SMOKE FAILED: $fails 项未通过"
  exit 1
fi
echo "SMOKE PASSED: 全部断言通过"

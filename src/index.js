// relay-usage · Cloudflare Worker 入口
// 形态：/api/* 由 routes.js 处理，其余交给 Workers Assets（public/）。
// 安全头对全部 Worker 响应生效（页面兜底、api、404），且响应体不回显任何请求信息。
// scheduled：每天 03:15 UTC 清理超出保留期的 D1 行（wrangler.jsonc triggers.crons）。

import { handleApi } from "./routes.js";
import { runRetention } from "./retention.js";

const SECURITY_HEADERS = {
  "Content-Security-Policy":
    "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'",
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
};

function withSecurityHeaders(response) {
  const headers = new Headers(response.headers);
  for (const [k, v] of Object.entries(SECURITY_HEADERS)) headers.set(k, v);
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname.startsWith("/api/")) {
      return withSecurityHeaders(await handleApi(request, env));
    }
    return withSecurityHeaders(await env.ASSETS.fetch(request));
  },

  async scheduled(event, env, ctx) {
    // Cron 失败不能让平台看到未捕获异常：记录错误（只记类型），等次日再跑。
    try {
      const result = await runRetention(env, Math.floor(Date.now() / 1000));
      console.log(`retention: passes=${result.passes} logRows=${result.logRows} daily=${result.daily}`);
    } catch (e) {
      console.error(`retention failed: ${e?.name || "Error"}`);
    }
  },
};

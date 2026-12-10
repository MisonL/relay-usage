// SSRF 站点校验：站点基址来自匿名客户端，逐条拒绝（设计稿「SSRF 防护」）。
// 纪律：错误对象只带固定 code，消息不回显输入，避免探测反馈。
export class SiteUrlError extends Error {
  constructor(code) {
    super(`invalid site (${code})`);
    this.name = "SiteUrlError";
    this.code = code; // invalid_scheme | invalid_host | invalid_port | ip_literal | private_host | userinfo
  }
}

const IPV4 = /^\d{1,3}(\.\d{1,3}){3}$/;
// 全由数字与点组成（含 127.1、10.1 这类部分点分形式）按 IP 字面量处理。
const NUMERICISH = /^[\d.]+$/;

function isPrivateV4(host) {
  const parts = host.split(".").map(Number);
  if (parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return true; // 非法四元组一律拦下
  const [a, b] = parts;
  return (
    a === 10 ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    a === 127 ||
    (a === 169 && b === 254) ||
    a === 0 ||
    (a === 100 && b >= 64 && b <= 127) || // CGNAT 100.64/10
    a >= 224 // 组播与保留段
  );
}

function isPrivateV6(body) {
  const h = body.toLowerCase();
  if (h === "::1" || /^0+(?::0+){7}:1$/.test(h)) return true;
  if (h === "::" || h.startsWith("::ffff:")) return true; // v4 映射一律禁
  const first = h.split(":")[0];
  if (first.length < 2) return false;
  const group = parseInt(first.slice(0, 4).padStart(4, "0"), 16);
  if (!Number.isFinite(group)) return false;
  return (group & 0xfe00) === 0xfc00 || (group & 0xffc0) === 0xfe80; // fc00::/7, fe80::/10
}

// 主机名是否属于一律禁用的形态：IP 字面量、localhost/*.localhost、*.local/*.internal、无点单标签。
export function isForbiddenHost(hostname) {
  const h = String(hostname || "").toLowerCase().replace(/^\[|\]$/g, "");
  if (h === "") return true;
  if (h === "localhost" || h.endsWith(".localhost") || h.endsWith(".local") || h.endsWith(".internal")) return true;
  if (IPV4.test(h) || h.includes(":") || NUMERICISH.test(h) || h.startsWith("0x")) return true;
  if (!h.includes(".") || h.split(".").some((label) => label === "")) return true;
  return false;
}

// 返回规范化 URL（origin 即上游基址）；path 必须为空或 /，query/hash 一并拒绝。
export function validateSiteUrl(raw) {
  const input = typeof raw === "string" ? raw.trim() : "";
  if (input === "") throw new SiteUrlError("invalid_host");
  let u;
  try {
    u = new URL(input);
  } catch {
    throw new SiteUrlError("invalid_host");
  }
  if (u.protocol !== "https:") throw new SiteUrlError("invalid_scheme");
  if (u.username !== "" || u.password !== "") throw new SiteUrlError("userinfo");
  if (u.port !== "" && u.port !== "443") throw new SiteUrlError("invalid_port");
  if (u.pathname !== "" && u.pathname !== "/") throw new SiteUrlError("invalid_host");
  if (u.search !== "" || u.hash !== "") throw new SiteUrlError("invalid_host");

  const host = u.hostname.toLowerCase(); // IPv6 时带方括号
  const bare = host.replace(/^\[|\]$/g, "");
  if (bare === "localhost" || bare.endsWith(".localhost") || bare.endsWith(".local") || bare.endsWith(".internal")) {
    throw new SiteUrlError("invalid_host");
  }
  if (IPV4.test(bare)) throw new SiteUrlError(isPrivateV4(bare) ? "private_host" : "ip_literal");
  if (host.startsWith("[") || bare.includes(":")) {
    throw new SiteUrlError(isPrivateV6(bare) ? "private_host" : "ip_literal");
  }
  if (NUMERICISH.test(bare) || bare.startsWith("0x")) throw new SiteUrlError("ip_literal");
  if (!bare.includes(".")) throw new SiteUrlError("invalid_host");
  // WHATWG 不拦 x..com 这类空标签，显式拒绝，顺带排除尾点 FQDN。
  if (bare.split(".").some((label) => label === "")) throw new SiteUrlError("invalid_host");
  return u;
}

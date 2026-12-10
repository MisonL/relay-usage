// 多站点多密钥档案：纯函数 + localStorage 封装（无 DOM，node --test 直接导入）。
// 纪律：档案只留在本浏览器；key 与站点绑定成一条档案，绝不串站。

export const PROFILES_KEY = "strait.v2.profiles";
export const ACTIVE_KEY = "strait.v2.active";

const invalidSite = () => new Error("invalid_site");

const IPV4 = /^\d{1,3}(\.\d{1,3}){3}$/;
// 全由数字与点组成（含 1.2.3、127.1 这类被 WHATWG 规范化成 IPv4 的形式）按 IP 字面量处理。
const NUMERICISH = /^[\d.]+$/;

// 与服务端 url_guard 同口径：IP 字面量、localhost、*.local/*.internal、无点单标签、
// 尾点与空标签（连续点）一律拒绝。服务端仍是权威，这里只是让前端尽早给出同样的提示。
function isForbiddenHost(hostname) {
  const h = String(hostname || "").toLowerCase().replace(/^\[|\]$/g, "");
  if (h === "") return true;
  if (h === "localhost" || h.endsWith(".localhost") || h.endsWith(".local") || h.endsWith(".internal")) return true;
  if (IPV4.test(h) || h.includes(":") || NUMERICISH.test(h) || h.startsWith("0x")) return true;
  if (!h.includes(".") || h.split(".").some((label) => label === "")) return true;
  return false;
}

// 与服务端 url_guard 同口径的「规范化」子集：https、只留 origin、无 userinfo/端口/路径/查询/片段，
// 主机不能是 IP 字面量 / localhost / 内网名。返回 origin；不合法抛 Error("invalid_site")（不回显输入内容）。
export function normalizeSite(raw) {
  const text = typeof raw === "string" ? raw.trim() : "";
  let url;
  try {
    url = new URL(text);
  } catch {
    throw invalidSite();
  }
  if (url.protocol !== "https:") throw invalidSite();
  if (url.username || url.password) throw invalidSite();
  if (url.port && url.port !== "443") throw invalidSite();
  if (url.pathname !== "" && url.pathname !== "/") throw invalidSite();
  if (url.search || url.hash) throw invalidSite();
  if (isForbiddenHost(url.hostname)) throw invalidSite();
  return url.origin;
}

function validProfileInput(input) {
  return Boolean(input)
    && typeof input.site === "string" && input.site.length > 0
    && typeof input.key === "string" && input.key.length > 0;
}

// 档案 id：优先 crypto.randomUUID；非安全上下文里它可能不存在，退回时间戳 + 随机串。
export function newProfileId(cryptoObj = globalThis.crypto) {
  try {
    if (cryptoObj && typeof cryptoObj.randomUUID === "function") return cryptoObj.randomUUID();
  } catch { /* 退回到下面的本地生成 */ }
  return `p-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

// 新建或按 site+key 去重更新。返回新列表，不修改入参。
// 已存在时只更新 label 与 accessToken（提供才更新）以及 lastUsedAt，
// id/createdAt/tokenName/mode 保留。accessToken 是账号级凭据，可选；
// 传空串按「未提供」处理，避免一次空表单把已保存的令牌清掉。
export function addProfile(list, { site, key, label, accessToken } = {}, now = Date.now(), makeId = newProfileId) {
  if (!validProfileInput({ site, key })) throw new Error("invalid_profile");
  const current = Array.isArray(list) ? list : [];
  const labelProvided = typeof label === "string" && label.trim() !== "";
  const tokenProvided = typeof accessToken === "string" && accessToken !== "";
  const existing = current.find((p) => p && p.site === site && p.key === key);
  if (existing) {
    return current.map((p) => (p === existing
      ? {
        ...p,
        label: labelProvided ? label : (typeof p.label === "string" ? p.label : ""),
        accessToken: tokenProvided ? accessToken : (typeof p.accessToken === "string" ? p.accessToken : ""),
        lastUsedAt: now,
      }
      : p));
  }
  return [...current, {
    id: makeId(),
    site,
    key,
    label: labelProvided ? label : "",
    accessToken: tokenProvided ? accessToken : "",
    tokenName: "",
    mode: "",
    createdAt: now,
    lastUsedAt: now,
  }];
}

export function removeProfile(list, id) {
  const current = Array.isArray(list) ? list : [];
  return current.filter((p) => p && p.id !== id);
}

// 连接成功回写档案时访问令牌以最新存储记录为准：其他标签页在连接期间清除了该档案的
// 访问令牌，本次写回不能拿内存里的旧值把它复活（清除失效）。只对已存档案（带 id）生效；
// 连接屏/档案对话框表单传的是无 id 的临时对象，用户这次输入就是最新的，保留输入。
// 最新列表里没有这条档案（新增/仅内存）或读不到存储（null）时同样保留本次输入；
// 最新记录没有访问令牌就保持没有。
export function storedAccessTokenFor(list, { id, site, key, accessToken } = {}) {
  const input = typeof accessToken === "string" ? accessToken : "";
  const latest = Array.isArray(list) ? list : null;
  if (latest === null) return input;
  if (typeof id !== "string" || id === "") return input;
  const hit = latest.find((p) => p && (p.id === id || (p.site === site && p.key === key)));
  if (!hit) return input;
  return typeof hit.accessToken === "string" ? hit.accessToken : "";
}

// 只清掉一条档案的站点访问令牌，保留站点/key 与其余字段；sk 本身不受影响。
export function clearProfileAccessToken(list, id) {
  const current = Array.isArray(list) ? list : [];
  return current.map((p) => (p && p.id === id ? { ...p, accessToken: "" } : p));
}

// 被删档案之后切到谁：最近使用的其他档案（同 lastUsedAt 时取更晚创建的）。
export function pickNextActive(list, removedId) {
  const candidates = (Array.isArray(list) ? list : []).filter((p) => p && p.id !== removedId);
  let best = null;
  for (const p of candidates) {
    if (!best) { best = p; continue; }
    const a = [Number(p.lastUsedAt) || 0, Number(p.createdAt) || 0];
    const b = [Number(best.lastUsedAt) || 0, Number(best.createdAt) || 0];
    if (a[0] > b[0] || (a[0] === b[0] && a[1] > b[1])) best = p;
  }
  return best ? best.id : null;
}

// 缺 id 的旧档案：用 site+key 的稳定哈希生成确定性 id。不能用随机数——同一份存储每次 parse
// 都会得到新 id，跨标签页比较、重连保护与去重全部对不上。输出只有哈希十六进制，不含 key 片段。
function autoProfileId(site, key) {
  const text = `${site}\n${key}`;
  let h1 = 0x811c9dc5; // FNV-1a 变体
  let h2 = 0x9e3779b9; // 第二个种子，与 h1 拼成 64 位降低碰撞
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 0x01000193);
    h2 = Math.imul(h2 ^ c, 0x85ebca6b);
  }
  const hex = (h) => (h >>> 0).toString(16).padStart(8, "0");
  return `auto-${hex(h1)}${hex(h2)}`;
}

function normalizeProfileItem(item) {
  if (!item || typeof item !== "object") return null;
  if (typeof item.site !== "string" || !item.site) return null;
  if (typeof item.key !== "string" || !item.key) return null;
  let site;
  try {
    site = normalizeSite(item.site);
  } catch {
    return null; // 旧存储里的非法站点按损坏项丢弃
  }
  const str = (v) => (typeof v === "string" ? v : "");
  const num = (v) => (Number.isFinite(Number(v)) ? Number(v) : 0);
  return {
    id: typeof item.id === "string" && item.id ? item.id : autoProfileId(site, item.key),
    site,
    key: item.key,
    label: str(item.label),
    // 账号级访问令牌（可选）：只用于倍率与分组切换；旧档案没有这个字段，补空串。
    accessToken: str(item.accessToken),
    tokenName: str(item.tokenName),
    mode: str(item.mode),
    createdAt: num(item.createdAt),
    lastUsedAt: num(item.lastUsedAt),
  };
}

// localStorage 里的 JSON → 档案列表；坏 JSON、非数组、缺 site/key 的项都丢弃。
export function parseProfiles(raw) {
  if (typeof raw !== "string" || !raw) return [];
  let data;
  try {
    data = JSON.parse(raw);
  } catch {
    return [];
  }
  if (!Array.isArray(data)) return [];
  const out = [];
  for (const item of data) {
    const p = normalizeProfileItem(item);
    if (p) out.push(p);
  }
  return out;
}

export function serializeProfiles(list) {
  return JSON.stringify(Array.isArray(list) ? list : []);
}

export function maskKey(key) {
  const s = typeof key === "string" ? key : "";
  // 短 key 的末四位可能就是全部内容，长度不足 12 时不再展示任何片段
  return s.length < 12 ? "sk-…" : `sk-…${s.slice(-4)}`;
}

// 旧版 sessionStorage 两键 → 一条档案（只在没有档案且两值齐全时发生）。
// 不迁移时原样返回入参列表（引用不变）。
export function migrateLegacy({ legacySite, legacySk, list } = {}, now = Date.now()) {
  const current = Array.isArray(list) ? list : [];
  if (current.length) return current;
  if (typeof legacySite !== "string" || !legacySite.trim()) return current;
  if (typeof legacySk !== "string" || !legacySk.trim()) return current;
  let site;
  try {
    site = normalizeSite(legacySite);
  } catch {
    return current;
  }
  return addProfile(current, { site, key: legacySk.trim(), label: "" }, now);
}

// 连接失败后是否回滚到连接前的会话：只有连接前确实处于已连接状态才回滚。
// 删除当前档案的路径会先把会话清空（connectedBefore=false），因此不会把已删凭据写回。
export function decideRollback(connectedBefore) {
  return connectedBefore === true;
}

// 这条档案是否就是本页当前会话：只看本页真实连接过的档案，不认其他标签页写入的 activeId。
export function isConnectedProfile(id, sessionProfileId, connected) {
  return connected === true && typeof id === "string" && id !== "" && id === sessionProfileId;
}

// ---- 存储封装：读写一律 try/catch；存储不可用时页面退化为内存态 ----

function defaultStorage() {
  try {
    return globalThis.localStorage || null;
  } catch {
    return null;
  }
}

// 读失败（无存储或 getItem 抛错）返回 null；存储可读但没有档案才返回 []。
// 页面据此区分「空存储」与「读不到」：后者要提示存储不可用，且不能拿空表覆盖写回。
export function loadProfiles(storage = defaultStorage()) {
  if (!storage) return null;
  try {
    return parseProfiles(storage.getItem(PROFILES_KEY));
  } catch {
    return null;
  }
}

export function saveProfiles(list, storage = defaultStorage()) {
  if (!storage) return false;
  try {
    storage.setItem(PROFILES_KEY, serializeProfiles(list));
    return true;
  } catch {
    return false; // 存不下不影响本次使用，但调用方需要知道未能持久化
  }
}

export function loadActiveId(storage = defaultStorage()) {
  try {
    const v = storage ? storage.getItem(ACTIVE_KEY) : null;
    return typeof v === "string" && v ? v : null;
  } catch {
    return null;
  }
}

export function saveActiveId(id, storage = defaultStorage()) {
  if (!storage) return false;
  try {
    if (id) storage.setItem(ACTIVE_KEY, String(id));
    else storage.removeItem(ACTIVE_KEY);
    return true;
  } catch {
    return false; // 存不下不影响本次使用，但调用方需要知道未能持久化
  }
}

// 一次写入档案表与当前选择，分别报告两步结果：页面按 profilesSaved 判断变更是否生效，
// activeSaved=false 只影响刷新后的选中项，不撤销已经生效的档案表变更。
// 档案表写失败时不写 active：删除失败却改了下次自动连接目标，会让刷新后的行为与界面不一致。
export function saveProfileState(profiles, activeId, storage = defaultStorage()) {
  const profilesSaved = saveProfiles(profiles, storage);
  if (!profilesSaved) return { profilesSaved: false, activeSaved: false };
  const activeSaved = saveActiveId(activeId, storage);
  return { profilesSaved, activeSaved };
}

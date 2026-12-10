// 首屏快照（stale-while-revalidate 的本地半）：纯逻辑 + localStorage 封装，无 DOM，
// node --test 直接导入。
// 纪律：
// - 只存展示数据（额度、趋势、明细行、倍率与模式标注），**绝不存 sk / 访问令牌 / 管理令牌**；
//   所有字段经白名单拷贝，未知字段（可能夹带凭据）一律丢弃；
// - 只在 /api/session 成功、档案确认后才允许读取与展示（调用方负责时序），
//   校验版本、profileId/site/today/mode 匹配，且**逐区块**判断 24 小时新鲜度；
// - v3 起按区块保存：quota / logs / trend / ratios 各自带 *At 时间戳，一个区块的成功
//   只更新自己，其他区块原样保留（不合并、不刷新时间）；
// - 写失败（quota、隐私模式）静默忽略；读失败/损坏一律当作没有快照。
export const SNAPSHOT_KEY = "strait.v2.snapshot"; // 键名沿用（历史原因），内容从 v3 起为分区块结构
export const SNAPSHOT_VERSION = 3; // v3：分区块 + 各自时间戳；v2 及更旧直接丢弃
export const SNAPSHOT_TTL_MS = 24 * 60 * 60 * 1000;
export const SNAPSHOT_CLOCK_SKEW_MS = 60 * 1000;
export const SNAPSHOT_MAX_TREND_ENTRIES = 31;
export const SNAPSHOT_MAX_LOG_ROWS = 200;
export const SNAPSHOT_SECTIONS = ["quota", "logs", "trend", "ratios"];
const SECTION_LABELS = { quota: "额度", logs: "明细", trend: "趋势", ratios: "倍率" };

const isObj = (v) => Boolean(v) && typeof v === "object" && !Array.isArray(v);
const str = (v) => (typeof v === "string" ? v : "");
const numOr = (v, fallback = 0) => (Number.isFinite(Number(v)) ? Number(v) : fallback);
const boolOr = (v, fallback = false) => (typeof v === "boolean" ? v : fallback);
const isDay = (v) => typeof v === "string" && /^\d{4}-\d{2}-\d{2}$/.test(v);
const atOf = (v) => {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? n : 0;
};

// 明细行白名单：与 /api/logs 的裁剪字段一致；只接受原始类型，别的一律丢弃。
const ROW_FIELDS = [
  "created_at", "type", "model_name", "group", "quota",
  "prompt_tokens", "completion_tokens", "cache_tokens", "use_time", "is_stream",
  "request_id", "frt", "status_code", "request_path",
];

function sanitizeRow(row) {
  if (!isObj(row)) return null;
  const out = {};
  for (const k of ROW_FIELDS) {
    const v = row[k];
    if (v === null || typeof v === "string" || typeof v === "number" || typeof v === "boolean") out[k] = v;
  }
  return out;
}

function sanitizeCoverage(cov) {
  if (!isObj(cov)) return null;
  const out = {};
  for (const k of ["scope", "rows", "from", "to", "capped"]) {
    const v = cov[k];
    if (v === null || typeof v === "string" || typeof v === "number" || typeof v === "boolean") out[k] = v;
  }
  return out;
}

// 单日趋势条目白名单：quota 等展示字段 + 可信度标注（source/complete/warning）。
function sanitizeTrendEntry(entry) {
  if (!isObj(entry) || entry.error) return null;
  if (!isDay(entry.day)) return null;
  const out = { day: entry.day };
  for (const k of ["quota", "usd", "partial", "complete", "zero"]) {
    const v = entry[k];
    if (v === null || typeof v === "string" || typeof v === "number" || typeof v === "boolean") out[k] = v;
  }
  const cov = sanitizeCoverage(entry.coverage);
  if (cov) out.coverage = cov;
  for (const k of ["source", "warning", "staleReason"]) {
    if (typeof entry[k] === "string") out[k] = entry[k];
  }
  if (Number.isFinite(Number(entry.syncedAt))) out.syncedAt = Number(entry.syncedAt);
  return out;
}

// 趋势区块：过滤 error 占位（旧快照天保留——它们的 syncedAt 让提示时间保持诚实），
// 按 day 倒序截 31 条。
function sanitizeTrend(trend) {
  const out = {};
  if (!isObj(trend)) return out;
  const entries = Object.entries(trend)
    .map(([key, value]) => [key, sanitizeTrendEntry(value)])
    .filter(([, value]) => value !== null)
    .sort((a, b) => (a[1].day < b[1].day ? 1 : a[1].day > b[1].day ? -1 : 0));
  for (const [key, value] of entries.slice(0, SNAPSHOT_MAX_TREND_ENTRIES)) out[key] = value;
  return out;
}

function sanitizeLogs(logs) {
  if (!isObj(logs) || !Array.isArray(logs.rows)) return null;
  const rows = logs.rows.map(sanitizeRow).filter((r) => r !== null).slice(0, SNAPSHOT_MAX_LOG_ROWS);
  if (rows.length === 0) return null;
  return {
    page: numOr(logs.page, 1),
    pageSize: numOr(logs.pageSize, rows.length),
    total: numOr(logs.total, rows.length),
    rows,
    source: str(logs.source) || "live",
  };
}

function sanitizeQuota(quota) {
  if (!isObj(quota)) return null;
  return {
    name: str(quota.name),
    granted: numOr(quota.granted),
    used: numOr(quota.used),
    available: numOr(quota.available),
    unlimited: boolOr(quota.unlimited),
    expiresAt: numOr(quota.expiresAt),
  };
}

// 倍率响应白名单（够 buildRatiosView 渲染）：不含任何凭据。
function sanitizeRatios(ratios) {
  if (!isObj(ratios)) return null;
  const out = {
    ok: boolOr(ratios.ok),
    mode: str(ratios.mode),
    fetchedAt: numOr(ratios.fetchedAt),
    sourceSite: str(ratios.sourceSite),
    notes: Array.isArray(ratios.notes) ? ratios.notes.filter((n) => typeof n === "string") : [],
    group: null,
    models: null,
  };
  if (isObj(ratios.group)) {
    out.group = { name: str(ratios.group.name), ratio: Number.isFinite(Number(ratios.group.ratio)) ? Number(ratios.group.ratio) : null };
    if (ratios.group.auto === true) out.group.auto = true;
  }
  if (Array.isArray(ratios.models)) {
    out.models = ratios.models
      .filter((m) => isObj(m) && typeof m.name === "string")
      .map((m) => ({
        name: m.name,
        input: Number.isFinite(Number(m.input)) ? Number(m.input) : null,
        output: Number.isFinite(Number(m.output)) ? Number(m.output) : null,
        perUse: m.perUse === true,
      }));
  }
  return out;
}

const sectionValue = (section, value) => {
  if (section === "quota") return sanitizeQuota(value);
  if (section === "logs") return sanitizeLogs(value);
  if (section === "ratios") return sanitizeRatios(value);
  return null;
};

const sectionHasContent = (snap, section) => {
  if (section === "trend") return isObj(snap.trend) && Object.keys(snap.trend).length > 0;
  return snap[section] !== null && snap[section] !== undefined;
};

// 空快照壳：区块为空、时间戳 0。存档/解析共用同一形状。
function emptyShell(meta = {}) {
  return {
    v: SNAPSHOT_VERSION,
    profileId: str(meta.profileId),
    site: str(meta.site),
    today: isDay(meta.today) ? meta.today : "",
    mode: meta.mode === null || meta.mode === undefined ? null : (str(meta.mode) || null),
    limitedReason: meta.limitedReason === null || meta.limitedReason === undefined ? null : (str(meta.limitedReason) || null),
    modeVerified: boolOr(meta.modeVerified),
    tokenName: str(meta.tokenName),
    quota: null, quotaAt: 0,
    logs: null, logsAt: 0,
    trend: {}, trendAt: 0, trendDays: 7,
    ratios: null, ratiosAt: 0,
    savedAt: 0, // 兼容字段：各 *At 的最大值
  };
}

// 存储里的 JSON → v3 快照对象；版本/形状不符返回 null（v2 及更旧直接丢弃）。
export function parseSnapshot(raw) {
  if (typeof raw !== "string" || raw === "") return null;
  let data;
  try {
    data = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!isObj(data) || data.v !== SNAPSHOT_VERSION) return null;
  if (!isDay(data.today)) return null;
  if (str(data.profileId) === "" || str(data.site) === "") return null;
  const trendDaysRaw = Math.floor(numOr(data.trendDays, 7));
  return {
    v: SNAPSHOT_VERSION,
    profileId: str(data.profileId),
    site: str(data.site),
    today: data.today,
    mode: data.mode === null || data.mode === undefined ? null : (str(data.mode) || null),
    limitedReason: data.limitedReason === null || data.limitedReason === undefined ? null : (str(data.limitedReason) || null),
    modeVerified: boolOr(data.modeVerified),
    tokenName: str(data.tokenName),
    quota: sanitizeQuota(data.quota),
    quotaAt: atOf(data.quotaAt),
    logs: sanitizeLogs(data.logs),
    logsAt: atOf(data.logsAt),
    trend: sanitizeTrend(data.trend),
    trendAt: atOf(data.trendAt),
    trendDays: trendDaysRaw >= 1 && trendDaysRaw <= 31 ? trendDaysRaw : 7,
    ratios: sanitizeRatios(data.ratios),
    ratiosAt: atOf(data.ratiosAt),
    savedAt: atOf(data.savedAt),
  };
}

// 逐区块新鲜度提示用的最旧时间：各非空区块的 *At 与 trend 条目 syncedAt（转换为 ms）
// 的最小值；trend 条目没有 syncedAt 时用 trendAt。没有任何区块返回 null。
export function snapshotFreshness(snap) {
  if (!isObj(snap)) return null;
  const times = [];
  for (const section of SNAPSHOT_SECTIONS) {
    const at = atOf(snap[`${section}At`]);
    if (!sectionHasContent(snap, section)) continue;
    if (section === "trend") {
      for (const entry of Object.values(snap.trend)) {
        const synced = Number(entry && entry.syncedAt);
        times.push(Number.isFinite(synced) && synced > 0 ? synced * 1000 : at);
      }
    } else if (at > 0) {
      times.push(at);
    }
  }
  return times.length ? Math.min(...times) : null;
}

// 可用性：版本、档案、站点、当地日期、模式都匹配，且**逐区块**判断时间戳在 24 小时内
//（容忍 1 分钟时钟偏差）。过期区块置 null，全部过期返回 null。
// mode 不匹配（如 full 快照落到 limited 会话）直接丢弃整份：另一模式的标注会误导。
export function snapshotUsable(snap, { profileId, site, today, mode, now = Date.now() } = {}) {
  if (!isObj(snap) || snap.v !== SNAPSHOT_VERSION) return null;
  if (snap.profileId !== profileId || snap.site !== site) return null;
  if (!isDay(today) || snap.today !== today) return null;
  if (mode !== undefined && snap.mode !== mode) return null;
  const fresh = (at) => {
    const t = atOf(at);
    if (t === 0) return false;
    const age = now - t;
    return age >= -SNAPSHOT_CLOCK_SKEW_MS && age <= SNAPSHOT_TTL_MS;
  };
  const out = { ...snap };
  let any = false;
  for (const section of SNAPSHOT_SECTIONS) {
    const atKey = `${section}At`;
    if (sectionHasContent(out, section) && fresh(out[atKey])) {
      any = true;
      continue;
    }
    out[section] = section === "trend" ? {} : null;
    out[atKey] = 0;
  }
  return any ? out : null;
}

// 区块保存的会话校验（纯逻辑）：断开/切换后（dataToken 变化或档案换人）迟到的响应
// 不得写入快照——旧会话的数据不能覆盖新会话的单槽快照。
export function snapshotSessionWritable({ connected = false, switching = false, token = null, currentToken = null, profileId = "", currentProfileId = "" } = {}) {
  if (!connected || switching) return false;
  if (token === null || currentToken === null || token !== currentToken) return false;
  return typeof profileId === "string" && profileId !== "" && profileId === currentProfileId;
}

// 看门狗到点（纯逻辑）：只回答「是否还有来源在途」。在途就进入「更新较慢」提示，
// 不改 pending、不记失败——请求仍在跑，把它断言成失败会和进度条自相矛盾；来源真正
// 返回后再按实际结果结算。重复触发是 no-op（幂等，不产生任何副作用）。
export function snapshotWatchdogSlow(pending) {
  return Boolean(pending) && typeof pending.size === "number" && pending.size > 0;
}

// 区块保存：只更新 section 与其 *At；其他区块与时间戳原样保留。读不到/损坏/档案或
// 日期/mode 不匹配的旧快照按空基线处理。区块 sanitize 后为空（失败/无行）不写，
// 旧区块及其时间戳原样保留。存储不可用/写失败静默返回 false。
export function saveSnapshotSection(section, value, meta = {}, storage = defaultStorage()) {
  if (!storage || !SNAPSHOT_SECTIONS.includes(section)) return false;
  const src = isObj(meta) ? meta : {};
  const profileId = str(src.profileId);
  const site = str(src.site);
  const today = src.today;
  if (profileId === "" || site === "" || !isDay(today)) return false;
  const mode = src.mode === null || src.mode === undefined ? null : (str(src.mode) || null);
  let base = null;
  try {
    const parsed = parseSnapshot(storage.getItem(SNAPSHOT_KEY));
    if (parsed && parsed.profileId === profileId && parsed.site === site && parsed.today === today && parsed.mode === mode) {
      base = parsed;
    }
  } catch {
    base = null; // 读失败按空基线（后续写仍可能成功）
  }
  const out = base ? { ...base } : emptyShell({ ...src, profileId, site, today, mode });
  // 元信息随每次保存刷新（mode 反映当前会话；档案/站点/日期必须与基线一致才走到这里）。
  out.mode = mode;
  if (src.limitedReason !== undefined) out.limitedReason = src.limitedReason === null ? null : (str(src.limitedReason) || null);
  if (src.modeVerified !== undefined) out.modeVerified = boolOr(src.modeVerified);
  if (src.tokenName !== undefined) out.tokenName = str(src.tokenName);
  const now = Date.now();
  if (section === "trend") {
    const v = isObj(value) ? value : {};
    const trend = sanitizeTrend(v.trend);
    if (Object.keys(trend).length === 0) return false; // 空/全失败的区块不写
    out.trend = trend;
    const daysRaw = Math.floor(numOr(v.trendDays, out.trendDays));
    out.trendDays = daysRaw >= 1 && daysRaw <= 31 ? daysRaw : 7;
    out.trendAt = now;
  } else {
    const clean = sectionValue(section, value);
    if (clean === null) return false; // 空区块不写
    out[section] = clean;
    out[`${section}At`] = now;
  }
  out.savedAt = Math.max(atOf(out.quotaAt), atOf(out.logsAt), atOf(out.trendAt), atOf(out.ratiosAt));
  try {
    storage.setItem(SNAPSHOT_KEY, JSON.stringify(out));
    return true;
  } catch {
    return false;
  }
}

// 快照提示文案（纯函数）：正常态「显示上次缓存（MM-DD HH:MM），正在更新…」；
// 看门狗触发的慢速态「更新较慢，仍显示上次缓存（…），完成后会自动更新」（请求仍在跑，
// 不能断言失败）；慢速态下已结算的失败来源要排在前面（「额度未能更新；更新较慢…」），
// 不能被单一的「较慢」文案掩盖；失败态「更新失败，显示上次缓存（…）；额度、明细未能更新」。
// failed 优先于 slow。at 非法返回 null。
export function snapshotNoteText(at, { failed = false, sources = [], slow = false } = {}) {
  const d = new Date(Number(at));
  if (!Number.isFinite(d.getTime())) return null;
  const pad = (n) => String(n).padStart(2, "0");
  const stamp = `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
  const labels = (Array.isArray(sources) ? sources : []).map((s) => SECTION_LABELS[s]).filter(Boolean);
  const failedTail = labels.length ? `${labels.join("、")}未能更新` : "";
  if (failed) return `更新失败，显示上次缓存（${stamp}）${failedTail ? `；${failedTail}` : ""}`;
  if (slow) return `${failedTail ? `${failedTail}；` : ""}更新较慢，仍显示上次缓存（${stamp}），完成后会自动更新`;
  // 仍有来源在途时，已结算的失败来源也要露出来（「正在更新…；额度未能更新」），
  // 不能让 pending 把它们藏到看门狗之后。
  return `显示上次缓存（${stamp}），正在更新…${failedTail ? `；${failedTail}` : ""}`;
}

// 快照提示的失败来源跟踪（纯逻辑）：各来源（quota/logs/trend）的失败分开记录，
// 合并展示；某个来源恢复成功只清它自己，不吞掉其他来源的失败。
export function snapshotNoteState() {
  const failedFrom = new Set();
  return {
    fail(source) {
      failedFrom.add(String(source || "load"));
    },
    recover(source) {
      failedFrom.delete(String(source || "load"));
    },
    reset() {
      failedFrom.clear();
    },
    get failed() {
      return failedFrom.size > 0;
    },
    get sources() {
      return [...failedFrom];
    },
  };
}

export function defaultStorage() {
  try {
    return globalThis.localStorage || null;
  } catch {
    return null;
  }
}

// 读并校验快照：解析 + 身份/TTL 裁剪（过期区块置 null）；任何失败返回 null。
export function loadSnapshot(opts = {}, storage = defaultStorage()) {
  if (!storage) return null;
  let raw;
  try {
    raw = storage.getItem(SNAPSHOT_KEY);
  } catch {
    return null;
  }
  const snap = parseSnapshot(raw);
  if (!snap) return null;
  return snapshotUsable(snap, opts);
}

// 清除快照（「清除全部档案」与「删除本页会话档案」时调用）。存储不可用/失败静默返回 false。
export function clearSnapshot(storage = defaultStorage()) {
  if (!storage) return false;
  try {
    storage.removeItem(SNAPSHOT_KEY);
    return true;
  } catch {
    return false;
  }
}

// 只清除属于指定档案的快照：单槽快照可能属于另一个档案（例如断开后未连接时删掉
// 别的档案），那种情况必须保留。profileId 为空或快照属于别人时不动存储。
// 直接读原始 JSON 比较 profileId，不要求整份通过当前版本的严格校验：旧版本与
// 损坏/半截 JSON 也必须能删掉，否则会永远占着单槽、挤掉新档案的快照。
export function clearSnapshotForProfile(profileId, storage = defaultStorage()) {
  const id = str(profileId);
  if (id === "" || !storage) return false;
  let raw;
  try {
    raw = storage.getItem(SNAPSHOT_KEY);
  } catch {
    return false;
  }
  if (raw === null) return false;
  let data = null;
  try {
    data = JSON.parse(raw);
  } catch {
    // 损坏/空字符串快照：无法核对归属，也不可用——直接清掉，避免永远删不掉的垃圾。
  }
  // 不是对象、或缺少 profileId 的数据同样不是可用快照：无法归属任何档案，清掉。
  if (!isObj(data) || str(data.profileId) === "") return clearSnapshot(storage);
  if (str(data.profileId) !== id) return false; // 属于别的档案：保留
  return clearSnapshot(storage);
}

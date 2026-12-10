// 页面脚本（外部文件，CSP script-src 'self'）。ES module；纯逻辑在 ./money.js、./trend.js、./profiles.js。
// 纪律：sk 只进请求头与 localStorage 档案，绝不进 URL、日志；所有上游数据只走 textContent。
import { formatUsdPrecise } from "./money.js";
import { buildTrendView, dayOffsetMin, defaultTrendKeyOf, trendApplyBatch, trendApplySnapshot, trendBatchKey, trendBatchRun, trendEntryKey, trendFailureNote, trendFetchPlan, trendLayoutFor, trendLoadOutcome, trendModeChanged, runTrendFetches, trendNotes, trendSharedFetch, trendShouldSetError, trendShowsLiveToday, trendTimeoutMs, trendTopUpPlan } from "./trend.js";
import { apiErrorOf, applyModeResponse, buildApiHeaders, deleteFailureRecovery, exportDecision, isCurrentRequest, mergeUnsavedProfiles, profileRequestPlan, shouldBlockReconnect } from "./flow.js";
import { buildRatiosView, filterRatioModels, formatRatio, isTokenUnavailable, ratiosAccessToken } from "./ratios.js";
import { buildGroupsView, canManageGroups, groupApplyEnabled, groupErrorText } from "./groups.js";
import { clearSnapshot, clearSnapshotForProfile, loadSnapshot, saveSnapshotSection, snapshotFreshness, snapshotNoteState, snapshotNoteText, snapshotSessionWritable, snapshotWatchdogSlow } from "./snapshot.js";
import {
  ACTIVE_KEY, PROFILES_KEY, addProfile, clearProfileAccessToken, decideRollback, isConnectedProfile, loadActiveId, loadProfiles, maskKey,
  migrateLegacy, normalizeSite, pickNextActive, removeProfile, saveActiveId, saveProfileState, storedAccessTokenFor,
} from "./profiles.js";

const SS_SITE = "strait_usage_site";
const SS_SK = "strait_usa…_sk"; // 历史遗留的非 ASCII 键，只用于首次迁移
const SKIP_AUTO_CONNECT_KEY = "strait.v2.skipAutoConnect";
const STORAGE_UNAVAILABLE = "浏览器存储不可用，档案仅在本次会话有效。";
const STORAGE_PARTIAL = "变更已保存，但当前选择未能保存；刷新后可能连回上一个档案。";
// 断开路径特有话术：会话已清空，残留的 activeId 影响的是刷新/下次打开时是否自动重连该档案
const STORAGE_PARTIAL_DISCONNECT = "断开状态未能保存，刷新后/下次打开时可能仍会自动连接。";
// 档案表已清空时顶栏整条隐藏，部分成功提示改走连接屏；此时刷新不会自动连接（activeId 找不到档案）
const STORAGE_PARTIAL_EMPTY = "变更已保存，但当前选择未能保存；档案已为空，刷新后不会自动连接。";
// 写失败恢复后的列表已不含本页会话档案：必须真正断开，不能继续展示无档案的会话
const SESSION_MISSING = "当前档案已不在档案列表，已断开。";
const el = (id) => document.getElementById(id);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const state = {
  site: "", sk: "",
  profiles: [], activeId: null,
  sessionProfileId: null, // 本页当前会话对应的档案 id；与存储里的 activeId 是两件事
  persistedProfileIds: new Set(), // 成功落进 localStorage 的档案 id；只有这些受跨标签页删除保护
  connected: false, // 只有 /api/session 成功过才是 true；失败的空会话不得显示为「已连接」
  switching: false, // 切换档案期间屏蔽看板请求与并发切换
  connectAttempt: 0, // 每次连接尝试递增；迟到的旧结果按次丢弃
  mode: null, limitedReason: null, modeGen: 0, caps: null, tokenName: "", tokenId: null, nameStatus: null,
  page: 1, pageSize: 100, total: 0,
  modelName: "", day: "", logSource: "live",
  trend: { map: new Map(), days: 0, running: false, runningToken: 0, token: 0, lastList: null, inflight: new Map(), modeDirty: false, lastError: 0, lastRefreshed: 0 },
  dataToken: 0, // 切换档案时递增：旧档案的迟到响应一律丢弃
  logsRequest: 0, // 明细请求序号：并发筛选/翻页时只采纳最后一次请求的响应
  logsPending: 0, // 最新一次明细请求在途的序号；0 表示无（导出按钮据此锁住）
  quotaRequest: 0, // 额度请求序号：刷新按钮连点时只采纳最后一次响应
  ratiosRequest: 0, ratioModels: [],
  groups: { request: 0, current: null, list: [], busy: false, writesByProfile: new Map() },
  exporting: false, exportCancel: false,
};

const ERROR_TEXT = {
  missing_credential: "凭据缺失，请重新连接。",
  invalid_site: "站点地址不符合要求：需要 https、独立域名（不支持 IP、内网名、端口、路径）。",
  unauthorized: "密钥无效或已失效。请在站点控制台核对后重新填写。",
  no_data_yet: "这把密钥还没有调用记录。先调用一次，再回来看数据。",
  rate_limited: "上游限流，请等一分钟再试。",
  budget_exhausted: "本次请求预算耗尽，正在补齐剩余天数…",
  timeout: "上游响应超时，请稍后重试。",
  bad_response: "站点返回了无法识别的内容（可能不是 new-api 站点，或接口暂时异常）。",
  invalid_token_name: "会话与密钥不一致，请重新连接。",
  ambiguous_token_name: "该账号存在同名密钥，无法区分数据归属，已停止展示。请在站点把密钥改成唯一名字。",
  impl_error: "站点返回了与当前密钥对不上的记录（可能存有同名密钥）。为避免算错账已停止展示，请核对密钥名。",
  method_not_allowed: "页面内部错误：请求方法不被接受。",
  not_found: "页面内部错误：接口不存在。",
};

function failText(e) {
  if (e && e.local) return e.text;
  const code = e && e.code;
  if (code && ERROR_TEXT[code]) return ERROR_TEXT[code];
  return `请求失败（HTTP ${e && e.status ? e.status : "?"}）。`;
}

// 请求总时限（默认 45 秒，含响应体读取）：要覆盖服务端的合法耗时——单请求最坏是
// 15 秒上游超时 + 5 秒 429 等待，identity/名字探测约 8 秒，session/trend/export 由多次
// 子请求组成（实测冷连接 26 秒、7 天趋势/导出页 21 秒、分组写入第 21 秒成功）。20 秒
// 会把合法请求判死（连接被拒、趋势误发逐日补齐、导出被放弃、分组写入其实已成功）。
// 批量 /api/trend 按天数单独放大预算（trendTimeoutMs：7 天 60s、14 天 90s、30 天封顶
// 120s）——服务端按天并发 3、单天上游超时 15 秒，默认 45 秒覆盖不了合法的冷批量。
// 调用方可用 opts.timeoutMs 覆盖。
const API_TIMEOUT_MS = 45_000;

// 凭据一律走请求头。opts.accessToken 只在倍率/分组端点使用；opts.body 为 JSON 请求体。
async function api(path, method = "GET", creds = null, opts = {}) {
  // 档案级请求（分组/倍率）传 profileRequestPlan 的返回值，站点与令牌同源；
  // 其余端点没有 creds，显式用当前会话的全局值。
  const headers = buildApiHeaders(creds || { site: state.site, sk: state.sk }, opts.accessToken);
  const init = { method, headers };
  if (opts.body !== undefined) {
    headers["content-type"] = "application/json";
    init.body = JSON.stringify(opts.body);
  }
  // 截止时间覆盖 fetch 与 res.json()：只包 fetch 的话，响应头到了但 body 挂住照样不结算。
  // 超时统一抛 { code:"timeout" }，由既有的失败路径（提示/占位/退出）照常结算。
  const timeoutMs = Number(opts.timeoutMs) > 0 ? Number(opts.timeoutMs) : API_TIMEOUT_MS;
  const controller = new AbortController();
  init.signal = controller.signal;
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const timedOut = () => controller.signal.aborted;
  try {
    let res;
    try {
      res = await fetch(path, init);
    } catch {
      if (timedOut()) throw { code: "timeout" };
      throw { local: true, text: "无法连接服务，请检查网络后重试。" };
    }
    let body = null;
    try { body = await res.json(); } catch {
      // 读体超时只对成功响应判 timeout；已拿到的 4xx/5xx（尤其 429 + Retry-After）
      // 按状态码与响应头分类，退避/重试照常生效。
      if (res.ok && timedOut()) throw { code: "timeout" };
      /* 非 JSON 或读体失败：非 2xx 按状态处理 */
    }
    if (!res.ok) {
      // Retry-After 只有秒数形式可解析；HTTP-date 或缺失一律 null，由调用方用默认退避。
      // 非 JSON 的 429（WAF/网关）也归类为 rate_limited，见 flow.apiErrorOf。
      const ra = Number(res.headers.get("retry-after"));
      throw apiErrorOf({ status: res.status, body, retryAfterSec: ra });
    }
    // 200 但 body 不是非空对象：统一按坏响应处理，避免调用方在 try 外解引用 null
    if (!body || typeof body !== "object" || Array.isArray(body) || Object.keys(body).length === 0) {
      throw { code: "bad_response" };
    }
    return body;
  } finally {
    clearTimeout(timer);
  }
}

// ---- 多站点多密钥档案 ----

function currentProfile() {
  return state.profiles.find((p) => p.id === state.activeId) || null;
}

// 本页当前会话对应的档案：访问令牌等账号级凭据只从它读取，不认其他标签页写入的 activeId。
function sessionProfile() {
  return state.connected && state.sessionProfileId
    ? state.profiles.find((p) => p.id === state.sessionProfileId) || null
    : null;
}

// 档案级请求的统一判定：切换在途、会话换人、全局站点/密钥已指向别的档案时返回 null。
// 入口处用它决定是否发请求，await 之后再用它复核响应是否仍属于当前档案。
function profilePlan(p) {
  return profileRequestPlan({
    switching: state.switching,
    profile: p,
    sessionProfileId: state.sessionProfileId,
    site: state.site,
    sk: state.sk,
  });
}

function persistProfileState(profiles, activeId) {
  return saveProfileState(profiles, activeId);
}

// 记录哪些档案 id 曾成功落进 localStorage：只有这些才受「其他标签页已删除」保护。
// 累加语义：从存储读到的列表只加入、不覆盖——被其他标签页删掉的 id 必须留在集合里，
// 否则读取最新列表时会把「它曾经持久化过」的证据抹掉，重连保护就失效了。
// 从未写成功的档案（迁移或存储写失败）不会被加入，允许重新 addProfile 并再次尝试持久化。
function rememberPersistedProfiles(profiles) {
  for (const p of Array.isArray(profiles) ? profiles : []) {
    if (p && typeof p.id === "string" && p.id !== "") state.persistedProfileIds.add(p.id);
  }
}

function persistProfiles() {
  return persistProfileState(state.profiles, state.activeId);
}

// 持久化失败后恢复内存态：存储可读时以存储为基线并补回仅内存档案，读不到时回退到操作前的快照。
// memory 必须是操作前的内存快照：仅内存档案只存在于那里，传存储列表会把它们丢掉。
// 恢复后的列表若已不含本页会话档案（例如它已被其他标签页删除），必须先关对话框再断开。
function recoverProfilesAfterPersistFailure(preProfiles, preActiveId) {
  const latest = loadProfiles();
  if (latest !== null) rememberPersistedProfiles(latest);
  const recovery = deleteFailureRecovery({
    stored: latest,
    memory: preProfiles,
    persistedIds: state.persistedProfileIds,
    sessionProfileId: state.sessionProfileId,
    connected: state.connected,
  });
  state.profiles = recovery.profiles;
  const storedActive = loadActiveId();
  const candidate = storedActive !== null ? storedActive : preActiveId;
  state.activeId = candidate && state.profiles.some((p) => p.id === candidate) ? candidate : null;
  if (!recovery.keepSession) {
    // 会话档案已不在存储里（被其他标签页删除）：快照若属于它一并清掉，再断会话。
    clearSnapshotForProfile(state.sessionProfileId);
    // 模态 dialog 的 inert 会让断开提示与焦点不可见，先关掉再清会话
    const dialog = el("profile-dialog");
    if (dialog.open) dialog.close();
    clearSession();
    setConnectStatus(SESSION_MISSING, true);
    el("site-input").focus();
    return { disconnected: true };
  }
  renderProfiles();
  return { disconnected: false };
}

// 其他标签页改了档案存储：同步列表与存储的 activeId，但 activeId 不等于本页会话档案
// （state.sessionProfileId），不得因此改本页的「当前/已连接」判断或作废在途请求。
function syncProfilesFromStorage() {
  const latest = loadProfiles();
  if (latest === null) { showStorageWarning(); return; }
  rememberPersistedProfiles(latest);
  // 其他标签页的写入是基线；本页仅内存档案（从未写成功）不能被这次同步顺手抹掉
  state.profiles = mergeUnsavedProfiles({ stored: latest, memory: state.profiles, persistedIds: state.persistedProfileIds });
  const storedActive = loadActiveId();
  state.activeId = storedActive && state.profiles.some((p) => p.id === storedActive) ? storedActive : null;
  // 本页会话的档案被其他标签页删除：会话已无档案可依，立即断开（连带作废在途请求与导出）；
  // 快照若属于它一并清掉（只清匹配的档案，单槽快照可能属于别人）。
  if (state.connected && state.sessionProfileId && !state.profiles.some((p) => p.id === state.sessionProfileId)) {
    clearSnapshotForProfile(state.sessionProfileId);
    // 对话框开着时先关掉：模态 dialog 的 inert 会让断开提示与焦点不可见
    const dialog = el("profile-dialog");
    if (dialog.open) dialog.close();
    clearSession();
    setConnectStatus("当前档案已在其他标签页删除，已断开。", true);
    el("site-input").focus();
  }
  renderProfiles();
}

function reloadDashboardAfterRollback() {
  if (!state.connected || state.switching) return;
  // 切换失败回滚后解锁分组控件，但只在回滚目标档案没有在途写入时：切换期间结算的 PUT
  // 会因 switching===true 提前返回、不再复位 busy，若这里也不复位，busy 会永久残留到刷新。
  // PUT 仍在途则保持锁，等它的 continuation 在回滚后（switching=false、会话档案已恢复）
  // 走正常路径复位并应用结果。计数按档案分开：其他档案的残留写入（切换前发起、跨切换
  // 未结算）不参与判定，否则回滚目标的 busy 会被它永久锁死。
  if (groupWritesOf(state.sessionProfileId) === 0) setGroupsBusy(false);
  loadQuota();
  loadLogs(state.page || 1);
  loadTrend(state.trend.days || 7);
}

function clearLegacySessionKeys() {
  try {
    sessionStorage.removeItem(SS_SITE);
    sessionStorage.removeItem(SS_SK);
  } catch { /* 存储不可用时无事可做 */ }
}

function clearSkipAutoConnect() {
  try { sessionStorage.removeItem(SKIP_AUTO_CONNECT_KEY); } catch { /* 标记清不掉不影响本次会话 */ }
}

// 断开时 activeId 没写成功：留一次性标记，下次启动跳过自动连接，避免旧 activeId 让会话静默复活。
function markSkipAutoConnect() {
  try { sessionStorage.setItem(SKIP_AUTO_CONNECT_KEY, "1"); } catch { /* 标记写失败不影响提示 */ }
}

function consumeSkipAutoConnect() {
  try {
    const skip = sessionStorage.getItem(SKIP_AUTO_CONNECT_KEY) === "1";
    if (skip) sessionStorage.removeItem(SKIP_AUTO_CONNECT_KEY);
    return skip;
  } catch {
    return false;
  }
}

function showStorageWarning() {
  setConnectStatus(STORAGE_UNAVAILABLE, true);
  setProfileError(STORAGE_UNAVAILABLE);
}

const SWITCHING_CONTROLS = ["profile-select", "profile-manage", "profile-switch", "connect-btn", "disconnect-btn", "profiles-clear", "group-manage"];

// 切换期间禁用会改会话或发看板请求的控件；结束时恢复（导出按钮按当前数据来源重算）。
function setSwitchingUi(on) {
  for (const id of SWITCHING_CONTROLS) el(id).disabled = on;
  if (on) {
    el("export-btn").disabled = true;
    setConnectStatus("切换中…");
    setProfileError("切换中…");
  } else {
    syncExportButton();
    setConnectStatus("");
    setProfileError("");
  }
}

function setProfileError(text) {
  const n = el("profile-error");
  n.textContent = text || "";
  n.hidden = !text;
}

function setDialogStatus(text, isErr) {
  const n = el("profile-status");
  n.textContent = text;
  n.classList.toggle("error", Boolean(isErr));
}

const MODE_LABEL = { full: "完整", limited: "受限" };

function chipNode(text, accent) {
  const s = document.createElement("span");
  s.className = accent ? "chip accent" : "chip";
  s.textContent = text;
  return s;
}

// 顶栏下拉：选项文本「站点 · maskKey」，value = 档案 id；没有档案时整条隐藏。
// 选中项只认本页真实会话的档案（sessionProfileId）；未连接时停留在占位项，选中档案即重试连接。
function renderProfileSelect() {
  const sel = el("profile-select");
  sel.textContent = "";
  const sessionProfile = state.connected && state.sessionProfileId
    ? state.profiles.find((p) => p.id === state.sessionProfileId) || null
    : null;
  if (!sessionProfile) {
    const ph = document.createElement("option");
    ph.value = "";
    ph.textContent = state.profiles.length ? "选择档案…" : "还没有档案";
    ph.disabled = true;
    ph.selected = true;
    sel.appendChild(ph);
  }
  for (const p of state.profiles) {
    const opt = document.createElement("option");
    opt.value = p.id;
    opt.textContent = `${p.site} · ${maskKey(p.key)}`;
    sel.appendChild(opt);
  }
  if (sessionProfile) sel.value = sessionProfile.id;
  el("profile-bar").hidden = state.profiles.length === 0;
}

function profileRowNode(p) {
  const isCurrent = isConnectedProfile(p.id, state.sessionProfileId, state.connected);
  const row = document.createElement("div");
  row.className = "profile-row" + (isCurrent ? " current" : "");
  const key = document.createElement("span");
  key.className = "p-key";
  key.textContent = maskKey(p.key);
  row.appendChild(key);
  if (p.label) {
    const label = document.createElement("span");
    label.className = "p-label";
    label.textContent = p.label;
    row.appendChild(label);
  }
  if (p.tokenName) row.appendChild(chipNode(p.tokenName, false));
  if (p.mode) row.appendChild(chipNode(MODE_LABEL[p.mode] || p.mode, false));
  if (canManageGroups(p)) row.appendChild(chipNode("可切换分组", false));
  if (isCurrent) row.appendChild(chipNode("当前", true));
  const actions = document.createElement("div");
  actions.className = "p-actions";
  const sw = document.createElement("button");
  sw.type = "button";
  sw.className = "ghost";
  sw.textContent = isCurrent ? "已连接" : "切换";
  sw.disabled = isCurrent;
  sw.setAttribute("aria-label", `${isCurrent ? "已连接档案" : "切换到档案"} ${p.site} · ${maskKey(p.key)}`);
  sw.addEventListener("click", async () => {
    setDialogStatus("连接中…");
    const r = await connectProfile(p);
    if (r.busy) { setDialogStatus("正在切换，请稍候…"); return; }
    if (r.stale) { setDialogStatus(""); return; }
    if (r.ok) {
      el("profile-dialog").close();
      setDialogStatus("");
      el("profile-manage").focus();
    } else {
      setDialogStatus(r.text, true);
    }
  });
  const del = document.createElement("button");
  del.type = "button";
  del.className = "ghost";
  del.textContent = "删除";
  del.setAttribute("aria-label", `删除档案 ${p.site} · ${maskKey(p.key)}`);
  del.addEventListener("click", () => deleteProfile(p.id));
  actions.appendChild(sw);
  actions.appendChild(del);
  row.appendChild(actions);
  return row;
}

// 管理面板：按站点分组列出档案，只显示掩码。
function renderProfileList() {
  const box = el("profile-list");
  box.textContent = "";
  if (!state.profiles.length) {
    const p = document.createElement("p");
    p.className = "muted";
    p.textContent = "还没有档案。用下面的表单新建一条。";
    box.appendChild(p);
    return;
  }
  const groups = new Map();
  for (const p of state.profiles) {
    if (!groups.has(p.site)) groups.set(p.site, []);
    groups.get(p.site).push(p);
  }
  for (const [site, items] of groups) {
    const sec = document.createElement("section");
    sec.className = "profile-group";
    const h = document.createElement("h3");
    h.textContent = site;
    sec.appendChild(h);
    for (const p of items) sec.appendChild(profileRowNode(p));
    box.appendChild(sec);
  }
}

function renderProfiles() {
  renderProfileSelect();
  renderProfileList();
}

function resetDashboardState() {
  state.page = 1;
  state.total = 0;
  state.logRows = [];
  state.logShown = 0;
  state.modelName = "";
  state.day = "";
  state.logSource = "live";
  // 断开/切换后旧首屏的迟到结果不得再更新提示，也不得写入快照（区块保存各自校验代际）
  hideSnapshotNote();
  state.dataToken++;
  state.logsRequest++; // 作废在途的明细请求
  state.logsPending = 0;
  state.quotaRequest++; // 作废在途的额度请求
  // 额度是档案级数据：切换/断开时先清空，快照缺 quota 区块或请求失败都不能残留上一个档案的值
  for (const id of ["q-name", "q-used", "q-granted", "q-available", "q-expires"]) el(id).textContent = "-";
  state.trend.map.clear();
  state.trend.inflight.clear();
  state.trend.token++;
  state.trend.lastList = null;
  state.trend.running = false;
  state.trend.runningToken = 0;
  state.trend.modeDirty = false;
  state.trend.lastError = 0;
  state.trend.lastRefreshed = 0;
  el("model-input").value = "";
  el("day-input").value = "";
  el("log-list").textContent = "";
  el("coverage-note").textContent = "";
  el("logs-status").textContent = "";
  el("pager").hidden = true;
  el("trend-progress").textContent = "";
  el("trend-progress").setAttribute("aria-live", "polite");
  el("trend-total").textContent = "";
  el("trend-note").textContent = "";
  el("trend-empty").hidden = true;
  clearTrendChart();
  setSvgHidden(el("trend-chart"), true);
  el("export-status").textContent = "";
  el("export-bar-wrap").hidden = true;
  el("export-bar").style.width = "0";
  el("export-cancel").hidden = true;
  el("token-banner").hidden = true;
  resetRatiosUi();
  syncExportButton();
}

// 倍率/分组区块回到未加载状态：切档案、断开、重新连接都走这里。
function resetRatiosUi() {
  state.ratiosRequest++;
  state.ratioModels = [];
  state.groups.request++;
  state.groups.current = null;
  state.groups.list = [];
  state.groups.busy = false;
  el("ratios-card").hidden = true;
  el("ratios-head").textContent = "";
  el("ratios-note").textContent = "";
  el("ratios-source").textContent = "";
  el("ratios-tbody").textContent = "";
  el("ratios-search").value = "";
  el("ratios-search").hidden = true;
  el("ratios-table-wrap").hidden = true;
  setRatiosStatus("");
  el("ratios-load").disabled = false;
  el("group-manage").hidden = true;
  setGroupStatus("");
  el("group-list").textContent = "";
  el("group-apply").disabled = true;
  el("group-clear-token").disabled = false;
  const groupDialog = el("group-dialog");
  if (groupDialog.open) groupDialog.close();
}

function showConnectScreen() {
  el("screen-connect").hidden = false;
  el("screen-dash").hidden = true;
  el("conn-badges").hidden = true;
  const p = currentProfile();
  el("site-input").value = p ? p.site : "";
  el("sk-input").value = "";
  el("access-input").value = "";
}

function clearSession() {
  state.connected = false;
  state.switching = false;
  state.sessionProfileId = null;
  state.connectAttempt++; // 作废在途的连接尝试
  if (state.exporting) state.exportCancel = true; // 断开/清空后不再发下一页导出请求
  state.site = "";
  state.sk = "";
  state.mode = null;
  state.limitedReason = null;
  state.caps = null;
  state.tokenName = "";
  state.tokenId = null;
  state.nameStatus = null;
  setSwitchingUi(false);
  resetDashboardState();
  showConnectScreen();
  // 必须在这里渲染：会话已清空，下拉要回到占位项，不能等调用方在 clearSession 之前渲染
  renderProfiles();
}

// 用某条档案（新的或已存在的 site+key）走 /api/session。
// 并发纪律：同一时刻只允许一次连接尝试；切换期间看板请求一律不发，迟到的旧结果按 attempt 丢弃。
// 成功才写入档案并切换界面；失败仅在连接前已连着时回滚凭据，否则保持空会话。
async function connectProfile(profile, { label } = {}) {
  if (!profile || !profile.site || !profile.key) return { ok: false, text: "档案缺少站点或密钥。" };
  if (state.switching) return { ok: false, busy: true, text: "" };
  const connectedBefore = state.connected;
  const prevSite = state.site;
  const prevSk = state.sk;
  const prevActiveId = state.activeId;
  // 连接开始时的完整快照：成功落地中途失败时按它恢复内存，并尽力回滚已写入的存储
  const pre = {
    profiles: state.profiles,
    sessionProfileId: state.sessionProfileId,
    mode: state.mode,
    limitedReason: state.limitedReason,
    caps: state.caps,
    tokenName: state.tokenName,
    tokenId: state.tokenId,
    nameStatus: state.nameStatus,
  };
  const attempt = ++state.connectAttempt;
  state.switching = true;
  state.dataToken++; // 作废旧档案的看板请求
  state.trend.token++;
  if (state.exporting) state.exportCancel = true;
  state.site = profile.site;
  state.sk = profile.key;
  let sess;
  try {
    setSwitchingUi(true);
    sess = await api("/api/session", "POST", null, { timeoutMs: API_TIMEOUT_MS }); // 冷连接实测可达 26 秒
    if (!sess || typeof sess !== "object") throw { code: "bad_response" };
  } catch (e) {
    if (attempt !== state.connectAttempt) return { ok: false, stale: true, text: "" };
    const rolledBack = decideRollback(connectedBefore);
    if (rolledBack) {
      state.site = prevSite;
      state.sk = prevSk;
    } else {
      state.site = "";
      state.sk = "";
      state.connected = false;
    }
    state.switching = false;
    setSwitchingUi(false);
    const text = failText(e);
    setConnectStatus(text, true);
    // setSwitchingUi(false) 会清掉顶栏错误，失败信息要在其后写，看板态下才看得见
    setProfileError(text);
    if (rolledBack) reloadDashboardAfterRollback();
    return { ok: false, text };
  }
  if (attempt !== state.connectAttempt) return { ok: false, stale: true, text: "" };
  // 成功落地整段都保护起来：任何异常都必须把 switching 复位，不能把页面卡在「切换中」。
  let storageTouched = false; // 只有真正写过存储才需要回滚写，避免把其他标签页刚删的档案写回
  try {
    // 凭据以本次 profile 为准，不依赖 await 前的值
    state.site = profile.site;
    state.sk = profile.key;
    state.connected = true;
    // 连接成功 = 存入/更新档案（同 site+key 去重），并回写 tokenName/mode/lastUsedAt
    const latest = loadProfiles();
    const input = { site: profile.site, key: profile.key };
    if (typeof label === "string") input.label = label;
    // 访问令牌以刚读到的最新存储为准：其他标签页在连接期间清除了它，本次写回不能复活旧值
    const accessToken = storedAccessTokenFor(latest, {
      id: profile.id,
      site: profile.site,
      key: profile.key,
      accessToken: profile.accessToken,
    });
    if (accessToken !== "") input.accessToken = accessToken;
    if (latest !== null) rememberPersistedProfiles(latest);
    // 其他标签页在连接期间删掉了这条档案：只有已成功持久化过的档案才拦；
    // 仅存在于内存（存储写失败/迁移失败）的档案允许重新加入并再次尝试持久化
    if (shouldBlockReconnect({
      latestIds: latest !== null ? latest.map((p) => p.id) : null,
      profileId: profile.id,
      persistedIds: state.persistedProfileIds,
    })) {
      throw { local: true, text: "该档案已在其他标签页删除，未重新添加。" };
    }
    // 存储为准，同时保留本页仅内存档案：连接成功后整表写回，不能把它们丢掉
    state.profiles = addProfile(
      latest !== null
        ? mergeUnsavedProfiles({ stored: latest, memory: state.profiles, persistedIds: state.persistedProfileIds })
        : state.profiles,
      input,
    );
    const saved = state.profiles.find((p) => p.site === profile.site && p.key === profile.key);
    if (!saved) throw { local: true, text: "档案保存失败，请重试。" };
    saved.tokenName = typeof sess.tokenName === "string" ? sess.tokenName : "";
    saved.mode = typeof sess.mode === "string" ? sess.mode : "";
    saved.lastUsedAt = Date.now();
    state.activeId = saved.id;
    state.sessionProfileId = saved.id;
    // latest 为 null（读不到存储）时不写回，避免拿读不到的内存列表覆盖未知存储
    let write = null;
    if (latest !== null) {
      storageTouched = true;
      write = persistProfileState(state.profiles, state.activeId);
      // 只有真正写成功的档案 id 才纳入跨标签页删除保护
      if (write.profilesSaved) rememberPersistedProfiles(state.profiles);
      // active 已写成功，之前断开失败留下的跳过标记不再需要
      if (write.activeSaved) clearSkipAutoConnect();
    }
    state.switching = false;
    setSwitchingUi(false);

    resetDashboardState();
    state.mode = sess.mode;
    state.limitedReason = sess.limitedReason || null;
    state.caps = sess.capabilities;
    state.tokenName = sess.tokenName;
    state.tokenId = sess.tokenId;
    state.nameStatus = sess.nameStatus || null;
    el("screen-connect").hidden = true;
    el("screen-dash").hidden = false;
    el("conn-badges").hidden = false;
    el("site-label").textContent = sess.site;
    el("sk-input").value = "";
    el("access-input").value = "";
    renderIdentity();
    renderProfiles();
    el("dash-title").focus(); // 连接成功后焦点进入看板标题，屏幕阅读器能读到新区域
    if (!write || !write.profilesSaved) setProfileError(STORAGE_UNAVAILABLE);
    else if (!write.activeSaved) setProfileError(STORAGE_PARTIAL);
    // 首屏快照：/api/session 已成功、档案已确认，先渲染上次缓存（trend/logs/quota/ratios），
    // 再拉新数据覆盖。每个加载各自保存自己的区块，互不结算；「正在更新…」提示由三个
    // 首屏加载的结果计数收口（30 秒看门狗兜底），不阻塞任何区块保存。
    const restored = restoreSnapshot(saved);
    if (restored) beginSnapshotFirstScreen(["quota", "logs", "trend"]);
    // 首轮加载带 keepSnapshot：命中快照时先保留已渲染数据（不清空），等新响应覆盖；
    // 失败时保留旧数据并在提示里标注「更新失败」。后续手动刷新不再 keep。
    // 意外拒绝（渲染等非请求异常）也要把来源结算掉，否则提示会拖到看门狗；
    // 打日志而不是静默吞掉，否则这类缺陷只能靠「提示卡住」间接发现。
    // 明细的这类异常已由 loadLogs 内部收口（清 pending、结算提示）；这里的 .catch
    // 保留为兜底（死代码，接线测试 test/snapshot.test.js 固定了这个调用形状）。
    loadQuota({ keepSnapshot: restored }).catch((e) => {
      console.error("首屏额度加载异常", e);
      noteSnapshotResult("quota", false);
    });
    loadLogs(1, { keepSnapshot: restored }).catch((e) => {
      console.error("首屏明细加载异常", e);
      noteSnapshotResult("logs", false);
    });
    // 首屏加载沿用快照恢复出的范围（restoreSnapshot 只设 state.trend.days，按钮由 loadTrend 同步），没有快照才用 7 天。
    loadTrend(restored ? state.trend.days : 7, { keepSnapshot: restored }).catch((e) => {
      console.error("首屏趋势加载异常", e);
      noteSnapshotResult("trend", false);
    });
    return { ok: true, profile: saved };
  } catch (e) {
    if (attempt !== state.connectAttempt) return { ok: false, stale: true, text: "" };
    // 成功落地可能已经改了一半内存态：先按连接开始时的快照恢复会话相关字段
    state.mode = pre.mode;
    state.limitedReason = pre.limitedReason;
    state.caps = pre.caps;
    state.tokenName = pre.tokenName;
    state.tokenId = pre.tokenId;
    state.nameStatus = pre.nameStatus;
    state.sessionProfileId = pre.sessionProfileId;
    const rolledBack = decideRollback(connectedBefore);
    if (rolledBack) {
      state.site = prevSite;
      state.sk = prevSk;
      state.connected = true;
    } else {
      state.site = "";
      state.sk = "";
      state.connected = false;
    }
    state.switching = false;
    setSwitchingUi(false);
    // 尽力回滚这次连接写入的档案：以存储里的最新列表为基线，只撤销本档案（同 site+key）
    // 的改动；其他标签页在连接期间删掉的档案保持删除，不能整表写回把它们复活
    if (storageTouched) {
      const fresh = loadProfiles();
      if (fresh === null) {
        const rollback = persistProfileState(pre.profiles, prevActiveId);
        if (rollback.profilesSaved) rememberPersistedProfiles(pre.profiles);
      } else {
        rememberPersistedProfiles(fresh);
        const match = (x) => Boolean(x) && x.site === profile.site && x.key === profile.key;
        const hadBefore = pre.profiles.find(match) || null;
        // 最新存储里还有本次写入的那条 → 恢复成连接前的样子（原本没有就删掉）；
        // 已经不在了（其他标签页删除）→ 保持删除，不复活。
        const base = fresh.some(match)
          ? fresh.flatMap((x) => (match(x) ? (hadBefore ? [hadBefore] : []) : [x]))
          : fresh;
        const rollbackActive = base.some((x) => x.id === prevActiveId) ? prevActiveId : null;
        const rollback = persistProfileState(base, rollbackActive);
        if (rollback.profilesSaved) rememberPersistedProfiles(base);
      }
    }
    // 连接期间其他标签页可能已改写档案表：优先用存储里的最新列表，读不到才退回快照；
    // 仅内存档案允许补回，已被其他标签页删除的已持久化档案不复活
    const freshNow = loadProfiles();
    if (freshNow !== null) rememberPersistedProfiles(freshNow);
    state.profiles = freshNow !== null
      ? mergeUnsavedProfiles({ stored: freshNow, memory: pre.profiles, persistedIds: state.persistedProfileIds })
      : pre.profiles;
    // 回滚目标可能已不在最终列表里（被其他标签页删掉或从未持久化），不能把 activeId 指回去
    state.activeId = prevActiveId && state.profiles.some((p) => p.id === prevActiveId) ? prevActiveId : null;
    renderProfiles();
    // 回滚恢复了 mode/limitedReason：横幅、模式标签与分组入口要跟着回到连接前的状态
    renderIdentity();
    const text = e && (e.local || e.code) ? failText(e) : "页面内部错误，请刷新后重试。";
    // 恢复出来的会话档案已不在最终列表（连接期间被其他标签页删除）：会话无档案可依，
    // 必须真正断开——clearSession 会作废在途请求与导出并回到连接屏，不能把已删凭据留在看板上
    if (state.sessionProfileId && !state.profiles.some((p) => p.id === state.sessionProfileId)) {
      clearSession();
      setConnectStatus(text, true);
      setProfileError(text);
      return { ok: false, text };
    }
    setConnectStatus(text, true);
    setProfileError(text); // setSwitchingUi(false) 已执行，这里写不会被清掉
    if (rolledBack) reloadDashboardAfterRollback();
    return { ok: false, text };
  }
}

async function deleteProfile(id) {
  if (state.switching) { setDialogStatus("正在切换，请稍候…"); return; }
  const p = state.profiles.find((x) => x.id === id);
  if (!p) return;
  if (!confirm(`删除档案「${p.site} · ${maskKey(p.key)}」？密钥与已保存的站点访问令牌都将从本浏览器移除。`)) return;
  // 删除前的内存快照：写失败恢复时，仅内存档案只能从这里找回（存储里没有它们）
  const preProfiles = state.profiles;
  const preActiveId = state.activeId;
  // 以 localStorage 最新列表为基线，避免把其他标签页已删的档案再写回去；读不到存储就中止。
  // 本页仅内存档案（写失败/迁移失败）补回基线，删除其他档案时不能把它们丢掉
  const fresh = loadProfiles();
  if (fresh === null) { setDialogStatus(STORAGE_UNAVAILABLE, true); return; }
  rememberPersistedProfiles(fresh);
  const nextProfiles = removeProfile(
    mergeUnsavedProfiles({ stored: fresh, memory: state.profiles, persistedIds: state.persistedProfileIds }),
    id,
  );
  // 只有删除「本页会话正在使用」的档案才清会话；其他标签页写入的 activeId 不算
  const wasSession = isConnectedProfile(id, state.sessionProfileId, state.connected);
  if (!wasSession) {
    let nextActive = preActiveId;
    // 只有原来选中的档案被删掉才重新挑；原本没有 active 时保持 null，避免刷新后自动连接
    if (nextActive && !nextProfiles.some((x) => x.id === nextActive)) nextActive = pickNextActive(nextProfiles, id);
    const write = persistProfileState(nextProfiles, nextActive);
    if (!write.profilesSaved) {
      const rec = recoverProfilesAfterPersistFailure(preProfiles, preActiveId);
      if (!rec.disconnected) {
        setDialogStatus(STORAGE_UNAVAILABLE, true);
        // 失败路径整表重建，被点按钮已消失：焦点回对话框标题，键盘用户不丢位置
        el("profile-dialog-title").focus();
      }
      return;
    }
    state.profiles = nextProfiles;
    state.activeId = nextActive;
    rememberPersistedProfiles(nextProfiles);
    // 断开后再删的场景：单槽快照可能正属于这个被删档案，匹配才清，别的档案的快照保留。
    clearSnapshotForProfile(id);
    // 档案表已空：旧 sessionStorage 键若留着，刷新后会被迁移成新档案（复活已删凭据）
    if (!nextProfiles.length) clearLegacySessionKeys();
    renderProfiles();
    const statusText = write.activeSaved ? "已删除。" : (nextProfiles.length ? STORAGE_PARTIAL : STORAGE_PARTIAL_EMPTY);
    setDialogStatus(statusText, !write.activeSaved);
    // 被删行的按钮已随列表重建消失，把焦点放回对话框标题，键盘用户不会丢位置
    el("profile-dialog-title").focus();
    return;
  }
  const nextId = pickNextActive(nextProfiles, id);
  const write = persistProfileState(nextProfiles, nextId);
  if (!write.profilesSaved) {
    const rec = recoverProfilesAfterPersistFailure(preProfiles, preActiveId);
    if (!rec.disconnected) {
      setDialogStatus(STORAGE_UNAVAILABLE, true);
      el("profile-dialog-title").focus();
    }
    return;
  }
  state.profiles = nextProfiles;
  state.activeId = nextId;
  rememberPersistedProfiles(nextProfiles);
  // 删的是本页会话档案：快照属于这个档案，删档案时一并清掉（单槽快照，不留给别的档案）。
  clearSnapshotForProfile(id);
  if (nextId === null) {
    // 最后一条档案已删：清掉旧 sessionStorage 键，防刷新后迁移复活；档案表为空时
    // 顶栏（连带 profile-error）隐藏，部分成功提示改写到连接屏
    clearLegacySessionKeys();
    el("profile-dialog").close();
    setDialogStatus("");
    clearSession();
    el("site-input").focus();
    if (!write.activeSaved) setConnectStatus(STORAGE_PARTIAL_EMPTY, true);
    return;
  }
  // 先清空会话再尝试下一条：连接失败时绝不能把已删档案的凭据回滚回来
  clearSession();
  setDialogStatus("正在切换到下一个档案…");
  let r;
  try {
    r = await connectProfile(currentProfile());
  } catch (e) {
    el("profile-dialog").close();
    setDialogStatus("");
    showConnectScreen();
    setConnectStatus(failText(e), true);
    el("site-input").focus();
    return;
  }
  el("profile-dialog").close();
  setDialogStatus("");
  if (!write.activeSaved) setProfileError(STORAGE_PARTIAL);
  if (r.busy || r.stale) return;
  if (!r.ok) {
    showConnectScreen();
    setConnectStatus(r.text, true);
    el("site-input").focus(); // 回连接屏后把焦点交给站点输入框，键盘用户可直接重试
  }
}

function openProfileDialog({ focusKey = false } = {}) {
  // 站点回填优先级：本页会话档案 → 存储里的 active 档案 → 连接屏已输入的站点
  const sessionProfile = state.connected && state.sessionProfileId
    ? state.profiles.find((p) => p.id === state.sessionProfileId) || null
    : null;
  const active = currentProfile();
  const prefill = sessionProfile || active;
  renderProfileList();
  setDialogStatus("");
  el("p-site").value = prefill ? prefill.site : el("site-input").value.trim();
  el("p-key").value = "";
  el("p-access").value = "";
  el("p-label").value = "";
  const dialog = el("profile-dialog");
  if (!dialog.open) dialog.showModal();
  if (focusKey) el("p-key").focus();
}

// ---- 本地日期与窗口 ----

const pad = (n) => String(n).padStart(2, "0");
function dayStr(d) { return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`; }
function shiftDay(dateStr, delta) {
  const d = new Date(`${dateStr}T12:00:00`);
  d.setDate(d.getDate() + delta);
  return dayStr(d);
}
function fmtLocal(unixSec) {
  if (!Number.isFinite(unixSec)) return "-";
  const d = new Date(unixSec * 1000);
  return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

// ---- 首屏快照（SWR）：会话成功后先渲染上次缓存，再拉新数据覆盖 ----
// 纪律：只在 /api/session 成功且档案确认后调用 restoreSnapshot；快照模块本身不存凭据。
// v3 起按区块保存：每个加载成功只写自己的区块与时间戳（saveSnapshotSection），没有
// 「统一结算」——一个来源失败或迟到不会拖住、也不会洗掉别的区块。

const SNAPSHOT_WATCHDOG_MS = 30_000;
// 当前提示对应的快照时间戳：shownAt=0 表示没有展示快照（提示已收掉，之后的手动失败
// 不再弹提示）。pending 记录首屏三个加载中尚未回来的来源；failures 按来源分开记失败：
// trend 自己恢复不吞掉 quota/logs 的失败。看门狗 30 秒后只把在途来源标成「更新较慢」
// （不断言失败、不清 pending），来源真正返回后按实际结果结算，不阻塞区块保存。
const snapshotNote = { shownAt: 0, pending: new Set(), slow: false, watchdog: 0, failures: snapshotNoteState() };

// 首屏开始：记下三个来源，任何结果回来前提示保持「正在更新…」。
function beginSnapshotFirstScreen(sources) {
  snapshotNote.pending = new Set(sources);
  snapshotNote.failures.reset();
  snapshotNote.slow = false;
  clearTimeout(snapshotNote.watchdog);
  snapshotNote.watchdog = setTimeout(() => {
    snapshotNote.watchdog = 0;
    // 到点仍有在途来源：只切到「更新较慢」，不记失败、不清 pending——请求还在跑，
    // 断言失败会和进度条自相矛盾；真正结果由来源返回时照常结算。
    if (!snapshotWatchdogSlow(snapshotNote.pending)) return;
    snapshotNote.slow = true;
    renderSnapshotNote();
  }, SNAPSHOT_WATCHDOG_MS);
  renderSnapshotNote();
}

// 重新计算并渲染提示：还有来源在途 → 「正在更新…」；全部回来且无失败 → 收掉；
// 全部回来且有失败 → 「更新失败，显示上次缓存（…）；额度、明细未能更新」。
function renderSnapshotNote() {
  const n = el("snapshot-note");
  if (!snapshotNote.shownAt) {
    if (n) { n.hidden = true; n.textContent = ""; }
    return;
  }
  const settled = snapshotNote.pending.size === 0;
  if (settled && !snapshotNote.failures.failed) { hideSnapshotNote(); return; }
  if (!n) return; // 旧 HTML + 新 JS 混缓存：节点缺失时安全返回
  const failed = settled && snapshotNote.failures.failed;
  n.textContent = snapshotNoteText(snapshotNote.shownAt, {
    failed,
    // 慢速态也带上已结算的失败来源：不能被「更新较慢」一笔带过（如「额度未能更新；更新较慢…」）。
    sources: snapshotNote.failures.sources,
    slow: !settled && snapshotNote.slow,
  }) || "";
  n.hidden = false;
}

// 一个来源结算（成功/失败都算）：只清/记自己的来源；手动刷新成功且没有其他失败时，
// 提示随之收掉（趋势恢复只清 trend 来源，quota/logs 的失败仍保留展示）。
function noteSnapshotResult(source, ok) {
  if (!snapshotNote.shownAt) return;
  const wasPending = snapshotNote.pending.delete(source);
  // 成功无条件恢复来源；失败只在来源仍处于首屏 pending 时记录——手动刷新的失败
  // 不得污染首屏提示（它只说明这次操作失败，快照本身没被判定过期）。
  if (ok) snapshotNote.failures.recover(source);
  else if (wasPending) snapshotNote.failures.fail(source);
  if (snapshotNote.pending.size === 0) snapshotNote.slow = false;
  renderSnapshotNote();
}

function hideSnapshotNote() {
  snapshotNote.shownAt = 0;
  snapshotNote.pending.clear();
  snapshotNote.slow = false;
  snapshotNote.failures.reset();
  clearTimeout(snapshotNote.watchdog);
  snapshotNote.watchdog = 0;
  const n = el("snapshot-note");
  if (!n) return; // 旧 HTML + 新 JS 混缓存：节点缺失时安全返回
  n.hidden = true;
  n.textContent = "";
}

// 区块保存的会话校验 + 元信息：加载开始时捕获 dataToken 与档案 id，写入前两者都必须
// 仍是当前会话——切档案/断开后旧会话的迟到响应不得覆盖新会话的单槽快照。
function saveSnapshotFor(section, value, { dataToken, profileId, today } = {}) {
  if (!snapshotSessionWritable({
    connected: state.connected,
    switching: state.switching,
    token: dataToken,
    currentToken: state.dataToken,
    profileId,
    currentProfileId: state.sessionProfileId,
  })) return false;
  return saveSnapshotSection(section, value, {
    profileId: state.sessionProfileId,
    site: state.site,
    // today 可由趋势加载冻结后传入：跨午夜时区块仍锚在发起那天的窗口，不串到新一天。
    today: today || dayStr(new Date()),
    mode: state.mode,
    limitedReason: state.limitedReason,
    modeVerified: true,
    tokenName: state.tokenName,
  });
}

// 会话成功后、首屏加载前渲染快照。返回是否真的展示过快照（决定要不要跟踪「正在更新」提示）。
function restoreSnapshot(saved) {
  const today = dayStr(new Date());
  // mode 必须与会话一致：full 快照不得在 limited 会话恢复（反之亦然）。
  const snap = loadSnapshot({ profileId: saved.id, site: saved.site, today, mode: state.mode });
  if (!snap) return false;
  // 只恢复当前 offset 口径的条目：改时区/DST 后旧键在图上不可见，还会把提示时间拉旧。
  const usableTrend = {};
  for (const [key, entry] of Object.entries(snap.trend && typeof snap.trend === "object" ? snap.trend : {})) {
    if (!entry || typeof entry !== "object" || entry.error) continue;
    if (typeof entry.day !== "string" || key !== trendEntryKey(entry.day, dayOffsetMin(entry.day))) continue;
    usableTrend[key] = entry;
  }
  // 快照条目统一标 source:"snapshot"：不是本会话的新鲜数据，「今天为实时数据」不得据此成立。
  const restoredTrend = trendApplySnapshot(state.trend.map, usableTrend);
  state.trend.days = snap.trendDays >= 1 && snap.trendDays <= 31 ? snap.trendDays : 7;
  // 范围按钮不在这里同步：首屏 loadTrend 以同一范围启动，起始处统一同步按钮与
  // active/aria-pressed，这里再写一遍只会多一处漂移点。
  if (snap.logs && Array.isArray(snap.logs.rows) && snap.logs.rows.length) {
    state.page = snap.logs.page || 1;
    state.pageSize = snap.logs.pageSize || state.pageSize;
    state.total = snap.logs.total || snap.logs.rows.length;
    state.logRows = snap.logs.rows;
    state.logShown = 0;
    state.logSource = typeof snap.logs.source === "string" ? snap.logs.source : "live";
    el("log-list").textContent = "";
    appendLogRows();
    el("logs-status").textContent = "";
    syncExportButton();
  }
  if (snap.quota) renderQuota(snap.quota);
  if (snap.ratios) renderRatios(snap.ratios);
  if (restoredTrend > 0) renderTrend(trendDays(state.trend.days, today), { today });
  // 提示时间取各区块（含 trend 条目 syncedAt）里最旧的时间：混着旧区块时不能拿最新
  // 保存时间冒充。freshness 用过滤后的 trend——不可恢复的旧 offset 条目不能参与计时。
  const hasUsable = Boolean(snap.quota || snap.logs || snap.ratios) || restoredTrend > 0;
  snapshotNote.shownAt = hasUsable ? (snapshotFreshness({ ...snap, trend: usableTrend }) || snap.savedAt || 0) : 0;
  snapshotNote.failures.reset();
  return hasUsable;
}

// ---- 连接状态 ----

function setConnectStatus(text, isErr) {
  const n = el("connect-status");
  n.textContent = text;
  n.classList.toggle("error", Boolean(isErr));
}

// 数据响应里的 mode 会随上游状态变化（会话中途管理令牌失效 → limited，重新配置后也可
// 回升 full）。只有服务端标了 modeVerified:true 的响应才允许改写会话模式；缓存/stale 等
// 未验证响应一律忽略，避免把已经出现的 token_unavailable 横幅冲掉。caps 不变。
// startGen：调用方在发起请求时捕获的 state.modeGen。响应消费时代际已变，说明模式在
// 请求途中已被别的响应改过，这一条是旧代际的结果，整条丢弃（升级和降级都一样）。
function syncMode(resp, { startGen } = {}) {
  if (startGen !== undefined && startGen !== state.modeGen) return;
  const next = applyModeResponse(
    { mode: state.mode, limitedReason: state.limitedReason },
    resp,
  );
  if (next.mode === state.mode && next.limitedReason === state.limitedReason) return;
  const modeChanged = trendModeChanged(state.mode, next.mode);
  // 模式代际：趋势加载开始时捕获，消费响应/落盘前比对——途中模式变了，旧代际的
  // 批量/逐日响应整条作废（不 syncMode、不写 map、不计数），按预算重载一次。
  if (next.mode !== state.mode) state.modeGen += 1;
  state.mode = next.mode;
  state.limitedReason = next.limitedReason;
  // full↔limited 切换后旧趋势条目不再可信：它们的 complete/partial 与覆盖范围按另一套
  // 口径标注，混在同一张图里会自相矛盾，还会被 [趋势区块保存] 以新模式名义写进快照。
  // 清缓存、清图与统计，并按新模式重取一次——否则 limited 会话里还挂着 full 柱子。
  // 正在进行的趋势加载不在这里重取（避免递归）：它自身以最终模式生效，结束后按
  // modeDirty 统一补一次重载。调用方必须在写入新条目前先调本函数。
  if (modeChanged) {
    state.trend.map.clear();
    clearTrendChart();
    el("trend-total").textContent = "";
    el("trend-note").textContent = "";
    if (state.trend.running) {
      state.trend.modeDirty = true; // 本轮到点后由 loadTrend/loadTrendPerDay 重载
    } else if (state.connected && !state.switching) {
      // 新模式整体重取；成功时趋势区块按新模式照常保存。
      loadTrend(state.trend.days || 7);
    }
  }
  renderIdentity();
}

function renderIdentity() {
  const full = state.mode === "full";
  const modeLabel = el("mode-label");
  modeLabel.textContent = full ? "完整历史" : "仅最近 1000 条";
  modeLabel.classList.toggle("accent", full);
  // 管理令牌失效是部署侧问题：给出显眼横幅，而不是只混在 caps 行的小字里。
  el("token-banner").hidden = !isTokenUnavailable(state.mode, state.limitedReason);
  // 只有档案里保存了访问令牌才开放分组切换（它决定服务端能否校验账号归属）。
  el("group-manage").hidden = !canManageGroups(sessionProfile());
  const caps = state.caps || {};
  const notes = [];
  if (full) {
    notes.push(`管理令牌类型：${caps.tokenKind === "pat" ? "新版 PAT" : "传统访问令牌"}`);
    notes.push(`上游每页 ${caps.pageSizeMax ?? "?"} 条`);
    if (caps.totalCap) notes.push(`计数上限 ${caps.totalCap}（超过显示 ≥）`);
    notes.push(caps.exportRoute ? "站点自带流式导出可用" : "站点无流式导出，走分页导出");
    if (state.nameStatus === "duplicate") {
      notes.push("该账号存在同名密钥，无法区分数据归属，已停止展示。请在站点把密钥改成唯一名字。");
    } else if (state.nameStatus === "missing") {
      notes.push("密钥名在当前账号里找不到（可能改过名），历史可能不完整。");
    } else if (state.nameStatus === "unknown") {
      notes.push("名字校验不可用或未扫完（站点不支持或匹配过多），历史完整标记可能缺失");
    }
  } else {
    const reason = state.limitedReason;
    if (reason === "token_unavailable") notes.push("该站点配置的管理令牌已失效，请联系部署者轮换。");
    else notes.push("该站点未配置管理令牌（或你的账号不在配置内）。");
    notes.push("明细与趋势仅覆盖最近 1000 条日志。");
  }
  if (full && caps.filters && caps.filters.type === false && caps.filters.group === false) {
    notes.push("站点明细接口不支持按类型/分组筛选（仅影响明细，不影响汇总数字），本页只提供按模型筛选。");
  }
  el("caps-line").textContent = notes.join("　·　");
}

// ---- 额度 ----

// 渲染一次成功的 /api/quota 响应（实时加载与首屏快照共用）。
function renderQuota(q) {
  const set = (id, v) => { el(id).textContent = v; };
  set("q-name", q.name);
  set("q-used", formatUsdPrecise(q.used));
  set("q-granted", q.unlimited ? "不限额度" : formatUsdPrecise(q.granted));
  set("q-available", q.unlimited ? "-" : formatUsdPrecise(q.available));
  set("q-expires", !q.expiresAt || q.expiresAt <= 0 ? "永久" : new Date(q.expiresAt * 1000).toLocaleString());
}

async function loadQuota({ keepSnapshot = false } = {}) {
  if (state.switching) return false;
  const dataToken = state.dataToken;
  const profileId = state.sessionProfileId; // 与 dataToken 成对捕获：保存前校验仍是同一会话
  const seq = ++state.quotaRequest; // 连点刷新时只采纳最后一次响应
  // keepSnapshot：首轮加载保留快照已渲染的额度，等新响应到达再覆盖（失败也保留旧值）。
  if (!keepSnapshot) {
    for (const id of ["q-name", "q-used", "q-granted", "q-available", "q-expires"]) el(id).textContent = "-";
  }
  let q;
  try {
    q = await api("/api/quota");
  } catch (e) {
    if (seq !== state.quotaRequest || dataToken !== state.dataToken) return false;
    noteSnapshotResult("quota", false); // 首屏提示按来源收口；没有展示快照时是空操作
    if (!keepSnapshot) el("q-name").textContent = failText(e);
    return false;
  }
  if (seq !== state.quotaRequest || dataToken !== state.dataToken) return false; // 迟到响应不覆盖新值
  renderQuota(q);
  // 成功即写自己的区块：只更新 quota 与时间戳，logs/trend/ratios 原样保留。
  saveSnapshotFor("quota", q, { dataToken, profileId });
  noteSnapshotResult("quota", true);
  return true;
}

// ---- 倍率（按需加载） ----

function setRatiosStatus(text, isErr) {
  const n = el("ratios-status");
  n.textContent = text || "";
  n.classList.toggle("error", Boolean(isErr));
}

async function loadRatios() {
  if (state.switching || state.groups.busy) return;
  const p = sessionProfile();
  if (!p) return;
  const plan = profilePlan(p);
  if (!plan) return;
  const dataToken = state.dataToken;
  const profileId = state.sessionProfileId;
  const seq = ++state.ratiosRequest;
  const btn = el("ratios-load");
  btn.disabled = true;
  setRatiosStatus("加载中…");
  let b;
  try {
    // 访问令牌只在 limited 下发给服务端（full 由管理令牌取数，不必多暴露一份账号凭据）。
    b = await api("/api/ratios", "GET", plan, { accessToken: ratiosAccessToken(state.mode, plan.accessToken) });
  } catch (e) {
    if (seq !== state.ratiosRequest || dataToken !== state.dataToken) return;
    if (!profilePlan(p)) return;
    btn.disabled = false;
    el("ratios-card").hidden = true;
    setRatiosStatus(`倍率加载失败：${failText(e)}`, true);
    return;
  }
  if (seq !== state.ratiosRequest || dataToken !== state.dataToken) return;
  // 迟到响应：档案已换人（或全局凭据已被切换改走）就不渲染
  if (!profilePlan(p)) return;
  btn.disabled = false;
  renderRatios(b);
  // 成功即写倍率区块（只更新 ratios 与时间戳），失败保留旧区块
  saveSnapshotFor("ratios", b, { dataToken, profileId });
}

function renderRatios(b) {
  const view = buildRatiosView(b);
  if (!view) {
    el("ratios-card").hidden = true;
    setRatiosStatus("倍率数据无法识别，请稍后重试。", true);
    return;
  }
  setRatiosStatus("");
  state.ratioModels = view.models;
  el("ratios-card").hidden = false;
  el("ratios-head").textContent = view.head;
  el("ratios-note").textContent = view.note;
  el("ratios-source").textContent = view.showTable && b.fetchedAt ? `更新于 ${fmtLocal(b.fetchedAt)}` : "";
  el("ratios-search").hidden = !view.searchable;
  el("ratios-search").value = "";
  el("ratios-table-wrap").hidden = !view.showTable;
  renderRatioRows(view.models);
}

function renderRatioRows(models) {
  const tbody = el("ratios-tbody");
  tbody.textContent = "";
  const list = Array.isArray(models) ? models : [];
  if (list.length === 0) {
    // 搜索无结果时给一行提示；表格整体隐藏时不画任何东西。
    if (!el("ratios-table-wrap").hidden) {
      const tr = document.createElement("tr");
      const td = document.createElement("td");
      td.colSpan = 3;
      td.className = "muted";
      td.textContent = "没有匹配的模型。";
      tr.appendChild(td);
      tbody.appendChild(tr);
    }
    return;
  }
  for (const m of list) {
    const tr = document.createElement("tr");
    const name = document.createElement("td");
    name.textContent = m.name;
    if (m.perUse) name.appendChild(chipNode("按次", false));
    const input = document.createElement("td");
    input.textContent = formatRatio(m.input);
    const output = document.createElement("td");
    output.textContent = formatRatio(m.output);
    tr.appendChild(name);
    tr.appendChild(input);
    tr.appendChild(output);
    tbody.appendChild(tr);
  }
}

// ---- 切换分组（仅当前档案这把 key） ----

function setGroupStatus(text, isErr) {
  const n = el("group-status");
  n.textContent = text || "";
  n.classList.toggle("error", Boolean(isErr));
}

function openGroupDialog() {
  // 切换在途时全局凭据已指向新档案而会话档案仍是旧档案：这个窗口里不允许打开分组弹窗
  if (state.switching) return;
  const p = sessionProfile();
  if (!p || !canManageGroups(p)) return;
  el("group-key").textContent = `${p.site} · ${maskKey(p.key)}`;
  el("group-list").textContent = "";
  el("group-apply").disabled = true;
  el("group-clear-token").disabled = false;
  setGroupStatus("");
  const dialog = el("group-dialog");
  if (!dialog.open) dialog.showModal();
  el("group-dialog-title").focus();
  loadGroups();
}

async function loadGroups({ silent = false, focusCurrent = false } = {}) {
  if (state.switching) return;
  const p = sessionProfile();
  if (!p || !canManageGroups(p)) return;
  const plan = profilePlan(p);
  if (!plan) return;
  const seq = ++state.groups.request;
  if (!silent) setGroupStatus("加载分组…");
  let b;
  try {
    b = await api("/api/groups", "GET", plan, { accessToken: plan.accessToken });
  } catch (e) {
    if (seq !== state.groups.request) return;
    // 档案已换人（或又进入切换）：错误属于旧档案，不写进当前会话的状态行
    if (!profilePlan(p)) return;
    if (!silent) setGroupStatus(failText(e), true);
    return;
  }
  if (seq !== state.groups.request) return;
  // await 期间档案被切换/会话换人：响应已失效，丢弃且不碰 state.groups.*（busy 不由这里管理）
  if (!profilePlan(p)) return;
  const view = buildGroupsView(b);
  if (!view.ok) {
    if (!silent) setGroupStatus(view.text, true);
    return;
  }
  state.groups.current = view.currentGroup;
  state.groups.list = view.groups;
  renderGroupList();
  if (focusCurrent) focusCurrentGroup();
  if (!silent) setGroupStatus("");
}

function renderGroupList() {
  const box = el("group-list");
  box.textContent = "";
  const groups = state.groups.list || [];
  if (!groups.length) {
    const p = document.createElement("p");
    p.className = "muted";
    p.textContent = "站点没有返回可切换的分组。";
    box.appendChild(p);
    el("group-apply").disabled = true;
    return;
  }
  for (const g of groups) {
    const row = document.createElement("label");
    row.className = "group-row" + (g.current ? " current" : "");
    const radio = document.createElement("input");
    radio.type = "radio";
    radio.name = "group-choice";
    radio.value = g.name;
    radio.checked = g.current === true;
    radio.disabled = state.groups.busy;
    radio.addEventListener("change", syncGroupApply);
    const name = document.createElement("span");
    name.className = "group-name";
    name.textContent = g.name;
    const meta = document.createElement("span");
    meta.className = "group-meta";
    const bits = [];
    if (typeof g.ratio === "number" && Number.isFinite(g.ratio)) bits.push(`倍率 ×${formatRatio(g.ratio)}`);
    if (g.desc) bits.push(g.desc);
    meta.textContent = bits.join(" · ");
    row.appendChild(radio);
    row.appendChild(name);
    if (meta.textContent) row.appendChild(meta);
    if (g.current) row.appendChild(chipNode("当前", true));
    box.appendChild(row);
  }
  syncGroupApply();
}

function selectedGroup() {
  const chosen = document.querySelector('input[name="group-choice"]:checked');
  return chosen ? chosen.value : "";
}

function syncGroupApply() {
  el("group-apply").disabled = state.groups.busy || !groupApplyEnabled(selectedGroup(), state.groups.current);
}

// 写请求期间锁住会造成并发写入或误导的控件；关闭按钮保持可用，不把用户困在对话框里。
function setGroupsBusy(busy) {
  state.groups.busy = busy;
  for (const radio of document.querySelectorAll('input[name="group-choice"]')) radio.disabled = busy;
  el("group-clear-token").disabled = busy;
  el("ratios-load").disabled = busy;
  syncGroupApply();
}

// 切换成功后焦点落到当前分组单选/对话框标题：列表整表重建，原按钮已消失，键盘用户不能丢位置。
// 用户在请求期间关掉对话框时不再抢焦点。
function focusCurrentGroup() {
  if (!el("group-dialog").open) return;
  const chosen = document.querySelector('input[name="group-choice"]:checked');
  if (chosen) chosen.focus();
  else el("group-dialog-title").focus();
}

// 在途分组 PUT 按档案计数：busy 属于当前会话档案，回滚解锁只看回滚目标自己的写入；
// 其他档案跨切换的残留写入不参与判定（否则会把它人的在途写入当成自己的锁）。
// 计数跨切换保留，靠 applyGroup 的 finally 递减归零，归零即删键、不留负值。
function groupWritesOf(profileId) {
  return state.groups.writesByProfile.get(profileId) || 0;
}

function groupWriteBegin(profileId) {
  state.groups.writesByProfile.set(profileId, groupWritesOf(profileId) + 1);
}

function groupWriteEnd(profileId) {
  const left = groupWritesOf(profileId) - 1;
  if (left > 0) state.groups.writesByProfile.set(profileId, left);
  else state.groups.writesByProfile.delete(profileId);
}

async function applyGroup() {
  if (state.switching || state.groups.busy) return;
  const group = selectedGroup();
  if (!groupApplyEnabled(group, state.groups.current)) return;
  const p = sessionProfile();
  if (!p) return;
  // busy 属于当前会话档案，但切换流程会复位它；本档案自己跨切换的在途写入仍在计数里，
  // 此时再发一次 PUT 会与服务端的迟到写入交叉。
  if (groupWritesOf(p.id) > 0) {
    setGroupStatus("上一次分组写入仍在处理中，请稍候。", true);
    return;
  }
  const plan = profilePlan(p);
  if (!plan) return;
  setGroupsBusy(true);
  // 在途分组 PUT 按档案计数：切换失败回滚（reloadDashboardAfterRollback）据此判断能否
  // 解锁 busy——本档案的写入已结算才解锁；仍在途则保持锁，由本函数的 continuation 复位。
  groupWriteBegin(p.id);
  setGroupStatus("切换中…");
  try {
    let b;
    try {
      b = await api("/api/group", "PUT", plan, {
        accessToken: plan.accessToken,
        body: { group },
        timeoutMs: API_TIMEOUT_MS, // 分组写入实测第 21 秒才成功：不能按短超时判失败
      });
    } catch (e) {
      // 读回核对期间保持 busy：PUT 已中止但上游可能仍在写入，放开单选会让用户再点一次、
      // 与服务端的迟到写入交叉。busy 只在本函数末尾（成功/失败/同一档案）统一复位。
      // 档案已换人时不碰 busy：切换流程（resetRatiosUi/连接）已经复位过，旧 continuation
      // 再复位只会清掉新档案在途写入的锁。
      if (!profilePlan(p)) return;
      // 超时不等于失败：上游可能已经写入成功（实测 21 秒才返回），而 45 秒 abort 并不能
      // 停止服务端写入——立即读回可能仍是旧分组。读回一次不确认就等 2 秒再读一次，
      // 两次都确认不了才显示「无法确认」。
      if (e && e.code === "timeout") {
        setGroupStatus("写入超时，正在核对当前分组…");
        let confirmed = await groupWriteConfirmed(plan, group);
        if (!profilePlan(p)) return;
        if (!confirmed) {
          await sleep(2000);
          if (!profilePlan(p)) return;
          setGroupStatus("写入超时，正在再次核对当前分组…");
          confirmed = await groupWriteConfirmed(plan, group);
          if (!profilePlan(p)) return;
        }
        if (confirmed) {
          applyGroupSuccess(group); // 内部先复位 busy
          return;
        }
        setGroupsBusy(false);
        // 与 PUT 超时文案区分：分组可能已在服务端生效，也可能没有，不能说成「写入失败」。
        setGroupStatus("写入超时，且暂时无法确认当前分组，请稍后刷新分组列表确认。", true);
        return;
      }
      setGroupsBusy(false);
      setGroupStatus(failText(e), true);
      return;
    }
    // 迟到响应：档案已换人（或全局凭据已被切换改走）就不改写 state.groups.*，
    // 也不得复位 busy——切换流程已复位过，这里再复位只会误伤新档案在途的写入锁。
    if (!profilePlan(p)) return;
    setGroupsBusy(false);
    if (!b || b.ok !== true) {
      // 服务端 429 的 JSON 体带 retryAfterMs：优先用它给出具体秒数（找不到再用固定文案）。
      setGroupStatus(groupErrorText(b && b.reason, b && b.retryAfterMs), true);
      return;
    }
    applyGroupSuccess(typeof b.group === "string" && b.group !== "" ? b.group : group);
  } finally {
    groupWriteEnd(p.id);
  }
}

// PUT 超时后的核对：读回 GET /api/groups，当前分组等于目标即视为写入已生效。
async function groupWriteConfirmed(plan, group) {
  try {
    const b = await api("/api/groups", "GET", plan, { accessToken: plan.accessToken, timeoutMs: API_TIMEOUT_MS });
    const view = buildGroupsView(b);
    return view.ok && view.currentGroup === group;
  } catch {
    return false;
  }
}

// 分组写成功（或超时后读回确认）的统一落地：先复位 busy（读回核对期间一直锁着），
// 再更新列表/状态提示，作废旧分组与倍率响应，最后静默重拉一次分组确认服务端最终状态。
function applyGroupSuccess(group) {
  setGroupsBusy(false);
  state.groups.current = group;
  state.groups.list = state.groups.list.map((g) => ({ ...g, current: g.name === state.groups.current }));
  renderGroupList();
  setGroupStatus(`已切换到 ${state.groups.current}。`);
  focusCurrentGroup();
  state.ratiosRequest++;
  loadGroups({ silent: true, focusCurrent: true });
  // 倍率卡已经展开时同步刷新（分组变了，倍率跟着变）；没展开就保持懒加载。
  if (!el("ratios-card").hidden) loadRatios();
}

// 独立入口：只清掉本档案保存的站点访问令牌，不删密钥。清掉后分组切换入口消失，
// limited 模式下的倍率也回到「需登录」状态，因此把已展示的倍率与分组状态一起作废。
function clearSavedAccessToken() {
  const p = sessionProfile();
  if (!p || !canManageGroups(p) || state.groups.busy) return;
  const name = `「${p.site} · ${maskKey(p.key)}」`;
  if (!confirm(`清除档案${name}已保存的站点访问令牌？密钥本身不受影响；清除后无法切换分组，受限模式下的倍率也可能无法获取。`)) return;
  const fresh = loadProfiles();
  if (fresh === null) { setGroupStatus(STORAGE_UNAVAILABLE, true); return; }
  rememberPersistedProfiles(fresh);
  // 以存储为基线，补回本页仅内存档案；只改这一条的 accessToken
  const nextProfiles = clearProfileAccessToken(
    mergeUnsavedProfiles({ stored: fresh, memory: state.profiles, persistedIds: state.persistedProfileIds }),
    p.id,
  );
  const write = persistProfileState(nextProfiles, state.activeId);
  if (!write.profilesSaved) { setGroupStatus(STORAGE_UNAVAILABLE, true); return; }
  state.profiles = nextProfiles;
  rememberPersistedProfiles(nextProfiles);
  el("group-dialog").close();
  resetRatiosUi();
  renderProfiles();
  renderIdentity();
  setRatiosStatus("已清除站点访问令牌，如需切换分组请重新填写。");
}

// ---- 按天趋势 ----

// today 由调用方冻结后传入：跨午夜时列表、请求 end、缓存键与快照 today 都锚在同一天。
function trendDays(days, today = dayStr(new Date())) {
  const out = [];
  for (let i = days - 1; i >= 0; i--) out.push(shiftDay(today, -i));
  return out;
}

// 趋势响应的模式口径：limited 会话里缺 mode 的响应不可验证（写入会把未标注形状的
// 数据当成本模式）；带 mode 的必须与当前会话一致（syncMode 已先应用已验证的降级）。
function trendModeStale(body) {
  if (!body || typeof body !== "object") return false;
  if (!body.mode) return state.mode === "limited";
  return Boolean(state.mode) && body.mode !== state.mode;
}

// 本轮请求的窗口是否已变：跨午夜（today 变了）或某天的本地偏移变了（改时区/DST）。
function trendWindowChanged(today, list, offsets) {
  if (dayStr(new Date()) !== today) return true;
  return list.some((day, i) => dayOffsetMin(day) !== offsets[i]);
}

// 只有当前这次加载仍被标记为 running 时才收尾，避免迟到的旧加载把新加载的进度清掉。
function stopTrendIfCurrent(token) {
  if (state.trend.runningToken !== token) return;
  state.trend.running = false;
  state.trend.runningToken = 0;
  el("trend-progress").textContent = "";
  el("trend-progress").setAttribute("aria-live", "polite");
}

// 批量响应 → 趋势缓存：只收本次范围内的天；单天错误留占位，成功后整体覆盖。
// 顶层 mode/limitedReason/modeVerified 走 syncMode 一次（modeVerified 由服务端门控）。
// modeGen：本批请求发起时的模式代际，旧代际的响应不得改写模式或写入条目。
function applyTrendBatch(b, list, keyOf, modeGen) {
  // 先同步 mode：full↔limited 切换会清空旧条目（见 syncMode），必须发生在写入本批之前，
  // 否则刚写入的条目会被一并清掉。
  syncMode(b, { startGen: modeGen });
  trendApplyBatch(state.trend.map, list, keyOf, b && b.series, failText);
  // 本批 series 覆盖范围内全部天且都按最终模式落盘：本次加载已自愈，无需再重载。
  state.trend.modeDirty = false;
}

// 一次用户操作（首屏、切范围、手动刷新）共享一个重载预算：批量、补齐、回退以及
// modeDirty/窗口变化触发的重载都从同一个 run 里扣。预算耗尽后不再发请求、按失败
// 收口（保留旧数据），避免「迟到旧模式响应 → 重载 → 又是旧模式」的无限循环。
function newTrendRun() {
  return { reloads: 1 };
}

// 预算用尽/窗口失效时的兜底收口：不再发新请求，保留旧数据，按失败提示并禁止写区块。
function failTrendRound(list, keyOf, dataToken, profileId, today, token) {
  stopTrendIfCurrent(token);
  state.trend.lastError = Date.now();
  state.trend.lastRefreshed = 0;
  renderTrend(list, { keyOf, today, refreshed: 0 });
  saveTrendOutcome({ ok: false, save: false }, list, keyOf, dataToken, profileId, today);
  return false;
}

async function loadTrend(days, { keepSnapshot = false, run: parentRun = null } = {}) {
  const ctx = parentRun || newTrendRun();
  if (state.switching) return false;
  state.trend.days = days;
  const token = ++state.trend.token; // 范围序号：只用于本范围的身份校验（isCurrent/stopTrendIfCurrent）
  const dataToken = state.dataToken; // 保存趋势区块前校验仍是同一会话（不能拿范围序号顶替）
  const profileId = state.sessionProfileId;
  const modeGen = state.modeGen; // 起始模式代际：加载途中模式变了，旧代际的响应整条作废
  state.trend.running = true;
  state.trend.runningToken = token;
  // 批量加载只播报一次状态，结束后恢复 polite（role=status 保留）
  el("trend-progress").setAttribute("aria-live", "off");
  document.querySelectorAll(".range").forEach((b) => {
    const on = Number(b.dataset.days) === days;
    b.classList.toggle("active", on);
    b.setAttribute("aria-pressed", String(on));
  });
  // 切范围先清掉旧柱子和空状态，避免加载期间残留上一个范围的数据。
  // keepSnapshot：首轮加载保留快照已画的柱子，等新响应到达再整体重绘。
  if (!keepSnapshot) {
    clearTrendChart();
    el("trend-empty").hidden = true;
  }
  // 冻结本轮窗口：today、逐日偏移与缓存键都在发起时算一次。响应到达时不再重算——
  // 跨午夜/改时区后重算会把旧窗口的数据写进新键，或把新窗口的请求记到旧天。
  const today = dayStr(new Date());
  const list = trendDays(days, today);
  const offsets = list.map((day) => dayOffsetMin(day));
  const offsetByDay = new Map(list.map((day, i) => [day, offsets[i]]));
  const keyByDay = new Map(list.map((day) => [day, trendEntryKey(day, offsetByDay.get(day))]));
  const keyOf = (day) => keyByDay.get(day) || defaultTrendKeyOf(day);
  const isCurrent = () => token === state.trend.token;
  // 本轮实际结果计数（不用 map 反推）：refreshedDays = 本轮成功应用的天数；
  // failedDays = 本轮最终失败的天——包括保留旧数据、没写错误占位的情况。
  // 批量路径以最后一次批量结果为准（429 重试成功会整体复位）。
  let refreshedDays = 0;
  const failedDays = new Set();
  let lastBatchCode = null; // 最后一次批量失败的 code（429 重试耗尽后不再触发模式重载）
  // 失败时只把「没有成功缓存的天」标成错误：已有成功数据（含恢复的快照）保留。
  // code 一并记下：429 是全局性的，不参与逐日补齐（见 trendTopUpPlan）。
  const markMissingErrors = (error) => {
    const text = failText(error);
    const code = (error && error.code) || null;
    for (const day of list) {
      const key = keyOf(day);
      const existing = state.trend.map.get(key);
      if (!existing || existing.error) state.trend.map.set(key, { error: text, code });
    }
  };
  const batchKey = trendBatchKey(days, offsets, today);
  el("trend-progress").textContent = "加载中…";
  // 批量尝试状态机（纯逻辑）：429 首败置 batchFailed、重试成功复位；fatal/fallback
  // 一经出现保持为终态。循环后读 current() 得到最终状态。
  const run = trendBatchRun();
  try {
    await runTrendFetches({
      items: [{ day: today, key: batchKey }],
      shouldContinue: () => isCurrent() && !run.current().fatal,
      runItem: async () => {
        const result = await trendSharedFetch(state.trend.inflight, batchKey, () =>
          api(`/api/trend?days=${days}&offsets=${offsets.join(",")}&end=${today}`, "GET", null, { timeoutMs: trendTimeoutMs(days) }),
        );
        if (!isCurrent()) return; // 旧档案/旧范围的迟到响应不进缓存
        // 尝试状态机先消费结果：429 重试是否成功与这条数据是否被采用无关。放在代际
        // 检查之后的话，重试成功但结果因旧代际被丢弃时，batchFailed/lastBatchCode 停在
        // 限流失败上，收尾按 directFail 跳过 modeDirty 整批重载、退化成逐日补齐。
        const attempt = run.attempt(result);
        if (modeGen !== state.modeGen) {
          // 加载途中模式已变：这一整包是按旧模式请求的，整条作废，交给预算重载一次。
          // 旧代际结果也按尝试结果更新限流标记：失败重试按预算整批重载；旧代际 429 仍保持
          // directFail（不重载）。不更新的话标记会停在首发 429 上，重试失败（非 429）也
          // 按 retryExhausted 收口，跳过 modeDirty 整批重载、退化成逐日补齐。
          // 重试信号一并忽略（不 return 给调度器）：重载会按当前模式整批重取。
          lastBatchCode = (attempt.batchFailed && result.error && result.error.code) || null;
          state.trend.modeDirty = true;
          return;
        }
        if (attempt.fallback) return; // fatal 已置位，调度器不再派发
        if (!attempt.batchFailed) {
          const b = result.body || {};
          // 迟到的整包可能带着切换前的旧模式（modeVerified:false 不会改写 state.mode）：
          // 先按门控同步已验证的模式变化（会清空旧条目），再校验口径是否与当前会话一致；
          // 不一致就整包丢弃、不计数，本轮结束后按当前模式整体重载。
          syncMode(b, { startGen: modeGen });
          if (trendModeStale(b)) {
            state.trend.modeDirty = true;
            return;
          }
          applyTrendBatch(b, list, keyOf, modeGen); // 成功系列覆盖全部天，失败尝试的占位一并清掉
          lastBatchCode = null;
          refreshedDays = 0;
          failedDays.clear();
          const series = Array.isArray(b.series) ? b.series : [];
          const byDay = new Map(series.map((entry) => [entry && entry.day, entry]));
          // 失败集合与逐日路径统一用 keyOf(day)（偏移:天）：按纯 day 记的话，逐日补齐
          // 成功时删的是 keyOf，永远删不掉批量留下的裸 day。
          for (const day of list) {
            const entry = byDay.get(day);
            if (!entry || entry.error) failedDays.add(keyOf(day));
            else refreshedDays += 1;
          }
          return;
        }
        const code = result.error && result.error.code;
        lastBatchCode = code || null;
        markMissingErrors(result.error);
        refreshedDays = 0;
        failedDays.clear();
        for (const day of list) failedDays.add(keyOf(day)); // 整批失败：本轮所有天都没刷新
        if (attempt.fatal) return;
        // 429：交给调度器暂停并重试这一批一次；重试仍失败时保留上面的 error 占位。
        return { rateLimited: code === "rate_limited", retryAfterMs: result.error && result.error.retryAfterMs };
      },
    });
  } catch {
    // 单批异常已由 runItem/markMissingErrors 记入缓存；调度器自身意外失败也不影响已加载数据。
  }
  if (!isCurrent()) return false;
  const { batchFailed, fatal, fallback } = run.current();
  // 429 重试耗尽与致命错误（unauthorized/no_data_yet）优先：不再触发模式重载，直接失败收口。
  const retryExhausted = batchFailed && lastBatchCode === "rate_limited";
  const directFail = (fatal && !fallback) || retryExhausted;
  const windowChanged = trendWindowChanged(today, list, offsets);
  // 窗口变化（跨午夜/改时区/DST）优先于一切：旧窗口的响应不得以新窗口名义展示或保存。
  // 即使本轮批量已经失败（directFail），也不能跳过这里把旧 today 写进快照——窗口失效
  // 时一律按失败收口（不写区块），有预算时先按新窗口重载一次。
  if (windowChanged) {
    state.trend.modeDirty = false;
    if (!directFail && ctx.reloads > 0) {
      ctx.reloads -= 1;
      return loadTrend(state.trend.days || 7, { keepSnapshot, run: ctx });
    }
    return failTrendRound(list, keyOf, dataToken, profileId, today, token);
  }
  if (state.trend.modeDirty) {
    state.trend.modeDirty = false;
    if (!directFail) {
      if (ctx.reloads > 0) {
        ctx.reloads -= 1;
        return loadTrend(state.trend.days || 7, { keepSnapshot, run: ctx });
      }
      // 预算用尽：不再发请求，按失败收口（保留旧数据、不写趋势区块）。
      return failTrendRound(list, keyOf, dataToken, profileId, today, token);
    }
    // directFail（429 重试耗尽 / 致命错误）：不重载也不逐日补齐——限流是全局的，
    // 逐日重试只会放大上游；modeDirty 时 map 已被 syncMode 清空，topUp 会误判全部天缺失。
    return failTrendRound(list, keyOf, dataToken, profileId, today, token);
  }
  // 提示层面批量失败/致命错误就是失败（哪怕旧快照覆盖了全部天、没有错误占位）；
  // 区块保存另按 trendLoadOutcome：本轮至少刷新一天且无错误占位才写。
  const outcome = batchFailed || fatal
    ? { ok: false, save: false }
    : trendLoadOutcome(list, keyOf, state.trend.map, { refreshedDays, failedDays: failedDays.size });
  // 回退（旧 Worker）：本轮计数从零开始，交给逐日路径自己算（共享同一个重载预算）。
  if (fallback) {
    return loadTrendPerDay(list, today, keyOf, token, {
      keepSnapshot, dataToken, profileId, offsetByDay, run: ctx,
    });
  }
  // 补齐（预算耗尽/超时/坏响应等占位）：把批量本轮计数作为起点，逐日成功后从失败集合移除。
  // 窗口变化已在上面提前收口（不重载就 failTrendRound），走到这里 windowChanged 必为假；
  // 逐日补齐只排除致命错误。
  const topUp = fatal ? [] : trendTopUpPlan(list, keyOf, state.trend.map);
  if (topUp.length > 0) {
    return loadTrendPerDay(list, today, keyOf, token, {
      plan: topUp, keepSnapshot, dataToken, profileId, refreshedDays, failedDays, offsetByDay, run: ctx,
    });
  }
  stopTrendIfCurrent(token);
  state.trend.lastError = outcome.ok ? 0 : Date.now();
  renderTrend(list, { keyOf, today, refreshed: refreshedDays });
  saveTrendOutcome(outcome, list, keyOf, dataToken, profileId, today);
  return outcome.ok;
}

// 批量/逐日路径共用的收尾：提示按来源收口；本轮至少刷新一天且无错误占位才写趋势区块。
// 只存当前范围、当前 offset 的条目：按 list 逐天用 keyOf 查 map，而不是反过来按 body.day
// 过滤——同一天存在旧 offset 的键时（改时区/DST），后者会把两个键都留下，既挤占 31 条
// 上限，也可能把当前范围的天截掉。
// 区块里保留快照旧天（source:"snapshot"）与它们自己的 syncedAt——写回并不等于刷新。
function saveTrendOutcome(outcome, list, keyOf, dataToken, profileId, today) {
  noteSnapshotResult("trend", outcome.ok);
  if (!outcome.save) return;
  const trend = {};
  for (const day of Array.isArray(list) ? list : []) {
    const key = keyOf(day);
    const body = state.trend.map.get(key);
    if (!body || typeof body !== "object" || body.error) continue;
    trend[key] = body;
  }
  if (Object.keys(trend).length === 0) return;
  saveSnapshotFor("trend", { trendDays: state.trend.days || 7, trend }, { dataToken, profileId, today });
}

// 兼容回退（旧 Worker 没有 /api/trend）：按天请求 /api/summary，并发 3、同一数据在途去重、
// 失败天重试一次；语义与 2026-12-08 版一致。批量失败后的补齐用调用方给的 plan
// （只含缺失/非限流错误的天）。本轮刷新/失败计数由本函数接着累计（批量路径把已有
// 计数作为起点传进来）；保存与否只看 trendLoadOutcome。
async function loadTrendPerDay(list, today, keyOf, token, {
  plan = null,
  keepSnapshot = false,
  dataToken,
  profileId,
  refreshedDays = 0,
  failedDays = new Set(),
  offsetByDay = null,
  run: parentRun = null,
} = {}) {
  // 会话代际与档案必填：趋势区块保存必须绑定发起时的 dataToken/profileId，缺失时宁可
  // 显式失败，也不能默默按 0/空档案写进（或写不进）快照。
  if (!dataToken) throw new Error("loadTrendPerDay 缺少 dataToken（会话代际）");
  if (!profileId) throw new Error("loadTrendPerDay 缺少 profileId（会话档案）");
  const ctx = parentRun || newTrendRun();
  const modeGen = state.modeGen; // 起始模式代际（补齐/回退是新的消费起点）
  const isCurrent = () => token === state.trend.token;
  // 队列：回退路径今天永远重取、历史天有成功数据就跳过；补齐路径只重取失败/缺失的天
  // （批量里今天已成功时不再重复请求）。
  // 同一键的在途请求由 trendSharedFetch 去重：切范围/重试不会重复打同一个接口。
  const queue = Array.isArray(plan) ? plan : trendFetchPlan(list, today, keyOf, state.trend.map);
  // 本轮窗口冻结：批量路径给的是同一批偏移；回退路径在发起时算一次，响应到达时不再重算。
  const offsets = list.map((day) => (offsetByDay && offsetByDay.has(day) ? offsetByDay.get(day) : dayOffsetMin(day)));
  let done = 0;
  const settledKeys = new Set(); // 429 重试会让同一天结算两次，进度按天只计一次
  let fatalHit = false; // 只由本轮 unauthorized/no_data_yet 触发（批量阶段的 fatal 已提前返回）
  // 429 按天记录、重试成功后移除：重试成功的天不再算失败。用布尔量的话一次 429 会让
  // 整轮永久带上 directFail，跨午夜时跳过窗口收口、用冻结的旧 today 保存快照。
  const rateLimitedDays = new Set();
  const progress = () => {
    el("trend-progress").textContent = queue.length ? `加载中 ${done}/${queue.length}` : "";
  };
  const markDone = (key) => {
    if (settledKeys.has(key)) return;
    settledKeys.add(key);
    done += 1;
    progress();
  };
  progress();
  try {
    await runTrendFetches({
      items: queue,
      shouldContinue: () => isCurrent() && !fatalHit && modeGen === state.modeGen,
      runItem: async ({ day, key }) => {
        const offset = offsetByDay && offsetByDay.has(day) ? offsetByDay.get(day) : dayOffsetMin(day);
        try {
          const result = await trendSharedFetch(state.trend.inflight, key, () => api(`/api/summary?day=${day}&offset=${offset}`));
          if (!isCurrent()) return; // 旧档案/旧范围的迟到响应不进缓存
          // 429 已解决：与这条数据是否被采用无关。必须在代际/口径检查之前清掉，
          // 否则重试成功但结果因旧代际被丢弃时，本轮仍会带着限流失败、跳过 modeDirty 重载。
          if (result.ok) rateLimitedDays.delete(key);
          if (modeGen !== state.modeGen) {
            // 途中模式变了：这条汇总按旧模式算的，整条作废，交给预算重载一次。
            state.trend.modeDirty = true;
            markDone(key);
            return;
          }
          if (result.ok) {
            const b = result.body;
            // 先同步 mode（切换会清空旧条目），再写入本条；顺序反过来会被一并清掉。
            syncMode(b, { startGen: modeGen }); // 完整响应：modeVerified/limitedReason 都交给 applyModeResponse 门控
            // 迟到的旧模式响应（modeVerified:false 不改写 state.mode）或 limited 下缺 mode
            // 的响应口径不可验证：丢弃、不计数，本轮结束后按预算重载一次。
            if (trendModeStale(b)) {
              state.trend.modeDirty = true;
              markDone(key);
              return;
            }
            state.trend.map.set(key, b);
            refreshedDays += 1;
            failedDays.delete(key);
            markDone(key);
            return;
          }
          const code = result.error && result.error.code;
          if (code === "rate_limited") rateLimitedDays.add(key);
          // 与 trendApplyBatch 一致：已有成功数据（含快照恢复的天）不被单日错误覆盖。
          if (trendShouldSetError(state.trend.map.get(key))) {
            state.trend.map.set(key, { error: failText(result.error), code: code || null });
          }
          failedDays.add(key); // 失败天即使保留旧数据也算本轮失败
          // 密钥失效/无数据：后续天不用再试，直接收尾。
          if (code === "unauthorized" || code === "no_data_yet") fatalHit = true;
          markDone(key);
          // 429：交给调度器暂停后续派发并重试这一天；重试仍失败时保留上面的 error 占位。
          return { rateLimited: code === "rate_limited", retryAfterMs: result.error && result.error.retryAfterMs };
        } catch (e) {
          // 单天的意外异常（渲染/存储等）只记为该天失败，不中断其余天。
          if (isCurrent()) {
            if (trendShouldSetError(state.trend.map.get(key))) state.trend.map.set(key, { error: failText(e) });
            failedDays.add(key);
            markDone(key);
          }
        }
      },
    });
  } catch {
    // runItem 已把单天异常记为错误；调度器自身若意外失败，保留已加载结果，见 finally 复位 running。
  } finally {
    // 无论正常结束、提前停止还是意外异常，都必须复位 running（迟到的旧加载不碰新加载）。
    stopTrendIfCurrent(token);
  }
  if (!isCurrent()) return false;
  // 本轮途中模式变了：所有结果（含限流标记）都属于旧代际，重载由 modeDirty 在新代际
  // 统一发起。旧代际的 429 标记不能把 directFail 置真而跳过这次重载——B7 之后旧代际的
  // 429 重试本身也不再派发，标记不会自清；新代际的重载会自行处理 429 与重试。
  if (modeGen !== state.modeGen) rateLimitedDays.clear();
  const windowChanged = trendWindowChanged(today, list, offsets);
  const directFail = fatalHit || rateLimitedDays.size > 0;
  // 窗口变化优先（同 loadTrend）：即使本轮有 429/致命失败，也不能跳过收口用冻结的
  // 旧 today 保存快照。失败时 failTrendRound 只留失败提示，不写区块。
  if (windowChanged) {
    state.trend.modeDirty = false;
    if (!directFail && ctx.reloads > 0) {
      ctx.reloads -= 1;
      return loadTrend(state.trend.days || 7, { keepSnapshot, run: ctx });
    }
    return failTrendRound(list, keyOf, dataToken, profileId, today, token);
  }
  if (state.trend.modeDirty) {
    state.trend.modeDirty = false;
    if (!directFail) {
      if (ctx.reloads > 0) {
        ctx.reloads -= 1;
        return loadTrend(state.trend.days || 7, { keepSnapshot, run: ctx });
      }
      return failTrendRound(list, keyOf, dataToken, profileId, today, token);
    }
  }
  // 最终判据（纯逻辑）：无错误占位、有数据、本轮无失败天且非致命错误才算成功；
  // 本轮确实刷新了至少一天才写趋势区块（连带旧天一起保留）。
  const outcome = trendLoadOutcome(list, keyOf, state.trend.map, {
    refreshedDays, failedDays: failedDays.size, fatal: fatalHit,
  });
  state.trend.lastError = outcome.ok ? 0 : Date.now();
  renderTrend(list, { keyOf, today, refreshed: refreshedDays });
  saveTrendOutcome(outcome, list, keyOf, dataToken, profileId, today);
  return outcome.ok;
}

// SVGElement 没有 HTML 的 hidden 反射属性，直接赋值不会改 DOM 特性；统一走 attribute
const setSvgHidden = (node, hidden) => node.toggleAttribute("hidden", hidden);

function clearTrendChart() {
  const svg = el("trend-chart");
  while (svg.firstChild) svg.removeChild(svg.firstChild);
}

function renderTrend(list, { keyOf = defaultTrendKeyOf, today = dayStr(new Date()), refreshed } = {}) {
  const svg = el("trend-chart");
  clearTrendChart();
  state.trend.lastList = list;
  // 本轮实际刷新的天数（renderTrend 的失败注记三态要用）：只有加载路径会传，恢复快照不传。
  if (typeof refreshed === "number") state.trend.lastRefreshed = refreshed;
  // SVG 没有 viewBox，坐标直接用容器像素：先确保可见再量尺寸，否则量到 0
  setSvgHidden(svg, false);
  const layout = trendLayoutFor(svg.getBoundingClientRect().width, svg.getBoundingClientRect().height);
  const view = buildTrendView(list, state.trend.map, layout, keyOf, today);
  el("trend-total").textContent = `近 ${list.length} 天合计 ${formatUsdPrecise(view.sum)}（已加载 ${view.loaded}/${list.length} 天 · 完整 ${view.completeDays} 天 / 缓存 ${view.cachedDays} 天）`;
  // 本轮刷新失败但图里还是旧数据：按三态标注（全无数据/部分刷新/全部旧数据），并抑制
  // 「今天为实时数据」的误导——旧值不能被当成刚取回的新值。
  const failure = trendFailureNote({
    loaded: view.loaded,
    refreshed: state.trend.lastRefreshed,
    hasFailure: Boolean(state.trend.lastError),
    at: state.trend.lastError,
  });
  const notes = trendNotes(view, {
    mode: state.mode,
    liveToday: trendShowsLiveToday(list, state.trend.map, today, keyOf),
    // 请求已结束（running=false）时快照天不再写「正在更新」，避免一直挂着的误导文案。
    loading: state.trend.running,
    failure,
  });
  el("trend-note").textContent = notes.join("　");
  const empty = el("trend-empty");
  if (!view.loaded) { setSvgHidden(svg, true); empty.hidden = true; return; }
  if (!view.bars.length) {
    // 全是 0（或只有失败天）：不画空轴和一排零高矩形，收掉图表高度只留一行空状态
    setSvgHidden(svg, true);
    empty.hidden = false;
    el("trend-empty-range").textContent = view.range
      ? `（${view.range.from.slice(5)} ~ ${view.range.to.slice(5)}）` : "";
    return;
  }
  empty.hidden = true;
  const NS = "http://www.w3.org/2000/svg";
  const { width: W, height: H, base } = layout;
  for (const bar of view.bars) {
    const rect = document.createElementNS(NS, "rect");
    rect.setAttribute("x", String(bar.x));
    rect.setAttribute("y", String(bar.y));
    rect.setAttribute("width", String(bar.w));
    rect.setAttribute("height", String(bar.h));
    rect.setAttribute("rx", "2");
    // 不完整的日（含今天仍在累积）用半透明柱；错误天 h=0 根本不画，不会走到这里。
    rect.setAttribute("class", bar.complete ? "bar" : "bar bar-partial");
    const amount = formatUsdPrecise(bar.quota);
    // stale 天是缓存兜底：标出数据截至时间，避免被当成实时值
    const asOf = bar.source === "stale" && bar.syncedAt ? `（数据截至 ${fmtLocal(bar.syncedAt)}）` : "";
    rect.setAttribute("aria-label", `${bar.day} ${amount}${bar.complete ? "（完整）" : "（不完整）"}${asOf}`);
    const t = document.createElementNS(NS, "title");
    t.textContent = `${bar.day}  ${amount}${bar.complete ? "" : "（不完整）"}${asOf}`;
    rect.appendChild(t);
    svg.appendChild(rect);
  }
  for (const [dx, txt] of [[0, list[0].slice(5)], [list.length - 1, list[list.length - 1].slice(5)]]) {
    const label = document.createElementNS(NS, "text");
    label.setAttribute("x", String(dx === 0 ? 2 : W - 2));
    label.setAttribute("y", String(H - 6));
    label.setAttribute("text-anchor", dx === 0 ? "start" : "end");
    label.setAttribute("class", "axis");
    label.textContent = txt;
    svg.appendChild(label);
  }
  const axis = document.createElementNS(NS, "line");
  axis.setAttribute("x1", "0"); axis.setAttribute("x2", String(W));
  axis.setAttribute("y1", String(base)); axis.setAttribute("y2", String(base));
  axis.setAttribute("class", "axis-line");
  svg.appendChild(axis);
}

// ---- 明细 ----

function logCard(r) {
  const card = document.createElement("article");
  card.className = "log-card";
  const add = (cls, text) => {
    const s = document.createElement("span");
    s.className = cls;
    s.textContent = text;
    card.appendChild(s);
    return s;
  };
  add("t-time", fmtLocal(r.created_at));
  const isErr = r.type === 5 || (r.status_code && r.status_code >= 400);
  add("t-model", r.model_name || "-");
  add("t-status", isErr ? `失败 ${r.status_code ?? r.error_code ?? ""}`.trim() : (r.type === 2 ? "消耗" : `类型 ${r.type ?? "?"}`));
  const cachePct = r.prompt_tokens > 0 && r.cache_tokens !== undefined
    ? ` 缓存↓${r.cache_tokens} ${Math.round((r.cache_tokens / r.prompt_tokens) * 100)}%` : "";
  add("t-tokens", `${r.prompt_tokens ?? 0}/${r.completion_tokens ?? 0}${cachePct}`);
  add("t-cost", formatUsdPrecise(r.quota ?? 0));
  add("t-detail", [
    r.group ? `分组 ${r.group}` : "",
    r.use_time ? `耗时 ${r.use_time}s` : "",
    r.frt > 0 ? `首字 ${(r.frt / 1000).toFixed(1)}s` : "",
    r.is_stream ? "流式" : "",
  ].filter(Boolean).join(" · "));
  return card;
}

const LOG_BATCH = 200; // 一次全回（limited ≤1000 行）时分批挂 DOM，移动端不至于卡

// 导出是实时接口：展示按日缓存数据、缓存不可用或明细仍在加载时禁用并说明。
function syncExportButton() {
  const pending = state.logsPending !== 0;
  const blocked = pending || state.logSource === "cache" || state.logSource === "none" || state.logSource === "error";
  const btn = el("export-btn");
  btn.disabled = state.exporting || blocked;
  btn.title = pending ? "明细正在加载，请稍候。" : blocked ? "导出是实时接口，不支持按日缓存数据；清空日期后可导出。" : "";
}

// 把 rows[from..] 的下一批行卡片挂到 target，返回挂载后的位置。不读写 state：
// 成功路径先用它在脱离文档的容器里构建，构建全部成功后才替换列表并提交 state。
function appendLogCardBatch(target, rows, from) {
  const upto = Math.min(rows.length, from + LOG_BATCH);
  for (let i = from; i < upto; i++) target.appendChild(logCard(rows[i]));
  return upto;
}

// 「继续显示」按钮：只依赖行数与当前位置；点击后按 state 已提交的进度继续增量渲染。
function appendMoreButton(target, rows, upto) {
  if (upto >= rows.length) return;
  const more = document.createElement("button");
  more.type = "button";
  more.className = "ghost wide";
  more.textContent = `本页还有 ${rows.length - upto} 条，继续显示`;
  more.addEventListener("click", () => { more.remove(); appendLogRows(); });
  target.appendChild(more);
}

// 增量渲染（快照恢复与「继续显示」用）：按 state.logRows/logShown 追加下一批。
function appendLogRows() {
  const list = el("log-list");
  const rows = state.logRows || [];
  const upto = appendLogCardBatch(list, rows, state.logShown);
  state.logShown = upto;
  appendMoreButton(list, rows, upto);
}

// /api/logs 的 200 也要验形：缺 rows/page/pageSize/total 或行元素不是记录对象（rows:[null]）
// 的响应不能拿去覆盖已渲染的列表，否则页面会停在「加载明细…」或半截状态。行至少要能过
// 日志卡片的读取（created_at 是数字）。
// 按日回读的来源集：Worker 对 /api/logs?day= 只会返回 cache（有缓存行）/ none（无缓存）/
// error（D1 读失败仍 200）；实时接口才是 live。
const DAY_LOG_SOURCES = new Set(["cache", "none", "error"]);

function validLogRow(row) {
  return Boolean(row) && typeof row === "object" && !Array.isArray(row) && Number.isFinite(row.created_at);
}

// day：本次请求是按日查询。按日响应只接受 DAY_LOG_SOURCES——source 缺失或未知值说明响应
// 与契约错位（坏网关/版本错位），放过去的话成功路径会回落 live / 未知值，把按日视图的
// 导出按钮错误解锁。实时请求行为不变：source 可缺省（按 live 处理）。
function logsBodyInvalid(b, { day = false } = {}) {
  return !b || typeof b !== "object"
    || !Array.isArray(b.rows)
    || !b.rows.every(validLogRow)
    || !Number.isFinite(b.page)
    || !Number.isFinite(b.pageSize)
    || !Number.isFinite(b.total)
    || (b.source !== undefined && typeof b.source !== "string")
    || (day && !DAY_LOG_SOURCES.has(b.source));
}

// 明细失败（网络错误 / 坏 200）共用同一收尾：状态文案、来源失败、清覆盖说明、隐藏分页、
// 按当前筛选设置 logSource 并同步导出按钮；首屏 keepSnapshot 时保留快照已渲染的列表与分页。
// seq：失败请求的序号。只有它仍是最新一次请求时才解锁导出（旧请求的失败不影响在途的新请求）。
// daySemantics：旧代际重拉的失败结算。keepSnapshot 只保留已渲染的明细数据；覆盖说明/分页/
// logSource 仍按失败语义收口——按日筛选时不能以陈旧的 live 把导出解锁（实时视图不受影响，
// 按 day 空 → live，与轮 12 一致）。
function settleLogsFailure(text, { keepSnapshot = false, seq = null, daySemantics = false } = {}) {
  // 状态先于 DOM：day 语义分支的 logSource 必须在任何 DOM 写入之前落定——任一节点缺失/
  // 取节点抛错（旧 HTML + 新 JS 混缓存）时，按日视图的导出仍被锁定，而不是被异常打断在
  // 赋值之前。keepSnapshot 早退分支不动 logSource（保留快照的展示来源）。
  if (!keepSnapshot || daySemantics) {
    // 按日查询失败不能回落到 live 并放开导出
    state.logSource = state.day ? "error" : "live";
  }
  el("logs-status").textContent = text;
  noteSnapshotResult("logs", false); // 首屏提示按来源收口；没有展示快照时是空操作
  if (seq !== null && seq === state.logsRequest) state.logsPending = 0;
  if (keepSnapshot && !daySemantics) {
    syncExportButton();
    return false;
  }
  el("coverage-note").textContent = "";
  el("pager").hidden = true;
  syncExportButton();
  return false;
}

// reloads：旧代际重拉的剩余预算（默认 1 次）。旧代际响应触发重拉后再遇到旧代际响应
// 就停下——不设上限的话，持续的代际变化会让明细请求无限重发。
// oldGen：本次加载是旧代际重拉。它的失败结算统一用「模式已变化，明细未更新」并按 day
// 语义收口（见 settleLogsFailure 的 daySemantics）——按日筛选下重拉失败不能以陈旧的
// live 解锁导出。
async function loadLogsRun(p, { keepSnapshot = false, reloads = 1, oldGen = false } = {}, seq) {
  const dataToken = state.dataToken;
  const profileId = state.sessionProfileId; // 保存明细区块前校验仍是同一会话
  // 模式代际在发起时捕获：响应到达时若模式已被别的响应改过，这条的 mode 是旧代际，丢弃。
  const modeGen = state.modeGen;
  el("logs-status").textContent = "加载明细…";
  // keepSnapshot：首轮加载保留快照已渲染的明细列表，等新响应到达再整体覆盖。
  if (!keepSnapshot) el("log-list").textContent = "";
  const modelQ = state.modelName ? `&modelName=${encodeURIComponent(state.modelName)}` : "";
  // 按日查询用该日中午的偏移（与服务端 daily 的 tz_offset 主键同一口径）。day 在发起时
  // 冻结：响应的验形语义（按日只接受 cache/none/error）必须与这条请求的形状一致。
  const day = state.day;
  const path = day
    ? `/api/logs?day=${encodeURIComponent(day)}&offset=${dayOffsetMin(day)}&p=${p}${modelQ}`
    : `/api/logs?p=${p}${modelQ}`;
  let b;
  try {
    b = await api(path);
  } catch (e) {
    if (!isCurrentRequest(seq, state.logsRequest, dataToken, state.dataToken)) return false;
    // 首轮更新失败：保留快照已渲染的明细与分页，只更新提示文案。旧代际重拉的失败统一
    // 收口为「模式已变化，明细未更新」并保留 keepSnapshot 的数据语义、按 day 语义结算。
    return settleLogsFailure(oldGen ? "模式已变化，明细未更新" : failText(e), { keepSnapshot, seq, daySemantics: oldGen });
  }
  if (!isCurrentRequest(seq, state.logsRequest, dataToken, state.dataToken)) return false;
  if (logsBodyInvalid(b, { day: Boolean(day) })) {
    // 坏响应不是「这一页没数据」：走与网络失败相同的清理（保留快照/keepSnapshot 的旧列表）。
    return settleLogsFailure(oldGen ? "模式已变化，明细未更新" : failText({ code: "bad_response" }), { keepSnapshot, seq, daySemantics: oldGen });
  }
  if (modeGen !== state.modeGen) {
    // 这条响应是旧代际的：不渲染、不写快照。按当前代际重拉同一页（保留当前列表）。
    // 判断必须在 syncMode 之前：本响应自己触发的模式变化（startGen 仍等于当前代际）
    // 携带的数据与新口径一致，应当正常消费；只有消费前代际已被别的响应改过才丢弃。
    if (seq === state.logsRequest && profileId === state.sessionProfileId && state.connected && !state.switching) {
      if (reloads > 0) {
        // 重拉是 fire-and-forget：loadLogs 内部已收口非请求异常（清 pending、结算首屏提示），
        // 不会成为 unhandled rejection，调用点不需要再挂 .catch。
        loadLogs(p, { keepSnapshot: true, reloads: reloads - 1, oldGen: true });
      } else {
        // 预算耗尽：这条链上已没有在途请求，必须结算来源与状态，不能让首屏提示和
        // logs-status 停在「正在更新/更新较慢」「加载明细…」。同样按 day 语义收口。
        settleLogsFailure("模式已变化，明细未更新", { keepSnapshot: true, seq, daySemantics: true });
      }
    } else if (seq === state.logsRequest) {
      // 最新一次请求被丢弃且不会重拉/结算：不能永远锁着导出
      state.logsPending = 0;
      syncExportButton();
    }
    return false;
  }
  syncMode(b, { startGen: modeGen });
  // 先建后换：先在脱离文档的容器里建好本页首批行卡片（最多 LOG_BATCH 条）与「继续
  // 显示」按钮，构建成功后才替换列表；后续批次仍由「继续显示」点击后增量构建。
  // 列表替换完成后连续提交 state（来源、行数据、游标、分页字段），最后才
  // syncExportButton——取节点异常（旧 HTML + 新 JS 混缓存）不能把 state 提交打断在
  // 半路：列表已是新响应而 logRows/logShown 还停在旧响应时，「继续显示」会把旧响应
  // 的下一批追加进新列表。构建中途抛异常时，keepSnapshot 路径的旧列表、行数据、游标
  // 与分页字段都保持原样；异常由 loadLogs 外层 catch 按失败语义结算。
  const source = b.source || "live";
  const built = document.createDocumentFragment();
  let shown = 0;
  if (b.rows.length) {
    shown = appendLogCardBatch(built, b.rows, 0);
    appendMoreButton(built, b.rows, shown);
  }
  const list = el("log-list");
  list.textContent = "";
  if (!b.rows.length) {
    list.textContent = source === "none"
      ? "该日没有缓存记录。"
      : source === "error"
        ? "缓存暂时不可用，请稍后重试。"
        : "这一页没有记录。";
  } else {
    list.appendChild(built);
  }
  state.logsPending = 0;
  state.logSource = source;
  state.page = b.page; state.pageSize = b.pageSize || state.pageSize; state.total = b.total;
  state.logRows = b.rows;
  state.logShown = shown;
  syncExportButton();
  el("logs-status").textContent = "";
  // 覆盖范围标注
  const cov = b.coverage || {};
  if (state.logSource === "cache") {
    // 配额不完整（complete=false）或行数不齐（rowsComplete=false）都提示「可能不含全部记录」
    const partial = b.complete === false || b.rowsComplete === false ? ` 已缓存 ${b.total} 条，可能不含该日全部记录。` : "";
    el("coverage-note").textContent = `该日来自服务端缓存（${b.total} 条），不消耗上游额度。${partial}`;
  } else if (state.logSource === "none") {
    el("coverage-note").textContent = "该日没有缓存记录；服务端只保留实际查询过的日期的用量元数据。";
  } else if (state.logSource === "error") {
    el("coverage-note").textContent = "缓存暂时不可用（服务端存储读取失败），请稍后重试。";
  } else if (cov.scope === "recent_1000") {
    const span = cov.from && cov.to ? `（${fmtLocal(cov.from)} → ${fmtLocal(cov.to)}）` : "";
    el("coverage-note").textContent = `明细覆盖：仅最近 ${cov.rows ?? b.rows.length} 条 ${span}`;
  } else {
    const capped = state.caps && state.caps.totalCap && cov.rows >= state.caps.totalCap;
    el("coverage-note").textContent = `明细覆盖：全部历史，共 ${capped ? "≥" : ""}${cov.rows ?? b.total} 条`;
  }
  // 分页控件
  const pager = el("pager");
  if (state.logSource === "error") {
    pager.hidden = true;
  } else if (state.logSource === "cache" || state.logSource === "none") {
    const pages = Math.max(1, Math.ceil(b.total / (b.pageSize || 50)));
    pager.hidden = false;
    el("prev-btn").disabled = b.page <= 1;
    el("next-btn").disabled = b.total === 0 || b.page >= pages;
    el("page-label").textContent = b.total === 0 ? "该日没有缓存记录" : `第 ${b.page} / ${pages} 页`;
  } else if (b.mode === "limited") {
    pager.hidden = false;
    el("prev-btn").disabled = true;
    el("next-btn").disabled = true;
    el("page-label").textContent = "limited 模式仅回传最近 1000 条，不提供翻页";
  } else {
    const pages = Math.max(1, Math.ceil(b.total / (b.pageSize || 100)));
    pager.hidden = false;
    el("prev-btn").disabled = b.page <= 1;
    el("next-btn").disabled = b.page >= pages;
    el("page-label").textContent = `第 ${b.page} / ${pages} 页`;
  }
  // 只保存「首屏」明细：未按日/模型筛选的第 1 页（筛选/翻页视图不属于首屏，恢复时也没有
  // 对应的筛选控件状态）。error 占位不是数据，不写；成功即只更新 logs 区块与时间戳。
  if (state.page === 1 && !state.day && !state.modelName && state.logSource !== "error" && b.rows.length) {
    saveSnapshotFor("logs", { page: b.page, pageSize: state.pageSize, total: b.total, rows: b.rows, source: state.logSource }, { dataToken, profileId });
  }
  // source:"error" 是「缓存不可用」的 200 占位，不是成功：不能拿它把首屏的明细失败洗掉。
  noteSnapshotResult("logs", state.logSource !== "error");
  return true;
}

// 明细加载的统一入口：分配请求序号、置「在途」标记（导出按钮据此锁住），并把任何
// 非请求异常（渲染/存储等）收口在这里。这条链上再没有别的结算点：不收口的话
// logsPending 永远不清，导出按钮会一直锁在「明细正在加载」。
// 所有调用点（首屏、回滚重载、筛选、翻页、旧代际重拉）都靠这里收口，不需要 .catch。
async function loadLogs(p, opts = {}) {
  if (state.switching) return false;
  const seq = ++state.logsRequest;
  try {
    state.logsPending = seq;
    syncExportButton();
    return await loadLogsRun(p, opts, seq);
  } catch (e) {
    if (seq === state.logsRequest) {
      state.logsPending = 0;
      // 按正常失败路径收口（含按日筛选的 logSource/覆盖说明/分页语义）；各步骤独立兜底，
      // 缺节点等异常不能让后面的首屏结算被跳过（否则提示会拖到 30 秒看门狗）。
      // 旧代际重拉分支的异常同样按「模式已变化，明细未更新」+ day 语义结算。
      const text = opts.oldGen ? "模式已变化，明细未更新" : "页面内部错误，请刷新后重试。";
      try { settleLogsFailure(text, { keepSnapshot: opts.keepSnapshot, seq, daySemantics: Boolean(opts.oldGen) }); } catch { /* 收口不能抛 */ }
      try { syncExportButton(); } catch { /* 同上 */ }
      try { noteSnapshotResult("logs", false); } catch { /* 同上 */ }
    }
    console.error("明细加载异常", e);
    return false;
  }
}

// ---- 导出 ----

function csvCell(value) {
  if (value === null || value === undefined) return "";
  if (typeof value === "string") {
    let v = /^[=+@\t\r-]/.test(value) ? "'" + value : value;
    if (/[",\n\r]/.test(v)) v = '"' + v.replaceAll('"', '""') + '"';
    return v;
  }
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  return csvCell(String(value));
}

function csvTime(unixSec) {
  const d = new Date(unixSec * 1000);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

function csvUsd(quota) {
  const units = Math.round((quota * 10000) / 500000);
  const abs = Math.abs(units);
  return `${units < 0 ? "-" : ""}${Math.floor(abs / 10000)}.${String(abs % 10000).padStart(4, "0")}`;
}

const CSV_HEADER = "时间,模型,分组,输入tokens,输出tokens,缓存tokens,额度,美元,耗时秒,首字秒,是否流式,request_id,状态码";

function rowsToCsv(rows) {
  const lines = [CSV_HEADER];
  for (const r of rows) {
    lines.push([
      r.created_at ? csvTime(r.created_at) : "",
      csvCell(r.model_name), csvCell(r.group),
      csvCell(r.prompt_tokens), csvCell(r.completion_tokens), csvCell(r.cache_tokens),
      csvCell(r.quota), r.quota === undefined ? "" : csvUsd(r.quota),
      csvCell(r.use_time), r.frt > 0 ? (r.frt / 1000).toFixed(2) : "",
      r.is_stream === undefined ? "" : String(r.is_stream),
      csvCell(r.request_id), csvCell(r.status_code),
    ].join(","));
  }
  return "\uFEFF" + lines.join("\n") + "\n"; // BOM：Excel 中文不乱码
}

async function runExport() {
  if (state.switching || state.exporting || state.logSource === "cache" || state.logSource === "none" || state.logSource === "error") return;
  // 整个导出过程锁定开始时的档案快照：每页请求、进度与文件名都不再读实时 state 的凭据
  const snap = { site: state.site, sk: state.sk, tokenName: state.tokenName, token: state.dataToken };
  const modeGen = state.modeGen; // 模式代际：整个导出只认发起时的代际（同一次用户操作）
  state.exporting = true; state.exportCancel = false;
  syncExportButton();
  el("export-cancel").hidden = false;
  el("export-bar-wrap").hidden = false;
  el("export-bar").style.width = "0";
  const rows = [];
  let p = 1, truncated = false, failureText = null;
  try {
    for (;;) {
      // 断开/清空会让 dataToken 变化；必须在发下一页请求前就停，不能只在响应返回后校验
      if (state.exportCancel || snap.token !== state.dataToken) break;
      // 每页之间有 350ms 节奏等待；模式在这个窗口里变了的话，下一页还没发就直接停，
      // 不白打一次上游请求。响应后的代际检查保留（覆盖请求在途时模式变化）。
      if (modeGen !== state.modeGen) {
        failureText = "模式已变化，导出已停止";
        break;
      }
      let b;
      try {
        b = await api(`/api/export?p=${p}`, "GET", { site: snap.site, sk: snap.sk }, { timeoutMs: API_TIMEOUT_MS }); // 导出页实测可达 21 秒
      } catch (e) {
        failureText = failText(e);
        break;
      }
      if (state.exportCancel || snap.token !== state.dataToken) break;
      if (modeGen !== state.modeGen) {
        // 这一页是旧代际的结果（请求在途时模式已变）：不能拼进 CSV（否则文件里混着两种口径的页）。
        // 本页自己触发的模式变化（startGen 仍等于当前代际）走 syncMode 之后的判断：
        // 第一页整份都是新口径可消费；已累计旧口径行则停止不下载。
        failureText = "模式已变化，导出已停止";
        break;
      }
      // 响应验形：rows 必须是对象数组；空页不允许带 next（截断按行数计，空页带 next 会让
      // 循环以节奏间隔无界翻页）；next 若给出必须是比当前页大的有限数，
      // 否则循环会原地打转（同页无限重取）或拼出垃圾数据
      if (!b || !Array.isArray(b.rows) || !b.rows.every((r) => r && typeof r === "object" && !Array.isArray(r))
        || (b.rows.length === 0 && b.next !== undefined && b.next !== null)
        || (b.next !== undefined && b.next !== null && (!Number.isFinite(b.next) || b.next <= p))) {
        failureText = failText({ code: "bad_response" });
        break;
      }
      syncMode(b, { startGen: modeGen });
      // 本页自己触发了模式变化：已累计的旧口径页与新页拼在一起就是混合文件，停止不下载。
      // 还没累计任何行（第一页）时整份导出都是新口径，照常消费；下一页由循环顶部拦下。
      if (state.modeGen !== modeGen && rows.length > 0) {
        failureText = "模式已变化，导出已停止";
        break;
      }
      rows.push(...b.rows);
      const totalHint = b.total || rows.length;
      el("export-bar").style.width = `${Math.min(100, Math.round((rows.length / totalHint) * 100))}%`;
      el("export-status").textContent = `已拉取 ${rows.length}${b.total ? ` / ${b.total}` : ""} 行…`;
      if (!b.next) break;
      if (rows.length >= 20000) { truncated = true; break; }
      p = b.next;
      await sleep(350); // 每块一次上游请求，控制节奏
    }
  } finally {
    state.exporting = false;
    syncExportButton();
    el("export-cancel").hidden = true;
  }
  const decision = exportDecision({
    rowCount: rows.length,
    failureText,
    cancelled: state.exportCancel,
    tokenChanged: snap.token !== state.dataToken,
    connected: state.connected,
    sameProfile: snap.site === state.site && snap.sk === state.sk,
    truncated,
    limited: state.mode === "limited",
  });
  el("export-status").textContent = decision.text;
  if (!decision.download) return; // 任何一页失败都不生成部分文件
  const blob = new Blob([rowsToCsv(rows)], { type: "text/csv;charset=utf-8" });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = `usage-${snap.tokenName || "key"}-${dayStr(new Date())}.csv`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 30000);
}

// ---- 事件 ----

el("connect-form").addEventListener("submit", async (ev) => {
  ev.preventDefault();
  const rawSite = el("site-input").value.trim();
  const sk = el("sk-input").value.trim();
  const accessToken = el("access-input").value.trim();
  if (!rawSite || !sk) { setConnectStatus("站点和密钥都要填。", true); return; }
  let site;
  try {
    site = normalizeSite(rawSite);
  } catch {
    setConnectStatus(ERROR_TEXT.invalid_site, true);
    return;
  }
  const r = await connectProfile({ site, key: sk, accessToken });
  if (r.busy || r.stale) return;
});

el("profile-select").addEventListener("change", async (ev) => {
  const p = state.profiles.find((x) => x.id === ev.target.value);
  // 本页会话中的档案不用重连；连接屏下选中任何档案都走一次连接（失败留在连接屏）
  if (!p || isConnectedProfile(p.id, state.sessionProfileId, state.connected)) { renderProfileSelect(); return; }
  setProfileError("");
  const r = await connectProfile(p);
  if (r.busy || r.stale) { renderProfileSelect(); return; }
  if (!r.ok) {
    // 失败不切换：恢复到当前活动档案，错误显示在顶栏提示里
    setProfileError(`切换失败：${r.text}`);
    renderProfileSelect();
  }
});

el("profile-manage").addEventListener("click", () => openProfileDialog());
el("profile-switch").addEventListener("click", () => openProfileDialog({ focusKey: true }));
el("profile-close").addEventListener("click", () => el("profile-dialog").close());
// 关闭（行内切换成功、关闭按钮、遮罩、Esc）一律清掉密钥输入框，避免明文 key 留在页面上
el("profile-dialog").addEventListener("close", () => { el("p-key").value = ""; el("p-access").value = ""; });
el("profile-dialog").addEventListener("click", (ev) => {
  // 键盘触发的 click（detail===0）没有坐标，不能按遮罩处理
  if (ev.detail === 0) return;
  // 点遮罩才关闭；点在对话框自身的内边距（target 同样是 dialog）不应关闭
  const dialog = el("profile-dialog");
  const rect = dialog.getBoundingClientRect();
  const inside = ev.clientX >= rect.left && ev.clientX <= rect.right
    && ev.clientY >= rect.top && ev.clientY <= rect.bottom;
  if (!inside) dialog.close();
});

el("profile-form").addEventListener("submit", async (ev) => {
  ev.preventDefault();
  const rawSite = el("p-site").value.trim();
  const key = el("p-key").value.trim();
  const accessToken = el("p-access").value.trim();
  const label = el("p-label").value.trim().slice(0, 40);
  if (!rawSite || !key) { setDialogStatus("站点和密钥都要填。", true); return; }
  let site;
  try {
    site = normalizeSite(rawSite);
  } catch {
    setDialogStatus(ERROR_TEXT.invalid_site, true);
    return;
  }
  setDialogStatus("连接中…");
  const r = await connectProfile({ site, key, accessToken }, { label });
  if (r.busy) { setDialogStatus("正在切换，请稍候…"); return; }
  if (r.stale) { setDialogStatus(""); return; }
  if (r.ok) {
    el("p-key").value = "";
    el("p-label").value = "";
    el("profile-dialog").close();
    setDialogStatus("");
    el("profile-manage").focus();
  } else {
    setDialogStatus(r.text, true);
  }
});

el("profiles-clear").addEventListener("click", () => {
  if (state.switching) { setDialogStatus("正在切换，请稍候…"); return; }
  if (!state.profiles.length) { setDialogStatus("还没有档案。", false); return; }
  if (!confirm("清除全部档案？所有站点的密钥与站点访问令牌都将从本浏览器删除，无法恢复。")) return;
  const preProfiles = state.profiles;
  const preActiveId = state.activeId;
  // 以 profilesSaved 为成功判据：档案表没写成功就保留会话与内存档案，不能只做表面清空
  const write = persistProfileState([], null);
  if (!write.profilesSaved) {
    const rec = recoverProfilesAfterPersistFailure(preProfiles, preActiveId);
    if (!rec.disconnected) setDialogStatus(STORAGE_UNAVAILABLE, true);
    return;
  }
  state.profiles = [];
  state.activeId = null;
  // 存储已清空：删除证据随之失效，不能让旧 id 继续拦未来的重连
  state.persistedProfileIds.clear();
  clearSnapshot(); // 快照属于被清掉的档案，一并删除
  clearLegacySessionKeys(); // 档案表已成功清空才删旧键，防刷新后迁回
  el("profile-dialog").close();
  setDialogStatus("");
  clearSession();
  el("site-input").focus();
  // 档案表为空时顶栏隐藏，部分成功提示改写到连接屏
  if (!write.activeSaved) setConnectStatus(STORAGE_PARTIAL_EMPTY, true);
});

el("disconnect-btn").addEventListener("click", () => {
  // 断开只需要改 activeId，绝不整表写回（避免把其他标签页已删的档案复活）
  const saved = saveActiveId(null);
  // 旧 sessionStorage 键只有在所有档案都已落进 localStorage 后才能删，否则它可能是唯一副本
  const allPersisted = state.profiles.every((p) => state.persistedProfileIds.has(p.id));
  if (allPersisted) clearLegacySessionKeys();
  if (!saved) markSkipAutoConnect(); // activeId 没清掉：让下次启动跳过自动连接，避免静默重连
  state.activeId = null;
  clearSession(); // 在清空会话之后渲染，下拉才会回到占位项
  el("site-input").focus();
  if (!saved) setProfileError(STORAGE_PARTIAL_DISCONNECT);
});

// 其他标签页改了档案：同步列表与 activeId；本页会话凭据只在本页内存里，不因此清空。
window.addEventListener("storage", (ev) => {
  // key === null 表示其他标签页调用了 localStorage.clear()
  if (ev.key !== null && ev.key !== PROFILES_KEY && ev.key !== ACTIVE_KEY) return;
  syncProfilesFromStorage();
});

// 窗口尺寸变化（含移动端转屏）后按新容器宽度重绘；加载中不抢渲染
let trendResizeTimer = 0;
window.addEventListener("resize", () => {
  clearTimeout(trendResizeTimer);
  // 在定时器里重新读取：期间 lastList 可能被切换清空，不能在回调外就拿旧引用
  trendResizeTimer = setTimeout(() => {
    const list = state.trend.lastList;
    if (state.trend.running || !list || el("trend-chart").hasAttribute("hidden")) return;
    renderTrend(list);
  }, 150);
});

el("quota-refresh").addEventListener("click", loadQuota);
document.querySelectorAll(".range").forEach((b) => b.addEventListener("click", () => loadTrend(Number(b.dataset.days))));
el("log-filter").addEventListener("submit", (ev) => {
  ev.preventDefault();
  el("day-input").max = dayStr(new Date()); // 跨天后 max 仍是旧值，每次提交都刷新到今天
  state.modelName = el("model-input").value.trim().slice(0, 128);
  state.day = el("day-input").value; // YYYY-MM-DD 或空（空 = 实时明细）
  // 新筛选从第 1 页开始：旧页码要立刻作废，加载在途时点「下一页」不能按旧页号请求
  state.page = 1;
  el("pager").hidden = true;
  loadLogs(1);
});
el("prev-btn").addEventListener("click", () => { if (state.page > 1) loadLogs(state.page - 1); });
el("next-btn").addEventListener("click", () => loadLogs(state.page + 1));
el("export-btn").addEventListener("click", runExport);
el("export-cancel").addEventListener("click", () => { state.exportCancel = true; });

// ---- 倍率 / 分组事件 ----
el("ratios-load").addEventListener("click", loadRatios);
el("ratios-search").addEventListener("input", () => {
  renderRatioRows(filterRatioModels(state.ratioModels || [], el("ratios-search").value));
});
el("group-manage").addEventListener("click", openGroupDialog);
el("group-clear-token").addEventListener("click", clearSavedAccessToken);
el("group-close").addEventListener("click", () => el("group-dialog").close());
el("group-apply").addEventListener("click", applyGroup);

// ---- 启动 ----

(async function init() {
  el("day-input").max = dayStr(new Date()); // 只允许查今天及以前
  // 先恢复档案（读失败返回 null：按空列表继续，但提示存储不可用且不拿空表覆盖写回）
  const loadedProfiles = loadProfiles();
  let storageOk = loadedProfiles !== null;
  if (loadedProfiles !== null) rememberPersistedProfiles(loadedProfiles);
  state.profiles = loadedProfiles || [];
  state.activeId = loadActiveId();
  // 旧版 sessionStorage 两键 → 一条档案；迁移成功且持久化成功后才清掉旧键
  let legacySite = null, legacySk = null;
  try {
    legacySite = sessionStorage.getItem(SS_SITE);
    legacySk = sessionStorage.getItem(SS_SK);
  } catch { /* 存储不可用则停在连接屏 */ }
  const migrated = migrateLegacy({ legacySite, legacySk, list: state.profiles });
  if (migrated !== state.profiles) {
    state.profiles = migrated;
    state.activeId = migrated[0].id;
    // 读存储失败时（loadedProfiles === null）不写回：迁移结果只留在内存，避免拿不完整的列表覆盖未知的真实存储
    if (loadedProfiles !== null) {
      const write = persistProfiles();
      storageOk = storageOk && write.profilesSaved && write.activeSaved;
      if (write.profilesSaved) rememberPersistedProfiles(migrated);
      // 写不进 localStorage 就保留旧键，下次启动再试，不能先把唯一的凭据副本删掉
      if (storageOk) clearLegacySessionKeys();
    }
  }
  if (!state.profiles.some((p) => p.id === state.activeId)) state.activeId = null;
  // 档案已经从 localStorage 恢复时，旧 sessionStorage 键不再需要（写失败则保留）
  if (storageOk && state.profiles.length) clearLegacySessionKeys();
  renderProfiles();
  if (!storageOk) showStorageWarning();

  try {
    const h = await fetch("/api/health");
    if (!h.ok) { setConnectStatus("服务状态异常，请稍后重试。", true); return; }
  } catch {
    setConnectStatus("无法连接服务，请稍后重试。", true);
    return;
  }
  // 健康检查期间用户可能已经手动连接；此时不要再用自动连接覆盖用户操作
  if (state.connected || state.switching) {
    if (!storageOk) setProfileError(STORAGE_UNAVAILABLE);
    return;
  }
  // 断开时 activeId 没写成功会留下这个一次性标记：跳过自动连接，避免旧 activeId 静默复活会话
  let active = currentProfile();
  if (consumeSkipAutoConnect()) {
    showConnectScreen(); // 先用存储里的 activeId 回填站点
    // 存储里的 activeId 还在且仍清不掉时把标记写回：保证以后每次启动都继续跳过自动连接
    if (loadActiveId() !== null && !saveActiveId(null)) markSkipAutoConnect();
    state.activeId = null;
    active = null;
    renderProfiles();
  }
  if (active) {
    const r = await connectProfile(active);
    if (r.busy || r.stale) return;
    // 失败不切换：保留 activeId 供连接屏回填站点，但不得显示为已连接
    if (!r.ok) showConnectScreen();
  }
  if (!storageOk) setProfileError(STORAGE_UNAVAILABLE); // 连接过程可能清掉提示，收尾再显示一次
})();

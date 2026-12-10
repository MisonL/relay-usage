// test/app_behavior.test.js — 在最小 DOM 环境里 boot public/app.js 的行为测试：
// 首屏快照按区块保存、趋势保存令牌（dataToken）、本轮判据、看门狗「较慢」语义、
// 旧会话迟到响应、手动失败不污染提示。请求全部走假 fetch，时钟可控。
import test from "node:test";
import assert from "node:assert/strict";
import { bootApp, jsonResponse, flush, waitFor, dayRange, todayStr } from "./helpers/dom-env.js";
import { SNAPSHOT_KEY, loadSnapshot, parseSnapshot, saveSnapshotSection } from "../public/snapshot.js";
import { dayOffsetMin, trendEntryKey } from "../public/trend.js";
import { ACTIVE_KEY, PROFILES_KEY } from "../public/profiles.js";

const SITE = "https://acct.example.com";
const SK = "sk-test-0123456789";
const CAPS = { tokenKind: "pat", pageSizeMax: 100, totalCap: 0, exportRoute: true, filters: { type: true, group: true } };
const PROFILE_ID = "p-behavior-1";
const PROFILE = {
  id: PROFILE_ID, site: SITE, key: SK, label: "", accessToken: "",
  tokenName: "", mode: "", createdAt: 1, lastUsedAt: 1,
};
// 分组/倍率走档案级访问令牌：需要一个带 accessToken 的档案。
const PROFILE_ACCESS = { ...PROFILE, accessToken: "pat-test-1" };

const sessionBody = () => ({
  site: SITE, mode: "full", limitedReason: null, capabilities: CAPS,
  tokenName: "key-1", tokenId: 1, nameStatus: "ok",
});
const limitedSessionBody = () => ({ ...sessionBody(), mode: "limited", limitedReason: "token_unavailable" });
const quotaBody = (name = "key-1") => ({ name, granted: 100, used: 1, available: 99, unlimited: false, expiresAt: 0 });
const logsPayload = () => ({
  page: 1, pageSize: 100, total: 1, source: "live",
  rows: [{ created_at: 1764518400, type: 2, model_name: "m", quota: 100 }],
});
const logsBody = () => ({
  ...logsPayload(), mode: "full", modeVerified: true, coverage: { scope: "all_history", rows: 1 },
});
const trendEntry = (day, quota = 100, syncedAt = Math.floor(Date.now() / 1000)) => ({
  day, quota, usd: 0.0001, mode: "full", partial: false,
  coverage: { scope: "all_history" }, complete: true, source: "live", syncedAt,
});
function trendBody(days, end, { failDays = [], failCode = "timeout" } = {}) {
  const list = dayRange(days, end);
  return {
    mode: "full", limitedReason: null, modeVerified: true,
    series: list.map((day, i) => (failDays.includes(day) ? { day, error: failCode } : trendEntry(day, 100 + i))),
  };
}

// 模式切换后的 limited 整包：口径与 full 不同（partial / recent_1000）。
function limitedTrendBody(days, end) {
  const list = dayRange(days, end);
  return {
    mode: "limited", limitedReason: "token_unavailable", modeVerified: true,
    series: list.map((day, i) => ({
      day, quota: 200 + i, usd: 0.0002, mode: "limited", partial: true,
      coverage: { scope: "recent_1000" }, complete: false, source: "live",
      syncedAt: Math.floor(Date.now() / 1000),
    })),
  };
}
// 切换前发出、切换后才回来的 full 整包：modeVerified:false 不会改写 state.mode。
function staleFullTrendBody(days, end) {
  return { ...trendBody(days, end), modeVerified: false };
}

// 让挂起请求响应 abort：真实 fetch 在 signal 中止时会拒绝，超时用例靠它结算。
function abortable(promise, init) {
  const signal = init && init.signal;
  if (!signal) return promise;
  return new Promise((resolve, reject) => {
    if (signal.aborted) { reject(new Error("aborted")); return; }
    signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
    promise.then(resolve, reject);
  });
}

// gate 默认不响应 abort（模拟「还没返回」）；<key>Abort 打开后按真实 fetch 语义拒绝。
// 没有 gate 时返回 null（调用方不 await），保持「路由立即返回」的时序。
// <key>Once 只拦下一次请求：用来只挂住某个特定请求（如旧档案的迟到读回），
// 之后的同类请求（新档案的分组列表）照常返回。
function gateOf(control, key, init) {
  const once = control[`${key}Once`];
  if (once) {
    control[`${key}Once`] = null;
    return control[`${key}OnceAbort`] ? abortable(once, init) : once;
  }
  const gate = control[key];
  if (!gate) return null;
  return control[`${key}Abort`] ? abortable(gate, init) : gate;
}

// 响应头到了、body 永远不结束：验证 api() 的截止时间覆盖 res.json()。
function jsonHangResponse(init) {
  return {
    ok: true,
    status: 200,
    headers: { get: () => null },
    json: () => abortable(new Promise(() => {}), init),
  };
}

// 可控路由：control 里的字段由各测试实时改。
function makeRoutes(control = {}) {
  return {
    "/api/health": () => jsonResponse({ ok: true }),
    "/api/session": async (url, init) => {
      const gate = gateOf(control, "sessionGate", init);
      if (gate) await gate;
      if (control.sessionStatus) return jsonResponse({ error: control.sessionError || "timeout" }, { status: control.sessionStatus });
      return jsonResponse(control.sessionMode === "limited" ? limitedSessionBody() : sessionBody());
    },
    "/api/quota": async (url, init) => {
      const gate = gateOf(control, "quotaGate", init);
      if (gate) await gate;
      if (control.quotaJsonHang) return jsonHangResponse(init);
      if (control.quotaStatus) return jsonResponse({ error: control.quotaError || "timeout" }, { status: control.quotaStatus });
      const body = quotaBody();
      if (control.quotaMode) {
        body.mode = control.quotaMode;
        body.modeVerified = control.quotaModeVerified !== false;
      }
      return jsonResponse(body);
    },
    "/api/logs": async (url, init) => {
      const gate = gateOf(control, "logsGate", init);
      if (gate) await gate;
      if (control.logsStatus) return jsonResponse({ error: control.logsError || "timeout" }, { status: control.logsStatus });
      if (control.logsBodyFor) {
        const custom = control.logsBodyFor(url);
        if (custom) return jsonResponse(custom);
      }
      if (control.logsBody) return jsonResponse(control.logsBody);
      const body = logsBody();
      // 按日回读契约：Worker 对 /api/logs?day= 只回 cache / none / error，实时才是 live；
      // 按日路径不探测能力（full 会话的 modeVerifiedOf 为 false），分页固定 50。
      // 默认响应随请求形状走，免得每个按日用例都要自己拼这组字段。
      if (url.includes("day=")) {
        body.source = "cache";
        body.pageSize = 50;
        body.modeVerified = false;
        // 按日回读的覆盖口径是 cached_day 且 rows 与 total 一致（handleCachedDayLogs），
        // 不是实时响应的 all_history。
        body.coverage = { scope: "cached_day", rows: body.total };
      }
      if (control.logsMode) {
        body.mode = control.logsMode;
        body.modeVerified = control.logsModeVerified !== false;
      }
      return jsonResponse(body);
    },
    "/api/trend": async (url, init) => {
      const gate = gateOf(control, "trendGate", init);
      if (gate) await gate;
      const step = Array.isArray(control.trendPlan) && control.trendPlan.length ? control.trendPlan.shift() : null;
      if (step) {
        if (step.hangBody) {
          // 响应头已到、body 永不结束：带 Retry-After 时用来验证 429 的分类不依赖读体。
          return {
            ok: false,
            status: step.status || 500,
            headers: { get: (h) => (String(h).toLowerCase() === "retry-after" && step.retryAfter ? String(step.retryAfter) : null) },
            json: () => abortable(new Promise(() => {}), init),
          };
        }
        if (step.status) return jsonResponse({ error: step.error || "timeout" }, { status: step.status });
        return jsonResponse(typeof step.build === "function" ? step.build() : step.body);
      }
      if (control.trendStatus) return jsonResponse({ error: control.trendError || "timeout" }, { status: control.trendStatus });
      if (control.trendBody) return jsonResponse(control.trendBody);
      const u = new URL(url, "http://local");
      const body = trendBody(Number(u.searchParams.get("days")), u.searchParams.get("end"), {
        failDays: control.trendFailDays || [], failCode: control.trendFailCode || "timeout",
      });
      if (control.trendNoMode) {
        delete body.mode;
        delete body.limitedReason;
        delete body.modeVerified;
      } else if (control.trendMode) {
        body.mode = control.trendMode;
        body.modeVerified = control.trendModeVerified !== false;
      }
      return jsonResponse(body);
    },
    "/api/summary": async (url, init) => {
      const gate = gateOf(control, "summaryGate", init);
      if (gate) await gate;
      const u = new URL(url, "http://local");
      const day = u.searchParams.get("day");
      const step = Array.isArray(control.summaryPlan) && control.summaryPlan.length ? control.summaryPlan.shift() : null;
      if (step) {
        if (step.status) return jsonResponse({ error: step.error || "timeout" }, { status: step.status });
        return jsonResponse(typeof step.build === "function" ? step.build(day) : step.body);
      }
      if (control.summaryStatus) return jsonResponse({ error: control.summaryError || "timeout" }, { status: control.summaryStatus });
      const body = trendEntry(day, 42);
      if (control.summaryMode) {
        body.mode = control.summaryMode;
        body.modeVerified = control.summaryVerified !== false;
        if (control.summaryMode === "limited") { body.partial = true; body.coverage = { scope: "recent_1000" }; }
      }
      return jsonResponse(body);
    },
    // 注意：/api/groups 必须排在 /api/group 前面（前缀匹配先到先得）。
    "/api/groups": async (url, init) => {
      const gate = gateOf(control, "groupsGate", init);
      if (gate) await gate;
      return jsonResponse({
        ok: true,
        currentGroup: control.groupsCurrent || "default",
        groups: [{ name: "default" }, { name: "vip" }],
      });
    },
    "/api/group": async (url, init) => {
      const gate = gateOf(control, "groupPutGate", init);
      if (gate) await gate;
      const body = init && typeof init.body === "string" ? JSON.parse(init.body) : {};
      if (control.groupApplied) control.groupsCurrent = body.group;
      return jsonResponse({ ok: true, group: body.group });
    },
    "/api/export": async (url, init) => {
      const gate = gateOf(control, "exportGate", init);
      if (gate) await gate;
      return jsonResponse(control.exportBody || {
        rows: [{ created_at: 1764518400, quota: 100 }], total: 1, page: 1, pageSize: 100,
        mode: "full", modeVerified: true,
      });
    },
  };
}

// 预置一份 v3 快照（7 天趋势 + 额度 + 明细），trendAt 固定，便于断言「没被刷新」。
function seedSnapshot(storage, { days = 7, trendAt = Date.now() - 60_000 } = {}) {
  const meta = { profileId: PROFILE_ID, site: SITE, today: todayStr(), mode: "full" };
  saveSnapshotSection("quota", quotaBody("seeded"), meta, storage);
  saveSnapshotSection("logs", logsPayload(), meta, storage);
  const trend = {};
  for (const day of dayRange(days, meta.today)) {
    trend[trendEntryKey(day, dayOffsetMin(day))] = {
      day, quota: 10, usd: 0.00001, complete: true, partial: false,
      coverage: { scope: "all_history" }, source: "live", syncedAt: Math.floor(trendAt / 1000),
    };
  }
  saveSnapshotSection("trend", { trendDays: days, trend }, meta, storage);
  const snap = JSON.parse(storage.getItem(SNAPSHOT_KEY));
  snap.trendAt = trendAt;
  for (const entry of Object.values(snap.trend)) entry.syncedAt = Math.floor(trendAt / 1000);
  snap.savedAt = Math.max(snap.quotaAt, snap.logsAt, snap.trendAt, snap.ratiosAt);
  storage.setItem(SNAPSHOT_KEY, JSON.stringify(snap));
  return snap;
}

// 快照可能还没写入（首屏加载在 submitConnect 之后才落盘）：条件里用空值安全写法。
const readSnap = (env) => {
  const raw = env.storage.getItem(SNAPSHOT_KEY);
  return raw ? JSON.parse(raw) : null;
};
const trendCount = (snap) => Object.keys(snap.trend || {}).length;

async function settleTrend(env) {
  await waitFor(() => env.el("trend-progress").textContent === "", { label: "趋势加载结束" });
}

test("行为：首屏 quota/logs/trend 全成功 → 快照写入 7 天趋势区块", async () => {
  const env = await bootApp({ routes: makeRoutes() });
  try {
    await env.submitConnect(SITE, SK);
    await waitFor(() => {
      const raw = env.storage.getItem(SNAPSHOT_KEY);
      return raw && JSON.parse(raw).trendAt > 0;
    }, { label: "趋势区块写入" });
    await settleTrend(env);
    const snap = readSnap(env);
    assert.equal(snap.v, 3);
    assert.equal(snap.trendDays, 7);
    assert.ok(snap.trendAt > 0);
    assert.equal(trendCount(snap), 7);
    assert.ok(snap.quotaAt > 0, "quota 区块也要写入");
    assert.ok(snap.logsAt > 0, "logs 区块也要写入");
    assert.equal(env.note(), "", "没有命中快照时不显示提示");
    assert.ok(!JSON.stringify(snap).includes("sk-"), "快照不得包含明文密钥");
  } finally {
    await env.dispose();
  }
});

test("行为：切范围成功 → trendDays/内容更新，且只保存当前范围的条目", async () => {
  const env = await bootApp({ routes: makeRoutes() });
  try {
    await env.submitConnect(SITE, SK);
    await waitFor(() => (readSnap(env)?.trendAt || 0) > 0, { label: "首屏 7 天区块" });
    await env.rangeButton(30).click();
    await waitFor(() => readSnap(env)?.trendDays === 30 && trendCount(readSnap(env) || {}) === 30, { label: "30 天区块" });
    await env.rangeButton(14).click();
    await waitFor(() => readSnap(env)?.trendDays === 14 && trendCount(readSnap(env) || {}) === 14, { label: "14 天区块" });
    const snap = readSnap(env);
    const days = Object.values(snap.trend).map((e) => e.day).sort();
    assert.deepEqual(days, dayRange(14, todayStr()), "只存当前范围的 14 天，不能带着 30 天里的旧条目");
  } finally {
    await env.dispose();
  }
});

test("行为：旧会话（dataToken 变化）迟到的趋势响应不写快照", async () => {
  let releaseTrend;
  const control = {};
  control.trendGate = new Promise((resolve) => { releaseTrend = resolve; });
  const env = await bootApp({ routes: makeRoutes(control) });
  try {
    await env.submitConnect(SITE, SK);
    await waitFor(() => {
      const raw = env.storage.getItem(SNAPSHOT_KEY);
      return Boolean(raw) && JSON.parse(raw).quotaAt > 0;
    }, { label: "quota 区块先落盘" });
    await env.click("disconnect-btn"); // dataToken++，会话作废
    releaseTrend(); // 旧会话的趋势响应现在才回来
    for (let i = 0; i < 20; i++) await flush();
    const snap = readSnap(env);
    assert.equal(snap.trendAt, 0, "旧会话的迟到趋势不得写入区块");
    assert.deepEqual(snap.trend, {}, "趋势区块保持为空");
  } finally {
    releaseTrend();
    await env.dispose();
  }
});

test("行为：批量某天失败且该天有快照数据 → 提示失败、旧数据保留、错误占位不写入", async () => {
  const control = {};
  const today = todayStr();
  const failDay = dayRange(7, today)[1]; // 昨天
  control.trendFailDays = [failDay];
  const env = await bootApp({
    routes: makeRoutes(control),
    profiles: [PROFILE],
    activeId: PROFILE_ID,
    beforeImport: ({ storage }) => seedSnapshot(storage),
  });
  try {
    await waitFor(() => env.note().includes("更新失败"), { label: "首屏失败提示" });
    await settleTrend(env);
    assert.match(env.note(), /更新失败/, "批量单天失败要留在失败提示里");
    assert.match(env.note(), /趋势未能更新/, "失败来源是趋势");
    assert.match(env.el("trend-total").textContent, /已加载 7\/7 天/, "旧数据仍渲染在图上");
    const snap = readSnap(env);
    const key = trendEntryKey(failDay, dayOffsetMin(failDay));
    assert.ok(snap.trend[key], "失败天的旧快照条目保留在区块里");
    assert.equal(snap.trend[key].error, undefined, "错误占位不得写入趋势区块");
    assert.equal(snap.trend[key].quota, 10, "保留的是旧数据而不是错误占位");
    assert.ok(snap.trendAt > 0, "其余天本轮刷新过，区块可以照常写入");
  } finally {
    await env.dispose();
  }
});

test("行为：逐日回退单天失败（已有旧数据）→ 提示失败且 trendAt 不变；fatal 同样算失败", async () => {
  const today = todayStr();
  async function run(summaryStatus, summaryError) {
    const control = { trendStatus: 404, trendError: "not_found", summaryStatus, summaryError };
    const env = await bootApp({
      routes: makeRoutes(control),
      profiles: [PROFILE],
      activeId: PROFILE_ID,
      beforeImport: ({ storage }) => seedSnapshot(storage),
    });
    try {
      const seeded = readSnap(env);
      await waitFor(() => env.note().includes("更新失败"), { label: `${summaryError} 失败提示` });
      await settleTrend(env);
      assert.match(env.note(), /趋势未能更新/);
      const snap = readSnap(env);
      assert.equal(snap.trendAt, seeded.trendAt, "本轮没刷新任何一天：趋势区块与时间戳原样保留");
      assert.equal(trendCount(snap), 7, "7 天旧数据保留");
      assert.match(env.el("trend-total").textContent, /已加载 7\/7 天/, "失败天保留旧数据，错误占位不覆盖已渲染的值");
      assert.equal(env.note().includes("更新失败"), true);
      return env;
    } finally {
      await env.dispose();
    }
  }
  await run(500, "timeout"); // 普通失败
  await run(401, "unauthorized"); // fatal：同样判失败
});

test("行为：回退路径本轮未刷新任何一天 → save:false、trendAt 不变", async () => {
  const control = {};
  const env = await bootApp({ routes: makeRoutes(control) });
  try {
    await env.submitConnect(SITE, SK);
    await waitFor(() => (readSnap(env)?.trendAt || 0) > 0, { label: "首屏区块" });
    await settleTrend(env);
    const before = readSnap(env);
    // 本页会话里 map 已是 live 数据（非 snapshot）：旧判据会误以为“有刷新”
    control.trendStatus = 404;
    control.trendError = "not_found";
    control.summaryStatus = 500;
    control.summaryError = "timeout";
    await env.rangeButton(7).click(); // 同范围重载 → 回退逐日
    await waitFor(() => env.fetchCalls.some((c) => c.url.startsWith("/api/summary")), { label: "回退逐日请求" });
    await settleTrend(env);
    const after = readSnap(env);
    assert.equal(after.trendAt, before.trendAt, "本轮零刷新不得刷新 trendAt");
    assert.equal(after.trendDays, before.trendDays);
    assert.deepEqual(after.trend, before.trend, "趋势区块原样保留");
  } finally {
    await env.dispose();
  }
});

test("行为：首屏 quota 成功后手动刷新额度失败 → 不新增「额度未能更新」", async () => {
  const control = { trendFailDays: dayRange(7, todayStr()) }; // 趋势全失败、旧数据保留
  const env = await bootApp({
    routes: makeRoutes(control),
    profiles: [PROFILE],
    activeId: PROFILE_ID,
    beforeImport: ({ storage }) => seedSnapshot(storage),
  });
  try {
    await waitFor(() => env.note().includes("更新失败"), { label: "首屏趋势失败提示" });
    assert.match(env.note(), /趋势未能更新/);
    assert.ok(!env.note().includes("额度"), "首屏 quota 成功，提示里不该有额度");
    control.quotaStatus = 500;
    control.quotaError = "timeout";
    const quotaCalls = () => env.fetchCalls.filter((c) => c.url.startsWith("/api/quota")).length;
    const before = quotaCalls();
    await env.click("quota-refresh");
    await waitFor(() => quotaCalls() > before, { label: "手动额度请求" });
    // 精确到文案：删掉 loadQuota 失败分支里的赋值，q-name 会停在「-」，这条就红。
    await waitFor(() => env.el("q-name").textContent === "上游响应超时，请稍后重试。", { label: "手动失败渲染" });
    assert.match(env.note(), /趋势未能更新/, "原有失败来源保留");
    assert.ok(!env.note().includes("额度"), "手动刷新的失败不得污染首屏提示");
  } finally {
    await env.dispose();
  }
});

test("行为：save → parse → load 往返，按当前档案/模式/日期读回同一区块", async () => {
  const env = await bootApp({ routes: makeRoutes() });
  try {
    await env.submitConnect(SITE, SK);
    await waitFor(() => (readSnap(env)?.trendAt || 0) > 0, { label: "快照写入" });
    await settleTrend(env);
    const raw = env.storage.getItem(SNAPSHOT_KEY);
    const parsed = parseSnapshot(raw);
    const profiles = JSON.parse(env.storage.getItem("strait.v2.profiles"));
    const loaded = loadSnapshot(
      { profileId: profiles[0].id, site: SITE, today: todayStr(), mode: "full" },
      env.storage,
    );
    assert.ok(loaded, "写入的快照必须能按当前档案/模式/日期读回");
    assert.equal(loaded.trendDays, parsed.trendDays);
    assert.deepEqual(loaded.trend, parsed.trend, "趋势区块往返一致");
    assert.deepEqual(loaded.quota, parsed.quota, "额度区块往返一致");
    assert.deepEqual(loaded.logs, parsed.logs, "明细区块往返一致");
  } finally {
    await env.dispose();
  }
});

test("行为：看门狗 30 秒只切「更新较慢」，来源随后返回按真实结果结算", async () => {
  // A：三个首屏加载都挂起 → 30 秒后显示「更新较慢」而非失败；全部成功后提示收掉
  const controlA = {};
  let releaseQuota, releaseLogs, releaseTrend;
  controlA.quotaGate = new Promise((r) => { releaseQuota = r; });
  controlA.logsGate = new Promise((r) => { releaseLogs = r; });
  controlA.trendGate = new Promise((r) => { releaseTrend = r; });
  const envA = await bootApp({
    routes: makeRoutes(controlA),
    profiles: [PROFILE],
    activeId: PROFILE_ID,
    beforeImport: ({ storage }) => seedSnapshot(storage),
  });
  try {
    await waitFor(() => envA.note().includes("正在更新"), { label: "首屏提示" });
    // 推进之前断言：看门狗只挂一只。推进后 7 天批量 60 秒截止定时器的剩余值也会是 30s，
    // 数出来的是它而不是看门狗——不能拿推进后的计数判断看门狗是否重复挂载。
    assert.equal(envA.clock.pendingDelays().filter((ms) => ms === 30_000).length, 1, "看门狗只挂一只，不重复挂定时器");
    envA.clock.advance(30_000);
    assert.match(envA.note(), /更新较慢/, "看门狗后切「更新较慢」文案");
    assert.ok(!envA.note().includes("更新失败"), "请求仍在跑，不得断言失败");
    releaseQuota();
    releaseLogs();
    releaseTrend();
    await waitFor(() => envA.note() === "", { label: "全部成功后提示收掉" });
    assert.equal(envA.el("snapshot-note").hidden, true);
  } finally {
    releaseQuota(); releaseLogs(); releaseTrend();
    await envA.dispose();
  }

  // B：30 秒后趋势真实失败 → 按实际结果切到失败提示
  const controlB = {};
  let releaseTrendB;
  controlB.trendGate = new Promise((r) => { releaseTrendB = r; });
  const envB = await bootApp({
    routes: makeRoutes(controlB),
    profiles: [PROFILE],
    activeId: PROFILE_ID,
    beforeImport: ({ storage }) => seedSnapshot(storage),
  });
  try {
    await waitFor(() => envB.note().includes("正在更新"), { label: "首屏提示 B" });
    envB.clock.advance(30_000);
    assert.match(envB.note(), /更新较慢/);
    controlB.trendStatus = 500;
    controlB.trendError = "timeout";
    releaseTrendB();
    await waitFor(() => envB.note().includes("更新失败"), { label: "真实失败提示" });
    assert.match(envB.note(), /趋势未能更新/);
  } finally {
    releaseTrendB();
    await envB.dispose();
  }
});

// ---- 轮 7：模式混写 / 计数标识 / 请求超时 / 日志健壮性 ----

test("行为：趋势在途时切到 limited，迟到的 full 整包不写入，重载只写 limited 条目", async () => {
  const control = {};
  let releaseTrend;
  control.trendGate = new Promise((r) => { releaseTrend = r; });
  const env = await bootApp({ routes: makeRoutes(control) });
  try {
    await env.submitConnect(SITE, SK);
    await waitFor(() => env.el("q-name").textContent === "key-1", { label: "首屏额度成功" });
    await waitFor(() => env.fetchCalls.some((c) => c.url.startsWith("/api/trend")), { label: "批量趋势请求" });
    assert.equal(env.el("mode-label").textContent, "完整历史");
    // 趋势挂起期间，明细响应带回已验证的 limited：syncMode 清缓存并置 modeDirty。
    control.logsMode = "limited";
    await env.el("log-filter").dispatch("submit", { preventDefault() {} });
    await waitFor(() => env.el("mode-label").textContent === "仅最近 1000 条", { label: "模式切到 limited" });
    const today = todayStr();
    control.trendPlan = [
      { build: () => staleFullTrendBody(7, today) }, // 切换前发出、现在才回来的 full 整包（未验证）
      { build: () => limitedTrendBody(7, today) }, // 结束后按新模式重载
    ];
    releaseTrend();
    await waitFor(() => {
      const snap = readSnap(env);
      return Boolean(snap) && snap.trendAt > 0 && snap.trendDays === 7;
    }, { label: "重载后写趋势区块" });
    await settleTrend(env);
    const snap = readSnap(env);
    assert.equal(trendCount(snap), 7);
    // 快照条目本身不保留 mode 字段，用覆盖口径区分形状：full 是 all_history，limited 是 recent_1000。
    for (const entry of Object.values(snap.trend)) {
      assert.equal(entry.coverage.scope, "recent_1000", "快照里不得混入 full 形状的天");
    }
    const trendCalls = env.fetchCalls.filter((c) => c.url.startsWith("/api/trend")).length;
    assert.equal(trendCalls, 2, "旧整包被丢弃后按新模式重载一次（不循环）");
  } finally {
    releaseTrend();
    await env.dispose();
  }
});

test("行为：迟到的 full 整包被丢弃后重载再失败 → 提示失败、趋势区块原样保留", async () => {
  const control = {};
  let releaseTrend;
  control.trendGate = new Promise((r) => { releaseTrend = r; });
  const today = todayStr();
  let seededTrendAt = 0;
  const env = await bootApp({
    routes: makeRoutes(control),
    profiles: [PROFILE],
    activeId: PROFILE_ID,
    beforeImport: ({ storage }) => { seededTrendAt = seedSnapshot(storage).trendAt; },
  });
  try {
    await waitFor(() => env.note().includes("正在更新"), { label: "首屏提示" });
    control.logsMode = "limited";
    await env.el("log-filter").dispatch("submit", { preventDefault() {} });
    await waitFor(() => env.el("mode-label").textContent === "仅最近 1000 条", { label: "模式切换" });
    control.trendPlan = [
      { build: () => staleFullTrendBody(7, today) },
      { status: 500, error: "timeout" },
    ];
    control.summaryStatus = 500;
    control.summaryError = "timeout";
    releaseTrend();
    await waitFor(() => env.note().includes("更新失败"), { label: "重载失败提示" });
    await settleTrend(env);
    assert.match(env.note(), /趋势未能更新/);
    assert.ok(seededTrendAt > 0, "切换前确有旧的 full 趋势区块");
    const snap = readSnap(env);
    // 模式切到 limited 后快照基线不再匹配：旧 full 区块整体作废（明细区块以 limited 名义
    // 重写时建了新壳），重载又失败——不能把 full 形状的天留在 limited 名下。
    assert.equal(trendCount(snap), 0, "重载失败也不得保留/混入 full 形状的趋势条目");
    assert.equal(snap.trendAt, 0);
  } finally {
    releaseTrend();
    await env.dispose();
  }
});

test("行为：批量单天 budget_exhausted（该天无旧数据）→ 逐日补齐成功后提示收掉、快照补满 7 天", async () => {
  const control = {};
  const today = todayStr();
  const failDay = dayRange(7, today)[1];
  control.trendFailDays = [failDay];
  control.trendFailCode = "budget_exhausted";
  const env = await bootApp({
    routes: makeRoutes(control),
    profiles: [PROFILE],
    activeId: PROFILE_ID,
    beforeImport: ({ storage }) => {
      seedSnapshot(storage);
      // 失败天没有旧数据（其它天有），逐日补齐才会去重取它。
      const snap = JSON.parse(storage.getItem(SNAPSHOT_KEY));
      delete snap.trend[trendEntryKey(failDay, dayOffsetMin(failDay))];
      storage.setItem(SNAPSHOT_KEY, JSON.stringify(snap));
    },
  });
  try {
    // 所有请求即时返回：提示可能在同一段微任务里显示又收掉，不能等中间态；
    // 直接等补齐后的区块落盘（失败时这里会超时，提示停在「更新失败」）。
    await waitFor(() => {
      const snap = readSnap(env);
      return Boolean(snap) && snap.trendDays === 7 && trendCount(snap) === 7;
    }, { label: "补齐后趋势区块" });
    await settleTrend(env);
    assert.equal(env.note(), "", "补齐成功后提示收掉");
    const snap = readSnap(env);
    assert.equal(trendCount(snap), 7, "补齐成功后区块补满 7 天");
    assert.equal(
      snap.trend[trendEntryKey(failDay, dayOffsetMin(failDay))].quota, 42,
      "失败天由逐日 /api/summary 刷新（批量记失败用的键必须能被逐日成功删掉）",
    );
    assert.ok(env.fetchCalls.some((c) => c.url.startsWith(`/api/summary?day=${failDay}`)), "确实走了逐日补齐");
  } finally {
    await env.dispose();
  }
});

test("行为：整批 HTTP 500 → 逐日全部成功 → 提示收掉、快照写满 7 天", async () => {
  const control = { trendStatus: 500, trendError: "timeout" };
  let releaseSummary;
  control.summaryGate = new Promise((r) => { releaseSummary = r; });
  const env = await bootApp({
    routes: makeRoutes(control),
    profiles: [PROFILE],
    activeId: PROFILE_ID,
    // 只种额度/明细区块（没有旧趋势数据）：首屏提示可见，逐日补齐才会重取全部 7 天。
    beforeImport: ({ storage }) => {
      const meta = { profileId: PROFILE_ID, site: SITE, today: todayStr(), mode: "full" };
      saveSnapshotSection("quota", quotaBody("seeded"), meta, storage);
      saveSnapshotSection("logs", logsPayload(), meta, storage);
    },
  });
  try {
    await waitFor(() => env.note().includes("正在更新"), { label: "首屏提示" });
    // 挂住逐日补齐的请求，保证「正在更新」这一态可观察；再一次性放行。
    await waitFor(() => env.fetchCalls.some((c) => c.url.startsWith("/api/summary")), { label: "逐日补齐请求" });
    releaseSummary();
    await waitFor(() => {
      const snap = readSnap(env);
      return Boolean(snap) && snap.trendAt > 0 && snap.trendDays === 7;
    }, { label: "逐日补齐写入区块" });
    await settleTrend(env);
    assert.equal(env.note(), "", "逐日全部成功后提示收掉（批量留下的失败天必须能被逐日成功删掉）");
    const snap = readSnap(env);
    assert.equal(trendCount(snap), 7);
    for (const entry of Object.values(snap.trend)) assert.equal(entry.quota, 42, "全部来自逐日 /api/summary");
    const summaryCalls = env.fetchCalls.filter((c) => c.url.startsWith("/api/summary")).length;
    assert.equal(summaryCalls, 7, "整批失败后逐日补齐全部 7 天");
  } finally {
    releaseSummary();
    await env.dispose();
  }
});

test("行为：逐日回退遇到 unauthorized 立即停止派发（多天队列不再请求剩余天）", async () => {
  const control = { trendStatus: 404, trendError: "not_found", summaryStatus: 401, summaryError: "unauthorized" };
  const env = await bootApp({ routes: makeRoutes(control) });
  try {
    await env.submitConnect(SITE, SK);
    await waitFor(() => env.fetchCalls.some((c) => c.url.startsWith("/api/summary")), { label: "回退逐日请求" });
    await settleTrend(env);
    const summaryCalls = env.fetchCalls.filter((c) => c.url.startsWith("/api/summary")).length;
    assert.ok(summaryCalls >= 1, "至少发出一天");
    assert.ok(summaryCalls <= 3, `unauthorized 后不得再派发剩余天（实际 ${summaryCalls} 次，队列 7 天）`);
    const snap = readSnap(env);
    assert.ok(snap, "额度/明细成功仍会建快照");
    assert.equal(snap.trendAt, 0, "没有成功数据：不写趋势区块");
    assert.deepEqual(snap.trend, {});
  } finally {
    await env.dispose();
  }
});

test("行为：快照里的旧 offset 重复键在恢复时被忽略，不参与图表与提示时间", async () => {
  const today = todayStr();
  let dupKey = "";
  const control = {};
  let releaseTrend;
  control.trendGate = new Promise((r) => { releaseTrend = r; }); // 挂住首屏加载，让缓存提示可观察
  const env = await bootApp({
    routes: makeRoutes(control),
    profiles: [PROFILE],
    activeId: PROFILE_ID,
    beforeImport: ({ storage }) => {
      seedSnapshot(storage, { days: 30 });
      // 注入 5 个旧 offset 的同天重复键（改时区/DST 后的残留），syncedAt 拉到 1970：
      // 恢复时若不过滤，它们会参与 freshness，提示时间被拉到 1970 年。
      const snap = JSON.parse(storage.getItem(SNAPSHOT_KEY));
      for (const day of dayRange(30, today).slice(-5)) {
        const currentKey = trendEntryKey(day, dayOffsetMin(day));
        const oldKey = trendEntryKey(day, dayOffsetMin(day) - 60);
        snap.trend[oldKey] = { ...snap.trend[currentKey], syncedAt: 100 };
        if (!dupKey) dupKey = oldKey;
      }
      storage.setItem(SNAPSHOT_KEY, JSON.stringify(snap));
    },
  });
  try {
    await waitFor(() => env.note().includes("显示上次缓存"), { label: "首屏缓存提示" });
    // 文案只打印 MM-DD HH:MM（不含年份）：注入的 syncedAt=100 会渲染成 01-01，
    // 断言它不出现才真正证明旧 offset 条目没有参与 freshness。
    assert.ok(!env.note().includes("01-01"), "旧 offset 条目不得参与提示时间（freshness 只看可恢复条目）");
    assert.match(env.el("trend-total").textContent, /近 30 天/, "恢复出的范围（trendDays=30）同步到按钮与文案");
    assert.equal(env.rangeButton(30).classList.contains("active"), true, "30 天按钮同步为选中");
    assert.equal(env.rangeButton(30).getAttribute("aria-pressed"), "true");
    assert.equal(env.rangeButton(7).classList.contains("active"), false, "7 天按钮取消选中");
    assert.ok(env.el("trend-chart").childNodes.length > 0, "恢复的图表与范围一致（有柱子）");
    // 首屏加载沿用恢复范围：请求 30 天，而不是硬编码 7 天。
    await waitFor(() => env.fetchCalls.some((c) => c.url.startsWith("/api/trend?days=30")), { label: "首屏 30 天请求" });
    releaseTrend();
    await waitFor(() => (readSnap(env)?.trendAt || 0) > 0 && readSnap(env)?.trendDays === 30 && trendCount(readSnap(env) || {}) === 30, { label: "30 天区块" });
    const snap = readSnap(env);
    assert.equal(snap.trend[dupKey], undefined, "旧 offset 键不得写回快照");
    for (const [key, entry] of Object.entries(snap.trend)) {
      assert.equal(key, trendEntryKey(entry.day, dayOffsetMin(entry.day)), "只允许当前 offset 的键");
    }
  } finally {
    releaseTrend();
    await env.dispose();
  }
});

test("行为：明细 200 缺 rows → 保留旧列表、状态报错、提示记明细失败", async () => {
  const control = { logsBody: { page: 1, pageSize: 100, total: 5, source: "live" } };
  let logsAt0 = 0;
  const env = await bootApp({
    routes: makeRoutes(control),
    profiles: [PROFILE],
    activeId: PROFILE_ID,
    beforeImport: ({ storage }) => { logsAt0 = seedSnapshot(storage).logsAt; },
  });
  try {
    await waitFor(() => env.note().includes("更新失败"), { label: "明细失败提示" });
    assert.match(env.note(), /明细未能更新/);
    assert.match(env.el("logs-status").textContent, /无法识别的内容/, "状态要显示错误文案，不能停在「加载明细…」");
    assert.ok(env.el("log-list").childNodes.length > 0, "已渲染的快照明细不得被清空");
    assert.equal(readSnap(env)?.logsAt, logsAt0, "坏响应不得写明细区块");
  } finally {
    await env.dispose();
  }
});

test("行为：明细 200 缺 rows（无快照）→ 状态报错、不卡加载态、不弹提示", async () => {
  const control = { logsBody: { page: 1, pageSize: 100, total: 0, source: "live" } };
  const env = await bootApp({ routes: makeRoutes(control) });
  try {
    await env.submitConnect(SITE, SK);
    await waitFor(() => /无法识别的内容/.test(env.el("logs-status").textContent), { label: "明细坏响应文案" });
    assert.ok(!env.el("logs-status").textContent.includes("加载明细"), "不能停在加载态");
    assert.equal(env.note(), "", "没有命中快照就不显示首屏提示");
  } finally {
    await env.dispose();
  }
});

test("行为：按日查询返回 source:error → 不洗掉首屏的明细失败，logsAt 不变", async () => {
  const control = { logsStatus: 500, logsError: "timeout" };
  let logsAt0 = 0;
  const env = await bootApp({
    routes: makeRoutes(control),
    profiles: [PROFILE],
    activeId: PROFILE_ID,
    beforeImport: ({ storage }) => { logsAt0 = seedSnapshot(storage).logsAt; },
  });
  try {
    await waitFor(() => env.note().includes("明细未能更新"), { label: "首屏明细失败" });
    control.logsStatus = null;
    // 按日回读契约：full 会话的按日响应未探测能力，modeVerified 为 false；
    // 无行出口的 coverage 是 cached_day rows:0。
    control.logsBody = {
      page: 1, pageSize: 50, total: 0, rows: [], source: "error", mode: "full", modeVerified: false,
      coverage: { scope: "cached_day", rows: 0 },
    };
    env.el("day-input").value = todayStr();
    await env.el("log-filter").dispatch("submit", { preventDefault() {} });
    await waitFor(() => env.el("coverage-note").textContent.includes("缓存暂时不可用"), { label: "source:error 渲染" });
    assert.equal(env.el("logs-status").textContent, "");
    assert.match(env.note(), /明细未能更新/, "source:error 是缓存不可用，不是成功，不得清除失败来源");
    assert.equal(readSnap(env)?.logsAt, logsAt0, "error 占位不得写明细区块");
  } finally {
    await env.dispose();
  }
});

test("行为：首屏额度失败后手动刷新成功 → 失败提示收掉", async () => {
  const control = { quotaStatus: 500, quotaError: "timeout" };
  const env = await bootApp({
    routes: makeRoutes(control),
    profiles: [PROFILE],
    activeId: PROFILE_ID,
    beforeImport: ({ storage }) => seedSnapshot(storage),
  });
  try {
    await waitFor(() => env.note().includes("额度未能更新"), { label: "首屏额度失败" });
    control.quotaStatus = null;
    await env.click("quota-refresh");
    await waitFor(() => env.note() === "", { label: "手动成功后提示收掉" });
    assert.equal(env.el("snapshot-note").hidden, true);
    assert.equal(env.el("q-name").textContent, "key-1");
  } finally {
    await env.dispose();
  }
});

test("行为：看门狗前已结算的失败来源也可见（正在更新…；额度未能更新）", async () => {
  const control = { quotaStatus: 500, quotaError: "timeout" };
  let releaseTrend;
  control.trendGate = new Promise((r) => { releaseTrend = r; });
  const env = await bootApp({
    routes: makeRoutes(control),
    profiles: [PROFILE],
    activeId: PROFILE_ID,
    beforeImport: ({ storage }) => seedSnapshot(storage),
  });
  try {
    await waitFor(() => env.note().includes("额度未能更新"), { label: "30 秒前可见失败来源" });
    assert.match(env.note(), /正在更新/, "趋势仍在途：保持正常 pending 文案");
    assert.ok(!env.note().includes("更新较慢"), "看门狗未到点：不切慢速态");
    assert.ok(!env.note().includes("更新失败"), "还有来源在途：不整体断言失败");
    releaseTrend();
    await waitFor(() => env.note().includes("更新失败"), { label: "趋势返回后收口" });
    assert.match(env.note(), /额度未能更新/, "额度失败不被趋势成功吞掉");
  } finally {
    releaseTrend();
    await env.dispose();
  }
});

test("行为：明细 rows:[null] 被验形拒绝，旧列表和分页保留", async () => {
  const control = { logsBody: { page: 1, pageSize: 100, total: 5, rows: [null], source: "live" } };
  let logsAt0 = 0;
  const env = await bootApp({
    routes: makeRoutes(control),
    profiles: [PROFILE],
    activeId: PROFILE_ID,
    beforeImport: ({ storage }) => { logsAt0 = seedSnapshot(storage).logsAt; },
  });
  try {
    await waitFor(() => /无法识别的内容/.test(env.el("logs-status").textContent), { label: "坏响应报错" });
    assert.ok(env.el("log-list").childNodes.length > 0, "保留旧列表");
    assert.equal(env.el("export-btn").disabled, false, "保留导出状态（keepSnapshot 不清 live）");
    assert.equal(readSnap(env)?.logsAt, logsAt0, "坏响应不写明细区块");
  } finally {
    await env.dispose();
  }
});

test("行为：实时翻到第 2 页遇坏 200 → 清覆盖说明、隐藏分页、不发 p=3", async () => {
  const row = { created_at: 1764518400, type: 2, model_name: "m", quota: 100 };
  const control = {
    logsBodyFor: (url) => (url.includes("p=1")
      ? { page: 1, pageSize: 100, total: 250, rows: [row], source: "live", mode: "full", modeVerified: true }
      : null),
    logsBody: { page: 2, pageSize: 100, total: 250, rows: [null], source: "live" },
  };
  const env = await bootApp({ routes: makeRoutes(control), profiles: [PROFILE], activeId: PROFILE_ID });
  try {
    await waitFor(() => env.el("log-list").textContent.length > 0, { label: "首屏明细" });
    assert.equal(env.el("pager").hidden, false, "首屏成功展示分页");
    await env.click("next-btn");
    await waitFor(() => /无法识别的内容/.test(env.el("logs-status").textContent), { label: "坏响应报错" });
    assert.equal(env.el("coverage-note").textContent, "", "清掉旧覆盖说明");
    assert.equal(env.el("pager").hidden, true, "隐藏分页");
    assert.equal(env.fetchCalls.filter((c) => c.url.includes("p=3")).length, 0, "坏响应后不发 p=3");
  } finally {
    await env.dispose();
  }
});

test("行为：按日筛选坏 200 → 清覆盖说明、隐藏分页、禁用导出（不回落到 live）", async () => {
  const control = {};
  const env = await bootApp({ routes: makeRoutes(control) });
  try {
    await env.submitConnect(SITE, SK);
    await waitFor(() => env.el("log-list").textContent.length > 0, { label: "首屏明细" });
    assert.equal(env.el("export-btn").disabled, false, "首屏成功后导出可用");
    control.logsBody = { page: 1, pageSize: 100, total: 5, rows: [null], source: "live" };
    // 这是故意拼的坏响应：rows 含 null 已足以验形拒绝；source:"live" 也不是按日契约值
    // （轮 19 起按日只接受 cache/none/error），两条都会走同一个坏 200 收口。
    env.el("day-input").value = todayStr();
    await env.el("log-filter").dispatch("submit", { preventDefault() {} });
    await waitFor(() => /无法识别的内容/.test(env.el("logs-status").textContent), { label: "筛选坏响应报错" });
    assert.equal(env.el("coverage-note").textContent, "", "清掉旧覆盖说明");
    assert.equal(env.el("pager").hidden, true, "隐藏分页");
    assert.equal(env.el("export-btn").disabled, true, "按日筛选失败不得回落 live 并放开导出");
  } finally {
    await env.dispose();
  }
});

test("行为：慢速态显示已结算的失败来源（额度未能更新 + 趋势更新较慢）", async () => {
  const control = { quotaStatus: 500, quotaError: "timeout" };
  let releaseTrend;
  control.trendGate = new Promise((r) => { releaseTrend = r; });
  const env = await bootApp({
    routes: makeRoutes(control),
    profiles: [PROFILE],
    activeId: PROFILE_ID,
    beforeImport: ({ storage }) => seedSnapshot(storage),
  });
  try {
    await waitFor(() => env.fetchCalls.some((c) => c.url.startsWith("/api/quota")), { label: "额度请求" });
    for (let i = 0; i < 10; i++) await flush(); // 额度失败已结算，趋势仍挂起
    assert.match(env.note(), /正在更新/);
    env.clock.advance(30_000);
    assert.match(env.note(), /额度未能更新/, "慢速态必须带上已结算的失败来源");
    assert.match(env.note(), /更新较慢/);
    assert.ok(!env.note().includes("更新失败"), "还有来源在途：不得断言整体失败");
    releaseTrend();
    await waitFor(() => env.note().includes("更新失败"), { label: "趋势返回后按真实结果收口" });
    assert.match(env.note(), /额度未能更新/, "趋势成功只恢复自己，额度失败仍在");
  } finally {
    releaseTrend();
    await env.dispose();
  }
});

test("行为：请求 45 秒超时 → fetch 被中止并按失败结算该来源", async () => {
  const control = {};
  let releaseQuota;
  control.quotaGate = new Promise((r) => { releaseQuota = r; });
  control.quotaGateAbort = true;
  const env = await bootApp({
    routes: makeRoutes(control),
    profiles: [PROFILE],
    activeId: PROFILE_ID,
    beforeImport: ({ storage }) => seedSnapshot(storage),
  });
  try {
    await waitFor(() => env.note().includes("正在更新"), { label: "首屏提示" });
    env.clock.advance(45_000);
    await waitFor(() => env.note().includes("额度未能更新"), { label: "超时结算为失败" });
    assert.match(env.note(), /更新失败/);
    assert.ok(!env.note().includes("趋势"), "其余来源正常结算，不陪绑失败");
    assert.equal(env.el("q-name").textContent, "seeded", "首屏 keepSnapshot：超时也保留旧额度");
    assert.equal(env.fetchCalls.filter((c) => c.url.startsWith("/api/quota")).length, 1, "超时不重试");
  } finally {
    releaseQuota();
    await env.dispose();
  }
});

test("行为：响应头到了但 body 挂住 → 45 秒截止时间同样按超时结算", async () => {
  const control = { quotaJsonHang: true };
  const env = await bootApp({
    routes: makeRoutes(control),
    profiles: [PROFILE],
    activeId: PROFILE_ID,
    beforeImport: ({ storage }) => seedSnapshot(storage),
  });
  try {
    await waitFor(() => env.note().includes("正在更新"), { label: "首屏提示" });
    env.clock.advance(45_000);
    await waitFor(() => env.note().includes("额度未能更新"), { label: "body 挂起也要超时结算" });
    assert.equal(env.el("q-name").textContent, "seeded", "旧额度保留");
  } finally {
    await env.dispose();
  }
});

test("行为：断开与重复首屏只留一只看门狗定时器", async () => {
  const control = {};
  let releaseQuota, releaseLogs, releaseTrend;
  control.quotaGate = new Promise((r) => { releaseQuota = r; });
  control.logsGate = new Promise((r) => { releaseLogs = r; });
  control.trendGate = new Promise((r) => { releaseTrend = r; });
  const env = await bootApp({
    routes: makeRoutes(control),
    profiles: [PROFILE],
    activeId: PROFILE_ID,
    beforeImport: ({ storage }) => seedSnapshot(storage),
  });
  const watchdogs = () => env.clock.pendingDelays().filter((ms) => ms === 30_000).length;
  try {
    await waitFor(() => env.note().includes("正在更新"), { label: "首屏提示" });
    assert.equal(watchdogs(), 1, "首屏只有一只看门狗");
    await env.click("disconnect-btn");
    assert.equal(watchdogs(), 0, "断开必须清掉看门狗");
    await env.submitConnect(SITE, SK);
    await waitFor(() => env.note().includes("正在更新"), { label: "重连后的首屏提示" });
    assert.equal(watchdogs(), 1, "重复首屏替换旧看门狗，不叠加");
  } finally {
    releaseQuota(); releaseLogs(); releaseTrend();
    await env.dispose();
  }
});

test("行为：已连接时再次连接 → 新的首屏看门狗替换旧的，不叠加", async () => {
  const control = {};
  let releaseQuota, releaseLogs, releaseTrend;
  control.quotaGate = new Promise((r) => { releaseQuota = r; });
  control.logsGate = new Promise((r) => { releaseLogs = r; });
  control.trendGate = new Promise((r) => { releaseTrend = r; });
  const env = await bootApp({
    routes: makeRoutes(control),
    profiles: [PROFILE],
    activeId: PROFILE_ID,
    beforeImport: ({ storage }) => seedSnapshot(storage),
  });
  const watchdogs = () => env.clock.pendingDelays().filter((ms) => ms === 30_000).length;
  try {
    await waitFor(() => env.note().includes("正在更新"), { label: "首屏提示" });
    assert.equal(watchdogs(), 1, "首屏只有一只看门狗");
    // 已连接时再次连接：成功路径直接 beginSnapshotFirstScreen，不经过 hideSnapshotNote。
    await env.submitConnect(SITE, SK);
    await waitFor(() => env.note().includes("正在更新"), { label: "第二次首屏提示" });
    assert.equal(watchdogs(), 1, "重复 beginSnapshotFirstScreen 必须替换旧看门狗");
  } finally {
    releaseQuota(); releaseLogs(); releaseTrend();
    await env.dispose();
  }
});

test("环境：dispose 取消在途请求并清理计时器", async () => {
  const control = {};
  let release;
  control.quotaGate = new Promise((r) => { release = r; });
  const env = await bootApp({
    routes: makeRoutes(control),
    profiles: [PROFILE],
    activeId: PROFILE_ID,
    beforeImport: ({ storage }) => seedSnapshot(storage),
  });
  await waitFor(() => env.fetchCalls.some((c) => c.url.startsWith("/api/quota")), { label: "额度请求" });
  assert.ok(env.clock.pending() > 0, "在途请求挂着截止时间定时器");
  await env.dispose();
  assert.equal(env.clock.pending(), 0, "dispose 后假计时器清空");
  assert.match(env.note(), /额度未能更新/, "dispose 掐断在途请求，应用按失败结算后才还原全局");
  release();
  await flush();
});

test("环境：dispose 取消挂起的响应体读取", async () => {
  const control = { quotaJsonHang: true };
  const env = await bootApp({
    routes: makeRoutes(control),
    profiles: [PROFILE],
    activeId: PROFILE_ID,
    beforeImport: ({ storage }) => seedSnapshot(storage),
  });
  await waitFor(() => env.fetchCalls.some((c) => c.url.startsWith("/api/quota")), { label: "额度请求" });
  await env.dispose();
  assert.equal(env.clock.pending(), 0);
  assert.match(env.note(), /额度未能更新/, "body 挂住的请求也被 dispose 掐断并结算");
});

test("行为：逐日回退的迟到 full 汇总在模式切到 limited 后不写入", async () => {
  const control = { trendStatus: 404, trendError: "not_found" };
  let releaseSummary;
  control.summaryGate = new Promise((r) => { releaseSummary = r; });
  const env = await bootApp({ routes: makeRoutes(control) });
  try {
    await env.submitConnect(SITE, SK);
    await waitFor(() => env.fetchCalls.some((c) => c.url.startsWith("/api/summary")), { label: "逐日请求" });
    // 逐日请求挂起期间把会话切到 limited（明细响应带已验证的 limited）。
    control.logsMode = "limited";
    await env.el("log-filter").dispatch("submit", { preventDefault() {} });
    await waitFor(() => env.el("mode-label").textContent === "仅最近 1000 条", { label: "模式切换" });
    control.summaryPlan = Array.from({ length: 3 }, () => ({
      build: (day) => ({ ...trendEntry(day, 7), mode: "full", modeVerified: false }),
    }));
    control.summaryMode = "limited"; // 计划用完后（重载）返回 limited 成功
    releaseSummary();
    await waitFor(() => {
      const snap = readSnap(env);
      return Boolean(snap) && snap.trendAt > 0 && snap.trendDays === 7;
    }, { label: "重载后写 limited 趋势区块" });
    await settleTrend(env);
    const snap = readSnap(env);
    assert.equal(trendCount(snap), 7);
    for (const entry of Object.values(snap.trend)) {
      assert.equal(entry.coverage.scope, "recent_1000", "迟到的 full 汇总不得混进 limited 区块");
    }
  } finally {
    releaseSummary();
    await env.dispose();
  }
});

// ---- 轮 8：重载预算 / 模式代际 / 超时预算 / 窗口冻结 ----

test("行为：limited 会话持续收到 full 未验证响应 → 重载预算只放一次，之后失败收口", async () => {
  const control = { sessionMode: "limited", logsMode: "limited", trendMode: "full", trendModeVerified: false };
  const env = await bootApp({ routes: makeRoutes(control) });
  try {
    await env.submitConnect(SITE, SK);
    await settleTrend(env);
    const trendCalls = env.fetchCalls.filter((c) => c.url.startsWith("/api/trend")).length;
    assert.equal(trendCalls, 2, "首轮 + 一次重载；预算用尽后不得再发");
    assert.equal(env.el("trend-progress").textContent, "", "不能停在加载中");
    assert.match(env.el("trend-note").textContent, /本次刷新失败/, "按失败收口并标注");
    assert.equal(env.fetchCalls.filter((c) => c.url.startsWith("/api/summary")).length, 0, "模式冲突不触发逐日补齐");
    assert.equal(readSnap(env)?.trendAt || 0, 0, "冲突数据不写趋势区块");
  } finally {
    await env.dispose();
  }
});

test("行为：not_found 回退 + 逐日模式冲突 → 请求次数有界并按失败收口", async () => {
  const control = {
    sessionMode: "limited", logsMode: "limited", trendStatus: 404, trendError: "not_found",
    summaryMode: "full", summaryVerified: false,
  };
  const env = await bootApp({ routes: makeRoutes(control) });
  try {
    await env.submitConnect(SITE, SK);
    await waitFor(() => env.fetchCalls.some((c) => c.url.startsWith("/api/summary")), { label: "逐日回退请求" });
    await settleTrend(env);
    assert.equal(env.fetchCalls.filter((c) => c.url.startsWith("/api/trend")).length, 2, "批量 1 + 重载 1");
    const summaryCalls = env.fetchCalls.filter((c) => c.url.startsWith("/api/summary")).length;
    assert.ok(summaryCalls >= 7 && summaryCalls <= 14, `逐日请求必须有界（实际 ${summaryCalls} 次）`);
    assert.equal(env.el("trend-progress").textContent, "");
    assert.match(env.el("trend-note").textContent, /本次刷新失败/);
  } finally {
    await env.dispose();
  }
});

test("行为：429 重试耗尽与 401 都不触发模式重载", async () => {
  // 429：首轮 + 一次重试都限流；退避后仍失败，不得再因 modeDirty 重发第三批。
  const control429 = {
    trendPlan: [
      { status: 429, error: "rate_limited" },
      { status: 429, error: "rate_limited" },
    ],
  };
  const env429 = await bootApp({ routes: makeRoutes(control429) });
  try {
    await env429.submitConnect(SITE, SK);
    await waitFor(() => env429.fetchCalls.some((c) => c.url.startsWith("/api/trend")), { label: "首轮批量" });
    for (let i = 0; i < 3; i++) { env429.clock.advance(6_000); await flush(); } // 放行 429 退避
    await settleTrend(env429);
    assert.equal(env429.fetchCalls.filter((c) => c.url.startsWith("/api/trend")).length, 2, "429 只重试一次，不再重载");
    assert.equal(env429.el("trend-progress").textContent, "");
  } finally {
    await env429.dispose();
  }
  // 401：致命错误直接收口，不重发。
  const control401 = { trendPlan: [{ status: 401, error: "unauthorized" }] };
  const env401 = await bootApp({ routes: makeRoutes(control401) });
  try {
    await env401.submitConnect(SITE, SK);
    await settleTrend(env401);
    assert.equal(env401.fetchCalls.filter((c) => c.url.startsWith("/api/trend")).length, 1, "fatal 不重载");
    assert.equal(env401.el("trend-progress").textContent, "");
  } finally {
    await env401.dispose();
  }
});

test("行为：迟到的 full+modeVerified 整包不回滚 limited（旧代际作废）", async () => {
  const control = {};
  let releaseTrend;
  control.trendGate = new Promise((r) => { releaseTrend = r; });
  const today = todayStr();
  const env = await bootApp({ routes: makeRoutes(control) });
  try {
    await env.submitConnect(SITE, SK);
    await waitFor(() => env.fetchCalls.some((c) => c.url.startsWith("/api/trend")), { label: "批量请求" });
    control.logsMode = "limited";
    await env.el("log-filter").dispatch("submit", { preventDefault() {} });
    await waitFor(() => env.el("mode-label").textContent === "仅最近 1000 条", { label: "模式切到 limited" });
    // 迟到整包自称 full 且 modeVerified:true：旧代际响应，既不能升级模式，也不能写入。
    control.trendPlan = [
      { build: () => ({ ...trendBody(7, today), mode: "full", modeVerified: true }) },
      { build: () => limitedTrendBody(7, today) },
    ];
    releaseTrend();
    await waitFor(() => (readSnap(env)?.trendAt || 0) > 0 && readSnap(env).trendDays === 7, { label: "重载后写区块" });
    await settleTrend(env);
    assert.equal(env.el("mode-label").textContent, "仅最近 1000 条", "数据响应不得把 limited 升回 full");
    for (const entry of Object.values(readSnap(env).trend)) {
      assert.equal(entry.coverage.scope, "recent_1000", "回滚的 full 数据不得混入快照");
    }
  } finally {
    releaseTrend();
    await env.dispose();
  }
});

test("行为：批量在途时模式切到 limited → 旧代际整包作废、不渲染不计数", async () => {
  const control = {};
  const today = todayStr();
  let releaseTrend, releaseLogs;
  control.trendGate = new Promise((r) => { releaseTrend = r; });
  control.logsGate = new Promise((r) => { releaseLogs = r; });
  const env = await bootApp({ routes: makeRoutes(control), profiles: [PROFILE], activeId: PROFILE_ID });
  try {
    await waitFor(() => env.fetchCalls.some((c) => c.url.startsWith("/api/trend")), { label: "批量请求" });
    // 批量在途时，明细响应把会话切到 limited（verified）：模式代际推进。
    control.logsBody = { ...logsPayload(), mode: "limited", limitedReason: "token_unavailable", modeVerified: true };
    releaseLogs();
    await waitFor(() => env.el("token-banner").hidden === false, { label: "会话切到 limited（横幅可见）" });
    // 批量响应自称 limited+verified（与当前一致），但它是在 full 会话下请求的：整条作废。
    // 重载拿到未验证的 full（旧缓存口径）：不升级、口径冲突，按预算收口。
    control.trendPlan = [{ build: () => limitedTrendBody(7, today) }];
    control.trendMode = "full";
    control.trendModeVerified = false;
    releaseTrend();
    await waitFor(() => env.fetchCalls.filter((c) => c.url.startsWith("/api/trend")).length >= 2, { label: "预算重载" });
    await settleTrend(env);
    assert.equal(env.fetchCalls.filter((c) => c.url.startsWith("/api/trend")).length, 2, "作废后按预算重载一次");
    assert.match(env.el("trend-total").textContent, /已加载 0\/7 天/, "旧代际整包不得渲染或计数");
  } finally {
    releaseTrend();
    releaseLogs();
    await env.dispose();
  }
});

test("行为：limited 会话里缺 mode 的趋势响应不可验证，不写入", async () => {
  const control = { sessionMode: "limited", logsMode: "limited", trendNoMode: true };
  const env = await bootApp({ routes: makeRoutes(control) });
  try {
    await env.submitConnect(SITE, SK);
    await settleTrend(env);
    assert.equal(env.fetchCalls.filter((c) => c.url.startsWith("/api/trend")).length, 2, "首轮 + 一次重载");
    assert.equal(readSnap(env)?.trendAt || 0, 0, "缺 mode 的响应不得写入趋势区块");
    assert.match(env.el("trend-note").textContent, /本次刷新失败/);
  } finally {
    await env.dispose();
  }
});

// 用可控的「现在」替换全局 Date：只改无参构造与 Date.now()，其余照旧。
function installFakeNow(ref) {
  const RealDate = globalThis.Date;
  class FakeDate extends RealDate {
    constructor(...args) { super(...(args.length ? args : [ref.now])); }
    static now() { return ref.now; }
  }
  globalThis.Date = FakeDate;
  return () => { globalThis.Date = RealDate; };
}

test("行为：26 秒的连接在 45 秒预算内正常成功", async () => {
  const control = {};
  let releaseSession;
  control.sessionGate = new Promise((r) => { releaseSession = r; });
  const env = await bootApp({ routes: makeRoutes(control) });
  try {
    const pending = env.submitConnect(SITE, SK);
    await waitFor(() => env.fetchCalls.some((c) => c.url === "/api/session"), { label: "会话请求" });
    env.clock.advance(26_000);
    releaseSession();
    await pending;
    await waitFor(() => env.el("screen-dash").hidden === false && env.el("q-name").textContent === "key-1", { label: "连接成功" });
    assert.equal(env.el("snapshot-note").hidden, true, "26 秒不是超时：不应出现任何失败提示");
  } finally {
    releaseSession();
    await env.dispose();
  }
});

test("行为：21 秒的趋势批量请求成功并落盘", async () => {
  const control = {};
  let releaseTrend;
  control.trendGate = new Promise((r) => { releaseTrend = r; });
  const env = await bootApp({ routes: makeRoutes(control) });
  try {
    await env.submitConnect(SITE, SK);
    await waitFor(() => env.fetchCalls.some((c) => c.url.startsWith("/api/trend")), { label: "批量请求" });
    env.clock.advance(21_000);
    releaseTrend();
    await waitFor(() => (readSnap(env)?.trendAt || 0) > 0, { label: "趋势落盘" });
    assert.match(env.el("trend-total").textContent, /已加载 7\/7 天/);
    assert.equal(env.fetchCalls.filter((c) => c.url.startsWith("/api/summary")).length, 0, "21 秒不是超时：不触发逐日补齐");
  } finally {
    releaseTrend();
    await env.dispose();
  }
});

test("行为：21 秒的导出页请求成功", async () => {
  const control = {};
  let releaseExport;
  control.exportGate = new Promise((r) => { releaseExport = r; });
  const realCreate = URL.createObjectURL;
  const realRevoke = URL.revokeObjectURL;
  URL.createObjectURL = () => "blob:test";
  URL.revokeObjectURL = () => {};
  const env = await bootApp({ routes: makeRoutes(control) });
  try {
    await env.submitConnect(SITE, SK);
    await waitFor(() => env.el("q-name").textContent === "key-1", { label: "连接完成" });
    await waitFor(() => env.el("export-btn").disabled === false, { label: "导出可用" });
    const pending = env.click("export-btn");
    await waitFor(() => env.fetchCalls.some((c) => c.url.startsWith("/api/export")), { label: "导出请求" });
    env.clock.advance(21_000);
    releaseExport();
    await pending;
    assert.match(env.el("export-status").textContent, /完成：1 行/, "21 秒不是超时：导出成功");
  } finally {
    URL.createObjectURL = realCreate;
    URL.revokeObjectURL = realRevoke;
    releaseExport();
    await env.dispose();
  }
});

test("行为：21 秒的分组 PUT 成功；超时后读回核对（保持 busy、两次读回）", async () => {
  // A：21 秒内返回成功
  const controlA = {};
  let releasePutA;
  controlA.groupPutGate = new Promise((r) => { releasePutA = r; });
  const envA = await bootApp({ routes: makeRoutes(controlA), profiles: [PROFILE_ACCESS], activeId: PROFILE_ID });
  try {
    await waitFor(() => envA.el("q-name").textContent === "key-1", { label: "连接完成 A" });
    await envA.click("group-manage");
    await waitFor(() => envA.document.querySelectorAll('input[name="group-choice"]').length === 2, { label: "分组列表 A" });
    selectGroup(envA, "vip");
    const pending = envA.click("group-apply");
    await waitFor(() => envA.fetchCalls.some((c) => c.url === "/api/group"), { label: "分组 PUT A" });
    envA.clock.advance(21_000);
    releasePutA();
    await pending;
    await waitFor(() => envA.el("group-status").textContent.includes("已切换到 vip"), { label: "分组成功 A" });
  } finally {
    releasePutA();
    await envA.dispose();
  }
  // B：PUT 挂到 45 秒超时，但上游实际已写入（第一次读回就显示 vip）→ 按成功展示
  await runGroupTimeoutCase({ appliedUpstream: true });
  // C：两次读回都是原分组 → 明确的「无法确认」，不能复用 PUT 超时文案
  await runGroupTimeoutCase({ appliedUpstream: false });
  // D：第一次读回是原分组（PUT 迟到），等 2 秒后上游已生效 → 第二次读回确认，按成功展示
  await runGroupTimeoutCase({ appliedUpstream: false, lateWrite: true });
});

function selectGroup(env, name) {
  for (const radio of env.document.querySelectorAll('input[name="group-choice"]')) {
    radio.checked = radio.value === name;
  }
}

async function runGroupTimeoutCase({ appliedUpstream = false, lateWrite = false }) {
  const control = { groupsCurrent: "default" };
  let releasePut, releaseGroups;
  control.groupPutGate = new Promise((r) => { releasePut = r; });
  control.groupPutGateAbort = true;
  const env = await bootApp({ routes: makeRoutes(control), profiles: [PROFILE_ACCESS], activeId: PROFILE_ID });
  try {
    await waitFor(() => env.el("q-name").textContent === "key-1", { label: "连接完成" });
    await env.click("group-manage");
    await waitFor(() => env.document.querySelectorAll('input[name="group-choice"]').length === 2, { label: "分组列表" });
    const groupsCallsBefore = env.fetchCalls.filter((c) => c.url === "/api/groups").length;
    // 读回 GET 挂住：PUT 超时后、读回返回前，观察核对期间的 busy 状态。
    control.groupsGate = new Promise((r) => { releaseGroups = r; });
    selectGroup(env, "vip");
    const pending = env.click("group-apply");
    await waitFor(() => env.fetchCalls.some((c) => c.url === "/api/group"), { label: "分组 PUT" });
    // 模拟上游其实已写入成功：超时后的读回会看到 vip 是当前分组。
    if (appliedUpstream) control.groupsCurrent = "vip";
    env.clock.advance(45_000);
    await waitFor(() => env.fetchCalls.filter((c) => c.url === "/api/groups").length > groupsCallsBefore, { label: "读回 GET" });
    // PUT 已中止，但读回核对期间必须保持 busy：apply 与单选都锁着。
    assert.equal(env.el("group-apply").disabled, true, "读回核对期间 apply 必须保持禁用");
    for (const radio of env.document.querySelectorAll('input[name="group-choice"]')) {
      assert.equal(radio.disabled, true, "读回核对期间单选必须保持禁用");
    }
    releaseGroups();
    if (lateWrite) {
      // 第一次读回返回旧分组 → 等 2 秒的第二次读回期间上游写入才生效。
      await waitFor(() => env.clock.pendingDelays().includes(2000), { label: "二次读回等待" });
      control.groupsCurrent = "vip";
      env.clock.advance(2000);
    } else if (!appliedUpstream) {
      await waitFor(() => env.clock.pendingDelays().includes(2000), { label: "二次读回等待" });
      env.clock.advance(2000);
    }
    await pending;
    const groupsCallsAfter = env.fetchCalls.filter((c) => c.url === "/api/groups").length;
    assert.ok(groupsCallsAfter > groupsCallsBefore, "超时后必须读回当前分组核对");
    if (appliedUpstream || lateWrite) {
      assert.match(env.el("group-status").textContent, /已切换到 vip/, "读回确认已切换：按成功展示");
      // apply 因「选中分组 === 当前分组」而禁用是正常语义；busy 复位看单选是否解锁。
      for (const radio of env.document.querySelectorAll('input[name="group-choice"]')) {
        assert.equal(radio.disabled, false, "确认成功后单选恢复可用");
      }
    } else {
      assert.match(env.el("group-status").textContent, /写入超时，且暂时无法确认当前分组，请稍后刷新分组列表确认。/, "两次读回都未确认：明确说无法确认");
      assert.ok(!env.el("group-status").textContent.includes("上游响应超时"), "核对失败不能复用 PUT 超时文案");
      assert.equal(env.el("group-apply").disabled, false, "无法确认时 busy 也要复位");
      for (const radio of env.document.querySelectorAll('input[name="group-choice"]')) {
        assert.equal(radio.disabled, false, "无法确认时单选恢复可用");
      }
      // 恰好两次读回：第一次立即、第二次 2 秒后（不多打）。
      assert.equal(groupsCallsAfter - groupsCallsBefore, 2, "未确认时只读回两次");
    }
  } finally {
    releasePut();
    if (releaseGroups) releaseGroups();
    await env.dispose();
  }
}

test("行为：429 + Retry-After + 挂起 body → 按限流退避重试，不判超时、不逐日补齐", async () => {
  const control = {};
  const today = todayStr();
  control.trendPlan = [
    { status: 429, error: "rate_limited", retryAfter: 4, hangBody: true },
    { build: () => trendBody(7, today) },
  ];
  const env = await bootApp({ routes: makeRoutes(control) });
  try {
    await env.submitConnect(SITE, SK);
    await waitFor(() => env.fetchCalls.some((c) => c.url.startsWith("/api/trend")), { label: "批量请求" });
    // 读体挂到 60 秒批量截止：仍应按 429 + Retry-After 分类，而不是 timeout。
    env.clock.advance(60_000);
    await waitFor(() => env.clock.pendingDelays().some((ms) => ms > 0 && ms <= 5_000), { label: "429 退避定时器" });
    env.clock.advance(5_000);
    await waitFor(() => (readSnap(env)?.trendAt || 0) > 0, { label: "重试成功落盘" });
    assert.equal(env.fetchCalls.filter((c) => c.url.startsWith("/api/summary")).length, 0, "限流不逐日补齐");
    assert.equal(env.fetchCalls.filter((c) => c.url.startsWith("/api/trend")).length, 2, "只重试一次");
  } finally {
    await env.dispose();
  }
});

test("行为：快照里只有旧 offset 条目 → 不显示误导性的缓存提示（过滤器是唯一变量）", async () => {
  const today = todayStr();
  const control = {};
  let releaseTrend;
  control.trendGate = new Promise((r) => { releaseTrend = r; });
  const env = await bootApp({
    routes: makeRoutes(control),
    profiles: [PROFILE],
    activeId: PROFILE_ID,
    beforeImport: ({ storage }) => {
      seedSnapshot(storage);
      const snap = JSON.parse(storage.getItem(SNAPSHOT_KEY));
      // trendAt/savedAt 保持新鲜（快照本身可读、趋势区块不过期），只把趋势条目换成旧
      // offset 键，额度/明细/倍率置空：过滤器是唯一能让「无可恢复内容」成立的因素。
      // 若这里把 trendAt 归零，snapshotUsable 会整块丢掉趋势，过滤器根本走不到。
      const trend = {};
      for (const day of dayRange(7, today)) {
        trend[trendEntryKey(day, dayOffsetMin(day) - 60)] = {
          day, quota: 10, usd: 0.00001, complete: true, source: "live", syncedAt: Math.floor(Date.now() / 1000),
        };
      }
      snap.trend = trend;
      snap.quota = null; snap.logs = null; snap.ratios = null;
      snap.quotaAt = 0; snap.logsAt = 0; snap.ratiosAt = 0;
      storage.setItem(SNAPSHOT_KEY, JSON.stringify(snap));
    },
  });
  try {
    await waitFor(() => env.fetchCalls.some((c) => c.url.startsWith("/api/trend")), { label: "首屏请求" });
    assert.equal(env.note(), "", "没有可恢复内容：不显示「显示上次缓存」");
    assert.equal(env.el("snapshot-note").hidden, true);
    assert.equal(env.el("trend-total").textContent, "", "旧 offset 条目不得恢复成图表");
    assert.equal(env.el("trend-chart").childNodes.length, 0, "不得画柱子");
  } finally {
    releaseTrend();
    await env.dispose();
  }
});

test("行为：请求途中改时区 → 旧窗口响应不写快照，按新窗口重载一次", async () => {
  const control = {};
  let releaseTrend;
  control.trendGate = new Promise((r) => { releaseTrend = r; });
  const env = await bootApp({ routes: makeRoutes(control), profiles: [PROFILE], activeId: PROFILE_ID });
  const realOffset = Date.prototype.getTimezoneOffset;
  try {
    await waitFor(() => env.fetchCalls.some((c) => c.url.startsWith("/api/trend")), { label: "批量请求" });
    const firstUrl = env.fetchCalls.find((c) => c.url.startsWith("/api/trend")).url;
    const firstOffsets = new URL(firstUrl, "http://local").searchParams.get("offsets").split(",").map(Number);
    // 批量在途时把本地时区拨快 60 分钟：旧窗口的响应回来后窗口对不上，本轮不得落盘。
    Date.prototype.getTimezoneOffset = function patched() { return realOffset.call(this) - 60; };
    releaseTrend();
    await waitFor(() => env.fetchCalls.filter((c) => c.url.startsWith("/api/trend")).length >= 2, { label: "新窗口重载" });
    await waitFor(() => (readSnap(env)?.trendAt || 0) > 0, { label: "新窗口落盘" });
    const trendCalls = env.fetchCalls.filter((c) => c.url.startsWith("/api/trend"));
    assert.equal(trendCalls.length, 2, "预算 1：只重载一次");
    const secondOffsets = new URL(trendCalls[1].url, "http://local").searchParams.get("offsets").split(",").map(Number);
    assert.deepEqual(secondOffsets, firstOffsets.map((v) => v + 60), "重载必须用新时区的逐日偏移");
    const snap = readSnap(env);
    assert.ok(trendCount(snap) > 0);
    for (const [key, entry] of Object.entries(snap.trend)) {
      assert.equal(key, trendEntryKey(entry.day, dayOffsetMin(entry.day)), "快照只允许当前时区的键");
    }
  } finally {
    Date.prototype.getTimezoneOffset = realOffset;
    releaseTrend();
    await env.dispose();
  }
});

test("行为：跨午夜返回的批量响应不串天，按新窗口重载一次", async () => {
  const ref = { now: new Date(2026, 11, 9, 23, 59, 30).getTime() };
  const restoreNow = installFakeNow(ref);
  const control = {};
  let releaseTrend;
  control.trendGate = new Promise((r) => { releaseTrend = r; });
  const env = await bootApp({ routes: makeRoutes(control), profiles: [PROFILE], activeId: PROFILE_ID });
  try {
    await waitFor(() => env.fetchCalls.some((c) => c.url.startsWith("/api/trend")), { label: "批量请求" });
    const firstUrl = env.fetchCalls.find((c) => c.url.startsWith("/api/trend")).url;
    assert.ok(firstUrl.includes("end=2026-12-09"), "第一轮锚在 12-09");
    // 响应回来前跨过午夜：旧窗口（end=12-09）的数据不能写进 12-10 的快照。
    ref.now = new Date(2026, 11, 10, 0, 0, 30).getTime();
    releaseTrend();
    await waitFor(() => env.fetchCalls.filter((c) => c.url.startsWith("/api/trend")).length >= 2, { label: "新窗口重载" });
    await waitFor(() => (readSnap(env)?.trendAt || 0) > 0, { label: "新窗口落盘" });
    const trendCalls = env.fetchCalls.filter((c) => c.url.startsWith("/api/trend"));
    assert.equal(trendCalls.length, 2, "预算 1：只重载一次");
    assert.ok(trendCalls[1].url.includes("end=2026-12-10"), "重载必须锚在新的一天");
    const snap = readSnap(env);
    assert.equal(snap.today, "2026-12-10", "快照的 today 用重载后的窗口");
    const days = Object.values(snap.trend).map((e) => e.day).sort();
    assert.equal(days[days.length - 1], "2026-12-10", "最新一天是 12-10");
    assert.equal(days.length, 7);
  } finally {
    restoreNow();
    releaseTrend();
    await env.dispose();
  }
});

test("行为：手动刷新趋势失败 → 旧图保留并标注「本次刷新失败」，成功清除", async () => {
  const control = {};
  const env = await bootApp({ routes: makeRoutes(control) });
  try {
    await env.submitConnect(SITE, SK);
    await waitFor(() => (readSnap(env)?.trendAt || 0) > 0, { label: "首屏趋势落盘" });
    assert.ok(!env.el("trend-note").textContent.includes("本次刷新失败"));
    assert.match(env.el("trend-note").textContent, /今天为实时数据/);
    control.trendStatus = 401;
    control.trendError = "unauthorized";
    await env.rangeButton(7).click();
    await waitFor(() => env.el("trend-note").textContent.includes("本次刷新失败"), { label: "失败注记" });
    assert.match(env.el("trend-note").textContent, /本次刷新失败（\d{2}-\d{2} \d{2}:\d{2}:\d{2}），显示上次数据/, "一天都没刷新：时间属于失败，显示上次数据");
    assert.match(env.el("trend-total").textContent, /已加载 7\/7 天/, "旧图保留");
    assert.ok(!env.el("trend-note").textContent.includes("今天为实时数据"), "刷新失败时不得声称实时");
    control.trendStatus = null;
    await env.rangeButton(7).click();
    await waitFor(() => !env.el("trend-note").textContent.includes("本次刷新失败"), { label: "成功后清除失败注记" });
  } finally {
    await env.dispose();
  }
});

// ---- 修复轮 9 ----

test("行为：跨午夜 + 逐日 429 重试成功 → 不用冻结的旧 today 保存，按新窗口重载", async () => {
  const ref = { now: new Date(2026, 11, 9, 23, 59, 50).getTime() };
  const restoreNow = installFakeNow(ref);
  const control = {};
  let releaseReload;
  control.trendPlan = [{ status: 404, error: "not_found" }]; // 旧 Worker：回退逐日
  control.summaryPlan = [{ status: 429, error: "rate_limited" }]; // 第一天 429，重试成功
  const env = await bootApp({ routes: makeRoutes(control), profiles: [PROFILE], activeId: PROFILE_ID });
  try {
    await waitFor(() => env.fetchCalls.some((c) => c.url.startsWith("/api/summary")), { label: "逐日请求" });
    await waitFor(() => env.clock.pendingDelays().includes(1500), { label: "429 退避定时器" });
    // 429 退避 1.5 秒期间跨过午夜；重试成功后本轮窗口已失效。
    ref.now = new Date(2026, 11, 10, 0, 0, 30).getTime();
    control.trendGate = new Promise((r) => { releaseReload = r; }); // 挂住新窗口重载
    env.clock.advance(1500);
    await waitFor(() => env.fetchCalls.filter((c) => c.url.startsWith("/api/trend")).length >= 2, { label: "新窗口重载" });
    const reloadCall = env.fetchCalls.filter((c) => c.url.startsWith("/api/trend"))[1];
    assert.ok(reloadCall.url.includes("end=2026-12-10"), "重载锚在新的一天");
    // 重载完成前：旧窗口数据不得以任何 today 落盘，也不得声称「今天为实时数据」。
    assert.equal(readSnap(env)?.trendAt || 0, 0, "旧窗口数据不得以任何 today 保存");
    assert.ok(!env.el("trend-note").textContent.includes("今天为实时数据"), "旧窗口不得声称实时");
    releaseReload();
    await waitFor(() => (readSnap(env)?.trendAt || 0) > 0, { label: "新窗口落盘" });
    await settleTrend(env);
    const snap = readSnap(env);
    assert.equal(snap.today, "2026-12-10", "快照 today 用新窗口");
    const days = Object.values(snap.trend).map((e) => e.day).sort();
    assert.equal(days[days.length - 1], "2026-12-10", "最新一天是 12-10");
    assert.equal(days.length, 7);
    assert.ok(!env.el("trend-note").textContent.includes("本次刷新失败"), "重载成功后无失败注记");
  } finally {
    restoreNow();
    if (releaseReload) releaseReload();
    await env.dispose();
  }
});

test("行为：跨午夜后重载也 429 → 不保存旧窗口、提示失败、进度收尾", async () => {
  const ref = { now: new Date(2026, 11, 9, 23, 59, 50).getTime() };
  const restoreNow = installFakeNow(ref);
  const control = {};
  control.trendPlan = [
    { status: 404, error: "not_found" }, // 首轮批量 → 回退逐日
    { status: 429, error: "rate_limited" }, // 重载首试 429
    { status: 429, error: "rate_limited" }, // 重试仍 429
  ];
  control.summaryPlan = [{ status: 429, error: "rate_limited" }]; // 第一天 429，重试成功
  const env = await bootApp({ routes: makeRoutes(control), profiles: [PROFILE], activeId: PROFILE_ID });
  try {
    await waitFor(() => env.fetchCalls.some((c) => c.url.startsWith("/api/summary")), { label: "逐日请求" });
    await waitFor(() => env.clock.pendingDelays().includes(1500), { label: "逐日 429 退避" });
    ref.now = new Date(2026, 11, 10, 0, 0, 30).getTime();
    env.clock.advance(1500);
    await waitFor(() => env.fetchCalls.filter((c) => c.url.startsWith("/api/trend")).length >= 2, { label: "重载请求" });
    // 重载首试 429 → 退避 → 重试仍 429 → 调度器在判断重试上限前又统一暂停一次。
    for (let i = 0; i < 2; i++) {
      await waitFor(() => env.clock.pendingDelays().includes(1500), { label: "重载 429 退避" });
      env.clock.advance(1500);
      await flush();
    }
    await settleTrend(env);
    // 1 次回退（404）+ 重载首试 429 + 重试 1 次 429：之后不得再因窗口/模式重发。
    assert.equal(env.fetchCalls.filter((c) => c.url.startsWith("/api/trend")).length, 3, "重载只重试一次，不再重发");
    assert.equal(readSnap(env)?.trendAt || 0, 0, "旧窗口数据不得以任何 today 保存");
    assert.match(env.el("trend-note").textContent, /本次刷新失败/, "窗口失效且重载失败：提示失败");
    assert.equal(env.el("trend-progress").textContent, "", "进度收尾");
  } finally {
    restoreNow();
    await env.dispose();
  }
});

test("行为：limited 会话收到新请求的 verified full → 升级为 full，按新模式重取趋势", async () => {
  const today = todayStr();
  const control = { sessionMode: "limited", logsMode: "limited" };
  control.trendPlan = [{ build: () => limitedTrendBody(7, today) }]; // 首屏 limited 口径
  const env = await bootApp({ routes: makeRoutes(control) });
  try {
    await env.submitConnect(SITE, SK);
    await settleTrend(env);
    assert.equal(env.el("mode-label").textContent, "仅最近 1000 条");
    // 管理令牌重新配置后，新请求的明细响应带 verified full：允许升级。
    control.logsMode = "full";
    control.logsModeVerified = true;
    const trendCallsBefore = env.fetchCalls.filter((c) => c.url.startsWith("/api/trend")).length;
    await env.el("log-filter").dispatch("submit", { preventDefault() {} });
    await waitFor(() => env.el("mode-label").textContent === "完整历史", { label: "升级为 full" });
    assert.equal(env.el("token-banner").hidden, true, "升级后横幅收起");
    // 升级清掉 limited 口径的旧条目并按新模式重取（新预算，不算重载）。
    await waitFor(() => env.fetchCalls.filter((c) => c.url.startsWith("/api/trend")).length > trendCallsBefore, { label: "新模式重取趋势" });
    await settleTrend(env);
    await waitFor(() => {
      const snap = readSnap(env);
      return Boolean(snap) && snap.mode === "full" && Object.keys(snap.trend || {}).length === 7;
    }, { label: "full 口径趋势落盘" });
    for (const entry of Object.values(readSnap(env).trend)) {
      assert.equal(entry.coverage.scope, "all_history", "升级后趋势按 full 口径重取");
    }
  } finally {
    await env.dispose();
  }
});

test("行为：新请求的 verified limited → 保持 limited，原因更新、按原因展示文案", async () => {
  const control = {};
  const env = await bootApp({ routes: makeRoutes(control) });
  try {
    await env.submitConnect(SITE, SK);
    await settleTrend(env);
    assert.equal(env.el("mode-label").textContent, "完整历史");
    // 新请求的明细响应：verified limited + no_config（管理令牌未配置）。
    control.logsBodyFor = () => ({ ...logsPayload(), mode: "limited", limitedReason: "no_config", modeVerified: true });
    control.trendMode = "limited"; // 升级/降级后的趋势重取也按 limited 口径返回
    await env.el("log-filter").dispatch("submit", { preventDefault() {} });
    await waitFor(() => env.el("mode-label").textContent === "仅最近 1000 条", { label: "降级为 limited" });
    assert.equal(env.el("token-banner").hidden, true, "no_config 不显示管理令牌失效横幅");
    assert.match(env.el("caps-line").textContent, /未配置管理令牌/, "limited 原因更新为未配置管理令牌");
  } finally {
    await env.dispose();
  }
});

test("行为：旧代际的 verified full 明细响应不升级 limited（模式在请求途中已变）", async () => {
  const control = {};
  let releaseLogs;
  control.logsGate = new Promise((r) => { releaseLogs = r; });
  control.trendMode = "limited"; // 趋势响应把会话切到 limited（verified）
  // 轮 10 起旧代际响应会被丢弃并按当前代际重拉：第一次（旧请求）自称 full+verified，
  // 重拉（新请求）按当前 limited 口径返回——升级只可能来自旧响应，才测得到代际守卫。
  let logsCalls = 0;
  control.logsBodyFor = () => {
    logsCalls += 1;
    return logsCalls === 1
      ? { ...logsBody(), mode: "full", modeVerified: true }
      : { ...logsPayload(), mode: "limited", limitedReason: "token_unavailable", modeVerified: true };
  };
  const env = await bootApp({ routes: makeRoutes(control) });
  try {
    await env.submitConnect(SITE, SK);
    await waitFor(() => env.el("mode-label").textContent === "仅最近 1000 条", { label: "趋势响应切到 limited" });
    await settleTrend(env);
    // 明细请求是在 full 会话下发出的（代际旧）；途中模式已被趋势响应切走。
    // 它迟到时自称 full+verified，是旧代际的结果，不得把模式升回去。
    releaseLogs();
    // 明细请求在首屏就发出（fetchCalls 已有记录）：等它的响应真正被处理完
    //（logs-status 从「加载明细…」归零），不能只等请求记录。
    await waitFor(() => env.el("logs-status").textContent === "", { label: "明细响应处理完成" });
    await waitFor(() => env.fetchCalls.filter((c) => c.url.startsWith("/api/logs")).length >= 2, { label: "按当前代际重拉" });
    await waitFor(() => env.el("logs-status").textContent === "", { label: "重拉完成" });
    await flush();
    assert.equal(env.el("mode-label").textContent, "仅最近 1000 条", "旧代际响应不得改写模式");
    // 旧代际响应一旦被误当成新模式，会触发一次「升级后重取」——请求数是最硬的信号：
    // 正确的代际丢弃下首屏只有 1 次批量趋势请求。
    assert.equal(env.fetchCalls.filter((c) => c.url.startsWith("/api/trend")).length, 1, "旧代际响应不得触发模式升级与趋势重取");
  } finally {
    releaseLogs();
    await env.dispose();
  }
});

test("行为：批量 1 天失败且补齐也失败 → 「部分天数刷新失败」，不谎称显示上次数据", async () => {
  const control = {};
  const today = todayStr();
  const failDay = dayRange(7, today)[1]; // 昨天
  const env = await bootApp({
    routes: makeRoutes(control),
    profiles: [PROFILE],
    activeId: PROFILE_ID,
    beforeImport: ({ storage }) => seedSnapshot(storage),
  });
  try {
    await waitFor(() => (readSnap(env)?.trendAt || 0) > 0, { label: "首屏落盘" });
    await settleTrend(env);
    control.trendFailDays = [failDay];
    control.trendFailCode = "timeout";
    control.summaryStatus = 500;
    control.summaryError = "timeout";
    await env.rangeButton(7).click();
    await settleTrend(env);
    assert.match(env.el("trend-note").textContent, /部分天数刷新失败，其余为本次新数据/, "部分刷新：不得说成全是上次数据");
    assert.ok(!env.el("trend-note").textContent.includes("显示上次数据"), "有本次新数据时不得声称显示上次数据");
    assert.ok(!env.el("trend-note").textContent.includes("今天为实时数据"), "失败注记必须抑制实时声明");
    const key = trendEntryKey(failDay, dayOffsetMin(failDay));
    assert.equal(readSnap(env).trend[key].quota, 10, "失败天保留旧值");
  } finally {
    await env.dispose();
  }
});

test("行为：趋势全失败且无任何数据 → 「本次刷新失败，暂无数据」", async () => {
  const control = { trendStatus: 401, trendError: "unauthorized" };
  const env = await bootApp({ routes: makeRoutes(control) });
  try {
    await env.submitConnect(SITE, SK);
    await settleTrend(env);
    assert.match(env.el("trend-note").textContent, /本次刷新失败，暂无数据/, "没有可信数据：直说暂无数据");
    assert.ok(!env.el("trend-note").textContent.includes("显示上次数据"), "没有任何数据时不得说显示上次数据");
  } finally {
    await env.dispose();
  }
});

test("行为：趋势在途去重 TTL ≥ 45 秒请求时限（31 秒内不重复发起）", async () => {
  const ref = { now: Date.now() };
  const restoreNow = installFakeNow(ref);
  const control = {};
  let releaseTrend;
  control.trendGate = new Promise((r) => { releaseTrend = r; });
  const env = await bootApp({ routes: makeRoutes(control) });
  try {
    await env.submitConnect(SITE, SK);
    await waitFor(() => env.fetchCalls.some((c) => c.url.startsWith("/api/trend")), { label: "批量请求" });
    // 31 秒（> 旧 30 秒 TTL、< 45 秒请求时限）：同范围再次加载必须复用同一在途请求。
    ref.now += 31_000;
    env.clock.advance(31_000);
    // click 的 promise 会 await 被 gate 挂住的共享在途请求：不能 await，否则测试死锁。
    env.rangeButton(7).click();
    await flush();
    assert.equal(env.fetchCalls.filter((c) => c.url.startsWith("/api/trend")).length, 1, "31 秒内不得重复发起同一范围的批量请求");
    // 60 秒批量截止时间已过、请求按超时结算：再加载必须发起新请求。
    ref.now += 30_000;
    env.clock.advance(30_000);
    await flush();
    env.rangeButton(7).click();
    await waitFor(() => env.fetchCalls.filter((c) => c.url.startsWith("/api/trend")).length >= 2, { label: "超时后重新发起" });
  } finally {
    restoreNow();
    releaseTrend();
    await env.dispose();
  }
});

test("行为：14 天批量在途 TTL 覆盖 90 秒时限（61 秒内复用、超时结算后重发）", async () => {
  const ref = { now: Date.now() };
  const restoreNow = installFakeNow(ref);
  const control = {};
  let releaseTrend;
  control.trendGate = new Promise((r) => { releaseTrend = r; });
  const trend14 = () => env.fetchCalls.filter((c) => c.url.startsWith("/api/trend") && c.url.includes("days=14"));
  const env = await bootApp({ routes: makeRoutes(control) });
  try {
    await env.submitConnect(SITE, SK);
    await waitFor(() => env.fetchCalls.some((c) => c.url.startsWith("/api/trend")), { label: "首屏批量" });
    env.rangeButton(14).click();
    await waitFor(() => trend14().length === 1, { label: "14 天批量在途" });
    // 61 秒（> 旧 60 秒 TTL、< 14 天批量的 90 秒时限）：同范围再次加载必须复用同一在途请求。
    ref.now += 61_000;
    env.clock.advance(61_000);
    env.rangeButton(14).click();
    await flush();
    assert.equal(trend14().length, 1, "61 秒内不得重复发起同一范围的 14 天批量请求");
    // 90 秒批量时限已过、请求按超时结算：再加载必须发起新请求。
    ref.now += 30_000;
    env.clock.advance(30_000);
    await flush();
    env.rangeButton(14).click();
    await waitFor(() => trend14().length >= 2, { label: "超时后重新发起 14 天批量" });
  } finally {
    restoreNow();
    releaseTrend();
    await env.dispose();
  }
});

test("行为：7 天批量请求 50 秒才返回 → 不按 45 秒判死、不逐日补齐", async () => {
  const control = {};
  let releaseTrend;
  control.trendGate = new Promise((r) => { releaseTrend = r; });
  const env = await bootApp({ routes: makeRoutes(control) });
  try {
    await env.submitConnect(SITE, SK);
    await waitFor(() => env.fetchCalls.some((c) => c.url.startsWith("/api/trend")), { label: "批量请求" });
    env.clock.advance(50_000);
    releaseTrend();
    await waitFor(() => (readSnap(env)?.trendAt || 0) > 0, { label: "批量落盘" });
    await settleTrend(env);
    assert.equal(env.fetchCalls.filter((c) => c.url.startsWith("/api/trend")).length, 1, "50 秒仍在 7 天批量预算内");
    assert.equal(env.fetchCalls.filter((c) => c.url.startsWith("/api/summary")).length, 0, "不得退化为逐日补齐");
    assert.equal(readSnap(env).trendDays, 7);
  } finally {
    releaseTrend();
    await env.dispose();
  }
});

test("行为：7 天批量请求挂过 60 秒预算 → 按超时结算并逐日补齐", async () => {
  const control = {};
  let releaseTrend;
  control.trendGate = new Promise((r) => { releaseTrend = r; });
  const env = await bootApp({ routes: makeRoutes(control) });
  try {
    await env.submitConnect(SITE, SK);
    await waitFor(() => env.fetchCalls.some((c) => c.url.startsWith("/api/trend")), { label: "批量请求" });
    env.clock.advance(61_000); // 60 秒批量预算已过：abort 按超时结算
    await waitFor(() => env.fetchCalls.filter((c) => c.url.startsWith("/api/summary")).length === 7, { label: "逐日补齐" });
    await waitFor(() => (readSnap(env)?.trendAt || 0) > 0, { label: "补齐落盘" });
    await settleTrend(env);
    assert.equal(env.fetchCalls.filter((c) => c.url.startsWith("/api/trend")).length, 1, "超时后不重发批量");
    for (const entry of Object.values(readSnap(env).trend)) assert.equal(entry.quota, 42, "全部来自逐日补齐");
  } finally {
    releaseTrend();
    await env.dispose();
  }
});

test("行为：请求途中改时区 + 重载批量部分失败 → 旧窗口数据不得以新 offset 键写进快照", async () => {
  const control = {};
  let releaseTrend;
  control.trendGate = new Promise((r) => { releaseTrend = r; });
  const today = todayStr();
  const failDay = dayRange(7, today)[1]; // 昨天
  const env = await bootApp({ routes: makeRoutes(control), profiles: [PROFILE], activeId: PROFILE_ID });
  const realOffset = Date.prototype.getTimezoneOffset;
  try {
    await waitFor(() => env.fetchCalls.some((c) => c.url.startsWith("/api/trend")), { label: "批量请求" });
    // 批量在途时把本地时区拨快 60 分钟：旧窗口的响应回来后窗口对不上，必须重载。
    Date.prototype.getTimezoneOffset = function patched() { return realOffset.call(this) - 60; };
    // 第一包（旧窗口）整包成功；重载的批量昨天失败（该天不得回填旧窗口的数据）；
    // 逐日补齐成功。plan 在 gate 放行后才消费，所以第一包也要显式给 step。
    control.trendPlan = [
      { build: () => trendBody(7, today) },
      { build: () => trendBody(7, today, { failDays: [failDay] }) },
    ];
    releaseTrend();
    await waitFor(() => env.fetchCalls.filter((c) => c.url.startsWith("/api/trend")).length >= 2, { label: "新窗口重载" });
    await waitFor(() => (readSnap(env)?.trendAt || 0) > 0, { label: "重载落盘" });
    await settleTrend(env);
    const snap = readSnap(env);
    const failedKey = trendEntryKey(failDay, dayOffsetMin(failDay));
    assert.equal(snap.trend[failedKey]?.quota, 42, "失败天必须是本次逐日补齐的新数据");
    for (const [key, entry] of Object.entries(snap.trend)) {
      assert.equal(key, trendEntryKey(entry.day, dayOffsetMin(entry.day)), "快照只允许当前 offset 的键");
    }
    assert.equal(env.fetchCalls.filter((c) => c.url.startsWith("/api/summary")).length, 1, "只补失败的那一天");
  } finally {
    Date.prototype.getTimezoneOffset = realOffset;
    releaseTrend();
    await env.dispose();
  }
});

// ---- 修复轮 10 ----

test("行为：429 重试成功但结果因代际被丢弃 → 清限流标记，按预算重载新模式", async () => {
  const control = {};
  control.trendPlan = [{ status: 404, error: "not_found" }]; // 旧 Worker：回退逐日
  control.summaryPlan = [{ status: 429, error: "rate_limited" }]; // 第一天 429，重试成功
  const env = await bootApp({ routes: makeRoutes(control) });
  try {
    await env.submitConnect(SITE, SK);
    await waitFor(() => env.fetchCalls.some((c) => c.url.startsWith("/api/summary")), { label: "逐日请求" });
    await waitFor(() => env.clock.pendingDelays().includes(1500), { label: "429 退避定时器" });
    // 退避期间用明细响应把模式切到 limited：趋势仍在跑，modeDirty=true。
    control.logsMode = "limited";
    control.trendMode = "limited"; // 重载按新模式返回
    await env.el("log-filter").dispatch("submit", { preventDefault() {} });
    await waitFor(() => env.el("mode-label").textContent === "仅最近 1000 条", { label: "模式切到 limited" });
    // 推进时钟：429 重试成功，但结果属于旧代际（整条丢弃）。
    env.clock.advance(1500);
    await settleTrend(env);
    // 限流已解决：directFail 不得为真，modeDirty 必须触发一次按新模式的批量重载。
    assert.equal(env.fetchCalls.filter((c) => c.url.startsWith("/api/trend")).length, 2, "旧代际重试成功后按预算重载一次");
    assert.match(env.el("trend-total").textContent, /已加载 7\/7 天/, "重载后按新模式渲染");
    assert.ok(!env.el("trend-note").textContent.includes("暂无数据"), "不得直接落到暂无数据");
  } finally {
    await env.dispose();
  }
});

test("行为：旧代际的明细响应整条丢弃（不渲染不落盘），按当前代际重拉同一页", async () => {
  const control = {};
  let releaseLogs;
  control.logsGate = new Promise((r) => { releaseLogs = r; });
  control.trendMode = "limited"; // 趋势响应把会话切到 limited（verified）
  const fullRow = { created_at: 1764518400, type: 2, model_name: "full-model", quota: 100 };
  const limitedRow = { created_at: 1764518500, type: 2, model_name: "limited-model", quota: 200 };
  let logsCalls = 0;
  control.logsBodyFor = () => {
    logsCalls += 1;
    if (logsCalls === 1) {
      // full 会话下发出、迟到时才回来的明细：自称 full+verified（旧代际）。
      return {
        page: 1, pageSize: 100, total: 1, source: "live", mode: "full", modeVerified: true,
        coverage: { scope: "all_history", rows: 1 }, rows: [fullRow],
      };
    }
    // 按当前（limited）代际重拉：只回最近 1000 条。
    return {
      page: 1, pageSize: 100, total: 1, source: "live", mode: "limited", modeVerified: true,
      coverage: { scope: "recent_1000", rows: 1 }, rows: [limitedRow],
    };
  };
  const env = await bootApp({ routes: makeRoutes(control) });
  try {
    await env.submitConnect(SITE, SK);
    await waitFor(() => env.el("mode-label").textContent === "仅最近 1000 条", { label: "趋势响应切到 limited" });
    await settleTrend(env);
    // 放行在 full 会话下发出的明细响应：它是旧代际，必须整条丢弃并重拉。
    releaseLogs();
    await waitFor(() => env.fetchCalls.filter((c) => c.url.startsWith("/api/logs")).length >= 2, { label: "按当前代际重拉明细" });
    await waitFor(() => env.el("logs-status").textContent === "", { label: "重拉完成" });
    assert.equal(env.el("mode-label").textContent, "仅最近 1000 条", "旧代际响应不得改写模式");
    const listText = env.el("log-list").textContent;
    assert.ok(!listText.includes("full-model"), "旧代际明细不得渲染");
    assert.match(listText, /limited-model/, "重拉后的当前代际明细正常渲染");
    assert.ok(!env.el("coverage-note").textContent.includes("全部历史"), "覆盖说明不得出现全部历史");
    assert.match(env.el("coverage-note").textContent, /明细覆盖：仅最近 \d+ 条/, "覆盖说明按当前代际");
    const snapLogs = JSON.stringify(readSnap(env)?.logs || {});
    assert.ok(!snapLogs.includes("full-model"), "旧代际明细不得写进快照");
    assert.ok(snapLogs.includes("limited-model"), "快照 logs 区块来自当前代际的重拉");
  } finally {
    releaseLogs();
    await env.dispose();
  }
});

test("行为：导出第 2 页在途时模式变化 → 停止导出、不下载混合 CSV", async () => {
  const control = {};
  const page1Row = { created_at: 1764518400, model_name: "page-one", quota: 100 };
  const page2Row = { created_at: 1764518500, model_name: "page-two", quota: 200 };
  control.exportBody = { rows: [page1Row], total: 2, page: 1, next: 2, mode: "full", modeVerified: true };
  let blobs = 0;
  const realCreate = URL.createObjectURL;
  const realRevoke = URL.revokeObjectURL;
  URL.createObjectURL = () => { blobs += 1; return "blob:test"; };
  URL.revokeObjectURL = () => {};
  const env = await bootApp({ routes: makeRoutes(control) });
  let releaseExport;
  try {
    await env.submitConnect(SITE, SK);
    await waitFor(() => env.el("q-name").textContent === "key-1", { label: "连接完成" });
    await waitFor(() => env.el("export-btn").disabled === false, { label: "导出可用" });
    const pending = env.click("export-btn");
    await waitFor(() => env.fetchCalls.some((c) => c.url.startsWith("/api/export")), { label: "导出第 1 页" });
    // 第 1 页返回后进入 350ms 节奏等待：让第 2 页挂住，模拟它在途。
    await waitFor(() => env.clock.pendingDelays().includes(350), { label: "第 2 页节奏等待" });
    control.exportGate = new Promise((r) => { releaseExport = r; });
    control.exportBody = { rows: [page2Row], total: 2, page: 2, mode: "full", modeVerified: true };
    env.clock.advance(350);
    await waitFor(() => env.fetchCalls.filter((c) => c.url.startsWith("/api/export")).length === 2, { label: "第 2 页在途" });
    // 第 2 页在途时，明细响应把模式切到 limited：导出必须停止，不能把两种口径的页拼进同一个文件。
    control.logsMode = "limited";
    control.trendMode = "limited";
    await env.el("log-filter").dispatch("submit", { preventDefault() {} });
    await waitFor(() => env.el("mode-label").textContent === "仅最近 1000 条", { label: "模式切到 limited" });
    releaseExport();
    await pending;
    assert.equal(blobs, 0, "模式变化后不得触发下载");
    assert.match(env.el("export-status").textContent, /模式已变化，导出已停止/, "状态文案说明导出停止原因");
    assert.ok(!env.el("export-status").textContent.includes("已下载"), "不得报告下载完成");
  } finally {
    URL.createObjectURL = realCreate;
    URL.revokeObjectURL = realRevoke;
    if (releaseExport) releaseExport();
    await env.dispose();
  }
});

test("行为：跨档案切换时旧档案的迟到读回不得复位新档案的分组 busy", async () => {
  const control = {};
  const profileA = {
    id: "p-behavior-a", site: "https://a.example.com", key: "sk-a-0123456789", label: "",
    accessToken: "pat-a", tokenName: "", mode: "", createdAt: 1, lastUsedAt: 1,
  };
  const profileB = {
    id: "p-behavior-b", site: "https://b.example.com", key: "sk-b-0123456789", label: "",
    accessToken: "pat-b", tokenName: "", mode: "", createdAt: 2, lastUsedAt: 2,
  };
  const env = await bootApp({ routes: makeRoutes(control), profiles: [profileA, profileB], activeId: profileA.id });
  let releasePut, releaseGroups;
  try {
    await waitFor(() => env.el("q-name").textContent === "key-1", { label: "档案 A 连接完成" });
    await env.click("group-manage");
    await waitFor(() => env.document.querySelectorAll('input[name="group-choice"]').length === 2, { label: "A 分组列表" });
    // A 的分组 PUT 挂到 45 秒超时；第一次读回也挂住，制造「旧档案的迟到读回」。
    control.groupPutGate = new Promise((r) => { releasePut = r; });
    control.groupPutGateAbort = true;
    selectGroup(env, "vip");
    const pendingA = env.click("group-apply");
    await waitFor(() => env.fetchCalls.some((c) => c.url === "/api/group"), { label: "A 分组 PUT" });
    control.groupsGateOnce = new Promise((r) => { releaseGroups = r; });
    env.clock.advance(45_000);
    await waitFor(() => env.fetchCalls.filter((c) => c.url === "/api/groups").length >= 2, { label: "A 读回 GET" });
    // 切到档案 B：连接流程复位分组 UI；B 打开弹窗并发出自己的 PUT（在途）。
    const sel = env.el("profile-select");
    sel.value = profileB.id;
    await sel.dispatch("change", { target: sel });
    await env.click("group-manage");
    await waitFor(() => env.document.querySelectorAll('input[name="group-choice"]').length === 2, { label: "B 分组列表" });
    selectGroup(env, "vip");
    env.click("group-apply"); // B 的 PUT 挂在同一个 gate 上，保持 busy
    await waitFor(() => env.fetchCalls.filter((c) => c.url === "/api/group").length === 2, { label: "B 分组 PUT 在途" });
    assert.equal(env.el("group-apply").disabled, true, "B 的 apply 在途时必须禁用");
    for (const radio of env.document.querySelectorAll('input[name="group-choice"]')) {
      assert.equal(radio.disabled, true, "B 的单选在途时必须禁用");
    }
    // 放行 A 的迟到读回：旧档案的 continuation 不得复位 B 的 busy。
    releaseGroups();
    await pendingA;
    await flush();
    assert.equal(env.el("group-apply").disabled, true, "旧档案的读回收尾不得解锁 B 的 apply");
    for (const radio of env.document.querySelectorAll('input[name="group-choice"]')) {
      assert.equal(radio.disabled, true, "旧档案的读回收尾不得解锁 B 的单选");
    }
  } finally {
    if (releasePut) releasePut();
    if (releaseGroups) releaseGroups();
    await env.dispose();
  }
});

// ---- 修复轮 11 ----

// 两个都带站点访问令牌的档案：分组写入/迟到 continuation 都走档案级凭据。
const R11_A = {
  id: "p-r11-a", site: "https://a.example.com", key: "sk-a-0123456789", label: "",
  accessToken: "pat-a", tokenName: "", mode: "", createdAt: 1, lastUsedAt: 1,
};
const R11_B = {
  id: "p-r11-b", site: "https://b.example.com", key: "sk-b-0123456789", label: "",
  accessToken: "pat-b", tokenName: "", mode: "", createdAt: 2, lastUsedAt: 2,
};

const groupRadios = (env) => env.document.querySelectorAll('input[name="group-choice"]');
const groupPutCalls = (env) => env.fetchCalls.filter((c) => c.url === "/api/group").length;
const groupGetCalls = (env) => env.fetchCalls.filter((c) => c.url === "/api/groups").length;
const sessionCalls = (env) => env.fetchCalls.filter((c) => c.url === "/api/session").length;

async function switchToProfile(env, profileId) {
  const sel = env.el("profile-select");
  sel.value = profileId;
  return sel.dispatch("change", { target: sel });
}

// 分组写锁的可观察面：单选、清除令牌、倍率加载必须与 busy 同步。
function assertGroupLocked(env, locked, label) {
  for (const radio of groupRadios(env)) {
    assert.equal(radio.disabled, locked, `${label}：分组单选`);
  }
  assert.equal(env.el("group-clear-token").disabled, locked, `${label}：清除令牌`);
  assert.equal(env.el("ratios-load").disabled, locked, `${label}：倍率加载`);
}

async function openGroupsWithSelection(env, group) {
  await env.click("group-manage");
  await waitFor(() => groupRadios(env).length === 2, { label: "分组列表" });
  selectGroup(env, group);
}

// 轮 11 P2：切换失败回滚后 busy 永久残留。
// A 的 PUT 在切换期间结算（旧 continuation 因 switching 提前返回）→ B 的 session 500
// 回滚 → 回滚路径必须把 busy 复位，A 档案的分组控件全部恢复可用。
test("行为：切换失败回滚且 PUT 已在切换期间结算 → 分组 busy 复位，控件恢复可用", async () => {
  const control = { groupsCurrent: "default" };
  let releasePut, releaseSession;
  const env = await bootApp({ routes: makeRoutes(control), profiles: [R11_A, R11_B], activeId: R11_A.id });
  try {
    await waitFor(() => env.el("q-name").textContent === "key-1", { label: "档案 A 连接完成" });
    await openGroupsWithSelection(env, "vip");
    control.groupPutGate = new Promise((r) => { releasePut = r; });
    const pendingA = env.click("group-apply");
    await waitFor(() => groupPutCalls(env) === 1, { label: "A 分组 PUT" });
    assertGroupLocked(env, true, "PUT 在途");
    // 切 B：session 挂起，期间放行 A 的 PUT（成功返回，但 continuation 因 switching 丢弃）。
    control.sessionGateOnce = new Promise((r) => { releaseSession = r; });
    const switching = switchToProfile(env, R11_B.id);
    await waitFor(() => sessionCalls(env) === 2, { label: "B 的 session 在途" });
    releasePut();
    await pendingA;
    // B 的 session 返回 500 → 回滚到 A。
    control.sessionStatus = 500;
    releaseSession();
    await switching;
    // 回滚后 PUT 已结算：busy 必须复位，不能永久锁死 A 的单选/apply/清除令牌/倍率加载。
    assertGroupLocked(env, false, "回滚后");
    assert.equal(env.el("group-apply").disabled, false, "回滚后选中 vip ≠ 当前分组：apply 可用");
  } finally {
    if (releasePut) releasePut();
    if (releaseSession) releaseSession();
    await env.dispose();
  }
});

// 轮 11 P2：回滚时 PUT 仍在途 → 保持锁；PUT 在回滚后才结算 → 按正常成功路径复位并落地。
test("行为：切换失败回滚时 PUT 仍在途 → 保持锁，PUT 结算后复位并按结果落地", async () => {
  const control = { groupsCurrent: "default", groupApplied: true };
  let releasePut, releaseSession;
  const env = await bootApp({ routes: makeRoutes(control), profiles: [R11_A, R11_B], activeId: R11_A.id });
  try {
    await waitFor(() => env.el("q-name").textContent === "key-1", { label: "档案 A 连接完成" });
    await openGroupsWithSelection(env, "vip");
    control.groupPutGate = new Promise((r) => { releasePut = r; });
    const pendingA = env.click("group-apply");
    await waitFor(() => groupPutCalls(env) === 1, { label: "A 分组 PUT" });
    control.sessionGateOnce = new Promise((r) => { releaseSession = r; });
    const switching = switchToProfile(env, R11_B.id);
    await waitFor(() => sessionCalls(env) === 2, { label: "B 的 session 在途" });
    control.sessionStatus = 500;
    releaseSession();
    await switching;
    // 回滚时 PUT 还没结算：锁必须保持，等它的 continuation 复位，不能提前放开让用户再点。
    assertGroupLocked(env, true, "回滚时 PUT 仍在途");
    // 回滚已把会话档案恢复为 A：放行 PUT 走正常成功路径。
    releasePut();
    await pendingA;
    assertGroupLocked(env, false, "PUT 结算后");
    assert.match(env.el("group-status").textContent, /已切换到 vip/, "结果按成功路径落地");
  } finally {
    if (releasePut) releasePut();
    if (releaseSession) releaseSession();
    await env.dispose();
  }
});

// 轮 11 P3：批量 429 重试成功但结果因旧代际被丢弃时，失败状态必须被状态机清除。
// 首发 429（当前代际）→ 退避期间明细响应把模式切到 limited → 调度器重试成功（旧代际，
// 整包丢弃）→ batchFailed 复位，收尾按 modeDirty 预算整批重载，而不是 directFail 退化成
// 逐日补齐 /「本次刷新失败，暂无数据」。
test("行为：批量 429 重试成功但结果旧代际 → 清限流状态，按预算整批重载", async () => {
  const control = {};
  control.trendPlan = [{ status: 429, error: "rate_limited" }]; // 首发 429，重试成功
  const env = await bootApp({ routes: makeRoutes(control) });
  try {
    await env.submitConnect(SITE, SK);
    await waitFor(() => env.fetchCalls.some((c) => c.url.startsWith("/api/trend")), { label: "批量请求" });
    await waitFor(() => env.clock.pendingDelays().includes(1500), { label: "429 退避定时器" });
    // 退避期间用明细响应把模式切到 limited：趋势仍在跑，modeDirty=true。
    control.logsMode = "limited";
    control.trendMode = "limited"; // 重试与重载都按新模式返回
    await env.el("log-filter").dispatch("submit", { preventDefault() {} });
    await waitFor(() => env.el("mode-label").textContent === "仅最近 1000 条", { label: "模式切到 limited" });
    env.clock.advance(1500);
    await settleTrend(env);
    // 首发 429 + 调度器重试（成功但旧代际丢弃）+ modeDirty 整批重载 = 3 次批量请求。
    assert.equal(env.fetchCalls.filter((c) => c.url.startsWith("/api/trend")).length, 3, "重试成功后按预算整批重载");
    assert.equal(env.fetchCalls.filter((c) => c.url.startsWith("/api/summary")).length, 0, "不得退化成逐日补齐");
    assert.match(env.el("trend-total").textContent, /已加载 7\/7 天/, "重载后按新模式渲染");
    assert.ok(!env.el("trend-note").textContent.includes("暂无数据"), "限流已解决，不得落到暂无数据");
  } finally {
    await env.dispose();
  }
});

// 轮 12 P3：批量 429 重试失败但结果旧代际 → 清限流状态，按预算整批重载。
// 首发 429（当前代际）→ 退避期间明细响应把模式切到 limited（旧代际的批量错误占位
// 随 syncMode 清空）→ 调度器重试返回非 429 失败（旧代际）。旧代际分支也按尝试结果
// 更新 lastBatchCode：非 429 清掉限流标记，收尾走 modeDirty 整批重载，而不是按
// retryExhausted 跳过重载、退化成 7 次逐日 /api/summary 补齐。
test("行为：批量 429 重试失败但结果旧代际 → 清限流状态，按预算整批重载", async () => {
  const control = {};
  // 首发 429，调度器重试返回 500（错误码按 harness 的 timeout 映射）。
  control.trendPlan = [
    { status: 429, error: "rate_limited" },
    { status: 500, error: "timeout" },
  ];
  const env = await bootApp({ routes: makeRoutes(control) });
  try {
    await env.submitConnect(SITE, SK);
    await waitFor(() => env.fetchCalls.some((c) => c.url.startsWith("/api/trend")), { label: "批量请求" });
    await waitFor(() => env.clock.pendingDelays().includes(1500), { label: "429 退避定时器" });
    // 退避期间用明细响应把模式切到 limited：重试结果将是旧代际。
    control.logsMode = "limited";
    control.trendMode = "limited"; // 重载按新模式返回
    await env.el("log-filter").dispatch("submit", { preventDefault() {} });
    await waitFor(() => env.el("mode-label").textContent === "仅最近 1000 条", { label: "模式切到 limited" });
    env.clock.advance(1500);
    await settleTrend(env);
    // 首发 429 + 调度器重试（失败但旧代际）+ modeDirty 整批重载 = 3 次批量请求。
    assert.equal(env.fetchCalls.filter((c) => c.url.startsWith("/api/trend")).length, 3, "重试失败后按预算整批重载");
    assert.equal(env.fetchCalls.filter((c) => c.url.startsWith("/api/summary")).length, 0, "不得退化成逐日补齐");
    assert.match(env.el("trend-total").textContent, /已加载 7\/7 天/, "重载后按新模式渲染");
    assert.ok(!env.el("trend-note").textContent.includes("暂无数据"), "限流已解决，不得落到暂无数据");
  } finally {
    await env.dispose();
  }
});

// ---- 修复轮 13 ----

// 轮 13 P2：批量在途时模式变化（syncMode 清空 map、置 modeDirty），放行后旧代际响应为 429。
// 轮 12 起旧代际 429 也记 lastBatchCode=rate_limited → retryExhausted/directFail；此前
// modeDirty 块在 directFail 时既不重载也不收口，直接落入 topUp——map 已被清空，topUp
// 误判全部天缺失，对整个范围逐日发 /api/summary，限流时放大上游。限流是全局的，逐日
// 重试只会加重限流：必须直接按失败收口（不重载、0 次 summary）。
test("行为：批量 429 旧代际（模式变化途中）→ 不重载也不逐日补齐，按失败收口", async () => {
  const control = {};
  let releaseTrend;
  control.trendGate = new Promise((r) => { releaseTrend = r; });
  const env = await bootApp({ routes: makeRoutes(control) });
  try {
    await env.submitConnect(SITE, SK);
    await waitFor(() => env.fetchCalls.some((c) => c.url.startsWith("/api/trend")), { label: "批量趋势请求" });
    // 批量挂起期间，明细响应带回已验证的 limited：syncMode 清空趋势 map 并置 modeDirty。
    control.logsMode = "limited";
    await env.el("log-filter").dispatch("submit", { preventDefault() {} });
    await waitFor(() => env.el("mode-label").textContent === "仅最近 1000 条", { label: "模式切到 limited" });
    // 放行首屏批量：旧代际响应为 429（重试耗尽）。逐日补齐若被触发，summary 按当前
    // limited 口径返回（否则无 mode 的响应会被判口径不可验证，干扰注入时的计数）。
    control.trendPlan = [{ status: 429, error: "rate_limited" }];
    control.summaryMode = "limited";
    releaseTrend();
    await settleTrend(env);
    assert.equal(env.fetchCalls.filter((c) => c.url.startsWith("/api/trend")).length, 1, "旧代际 429 不得触发批量重载");
    assert.equal(env.fetchCalls.filter((c) => c.url.startsWith("/api/summary")).length, 0, "限流时不逐日补齐");
    assert.match(env.el("trend-note").textContent, /本次刷新失败/, "按失败收口");
    assert.ok(!env.el("trend-total").textContent.includes("已加载 7/7 天"), "不得把清空后的 map 当作全部缺失补齐");
  } finally {
    releaseTrend();
    await env.dispose();
  }
});

// 轮 11 P3：导出每页之间的 350ms 节奏等待窗口内模式变化时，下一页还没发就应停止，
// 不能先发出去、等响应回来才被代际检查拦下（白打一次上游请求）。
test("行为：导出节奏等待窗口内模式变化 → 不再发下一页请求", async () => {
  const control = {};
  const page1Row = { created_at: 1764518400, model_name: "page-one", quota: 100 };
  control.exportBody = { rows: [page1Row], total: 2, page: 1, next: 2, mode: "full", modeVerified: true };
  let blobs = 0;
  const realCreate = URL.createObjectURL;
  const realRevoke = URL.revokeObjectURL;
  URL.createObjectURL = () => { blobs += 1; return "blob:test"; };
  URL.revokeObjectURL = () => {};
  const env = await bootApp({ routes: makeRoutes(control) });
  try {
    await env.submitConnect(SITE, SK);
    await waitFor(() => env.el("export-btn").disabled === false, { label: "导出可用" });
    const pending = env.click("export-btn");
    await waitFor(() => env.fetchCalls.some((c) => c.url.startsWith("/api/export")), { label: "导出第 1 页" });
    await waitFor(() => env.clock.pendingDelays().includes(350), { label: "第 2 页节奏等待" });
    // 350ms 窗口内切模式：第 2 页请求还没发出。
    control.logsMode = "limited";
    control.trendMode = "limited";
    await env.el("log-filter").dispatch("submit", { preventDefault() {} });
    await waitFor(() => env.el("mode-label").textContent === "仅最近 1000 条", { label: "模式切到 limited" });
    env.clock.advance(350);
    await pending;
    assert.equal(env.fetchCalls.filter((c) => c.url.startsWith("/api/export")).length, 1, "窗口内模式变化后不得再发第 2 页");
    assert.match(env.el("export-status").textContent, /模式已变化，导出已停止/, "状态说明停止原因");
    assert.equal(blobs, 0, "不得触发下载");
  } finally {
    URL.createObjectURL = realCreate;
    URL.revokeObjectURL = realRevoke;
    await env.dispose();
  }
});

// 轮 11 P3：明细旧代际重拉要有预算（默认 1 次）。连续两次旧代际响应时只重拉一次，
// 不会因代际持续变化而无限重发。
// 轮 12 P3：预算耗尽时不能静默返回——首屏提示与 logs-status 必须按来源失败结算，
// 不能停在「正在更新/更新较慢」「加载明细…」（链上已没有在途请求，没人会再结算）。
test("行为：明细旧代际重拉最多一次，不会无限重发；预算耗尽按失败结算提示与状态", async () => {
  const control = {};
  let releaseLogs1, releaseLogs2;
  control.logsGateOnce = new Promise((r) => { releaseLogs1 = r; }); // 首屏明细挂起
  control.trendMode = "limited"; // 首屏趋势把模式切到 limited（代际 +1）
  const env = await bootApp({
    routes: makeRoutes(control),
    profiles: [PROFILE],
    activeId: PROFILE_ID,
    // 播种快照：首屏提示处于 pending，预算耗尽时必须由失败结算收口（不播种则提示是空操作）。
    beforeImport: ({ storage }) => { seedSnapshot(storage); },
  });
  const logsCalls = () => env.fetchCalls.filter((c) => c.url.startsWith("/api/logs")).length;
  try {
    await waitFor(() => logsCalls() === 1, { label: "首屏明细在途" });
    await waitFor(() => env.el("mode-label").textContent === "仅最近 1000 条", { label: "模式切到 limited" });
    await settleTrend(env);
    // 放行旧代际的首屏明细响应 → 触发唯一一次重拉（reloads 1 → 0）。
    control.logsGate = new Promise((r) => { releaseLogs2 = r; });
    releaseLogs1();
    await waitFor(() => logsCalls() === 2, { label: "按当前代际重拉" });
    // 重拉在途时把模式切回 full（代际 +1）：重拉的响应也将是旧代际。
    control.trendMode = "";
    await env.rangeButton(14).click();
    await waitFor(() => env.el("mode-label").textContent === "完整历史", { label: "模式切回 full" });
    await settleTrend(env);
    releaseLogs2();
    await flush();
    await flush();
    await flush();
    assert.equal(logsCalls(), 2, "重拉预算只有一次：第二次旧代际响应不得再触发重拉");
    // 预算耗尽：明细来源按失败结算，首屏提示与状态行都收口，不停在「正在更新/加载明细…」。
    assert.match(env.note(), /明细未能更新/, "预算耗尽：首屏提示按来源失败结算");
    assert.match(env.el("logs-status").textContent, /模式已变化，明细未更新/, "预算耗尽：状态行按结算文案收口");
  } finally {
    if (releaseLogs1) releaseLogs1();
    if (releaseLogs2) releaseLogs2();
    await env.dispose();
  }
});

// 轮 11 P3：重拉是 fire-and-forget，渲染/存储异常必须被 catch 结算，不能成为
// unhandled rejection（node 测试进程会直接崩）或让首屏提示永远停在「正在更新…」。
test("行为：明细重拉渲染异常被 catch，来源按失败结算", async () => {
  const control = {};
  let releaseLogs1, releaseLogs2;
  control.logsGateOnce = new Promise((r) => { releaseLogs1 = r; });
  control.trendMode = "limited"; // 代际 +1：首屏明细响应到达时已是旧代际
  const env = await bootApp({
    routes: makeRoutes(control),
    profiles: [PROFILE],
    activeId: PROFILE_ID,
    beforeImport: ({ storage }) => { seedSnapshot(storage); },
  });
  const logsCalls = () => env.fetchCalls.filter((c) => c.url.startsWith("/api/logs")).length;
  const realCreateElement = env.document.createElement;
  try {
    await waitFor(() => logsCalls() === 1, { label: "首屏明细在途" });
    await waitFor(() => env.el("mode-label").textContent === "仅最近 1000 条", { label: "模式切到 limited" });
    await settleTrend(env);
    control.logsGate = new Promise((r) => { releaseLogs2 = r; });
    releaseLogs1();
    await waitFor(() => logsCalls() === 2, { label: "重拉在途" });
    // 让重拉的渲染抛异常：重拉 Promise 必须以 catch 结算，而不是 unhandled rejection。
    env.document.createElement = () => { throw new Error("render boom"); };
    releaseLogs2();
    await waitFor(() => env.note().includes("明细未能更新"), { label: "明细来源按失败结算" });
    // 模式切换已让旧模式快照重建（logs 区块为空）；异常路径同样不得写明细区块。
    assert.equal(readSnap(env)?.logs ?? null, null, "异常路径不得写明细区块");
  } finally {
    env.document.createElement = realCreateElement;
    if (releaseLogs1) releaseLogs1();
    if (releaseLogs2) releaseLogs2();
    await env.dispose();
  }
});

// 轮 11 P3：补 busy 复位点的分支守卫。A 的分组写请求在切换后走四个档案变化出口
// （catch 入口 / sleep(2000) 之后 / 第二次读回之后 / PUT 成功路径），都不许复位 B 的
// 在途写入锁——把 setGroupsBusy(false) 加回任一处，对应用例必须变红。
// 公共骨架：A 的 PUT 在途 → 切到 B（成功）→ B 的 PUT 在途（busy=true）→ 放行 A 的
// continuation → 断言 B 的锁还在 → 放行 B 的 PUT → 锁复位。
async function bootCrossProfileBusy() {
  const control = { groupsCurrent: "default" };
  const env = await bootApp({ routes: makeRoutes(control), profiles: [R11_A, R11_B], activeId: R11_A.id });
  await waitFor(() => env.el("q-name").textContent === "key-1", { label: "档案 A 连接完成" });
  await openGroupsWithSelection(env, "vip");
  return { control, env };
}

async function startBWrite(env, control) {
  let releasePutB;
  control.groupPutGate = new Promise((r) => { releasePutB = r; });
  env.click("group-apply"); // B 的 PUT 保持挂起：busy=true
  await waitFor(() => groupPutCalls(env) === 2, { label: "B 分组 PUT 在途" });
  assertGroupLocked(env, true, "B 的 PUT 在途");
  return () => releasePutB();
}

test("行为：A 的 PUT 在切换后失败（catch 入口）→ 不得复位 B 的在途 busy", async () => {
  const { control, env } = await bootCrossProfileBusy();
  let rejectPutA, releasePutB;
  control.groupPutGateOnce = new Promise((_, reject) => { rejectPutA = reject; });
  try {
    const pendingA = env.click("group-apply"); // A 的 PUT 挂在 gateOnce 上
    await waitFor(() => groupPutCalls(env) === 1, { label: "A 分组 PUT" });
    await switchToProfile(env, R11_B.id);
    await openGroupsWithSelection(env, "vip");
    releasePutB = await startBWrite(env, control);
    // A 的 PUT 以网络错误结算：catch 入口发现档案已换人，只返回、不复位 busy。
    rejectPutA(new Error("network down"));
    await pendingA;
    assertGroupLocked(env, true, "A 的 catch 收尾");
    releasePutB();
    await waitFor(() => env.el("group-clear-token").disabled === false, { label: "B 的 PUT 结算后复位" });
  } finally {
    if (releasePutB) releasePutB();
    await env.dispose();
  }
});

test("行为：A 的 PUT 超时读回未确认、sleep(2000) 后档案已换人 → 不得复位 B 的在途 busy", async () => {
  const { control, env } = await bootCrossProfileBusy();
  let releasePutB;
  control.groupPutGateOnce = new Promise(() => {});
  control.groupPutGateOnceAbort = true;
  try {
    const pendingA = env.click("group-apply");
    await waitFor(() => groupPutCalls(env) === 1, { label: "A 分组 PUT" });
    // 45 秒超时 → 立即读回未确认（默认分组 ≠ vip）→ 进入 2 秒等待。
    env.clock.advance(45_000);
    await waitFor(() => env.clock.pendingDelays().includes(2000), { label: "二次读回等待" });
    await switchToProfile(env, R11_B.id);
    await openGroupsWithSelection(env, "vip");
    releasePutB = await startBWrite(env, control);
    // 推进 2 秒：A 的 continuation 在 sleep 之后发现档案已换人，只返回。
    env.clock.advance(2000);
    await pendingA;
    assertGroupLocked(env, true, "A 的 sleep 后收尾");
    releasePutB();
    await waitFor(() => env.el("group-clear-token").disabled === false, { label: "B 的 PUT 结算后复位" });
  } finally {
    if (releasePutB) releasePutB();
    await env.dispose();
  }
});

test("行为：A 的 PUT 第二次读回之后档案已换人 → 不得复位 B 的在途 busy", async () => {
  const { control, env } = await bootCrossProfileBusy();
  let releasePutB, releaseGroups;
  control.groupPutGateOnce = new Promise(() => {});
  control.groupPutGateOnceAbort = true;
  try {
    const pendingA = env.click("group-apply");
    await waitFor(() => groupPutCalls(env) === 1, { label: "A 分组 PUT" });
    env.clock.advance(45_000);
    await waitFor(() => env.clock.pendingDelays().includes(2000), { label: "二次读回等待" });
    // 挂住 A 的第二次读回：sleep 之后档案还没换人（分支 3 放行），读回在途时才切到 B。
    const groupsBefore = groupGetCalls(env);
    control.groupsGateOnce = new Promise((r) => { releaseGroups = r; });
    env.clock.advance(2000);
    await waitFor(() => groupGetCalls(env) === groupsBefore + 1, { label: "第二次读回在途" });
    await switchToProfile(env, R11_B.id);
    await openGroupsWithSelection(env, "vip");
    releasePutB = await startBWrite(env, control);
    // 放行第二次读回：档案换人后，continuation 在「第二次读回之后」只返回。
    releaseGroups();
    await pendingA;
    assertGroupLocked(env, true, "A 的第二次读回收尾");
    releasePutB();
    await waitFor(() => env.el("group-clear-token").disabled === false, { label: "B 的 PUT 结算后复位" });
  } finally {
    if (releaseGroups) releaseGroups();
    if (releasePutB) releasePutB();
    await env.dispose();
  }
});

test("行为：A 的 PUT 在切换后才成功返回（PUT 成功路径）→ 不得复位 B 的在途 busy", async () => {
  const { control, env } = await bootCrossProfileBusy();
  let releasePutA, releasePutB;
  control.groupPutGateOnce = new Promise((r) => { releasePutA = r; });
  try {
    const pendingA = env.click("group-apply");
    await waitFor(() => groupPutCalls(env) === 1, { label: "A 分组 PUT" });
    await switchToProfile(env, R11_B.id);
    await openGroupsWithSelection(env, "vip");
    releasePutB = await startBWrite(env, control);
    // A 的 PUT 成功返回：PUT 成功路径发现档案已换人，只返回、不复位 busy。
    releasePutA();
    await pendingA;
    assertGroupLocked(env, true, "A 的 PUT 成功收尾");
    releasePutB();
    await waitFor(() => env.el("group-clear-token").disabled === false, { label: "B 的 PUT 结算后复位" });
  } finally {
    if (releasePutA) releasePutA();
    if (releasePutB) releasePutB();
    await env.dispose();
  }
});

// ---- 修复轮 12 ----

// 轮 12 P2：回滚目标之外档案的残留写入不得锁死回滚后的 busy。
// 旧实现按全局计数：A 的 PUT 从切换前一直挂到回滚之后，回滚路径看到 writes≠0 就不解锁，
// 但 B 自己的写入早已结算；等 A 的残留 PUT 再结算时已经没有复位点，B 的 busy 永久锁死。
// 按档案计数后，回滚路径只看回滚目标 B 自己的在途写入。
test("行为：回滚目标之外档案的残留写入不锁死回滚后的 busy", async () => {
  const { control, env } = await bootCrossProfileBusy();
  let releasePutA, releasePutB, releaseSession;
  control.groupPutGateOnce = new Promise((r) => { releasePutA = r; }); // A 的 PUT 全程挂起
  try {
    const pendingA = env.click("group-apply");
    await waitFor(() => groupPutCalls(env) === 1, { label: "A 分组 PUT" });
    // 切到 B 成功：分组 UI 复位，但 A 的写入仍在途（计数跨切换保留）。
    await switchToProfile(env, R11_B.id);
    await openGroupsWithSelection(env, "vip");
    releasePutB = await startBWrite(env, control); // B 的 PUT 在途：busy=true
    // 从 B 切回 A：session 挂起；切换窗口内放行 B 的 PUT 成功结算
    // （continuation 因 switching 提前返回，不复位 busy，但 B 的计数已归零）。
    control.sessionGateOnce = new Promise((r) => { releaseSession = r; });
    const switching = switchToProfile(env, R11_A.id);
    await waitFor(() => sessionCalls(env) === 3, { label: "切回 A 的 session 在途" });
    releasePutB();
    await flush();
    await flush();
    // A 的 session 返回 500 → 回滚到 B。B 自己的写入已结算，回滚路径必须复位 busy；
    // A 的残留写入不属于回滚目标，不得参与判定。
    control.sessionStatus = 500;
    releaseSession();
    await switching;
    assertGroupLocked(env, false, "回滚后");
    assert.equal(env.el("group-apply").disabled, false, "回滚后选中 vip ≠ 当前分组：apply 可用");
    // 放行 A 的残留 PUT：它的 continuation 不属于回滚目标，不得复位/扰动 B 的状态。
    releasePutA();
    await pendingA;
    await flush();
    assertGroupLocked(env, false, "残留 PUT 结算后");
    assert.equal(env.el("group-apply").disabled, false, "残留 PUT 结算后 apply 仍可用");
  } finally {
    if (releasePutA) releasePutA();
    if (releasePutB) releasePutB();
    if (releaseSession) releaseSession();
    await env.dispose();
  }
});

// ---- 修复轮 14 ----

const R14_A = {
  id: "p-r14-a", site: "https://a.example.com", key: "sk-a-0123456789", label: "",
  accessToken: "", tokenName: "", mode: "", createdAt: 1, lastUsedAt: 1,
};
const R14_B = {
  id: "p-r14-b", site: "https://b.example.com", key: "sk-b-0123456789", label: "",
  accessToken: "", tokenName: "", mode: "", createdAt: 2, lastUsedAt: 2,
};
const R14_X = {
  id: "p-r14-x", site: "https://x.example.com", key: "sk-x-0123456789", label: "",
  accessToken: "", tokenName: "", mode: "", createdAt: 3, lastUsedAt: 3,
};
const R14_Y = {
  id: "p-r14-y", site: "https://y.example.com", key: "sk-y-0123456789", label: "",
  accessToken: "", tokenName: "", mode: "", createdAt: 4, lastUsedAt: 1,
};

const logsCallsOf = (env) => env.fetchCalls.filter((c) => c.url.startsWith("/api/logs"));
const exportCallsOf = (env) => env.fetchCalls.filter((c) => c.url.startsWith("/api/export"));

// 可观察的 localStorage 包装：写仍落到 base，同时回调 onSet 供用例注入故障。
function wrapStorage(base, onSet) {
  return {
    get length() { return base.length; },
    key: (i) => base.key(i),
    getItem: (k) => base.getItem(k),
    setItem: (k, v) => { base.setItem(k, v); onSet(k, v); },
    removeItem: (k) => base.removeItem(k),
    clear: () => base.clear(),
  };
}

// 轮 14 A1：额度是档案级数据。切档案后若新档案快照没有 quota 区块、额度请求又失败，
// 旧实现会让上一个档案的额度一直挂在页面上；resetDashboardState 必须先清空。
test("行为：切档案后额度先清空，新档案无 quota 区块且额度失败时不残留上一个档案的值", async () => {
  const control = {};
  const env = await bootApp({ routes: makeRoutes(control), profiles: [R14_A, R14_B], activeId: R14_A.id });
  try {
    await waitFor(() => env.el("q-name").textContent === "key-1", { label: "档案 A 额度" });
    // 给 B 播种只有 trend 区块的快照：切过去会走 keepSnapshot，额度字段不会被请求清空
    const today = todayStr();
    const trend = {};
    for (const day of dayRange(7, today)) trend[trendEntryKey(day, dayOffsetMin(day))] = { ...trendEntry(day, 10) };
    saveSnapshotSection("trend", { trendDays: 7, trend }, { profileId: R14_B.id, site: R14_B.site, today, mode: "full" }, env.storage);
    control.quotaStatus = 500; // B 的额度请求失败
    const sel = env.el("profile-select");
    sel.value = R14_B.id;
    await sel.dispatch("change", { target: sel });
    // 会话请求走第二条（boot 自动连接是第一条）：切换确实发生
    await waitFor(() => env.fetchCalls.filter((c) => c.url.startsWith("/api/session")).length >= 2, { label: "切到档案 B（会话请求）" });
    await waitFor(() => env.note().includes("额度未能更新"), { label: "B 的首屏额度失败结算" });
    for (const id of ["q-name", "q-used", "q-granted", "q-available", "q-expires"]) {
      assert.equal(env.el(id).textContent, "-", `${id} 不得残留档案 A 的值`);
    }
  } finally {
    await env.dispose();
  }
});

// 轮 14 A2：连接失败回滚整表写回 pre.profiles，会把其他标签页在连接期间删掉的档案
// 复活。回滚必须以最新存储为基线，只撤销本次连接写入的那条档案。
test("行为：连接失败回滚以最新存储为基线，不复活其他标签页已删档案", async () => {
  const control = {};
  let enableHook = false;
  let armThrow = false;
  let base = null;
  const env = await bootApp({
    routes: makeRoutes(control),
    profiles: [R14_A, R14_X],
    activeId: R14_A.id,
    beforeImport: ({ storage, document }) => {
      base = storage;
      globalThis.localStorage = wrapStorage(base, (k, v) => {
        if (!enableHook || k !== PROFILES_KEY) return;
        const list = JSON.parse(v);
        if (!list.some((p) => p.site === R14_Y.site)) return;
        enableHook = false;
        // 本页已把 Y 写进存储；模拟另一个标签页随后删掉档案 X
        base.setItem(PROFILES_KEY, JSON.stringify(list.filter((p) => p.id !== R14_X.id)));
        armThrow = true; // 连接成功落地中途失败（resetDashboardState 抛错）
      });
      const realGet = document.getElementById.bind(document);
      document.getElementById = (id) => {
        if (armThrow && id === "model-input") { armThrow = false; throw new Error("render boom"); }
        return realGet(id);
      };
    },
  });
  try {
    await waitFor(() => env.el("q-name").textContent === "key-1", { label: "档案 A 连接完成" });
    enableHook = true;
    await env.submitConnect(R14_Y.site, R14_Y.key);
    await waitFor(() => env.el("connect-status").textContent.includes("页面内部错误"), { label: "连接失败回滚" });
    const stored = JSON.parse(base.getItem(PROFILES_KEY));
    assert.deepEqual(stored.map((p) => p.id).sort(), [R14_A.id], "X 不得复活、Y 不得残留");
    assert.equal(base.getItem(ACTIVE_KEY), R14_A.id, "activeId 回滚到连接前的档案");
  } finally {
    await env.dispose();
  }
});

// 轮 14 A2 的另一面：回滚仍要把本次更新过的档案恢复成连接前的字段（基线来自最新存储，
// 但该档案的旧值只能取自连接前快照）。
test("行为：连接更新已有档案失败 → 回滚后该档案恢复连接前的字段", async () => {
  const control = {};
  let enableHook = false;
  let armThrow = false;
  let base = null;
  const env = await bootApp({
    routes: makeRoutes(control),
    profiles: [R14_A, { ...R14_Y, tokenName: "", mode: "", lastUsedAt: 1 }],
    activeId: R14_A.id,
    beforeImport: ({ storage, document }) => {
      base = storage;
      globalThis.localStorage = wrapStorage(base, (k, v) => {
        if (!enableHook || k !== PROFILES_KEY) return;
        const list = JSON.parse(v);
        if (!list.some((p) => p.site === R14_Y.site)) return;
        enableHook = false;
        armThrow = true;
      });
      const realGet = document.getElementById.bind(document);
      document.getElementById = (id) => {
        if (armThrow && id === "model-input") { armThrow = false; throw new Error("render boom"); }
        return realGet(id);
      };
    },
  });
  try {
    await waitFor(() => env.el("q-name").textContent === "key-1", { label: "档案 A 连接完成" });
    enableHook = true;
    await env.submitConnect(R14_Y.site, R14_Y.key);
    await waitFor(() => env.el("connect-status").textContent.includes("页面内部错误"), { label: "连接失败回滚" });
    const stored = JSON.parse(base.getItem(PROFILES_KEY));
    const y = stored.find((p) => p.id === R14_Y.id);
    assert.ok(y, "回滚后档案 Y 必须还在");
    assert.equal(y.tokenName, "", "tokenName 恢复连接前的值");
    assert.equal(y.mode, "", "mode 恢复连接前的值");
    assert.equal(y.lastUsedAt, 1, "lastUsedAt 恢复连接前的值");
  } finally {
    await env.dispose();
  }
});

// 轮 14 B1：localStorage 读失败（null）时迁移分支仍 persistProfiles() 整表写回，
// 会拿空基线覆盖读不到的真实存储。读取失败时迁移只能留在内存。
test("行为：存储读取失败时迁移只留在内存，不回写整表覆盖真实存储", async () => {
  const writes = { profiles: 0, active: 0, other: 0 };
  const env = await bootApp({
    routes: makeRoutes(),
    beforeImport: ({ sessionStorage }) => {
      sessionStorage.setItem("strait_usage_site", "https://legacy.example.com");
      sessionStorage.setItem("strait_usa…_sk", "sk-legacy-0123456789");
      sessionStorage.setItem("strait.v2.skipAutoConnect", "1"); // 停在连接屏，不自动连接
      globalThis.localStorage = {
        get length() { return 0; },
        key: () => null,
        getItem: () => { throw new Error("storage blocked"); },
        setItem: (k) => {
          if (k === PROFILES_KEY) writes.profiles += 1;
          else if (k === ACTIVE_KEY) writes.active += 1;
          else writes.other += 1;
        },
        removeItem: () => {},
        clear: () => {},
      };
    },
  });
  try {
    await waitFor(() => env.fetchCalls.some((c) => c.url === "/api/health"), { label: "启动健康检查" });
    await flush();
    await flush();
    assert.equal(writes.profiles, 0, "读取失败时迁移不得整表写回 profiles");
    assert.equal(writes.active, 0, "读取失败时也不得写 activeId");
    assert.equal(env.el("screen-connect").hidden, false, "停留在连接屏");
    assert.match(env.el("connect-status").textContent, /浏览器存储不可用/, "连接屏显示存储不可用提示");
    assert.equal(env.sessionStorage.getItem("strait_usage_site"), "https://legacy.example.com", "旧键保留待下次重试");
  } finally {
    await env.dispose();
  }
});

// 轮 14 B2：A 的 PUT 在途时切到 B 再切回 A，切换流程复位了 busy，但 A 的在途写入
// 计数仍 >0；入口只查 busy 会让第二次 PUT 与第一次在服务端交叉。
test("行为：切回档案后该档案仍在途的分组写入锁着第二次提交", async () => {
  const control = { groupsCurrent: "default" };
  let releasePut;
  const env = await bootApp({ routes: makeRoutes(control), profiles: [R11_A, R11_B], activeId: R11_A.id });
  try {
    await waitFor(() => env.el("q-name").textContent === "key-1", { label: "档案 A 连接完成" });
    await openGroupsWithSelection(env, "vip");
    control.groupPutGate = new Promise((r) => { releasePut = r; });
    const pendingA = env.click("group-apply");
    await waitFor(() => groupPutCalls(env) === 1, { label: "A 分组 PUT" });
    // 切到 B 再切回 A：busy 已被切换流程复位，A 的在途写入计数仍为 1
    await switchToProfile(env, R11_B.id);
    await switchToProfile(env, R11_A.id);
    await openGroupsWithSelection(env, "vip");
    // 不 await：未修复时第二次 PUT 会挂在同一个 gate 上，await 会让用例挂死
    env.click("group-apply");
    await flush();
    await flush();
    assert.equal(groupPutCalls(env), 1, "在途写入未结算前不得并发发起第二次 PUT");
    assert.match(env.el("group-status").textContent, /上一次分组写入仍在处理中/, "状态行说明上一次写入仍在处理");
    // 放行第一次 PUT：按正常成功路径落地
    releasePut();
    await pendingA;
    assert.match(env.el("group-status").textContent, /已切换到 vip/, "第一次 PUT 正常落地");
  } finally {
    if (releasePut) releasePut();
    await env.dispose();
  }
});

// 轮 14 B4：末页/截断页自己触发模式变化时，已累计的旧口径页与新页拼在一起就是混合
// CSV；必须停止、不下载。第一页（还没累计任何行）自己触发模式变化时整份都是新口径，
// 照常消费并下载。
test("行为：导出末页自己触发模式变化且已累计旧页 → 停止且不下载混合 CSV", async () => {
  const control = {};
  const page1Row = { created_at: 1764518400, model_name: "page-one", quota: 100 };
  const page2Row = { created_at: 1764518500, model_name: "page-two", quota: 200 };
  control.exportBody = { rows: [page1Row], total: 2, page: 1, next: 2, mode: "full", modeVerified: true };
  let blobs = 0;
  const realCreate = URL.createObjectURL;
  const realRevoke = URL.revokeObjectURL;
  URL.createObjectURL = () => { blobs += 1; return "blob:test"; };
  URL.revokeObjectURL = () => {};
  const env = await bootApp({ routes: makeRoutes(control) });
  let releaseExport;
  try {
    await env.submitConnect(SITE, SK);
    await waitFor(() => env.el("export-btn").disabled === false, { label: "导出可用" });
    await settleTrend(env); // 初始趋势先结算，避免它的模式变化干扰导出代际
    const pending = env.click("export-btn");
    await waitFor(() => exportCallsOf(env).length === 1, { label: "导出第 1 页" });
    await waitFor(() => env.clock.pendingDelays().includes(350), { label: "第 2 页节奏等待" });
    control.exportGate = new Promise((r) => { releaseExport = r; });
    // 第 2 页是末页（无 next），自己把模式切到 limited
    control.exportBody = { rows: [page2Row], total: 2, page: 2, mode: "limited", modeVerified: true };
    env.clock.advance(350);
    await waitFor(() => exportCallsOf(env).length === 2, { label: "第 2 页在途" });
    releaseExport();
    await pending;
    assert.equal(blobs, 0, "末页自己触发模式变化：不得下载混合文件");
    assert.match(env.el("export-status").textContent, /模式已变化，导出已停止/, "状态说明停止原因");
  } finally {
    URL.createObjectURL = realCreate;
    URL.revokeObjectURL = realRevoke;
    if (releaseExport) releaseExport();
    await env.dispose();
  }
});

test("行为：单页导出自己携带新模式 → 整份都是新口径，照常下载", async () => {
  const control = {};
  control.exportBody = { rows: [{ created_at: 1764518400, model_name: "only", quota: 100 }], total: 1, page: 1, mode: "limited", modeVerified: true };
  let blobs = 0;
  const realCreate = URL.createObjectURL;
  const realRevoke = URL.revokeObjectURL;
  URL.createObjectURL = () => { blobs += 1; return "blob:test"; };
  URL.revokeObjectURL = () => {};
  const env = await bootApp({ routes: makeRoutes(control) });
  try {
    await env.submitConnect(SITE, SK);
    await waitFor(() => env.el("export-btn").disabled === false, { label: "导出可用" });
    await settleTrend(env); // 初始趋势先结算，避免它的响应在导出途中改模式
    await env.click("export-btn");
    assert.equal(blobs, 1, "单页导出（整份新口径）必须照常下载");
    assert.match(env.el("export-status").textContent, /已下载/);
  } finally {
    URL.createObjectURL = realCreate;
    URL.revokeObjectURL = realRevoke;
    await env.dispose();
  }
});

// 轮 14 B5：筛选提交必须把分页复位到第 1 页并立即隐藏旧分页条；加载在途时点「下一页」
// 只能请求新筛选的 p=2，不能沿用旧页码算出 p=3。
test("行为：提交按日筛选立即复位分页，在途时点下一页请求 p=2 而不是 p=3", async () => {
  const control = {};
  control.logsBodyFor = (url) => {
    const u = new URL(url, "http://local");
    const p = Number(u.searchParams.get("p")) || 1;
    const day = u.searchParams.get("day");
    return {
      // 按日回读契约：分页固定 50；full 会话的按日响应未探测能力，modeVerified 为 false；
      // 按日 coverage 是 cached_day（rows 与 total 一致），实时才是 all_history。
      page: p, pageSize: day ? 50 : 100, total: 250, source: day ? "cache" : "live",
      rows: [{ created_at: 1764518400 + p, type: 2, model_name: `m-p${p}`, quota: 100 }],
      mode: "full", modeVerified: !day,
      coverage: day ? { scope: "cached_day", rows: 250 } : { scope: "all_history", rows: 1 },
    };
  };
  let releaseLogs;
  const env = await bootApp({ routes: makeRoutes(control) });
  try {
    await env.submitConnect(SITE, SK);
    await waitFor(() => env.el("export-btn").disabled === false, { label: "首屏明细加载完成" });
    await env.click("next-btn"); // 实时视图翻到第 2 页：state.page = 2
    await waitFor(() => env.el("page-label").textContent.includes("第 2"), { label: "实时第 2 页" });
    control.logsGate = new Promise((r) => { releaseLogs = r; });
    env.el("day-input").value = todayStr();
    env.el("log-filter").dispatch("submit", { preventDefault() {} });
    await waitFor(() => logsCallsOf(env).length === 3, { label: "筛选 p=1 在途" });
    assert.equal(env.el("pager").hidden, true, "提交后分页条立即隐藏");
    // 加载在途时点下一页：必须按新筛选的 p=2 取，而不是旧页码 +1 = 3
    env.el("next-btn").click();
    await waitFor(() => logsCallsOf(env).length === 4, { label: "下一页在途" });
    const urls = logsCallsOf(env).map((c) => c.url);
    assert.match(urls[2], /day=.*[?&]p=1/);
    assert.match(urls[3], /day=.*[?&]p=2/);
    assert.ok(!urls.some((u) => /[?&]p=3\b/.test(u)), "不得请求新筛选的 p=3");
    releaseLogs();
    await waitFor(() => env.el("pager").hidden === false, { label: "新响应后分页条重新显示" });
    assert.match(env.el("page-label").textContent, /第 2 \/ 5 页/);
  } finally {
    if (releaseLogs) releaseLogs();
    await env.dispose();
  }
});

// 轮 14 B5：明细在途时导出按钮必须锁住并说明原因——否则用户可能导出实时数据却以为
// 在导当天。按日缓存响应仍保持原有禁用语义，回到实时视图后恢复可点。
test("行为：按日筛选在途时导出按钮禁用并说明原因，实时视图恢复后解禁", async () => {
  const control = {};
  control.logsBodyFor = (url) => {
    const u = new URL(url, "http://local");
    const day = u.searchParams.get("day");
    return {
      // 按日回读契约：分页固定 50；full 会话的按日响应未探测能力，modeVerified 为 false；
      // 按日 coverage 是 cached_day（rows 与 total 一致），实时才是 all_history。
      page: 1, pageSize: day ? 50 : 100, total: 1, source: day ? "cache" : "live",
      rows: [{ created_at: 1764518400, type: 2, model_name: "m", quota: 100 }],
      mode: "full", modeVerified: !day,
      coverage: day ? { scope: "cached_day", rows: 1 } : { scope: "all_history", rows: 1 },
    };
  };
  let releaseCache, releaseLive;
  const env = await bootApp({ routes: makeRoutes(control) });
  try {
    await env.submitConnect(SITE, SK);
    await waitFor(() => env.el("export-btn").disabled === false, { label: "实时视图可导出" });
    control.logsGate = new Promise((r) => { releaseCache = r; });
    env.el("day-input").value = todayStr();
    env.el("log-filter").dispatch("submit", { preventDefault() {} });
    await waitFor(() => logsCallsOf(env).length === 2, { label: "按日查询在途" });
    assert.equal(env.el("export-btn").disabled, true, "明细在途时导出禁用");
    assert.equal(env.el("export-btn").title, "明细正在加载，请稍候。");
    releaseCache();
    await waitFor(() => env.el("coverage-note").textContent.includes("服务端缓存"), { label: "cache 响应渲染" });
    assert.equal(env.el("export-btn").disabled, true, "按日缓存数据仍不可导出");
    assert.equal(env.el("export-btn").title, "导出是实时接口，不支持按日缓存数据；清空日期后可导出。");
    // 清空日期回到实时视图：在途时同样锁住，实时响应后恢复可点
    control.logsGate = new Promise((r) => { releaseLive = r; });
    env.el("day-input").value = "";
    env.el("log-filter").dispatch("submit", { preventDefault() {} });
    await waitFor(() => logsCallsOf(env).length === 3, { label: "实时查询在途" });
    assert.equal(env.el("export-btn").disabled, true, "实时查询在途同样禁用");
    releaseLive();
    await waitFor(() => env.el("export-btn").disabled === false, { label: "实时响应后恢复" });
    assert.equal(env.el("export-btn").title, "");
  } finally {
    if (releaseCache) releaseCache();
    if (releaseLive) releaseLive();
    await env.dispose();
  }
});

// 轮 14 B7：逐日补齐的调度器不检查模式代际。某天响应触发模式变化后，队列里剩余天仍被
// 逐个派发（旧口径、浪费上游额度，且 stale 分支跳过 429 暂停处理）。代际变化后必须停派，
// 由 modeDirty 统一重载一次。
test("行为：逐日补齐途中模式变化 → 剩余天不再派发，按 modeDirty 重载一次", async () => {
  const control = {};
  control.trendPlan = [{ status: 404, error: "not_found" }]; // 旧 Worker：批量 404 → 逐日
  control.summaryMode = "limited"; // 第一天响应携带新模式
  let releaseSummary;
  control.summaryGate = new Promise((r) => { releaseSummary = r; });
  const env = await bootApp({ routes: makeRoutes(control) });
  const trendCalls = () => env.fetchCalls.filter((c) => c.url.startsWith("/api/trend")).length;
  const summaryCalls = () => env.fetchCalls.filter((c) => c.url.startsWith("/api/summary")).length;
  try {
    await env.submitConnect(SITE, SK);
    // 逐日调度并发 3：首批最多 3 天同时在路上，之后由 shouldContinue 拦截剩余天。
    await waitFor(() => summaryCalls() === 3, { label: "逐日首批（并发 3）" });
    control.trendMode = "limited"; // 重载按新模式返回
    releaseSummary();
    await settleTrend(env);
    assert.equal(summaryCalls(), 3, "模式代际变化后不得再派发剩余 4 天");
    assert.equal(trendCalls(), 2, "本轮按 modeDirty 整批重载一次");
    assert.match(env.el("trend-total").textContent, /已加载 7\/7 天/, "重载按新模式渲染");
    assert.ok(!env.el("trend-note").textContent.includes("暂无数据"), "不得落「暂无数据」");
  } finally {
    releaseSummary();
    await env.dispose();
  }
});

// 轮 14 B8：导出响应不验形、next 不校验前进。next ≤ 当前页会让循环原地重取，坏 rows
// 会抛错或拼出脏 CSV。验形失败必须停止、不下载，且请求次数有界。
test("行为：导出下一页不前进（next ≤ 当前页）→ 验形拒绝、请求有界、不下载", async () => {
  const control = {};
  const page1Row = { created_at: 1764518400, model_name: "page-one", quota: 100 };
  control.exportBody = { rows: [page1Row], total: 3, page: 1, next: 2, mode: "full", modeVerified: true };
  let blobs = 0;
  const realCreate = URL.createObjectURL;
  const realRevoke = URL.revokeObjectURL;
  URL.createObjectURL = () => { blobs += 1; return "blob:test"; };
  URL.revokeObjectURL = () => {};
  const env = await bootApp({ routes: makeRoutes(control) });
  try {
    await env.submitConnect(SITE, SK);
    await waitFor(() => env.el("export-btn").disabled === false, { label: "导出可用" });
    const pending = env.click("export-btn");
    await waitFor(() => exportCallsOf(env).length === 1, { label: "导出第 1 页" });
    await waitFor(() => env.clock.pendingDelays().includes(350), { label: "第 2 页节奏等待" });
    // 第 2 页不前进：next=1 ≤ 当前页 2，修复后必须拒绝并停止，不能原地重取
    control.exportBody = { rows: [], total: 3, page: 2, next: 1, mode: "full", modeVerified: true };
    env.clock.advance(350);
    await waitFor(() => exportCallsOf(env).length === 2, { label: "第 2 页返回" });
    // 修复后循环已 break、导出已结算；不再推进时钟，确认没有继续发请求（不 await pending，
    // 未修复时它停在下一次节奏 sleep 上，避免用例挂死）。
    for (let i = 0; i < 8; i++) await flush();
    assert.equal(exportCallsOf(env).length, 2, "next 不前进时请求次数有界（不得原地打转）");
    assert.equal(blobs, 0, "坏响应不得下载");
    assert.match(env.el("export-status").textContent, /无法识别的内容/, "状态说明坏响应");
    assert.equal(env.el("export-btn").disabled, false, "导出已结算，按钮恢复可用");
    void pending;
  } finally {
    URL.createObjectURL = realCreate;
    URL.revokeObjectURL = realRevoke;
    await env.dispose();
  }
});

test("行为：导出 rows 非数组 → 验形拒绝、不下载", async () => {
  const control = {};
  control.exportBody = { rows: "x", total: 1, page: 1, mode: "full", modeVerified: true };
  let blobs = 0;
  const realCreate = URL.createObjectURL;
  const realRevoke = URL.revokeObjectURL;
  URL.createObjectURL = () => { blobs += 1; return "blob:test"; };
  URL.revokeObjectURL = () => {};
  const env = await bootApp({ routes: makeRoutes(control) });
  try {
    await env.submitConnect(SITE, SK);
    await waitFor(() => env.el("export-btn").disabled === false, { label: "导出可用" });
    await env.click("export-btn");
    assert.equal(exportCallsOf(env).length, 1, "只发一次请求即停止");
    assert.equal(blobs, 0, "坏 rows 不得下载");
    assert.match(env.el("export-status").textContent, /无法识别的内容/);
  } finally {
    URL.createObjectURL = realCreate;
    URL.revokeObjectURL = realRevoke;
    await env.dispose();
  }
});

test("行为：正常两页导出（next 前进）仍成功下载", async () => {
  const control = {};
  const page1Row = { created_at: 1764518400, model_name: "page-one", quota: 100 };
  const page2Row = { created_at: 1764518500, model_name: "page-two", quota: 200 };
  control.exportBody = { rows: [page1Row], total: 2, page: 1, next: 2, mode: "full", modeVerified: true };
  let blobs = 0;
  const realCreate = URL.createObjectURL;
  const realRevoke = URL.revokeObjectURL;
  URL.createObjectURL = () => { blobs += 1; return "blob:test"; };
  URL.revokeObjectURL = () => {};
  const env = await bootApp({ routes: makeRoutes(control) });
  try {
    await env.submitConnect(SITE, SK);
    await waitFor(() => env.el("export-btn").disabled === false, { label: "导出可用" });
    const pending = env.click("export-btn");
    await waitFor(() => exportCallsOf(env).length === 1, { label: "导出第 1 页" });
    await waitFor(() => env.clock.pendingDelays().includes(350), { label: "第 2 页节奏等待" });
    control.exportBody = { rows: [page2Row], total: 2, page: 2, mode: "full", modeVerified: true };
    env.clock.advance(350);
    await pending;
    assert.equal(exportCallsOf(env).length, 2);
    assert.equal(blobs, 1, "正常两页导出必须下载");
    assert.match(env.el("export-status").textContent, /已下载/);
  } finally {
    URL.createObjectURL = realCreate;
    URL.revokeObjectURL = realRevoke;
    await env.dispose();
  }
});

// ---- 修复轮 15 ----

// 轮 15 P2：loadLogs 在 await api 之外抛出的非请求异常（渲染/存储等）必须由 loadLogs
// 自己收口：清 logsPending、解锁导出、按来源结算首屏提示，不能把按钮永久锁在「明细正在加载」。
test("行为：明细加载途中渲染异常 → 导出解锁、状态收口、首屏提示按失败结算", async () => {
  const control = {};
  let releaseLogs;
  control.logsGate = new Promise((r) => { releaseLogs = r; });
  control.logsMode = "limited"; // 明细响应触发 full→limited 模式切换：syncMode 的切换分支要动 DOM
  const env = await bootApp({
    routes: makeRoutes(control),
    profiles: [PROFILE],
    activeId: PROFILE_ID,
    beforeImport: ({ storage }) => { seedSnapshot(storage); },
  });
  const realGet = env.document.getElementById.bind(env.document);
  let rejections = 0;
  const onRejection = () => { rejections += 1; };
  process.on("unhandledRejection", onRejection);
  try {
    // 趋势（full）先落地，保证明细响应才是触发模式切换的那一条；trend-progress 初始就是空串，
    // 必须等请求真正发出后再等它收尾，否则 settleTrend 会在加载开始前提前返回
    await waitFor(() => env.fetchCalls.some((c) => c.url.startsWith("/api/trend")), { label: "趋势请求已发出" });
    await settleTrend(env);
    await waitFor(() => env.el("export-btn").disabled === true, { label: "明细在途锁导出" });
    // 武装：syncMode 模式切换分支清图表时抛一次同步异常
    let armed = true;
    env.document.getElementById = (id) => {
      if (armed && id === "trend-chart") { armed = false; throw new Error("render boom"); }
      return realGet(id);
    };
    releaseLogs();
    await waitFor(() => env.el("logs-status").textContent === "页面内部错误，请刷新后重试。", { label: "明细异常收口" });
    assert.equal(env.el("export-btn").disabled, false, "非请求异常后导出按钮必须解锁");
    assert.equal(env.el("export-btn").title, "", "标题不再停留在「明细正在加载」");
    assert.match(env.note(), /明细未能更新/, "首屏提示按来源失败结算");
    // 再提交一次筛选：正常加载，按钮恢复可用
    env.document.getElementById = realGet;
    await env.el("log-filter").dispatch("submit", { preventDefault() {} });
    await waitFor(() => env.el("logs-status").textContent === "", { label: "再次加载完成" });
    assert.equal(env.el("export-btn").disabled, false);
    for (let i = 0; i < 5; i++) await flush();
    assert.equal(rejections, 0, "收口后不得有 unhandled rejection");
  } finally {
    env.document.getElementById = realGet;
    process.off("unhandledRejection", onRejection);
    if (releaseLogs) releaseLogs();
    await env.dispose();
  }
});

// 轮 15 P3：空页 + next 前进会以 350ms/页无界翻页（20000 行截断按已拉取行数计，空页
// 永远到不了）。空页不允许带 next：按坏响应拒绝，只发 1 次请求、不下载。
test("行为：导出空页带 next → 验形拒绝、只请求一次、不下载", async () => {
  const control = {};
  control.exportBody = { rows: [], total: 3, page: 1, next: 2, mode: "full", modeVerified: true };
  let blobs = 0;
  const realCreate = URL.createObjectURL;
  const realRevoke = URL.revokeObjectURL;
  URL.createObjectURL = () => { blobs += 1; return "blob:test"; };
  URL.revokeObjectURL = () => {};
  const env = await bootApp({ routes: makeRoutes(control) });
  try {
    await env.submitConnect(SITE, SK);
    await waitFor(() => env.el("export-btn").disabled === false, { label: "导出可用" });
    const pending = env.click("export-btn");
    await waitFor(() => exportCallsOf(env).length === 1, { label: "导出第 1 页" });
    // 若实现未拒绝空页，会在 350ms 节奏后继续请求下一页：推进时钟暴露它
    env.clock.advance(350);
    for (let i = 0; i < 8; i++) { await flush(); env.clock.advance(350); }
    assert.equal(exportCallsOf(env).length, 1, "空页带 next 必须拒绝，不得继续翻页");
    assert.equal(blobs, 0, "空页带 next 不得下载");
    assert.match(env.el("export-status").textContent, /无法识别的内容/, "状态说明坏响应");
    await pending;
  } finally {
    URL.createObjectURL = realCreate;
    URL.revokeObjectURL = realRevoke;
    await env.dispose();
  }
});

// ---- 修复轮 16 ----

// 轮 16 P2（Codex 复评）：catch 里的结算步骤必须各自独立兜底——结算途中访问某个节点
// 抛异常（这里让 export-btn 取节点就抛），不能挡住日志状态与首屏提示的结算，
// 否则提示要拖到 30 秒看门狗、状态停在「加载明细…」。
test("行为：结算步骤异常互相隔离 → 状态与首屏提示仍立即收口、无 unhandled rejection", async () => {
  const control = {};
  let releaseLogs;
  control.logsGate = new Promise((r) => { releaseLogs = r; });
  control.logsMode = "limited"; // 明细响应触发 full→limited 模式切换：syncMode 的切换分支要动 DOM
  const env = await bootApp({
    routes: makeRoutes(control),
    profiles: [PROFILE],
    activeId: PROFILE_ID,
    beforeImport: ({ storage }) => { seedSnapshot(storage); },
  });
  const realGet = env.document.getElementById.bind(env.document);
  let rejections = 0;
  const onRejection = () => { rejections += 1; };
  process.on("unhandledRejection", onRejection);
  try {
    await waitFor(() => env.fetchCalls.some((c) => c.url.startsWith("/api/trend")), { label: "趋势请求已发出" });
    await settleTrend(env);
    await waitFor(() => env.el("export-btn").disabled === true, { label: "明细在途锁导出" });
    // 武装：先让 syncMode 清图表时抛一次；此后结算期间取 export-btn 节点也抛
    let armTrend = true;
    let breakExportBtn = true;
    env.document.getElementById = (id) => {
      if (armTrend && id === "trend-chart") { armTrend = false; throw new Error("render boom"); }
      if (breakExportBtn && id === "export-btn") throw new Error("node boom");
      return realGet(id);
    };
    releaseLogs();
    // 不推进时钟（30 秒看门狗未到）：状态与首屏提示必须已按失败收口
    await waitFor(() => env.el("logs-status").textContent === "页面内部错误，请刷新后重试。", { label: "明细异常收口" });
    assert.match(env.note(), /明细未能更新/, "结算步骤抛异常不能跳过首屏提示的失败结算");
    for (let i = 0; i < 5; i++) await flush();
    assert.equal(rejections, 0, "结算异常被隔离，不得产生 unhandled rejection");
    // 节点恢复后再提交筛选：正常加载、导出解锁
    env.document.getElementById = realGet;
    await env.el("log-filter").dispatch("submit", { preventDefault() {} });
    await waitFor(() => env.el("logs-status").textContent === "", { label: "再次加载完成" });
    assert.equal(env.el("export-btn").disabled, false, "后续加载成功后导出可用");
  } finally {
    env.document.getElementById = realGet;
    process.off("unhandledRejection", onRejection);
    if (releaseLogs) releaseLogs();
    await env.dispose();
  }
});

// 轮 16 P3（B 复评）：catch 收口要复用 settleLogsFailure 的按日语义——按日筛选异常时
// 导出按钮按「缓存/错误」锁定（不能放开实时导出），覆盖说明与分页也按失败清理；
// 实时筛选异常则按 live 语义恢复可导出。
test("行为：按日筛选异常 → 导出按日语义锁定；实时筛选异常 → 按 live 恢复", async () => {
  const control = {};
  const env = await bootApp({ routes: makeRoutes(control), profiles: [PROFILE], activeId: PROFILE_ID });
  const realGet = env.document.getElementById.bind(env.document);
  let armTrend = true;
  try {
    await waitFor(() => env.fetchCalls.some((c) => c.url.startsWith("/api/trend")), { label: "趋势请求已发出" });
    await settleTrend(env);
    await waitFor(() => env.el("export-btn").disabled === false, { label: "初始明细加载完成" });
    assert.notEqual(env.el("coverage-note").textContent, "", "初始加载有覆盖说明，便于断言被清掉");
    // 武装：syncMode 模式切换分支清图表时抛异常（每段响应各触发一次模式变化）
    env.document.getElementById = (id) => {
      if (armTrend && id === "trend-chart") { armTrend = false; throw new Error("render boom"); }
      return realGet(id);
    };
    // 第一段：按日筛选（state.day 有值），响应触发 full→limited 模式切换并抛异常
    env.el("day-input").value = todayStr();
    control.logsMode = "limited";
    await env.el("log-filter").dispatch("submit", { preventDefault() {} });
    await waitFor(() => env.el("logs-status").textContent === "页面内部错误，请刷新后重试。", { label: "按日异常收口" });
    assert.equal(env.el("export-btn").disabled, true, "按日异常不能放开导出（不能回落 live）");
    assert.equal(env.el("export-btn").title, "导出是实时接口，不支持按日缓存数据；清空日期后可导出。");
    assert.equal(env.el("coverage-note").textContent, "", "按日异常要清掉上一次的覆盖说明");
    assert.equal(env.el("pager").hidden, true, "按日异常要隐藏分页");
    // 第二段：清空日期后实时筛选，响应触发 limited→full 模式切换并抛异常 → 按 live 语义可导出
    env.el("day-input").value = "";
    control.logsMode = "full";
    armTrend = true;
    await env.el("log-filter").dispatch("submit", { preventDefault() {} });
    await waitFor(() => env.el("export-btn").disabled === false, { label: "实时异常后导出按 live 解锁" });
    assert.equal(env.el("export-btn").title, "");
    assert.equal(env.el("logs-status").textContent, "页面内部错误，请刷新后重试。");
  } finally {
    env.document.getElementById = realGet;
    await env.dispose();
  }
});

// ---- 修复轮 17 ----

// 轮 17 P3：旧代际重拉（keepSnapshot:true）的请求失败必须按 day 语义收口。
// 场景：首屏明细在途时提交按日筛选（首屏响应作废、明细来源保持首屏 pending）→
// 按日请求在途时模式切到 limited → 放行后按日响应是旧代际 → 触发重拉 →
// 重拉请求本身失败（HTTP 500）。修复前：结算走 keepSnapshot 早退分支，logSource
// 停在陈旧的 live，导出按钮被错误解锁。
test("行为：按日筛选下旧代际重拉请求失败 → 导出按 day 语义锁定、状态与提示收口", async () => {
  const control = {};
  let releaseFirst, releaseDay, releaseReload;
  control.logsGateOnce = new Promise((r) => { releaseFirst = r; }); // 首屏明细挂起
  const env = await bootApp({
    routes: makeRoutes(control),
    profiles: [PROFILE],
    activeId: PROFILE_ID,
    // 播种快照：首屏提示处于 pending，结算后按来源失败收口（不播种则提示是空操作）。
    beforeImport: ({ storage }) => { seedSnapshot(storage); },
  });
  const logsCalls = () => env.fetchCalls.filter((c) => c.url.startsWith("/api/logs")).length;
  try {
    await waitFor(() => logsCalls() === 1, { label: "首屏明细在途" });
    await settleTrend(env);
    // 首屏明细仍在途时提交按日筛选：首屏请求作废（永不结算），明细来源保持 pending。
    control.logsGate = new Promise((r) => { releaseDay = r; });
    env.el("day-input").value = todayStr();
    await env.el("log-filter").dispatch("submit", { preventDefault() {} });
    await waitFor(() => logsCalls() === 2, { label: "按日明细在途" });
    // 按日请求在途时把模式切到 limited（代际 +1）：放行后按日响应即旧代际。
    control.trendMode = "limited";
    await env.rangeButton(14).click();
    await waitFor(() => env.el("mode-label").textContent === "仅最近 1000 条", { label: "模式切到 limited" });
    await settleTrend(env);
    // 重拉改为挂起，放行旧代际的按日响应 → 触发唯一一次重拉。
    control.logsGate = new Promise((r) => { releaseReload = r; });
    releaseDay();
    await waitFor(() => logsCalls() === 3, { label: "旧代际重拉在途" });
    // 重拉请求本身失败（HTTP 500）。
    control.logsStatus = 500;
    control.logsError = "timeout";
    releaseReload();
    await waitFor(() => env.el("logs-status").textContent !== "加载明细…", { label: "重拉失败结算" });
    assert.equal(env.el("export-btn").disabled, true, "按日筛选下重拉失败不能以陈旧的 live 解锁导出");
    assert.equal(env.el("export-btn").title, "导出是实时接口，不支持按日缓存数据；清空日期后可导出。");
    assert.equal(env.el("logs-status").textContent, "模式已变化，明细未更新", "状态行按结算文案收口");
    assert.match(env.note(), /明细未能更新/, "首屏提示按来源失败结算");
    assert.equal(logsCalls(), 3, "重拉失败不再触发新的重拉");
  } finally {
    if (releaseFirst) releaseFirst();
    if (releaseDay) releaseDay();
    if (releaseReload) releaseReload();
    await env.dispose();
  }
});

// 轮 17 P3：重拉分支内部的异常（渲染抛出）同样按 day 语义收口，且不得成为
// unhandled rejection。修复前外层 catch 以「页面内部错误」结算且 keepSnapshot
// 早退不碰 logSource，按日筛选下导出按钮同样会被陈旧的 live 解锁。
// 轮 19 P3：不再用合成的 mode 元数据把异常塞进 syncMode。响应按真实契约构造——
// full 会话发出的按日回读是 mode:"full" + modeVerified:false（按日路径不探测能力，
// modeVerifiedOf 为 false）；limited 会话的重拉响应是 mode:"limited" +
// modeVerified:true。两者都不改写模式，异常注入点改到「先建后换」的行构建阶段
// （第二张卡片的 article 创建抛错）：此时 logSource 还没被这条响应写过，来源仍只能
// 由异常分支的结算重设。
test("行为：按日筛选下旧代际重拉渲染构建异常 → 按 day 语义收口、无 unhandled rejection", async () => {
  const control = {};
  let releaseDay, releaseReload;
  const row = { created_at: 1764518400, type: 2, model_name: "m", quota: 100 };
  let dayResponses = 0;
  control.logsBodyFor = (url) => {
    if (!url.includes("day=")) return null;
    dayResponses += 1;
    if (dayResponses === 1) {
      // full 会话发出的按日回读（随后因模式切换成为旧代际）：不会探测 caps，
      // 所以 modeVerified 为 false。
      return {
        page: 1, pageSize: 50, total: 250, rows: [row], source: "cache", mode: "full", modeVerified: false,
        coverage: { scope: "cached_day", rows: 250 },
      };
    }
    // limited 会话发出的重拉：模式与当前一致（不改写模式），两行让构建在第二张卡片抛错。
    return {
      page: 1, pageSize: 50, total: 250, source: "cache", mode: "limited", modeVerified: true,
      rows: [row, { ...row, created_at: 1764518401, model_name: "m2" }],
      coverage: { scope: "cached_day", rows: 250 },
    };
  };
  const env = await bootApp({ routes: makeRoutes(control), profiles: [PROFILE], activeId: PROFILE_ID });
  const logsCalls = () => env.fetchCalls.filter((c) => c.url.startsWith("/api/logs")).length;
  const realCreate = env.document.createElement;
  let rejections = 0;
  const onRejection = () => { rejections += 1; };
  process.on("unhandledRejection", onRejection);
  try {
    // 首屏实时明细成功：导出按 live 解锁（对照基线）。
    await waitFor(() => env.el("export-btn").disabled === false, { label: "首屏明细完成" });
    await settleTrend(env);
    // 按日筛选请求挂起；在途时模式切到 limited（代际 +1）。
    control.logsGate = new Promise((r) => { releaseDay = r; });
    env.el("day-input").value = todayStr();
    await env.el("log-filter").dispatch("submit", { preventDefault() {} });
    await waitFor(() => logsCalls() === 2, { label: "按日明细在途" });
    control.trendMode = "limited";
    await env.rangeButton(14).click();
    await waitFor(() => env.el("mode-label").textContent === "仅最近 1000 条", { label: "模式切到 limited" });
    await settleTrend(env);
    // 重拉挂起；放行旧代际的按日响应 → 触发唯一一次重拉。
    control.logsGate = new Promise((r) => { releaseReload = r; });
    releaseDay();
    await waitFor(() => logsCalls() === 3, { label: "旧代际重拉在途" });
    // 行构建阶段抛异常：第二张日志卡（article）创建失败。此时这条响应的 source
    // 尚未写入 state.logSource，来源只能由异常结算重设。
    let articles = 0;
    env.document.createElement = (tag) => {
      if (tag === "article") {
        articles += 1;
        if (articles === 2) throw new Error("render boom");
      }
      return realCreate(tag);
    };
    releaseReload();
    await waitFor(() => env.el("logs-status").textContent !== "加载明细…", { label: "重拉异常结算" });
    assert.equal(env.el("export-btn").disabled, true, "按日筛选下重拉异常不能以陈旧的 live 解锁导出");
    assert.equal(env.el("export-btn").title, "导出是实时接口，不支持按日缓存数据；清空日期后可导出。");
    assert.equal(env.el("logs-status").textContent, "模式已变化，明细未更新", "状态行按结算文案收口");
    assert.equal(env.el("coverage-note").textContent, "", "覆盖说明按失败语义清理");
    assert.equal(env.el("pager").hidden, true, "分页按失败语义隐藏");
    assert.equal(logsCalls(), 3, "构建异常不触发新的重拉");
    // 半成品不得进入列表：第一张卡片建在脱离文档的容器里，构建失败后被整体丢弃
    // （列表在按日筛选提交时已被有意清空，保持为空）。
    assert.equal(env.el("log-list").childNodes.length, 0, "构建失败的行不得进入列表");
    for (let i = 0; i < 5; i++) await flush();
    assert.equal(rejections, 0, "异常已被 loadLogs 收口，不得产生 unhandled rejection");
  } finally {
    env.document.createElement = realCreate;
    process.off("unhandledRejection", onRejection);
    if (releaseDay) releaseDay();
    if (releaseReload) releaseReload();
    await env.dispose();
  }
});

// 轮 17 P3：旧代际重拉失败保留已渲染的明细数据（keepSnapshot 语义不变）；
// 实时视图（无按日筛选）按 live 语义收口——导出保持可用，不把 logSource 置为 error。
test("行为：快照首屏旧代际重拉失败 → 保留已渲染明细、按 live 语义收口", async () => {
  const control = {};
  let releaseFirst, releaseReload;
  control.logsGateOnce = new Promise((r) => { releaseFirst = r; });
  const env = await bootApp({
    routes: makeRoutes(control),
    profiles: [PROFILE],
    activeId: PROFILE_ID,
    beforeImport: ({ storage }) => { seedSnapshot(storage); },
  });
  const logsCalls = () => env.fetchCalls.filter((c) => c.url.startsWith("/api/logs")).length;
  try {
    await waitFor(() => logsCalls() === 1, { label: "首屏明细在途" });
    assert.ok(env.el("log-list").childNodes.length > 0, "快照已渲染明细");
    await settleTrend(env);
    // 首屏明细在途时把模式切到 limited（代际 +1）：放行后首屏响应即旧代际。
    control.trendMode = "limited";
    await env.rangeButton(14).click();
    await waitFor(() => env.el("mode-label").textContent === "仅最近 1000 条", { label: "模式切到 limited" });
    await settleTrend(env);
    control.logsGate = new Promise((r) => { releaseReload = r; });
    releaseFirst();
    await waitFor(() => logsCalls() === 2, { label: "旧代际重拉在途" });
    control.logsStatus = 500;
    control.logsError = "timeout";
    releaseReload();
    await waitFor(() => env.el("logs-status").textContent !== "加载明细…", { label: "重拉失败结算" });
    assert.ok(env.el("log-list").childNodes.length > 0, "已渲染的明细数据保留");
    assert.equal(env.el("export-btn").disabled, false, "实时视图按 live 语义保持可导出");
    assert.equal(env.el("logs-status").textContent, "模式已变化，明细未更新", "状态行按结算文案收口");
    assert.match(env.note(), /明细未能更新/, "首屏提示按来源失败结算");
  } finally {
    if (releaseFirst) releaseFirst();
    if (releaseReload) releaseReload();
    await env.dispose();
  }
});

// ---- 修复轮 18 ----

// 轮 18 P2（Claude 评审）：按日筛选下旧代际重拉收到坏 200（验形拒绝）也必须按 day
// 语义收口。此前该分支的 daySemantics 没有测试钉住——删掉它全量仍全绿。
test("行为：按日筛选下旧代际重拉收到坏 200 → 导出按 day 语义锁定、状态与提示收口", async () => {
  const control = {};
  let releaseFirst, releaseDay, releaseReload;
  control.logsGateOnce = new Promise((r) => { releaseFirst = r; }); // 首屏明细挂起
  const row = { created_at: 1764518400, type: 2, model_name: "m", quota: 100 };
  let dayResponses = 0;
  control.logsBodyFor = (url) => {
    if (!url.includes("day=")) return null; // 实时请求走默认 live 响应
    dayResponses += 1;
    if (dayResponses === 1) {
      return { page: 1, pageSize: 50, total: 250, rows: [row], source: "cache", coverage: { scope: "cached_day", rows: 250 } };
    }
    // 重拉的响应：HTTP 200 但验形失败（total 非数字是故意拼造的坏形状），logsBodyInvalid 会拒绝。
    return { page: 1, pageSize: 50, total: "x", rows: [], source: "cache" };
  };
  const env = await bootApp({
    routes: makeRoutes(control),
    profiles: [PROFILE],
    activeId: PROFILE_ID,
    beforeImport: ({ storage }) => { seedSnapshot(storage); },
  });
  const logsCalls = () => env.fetchCalls.filter((c) => c.url.startsWith("/api/logs")).length;
  try {
    await waitFor(() => logsCalls() === 1, { label: "首屏明细在途" });
    await settleTrend(env);
    control.logsGate = new Promise((r) => { releaseDay = r; });
    env.el("day-input").value = todayStr();
    await env.el("log-filter").dispatch("submit", { preventDefault() {} });
    await waitFor(() => logsCalls() === 2, { label: "按日明细在途" });
    control.trendMode = "limited";
    await env.rangeButton(14).click();
    await waitFor(() => env.el("mode-label").textContent === "仅最近 1000 条", { label: "模式切到 limited" });
    await settleTrend(env);
    // 重拉挂起；放行旧代际的按日响应 → 触发唯一一次重拉。
    control.logsGate = new Promise((r) => { releaseReload = r; });
    releaseDay();
    await waitFor(() => logsCalls() === 3, { label: "旧代际重拉在途" });
    releaseReload();
    await waitFor(() => env.el("logs-status").textContent !== "加载明细…", { label: "坏 200 结算" });
    assert.equal(env.el("export-btn").disabled, true, "按日筛选下坏 200 不能以陈旧的 live 解锁导出");
    assert.equal(env.el("export-btn").title, "导出是实时接口，不支持按日缓存数据；清空日期后可导出。");
    assert.equal(env.el("logs-status").textContent, "模式已变化，明细未更新", "状态行按结算文案收口");
    assert.equal(env.el("coverage-note").textContent, "", "覆盖说明按失败语义清理");
    assert.equal(env.el("pager").hidden, true, "分页按失败语义隐藏");
    assert.match(env.note(), /明细未能更新/, "首屏提示按来源失败结算");
    assert.equal(logsCalls(), 3, "坏 200 不触发新的重拉");
  } finally {
    if (releaseFirst) releaseFirst();
    if (releaseDay) releaseDay();
    if (releaseReload) releaseReload();
    await env.dispose();
  }
});

// 轮 18 P2（Claude 评审）：按日筛选下连续两次旧代际响应（重拉预算耗尽）同样必须
// 按 day 语义收口。此前预算耗尽分支的 daySemantics 没有测试钉住。
test("行为：按日筛选下旧代际重拉预算耗尽 → 导出按 day 语义锁定、状态与提示收口", async () => {
  const control = {};
  let releaseFirst, releaseDay, releaseReload;
  control.logsGateOnce = new Promise((r) => { releaseFirst = r; }); // 首屏明细挂起
  const env = await bootApp({
    routes: makeRoutes(control),
    profiles: [PROFILE],
    activeId: PROFILE_ID,
    beforeImport: ({ storage }) => { seedSnapshot(storage); },
  });
  const logsCalls = () => env.fetchCalls.filter((c) => c.url.startsWith("/api/logs")).length;
  try {
    await waitFor(() => logsCalls() === 1, { label: "首屏明细在途" });
    await settleTrend(env);
    control.logsGate = new Promise((r) => { releaseDay = r; });
    env.el("day-input").value = todayStr();
    await env.el("log-filter").dispatch("submit", { preventDefault() {} });
    await waitFor(() => logsCalls() === 2, { label: "按日明细在途" });
    control.trendMode = "limited";
    await env.rangeButton(14).click();
    await waitFor(() => env.el("mode-label").textContent === "仅最近 1000 条", { label: "模式切到 limited" });
    await settleTrend(env);
    control.logsGate = new Promise((r) => { releaseReload = r; });
    releaseDay();
    await waitFor(() => logsCalls() === 3, { label: "旧代际重拉在途" });
    // 重拉在途时把模式切回 full（代际再 +1）：重拉的响应也是旧代际 → 预算耗尽。
    control.trendMode = "";
    await env.rangeButton(7).click();
    await waitFor(() => env.el("mode-label").textContent === "完整历史", { label: "模式切回 full" });
    await settleTrend(env);
    releaseReload();
    await waitFor(() => env.el("logs-status").textContent === "模式已变化，明细未更新", { label: "预算耗尽收口" });
    assert.equal(env.el("export-btn").disabled, true, "按日筛选下预算耗尽不能以陈旧的 live 解锁导出");
    assert.equal(env.el("export-btn").title, "导出是实时接口，不支持按日缓存数据；清空日期后可导出。");
    assert.equal(env.el("coverage-note").textContent, "", "覆盖说明按失败语义清理");
    assert.equal(env.el("pager").hidden, true, "分页按失败语义隐藏");
    assert.match(env.note(), /明细未能更新/, "首屏提示按来源失败结算");
    assert.equal(logsCalls(), 3, "预算耗尽不再重拉");
  } finally {
    if (releaseFirst) releaseFirst();
    if (releaseDay) releaseDay();
    if (releaseReload) releaseReload();
    await env.dispose();
  }
});

// 轮 18 P3：结算先把状态（logSource）落定再写 DOM——结算途中取节点抛错
// （旧 HTML + 新 JS 混缓存缺节点）时，按日视图的导出仍按 day 锁定。
// 故障注入：把 state.logSource 的赋值移回 DOM 写入之后，本用例变红。
test("行为：结算途中取节点抛错 → 按日视图导出仍按 day 锁定（状态先于 DOM）", async () => {
  const control = {};
  let releaseFirst, releaseDay, releaseReload;
  control.logsGateOnce = new Promise((r) => { releaseFirst = r; }); // 首屏明细挂起
  const env = await bootApp({
    routes: makeRoutes(control),
    profiles: [PROFILE],
    activeId: PROFILE_ID,
    beforeImport: ({ storage }) => { seedSnapshot(storage); },
  });
  const logsCalls = () => env.fetchCalls.filter((c) => c.url.startsWith("/api/logs")).length;
  const realGet = env.document.getElementById.bind(env.document);
  try {
    await waitFor(() => logsCalls() === 1, { label: "首屏明细在途" });
    await settleTrend(env);
    control.logsGate = new Promise((r) => { releaseDay = r; });
    env.el("day-input").value = todayStr();
    await env.el("log-filter").dispatch("submit", { preventDefault() {} });
    await waitFor(() => logsCalls() === 2, { label: "按日明细在途" });
    control.trendMode = "limited";
    await env.rangeButton(14).click();
    await waitFor(() => env.el("mode-label").textContent === "仅最近 1000 条", { label: "模式切到 limited" });
    await settleTrend(env);
    control.logsGate = new Promise((r) => { releaseReload = r; });
    releaseDay();
    await waitFor(() => logsCalls() === 3, { label: "旧代际重拉在途" });
    // 结算途中取 logs-status 节点就抛：状态赋值必须先于 DOM 写入，导出才不会漏锁。
    env.document.getElementById = (id) => {
      if (id === "logs-status") throw new Error("node boom");
      return realGet(id);
    };
    control.logsStatus = 500;
    control.logsError = "timeout";
    releaseReload();
    // logs-status 本身不可读：以首屏提示的失败结算为完成信号。
    await waitFor(() => env.note().includes("明细未能更新"), { label: "首屏提示按来源失败结算" });
    assert.equal(env.el("export-btn").disabled, true, "节点异常不能绕过按日语义：导出仍须锁定");
    assert.equal(env.el("export-btn").title, "导出是实时接口，不支持按日缓存数据；清空日期后可导出。");
  } finally {
    env.document.getElementById = realGet;
    if (releaseFirst) releaseFirst();
    if (releaseDay) releaseDay();
    if (releaseReload) releaseReload();
    await env.dispose();
  }
});

// ---- 修复轮 19 ----

// 轮 19 P3-B：按日回读的来源只有 cache / none / error（src/routes.js 的
// handleCachedDayLogs）。source 缺失或未知值时不能放行——成功路径会回落 live
// 或保留未知值，把按日视图的导出按钮错误解锁。修法：logsBodyInvalid 增加按日
// 校验，坏形状按现有 bad 200 路径结算（状态文案、覆盖说明/分页清理、导出按
// day 语义锁定）。
test("行为：按日响应缺 source → 按坏响应结算、导出按 day 语义锁定", async () => {
  const control = {};
  // 实时请求走默认 live 响应；按日请求故意拼造缺 source 的坏形状（Worker 不会这样回）。
  control.logsBodyFor = (url) => (url.includes("day=") ? { page: 1, pageSize: 50, total: 0, rows: [] } : null);
  const env = await bootApp({ routes: makeRoutes(control), profiles: [PROFILE], activeId: PROFILE_ID });
  try {
    await waitFor(() => env.el("export-btn").disabled === false, { label: "首屏实时明细完成" });
    assert.notEqual(env.el("coverage-note").textContent, "", "首屏有覆盖说明，便于断言被清掉");
    env.el("day-input").value = todayStr();
    await env.el("log-filter").dispatch("submit", { preventDefault() {} });
    await waitFor(
      () => env.el("logs-status").textContent === "站点返回了无法识别的内容（可能不是 new-api 站点，或接口暂时异常）。",
      { label: "缺 source 按坏响应报错" },
    );
    assert.equal(env.el("export-btn").disabled, true, "按日响应缺 source 不得把导出按 live 解锁");
    assert.equal(env.el("export-btn").title, "导出是实时接口，不支持按日缓存数据；清空日期后可导出。");
    assert.equal(env.el("coverage-note").textContent, "", "覆盖说明按失败语义清理");
    assert.equal(env.el("pager").hidden, true, "分页按失败语义隐藏");
  } finally {
    await env.dispose();
  }
});

test("行为：按日响应 source 未知值 → 按坏响应结算、导出按 day 语义锁定", async () => {
  const control = {};
  // 按日请求故意拼造未知 source 的坏形状（Worker 只会回 cache/none/error）。
  control.logsBodyFor = (url) => (url.includes("day=")
    ? { page: 1, pageSize: 50, total: 0, rows: [], source: "whatever" }
    : null);
  const env = await bootApp({ routes: makeRoutes(control), profiles: [PROFILE], activeId: PROFILE_ID });
  try {
    await waitFor(() => env.el("export-btn").disabled === false, { label: "首屏实时明细完成" });
    env.el("day-input").value = todayStr();
    await env.el("log-filter").dispatch("submit", { preventDefault() {} });
    await waitFor(
      () => env.el("logs-status").textContent === "站点返回了无法识别的内容（可能不是 new-api 站点，或接口暂时异常）。",
      { label: "未知 source 按坏响应报错" },
    );
    assert.equal(env.el("export-btn").disabled, true, "按日响应未知 source 不得解锁导出");
    assert.equal(env.el("export-btn").title, "导出是实时接口，不支持按日缓存数据；清空日期后可导出。");
    assert.equal(env.el("coverage-note").textContent, "", "覆盖说明按失败语义清理");
    assert.equal(env.el("pager").hidden, true, "分页按失败语义隐藏");
  } finally {
    await env.dispose();
  }
});

// 对照：实时响应缺 source 仍按 live 接受（现有行为不变——实时接口本来就不带 source）。
test("行为：实时响应缺 source 仍按 live 接受（对照）", async () => {
  const control = {};
  const env = await bootApp({ routes: makeRoutes(control), profiles: [PROFILE], activeId: PROFILE_ID });
  try {
    await waitFor(() => env.el("export-btn").disabled === false, { label: "首屏实时明细完成" });
    control.logsBodyFor = (url) => (url.includes("day=") ? null : { page: 1, pageSize: 100, total: 0, rows: [] });
    await env.el("log-filter").dispatch("submit", { preventDefault() {} });
    await waitFor(() => env.el("log-list").textContent === "这一页没有记录。", { label: "实时空页占位" });
    assert.equal(env.el("logs-status").textContent, "", "实时缺 source 不是坏响应");
    assert.equal(env.el("export-btn").disabled, false, "实时视图按 live 保持可导出");
  } finally {
    await env.dispose();
  }
});

// 轮 19 P3-A：成功路径先清空列表再逐条建卡，渲染中途抛异常时会丢掉 keepSnapshot
// 承诺保留的已渲染明细（快照首屏的旧代际重拉是最窄的一段：验形通过、构建到第二张
// 卡片才抛）。修法：先在脱离文档的容器里构建本页首批行卡片（最多 LOG_BATCH 条）与
// 「继续显示」按钮，构建成功后才替换列表并提交 state；后续批次由「继续显示」点击后
// 增量构建。异常由 loadLogs 外层 catch 按失败语义结算（这里走 oldGen + live 语义）。
test("行为：快照首屏旧代际重拉构建异常 → 已渲染快照行保留、半成品不进列表", async () => {
  const control = {};
  let releaseFirst, releaseReload;
  control.logsGateOnce = new Promise((r) => { releaseFirst = r; });
  const reloadRow = (n) => ({ created_at: 1764518400 + n, type: 2, model_name: `reload-new-${n}`, quota: 100 });
  const env = await bootApp({
    routes: makeRoutes(control),
    profiles: [PROFILE],
    activeId: PROFILE_ID,
    beforeImport: ({ storage }) => { seedSnapshot(storage); },
  });
  const logsCalls = () => env.fetchCalls.filter((c) => c.url.startsWith("/api/logs")).length;
  const realCreate = env.document.createElement;
  try {
    await waitFor(() => logsCalls() === 1, { label: "首屏明细在途" });
    assert.ok(env.el("log-list").childNodes.length > 0, "快照已渲染明细");
    await settleTrend(env);
    // 首屏明细在途时把模式切到 limited（代际 +1）：放行后首屏响应即旧代际。
    control.trendMode = "limited";
    await env.rangeButton(14).click();
    await waitFor(() => env.el("mode-label").textContent === "仅最近 1000 条", { label: "模式切到 limited" });
    await settleTrend(env);
    control.logsGate = new Promise((r) => { releaseReload = r; });
    releaseFirst();
    await waitFor(() => logsCalls() === 2, { label: "旧代际重拉在途" });
    // 重拉返回验形通过的两行（mode 与当前一致），构建在第二张卡片抛异常。
    control.logsBodyFor = (url) => (url.includes("day=")
      ? null
      : { page: 1, pageSize: 100, total: 250, rows: [reloadRow(1), reloadRow(2)], source: "live", mode: "limited", modeVerified: true });
    let articles = 0;
    env.document.createElement = (tag) => {
      if (tag === "article") {
        articles += 1;
        if (articles === 2) throw new Error("render boom");
      }
      return realCreate(tag);
    };
    releaseReload();
    await waitFor(() => env.el("logs-status").textContent !== "加载明细…", { label: "重拉异常结算" });
    assert.equal(env.el("export-btn").disabled, false, "实时视图按 live 语义保持可导出");
    assert.equal(env.el("logs-status").textContent, "模式已变化，明细未更新", "状态行按结算文案收口");
    assert.match(env.note(), /明细未能更新/, "首屏提示按来源失败结算");
    const listText = env.el("log-list").textContent;
    assert.ok(!listText.includes("reload-new-1"), "构建中途抛异常：已建好的半页行不得进入列表");
    assert.ok(env.el("log-list").childNodes.length > 0, "已渲染的快照明细保留（keepSnapshot 承诺）");
  } finally {
    env.document.createElement = realCreate;
    if (releaseFirst) releaseFirst();
    if (releaseReload) releaseReload();
    await env.dispose();
  }
});

// ---- 修复轮 20 ----

// 轮 20 P2（Codex）：成功路径里 syncExportButton() 不能插在列表替换与 state 提交之间。
// 取节点异常（旧 HTML + 新 JS 混缓存缺 export-btn）时，列表已是新响应、而
// logRows/logShown 还停在旧响应——「继续显示」会把旧响应的第 201 行追加进新列表。
// 修法：列表替换后连续提交 state，最后才 syncExportButton。本用例用行模型前缀区分
// 新旧响应，注入 export-btn 取节点异常后点「继续显示」，断言追加的是新响应的行。
test("行为：成功渲染后取 export-btn 抛错 → state 已按新响应提交，「继续显示」不混旧行", async () => {
  const control = {};
  const rowSet = (tag) => Array.from({ length: 250 }, (_, i) => ({ created_at: 1764518400 + i, type: 2, model_name: `${tag}-${i}`, quota: 100 }));
  const oldRows = rowSet("old");
  const newRows = rowSet("new");
  let responses = 0;
  control.logsBodyFor = () => {
    responses += 1;
    if (responses === 1) {
      return { page: 1, pageSize: 100, total: 500, rows: oldRows, source: "live", mode: "full", modeVerified: true, coverage: { scope: "all_history", rows: 250 } };
    }
    return { page: 2, pageSize: 100, total: 500, rows: newRows, source: "live", mode: "full", modeVerified: true, coverage: { scope: "all_history", rows: 250 } };
  };
  let releaseSecond;
  const env = await bootApp({ routes: makeRoutes(control), profiles: [PROFILE], activeId: PROFILE_ID });
  const logsCalls = () => env.fetchCalls.filter((c) => c.url.startsWith("/api/logs")).length;
  const realGet = env.document.getElementById.bind(env.document);
  try {
    await waitFor(() => logsCalls() === 1 && env.el("log-list").textContent.includes("old-0"), { label: "首屏 250 行首批渲染" });
    assert.equal(env.el("export-btn").disabled, false, "首屏成功后导出可用");
    assert.ok(env.el("log-list").textContent.includes("本页还有 50 条"), "首批只渲染 200 行，带继续显示按钮");
    control.logsGate = new Promise((r) => { releaseSecond = r; });
    env.el("next-btn").click();
    await waitFor(() => logsCalls() === 2, { label: "第 2 页在途" });
    // 渲染阶段取 export-btn 就抛：必须发生在 state 连续提交之后（syncExportButton 最后调）。
    env.document.getElementById = (id) => {
      if (id === "export-btn") throw new Error("node boom");
      return realGet(id);
    };
    releaseSecond();
    await waitFor(() => env.el("logs-status").textContent === "页面内部错误，请刷新后重试。", { label: "异常按失败语义结算" });
    const list = env.el("log-list");
    assert.ok(list.textContent.includes("new-0"), "列表已是新响应");
    assert.ok(!list.textContent.includes("old-"), "旧响应的行已整体替换");
    const more = list.childNodes.find((n) => n.tagName === "BUTTON");
    assert.ok(more && more.textContent.includes("本页还有 50 条"), "新列表带继续显示按钮");
    await more.click();
    assert.ok(list.textContent.includes("new-200"), "继续显示追加新响应的第 201 行");
    assert.ok(!list.textContent.includes("old-200"), "不得把旧响应的下一批追加进新列表");
  } finally {
    env.document.getElementById = realGet;
    if (releaseSecond) releaseSecond();
    await env.dispose();
  }
});

// 轮 20 P3（Claude）：构建中途抛异常时游标（page）不得被半成品提交。
// 可达性说明：真实链路里「列表 >200 行 + 旧代际重拉」无法同时成立——快照读取把明细行
// 截到 200（SNAPSHOT_MAX_LOG_ROWS），而筛选/翻页会先清列表，keepSnapshot 路径（首屏与
// 旧代际重拉）能看到的最多 200 行，没有「继续显示」按钮可点。构建失败后列表为空，行
// 数据在这条路径上没有可见面——logRows/logShown 的可见面由轮 20 P2 的成功路径用例
// （state 连续提交后「继续显示」不混旧行）覆盖。因此这里只钉同一注入能观测到的最窄面：
// 旧代际重拉在构建第二张卡片时抛异常后，再点「下一页」（分页条已在失败时隐藏，测试
// 直接派发点击，与既有在途守卫用例同一手法）——请求页码必须仍从旧游标 page=1 出发
// （p=2），而不是从重拉响应的 page=2 出发（p=3）。
test("行为：旧代际重拉构建异常 → 游标不被重拉响应污染，下一页仍取旧页码", async () => {
  const control = {};
  let releaseSecond, releaseReload, releaseNext;
  const oldRows = Array.from({ length: 250 }, (_, i) => ({ created_at: 1764518400 + i, type: 2, model_name: `old-${i}`, quota: 100 }));
  const reloadRows = [
    { created_at: 1764518400, type: 2, model_name: "reload-new-1", quota: 100 },
    { created_at: 1764518401, type: 2, model_name: "reload-new-2", quota: 100 },
  ];
  let responses = 0;
  control.logsBodyFor = () => {
    responses += 1;
    if (responses === 1) {
      return { page: 1, pageSize: 100, total: 500, rows: oldRows, source: "live", mode: "full", modeVerified: true, coverage: { scope: "all_history", rows: 250 } };
    }
    if (responses === 3) {
      // 重拉（limited 会话）的响应：模式与当前一致，两行让构建在第二张卡片抛错。
      return { page: 2, pageSize: 100, total: 500, rows: reloadRows, source: "live", mode: "limited", modeVerified: true };
    }
    return null; // 第 2 个请求走默认 live 响应（作为旧代际被丢弃）
  };
  const env = await bootApp({ routes: makeRoutes(control), profiles: [PROFILE], activeId: PROFILE_ID });
  const logsCalls = () => env.fetchCalls.filter((c) => c.url.startsWith("/api/logs")).length;
  const realCreate = env.document.createElement;
  try {
    await waitFor(() => logsCalls() === 1 && env.el("log-list").textContent.includes("old-0"), { label: "首屏 250 行首批渲染" });
    // 翻到第 2 页（请求在途时会先清列表，这是既有交互）；在途时把模式切到 limited。
    control.logsGate = new Promise((r) => { releaseSecond = r; });
    env.el("next-btn").click();
    await waitFor(() => logsCalls() === 2, { label: "第 2 页在途" });
    control.trendMode = "limited";
    await env.rangeButton(14).click();
    await waitFor(() => env.el("mode-label").textContent === "仅最近 1000 条", { label: "模式切到 limited" });
    await settleTrend(env);
    // 重拉挂起；放行旧代际的第 2 页响应 → 触发唯一一次重拉。
    control.logsGate = new Promise((r) => { releaseReload = r; });
    releaseSecond();
    await waitFor(() => logsCalls() === 3, { label: "旧代际重拉在途" });
    // 构建第二张卡片（第二个 article）时抛异常。
    let articles = 0;
    env.document.createElement = (tag) => {
      if (tag === "article") {
        articles += 1;
        if (articles === 2) throw new Error("render boom");
      }
      return realCreate(tag);
    };
    releaseReload();
    await waitFor(() => env.el("logs-status").textContent !== "加载明细…", { label: "重拉异常结算" });
    assert.equal(env.el("logs-status").textContent, "模式已变化，明细未更新", "状态行按结算文案收口");
    assert.equal(env.el("export-btn").disabled, false, "实时视图按 live 语义保持可导出");
    assert.equal(env.el("log-list").childNodes.length, 0, "构建失败的行不得进入列表（列表在第 2 页请求开始时已清）");
    // 游标必须是失败前的 page=1：下一页请求 p=2，而不是重拉响应的 page=2 + 1 = p=3。
    env.document.createElement = realCreate;
    control.logsGate = new Promise((r) => { releaseNext = r; });
    env.el("next-btn").click();
    await waitFor(() => logsCalls() === 4, { label: "下一页在途" });
    const urls = env.fetchCalls.filter((c) => c.url.startsWith("/api/logs")).map((c) => c.url);
    assert.match(urls[3], /[?&]p=2\b/, "下一页仍从旧游标 page=1 出发");
    assert.ok(!urls.some((u) => /[?&]p=3\b/.test(u)), "不得请求被污染游标算出的 p=3");
  } finally {
    env.document.createElement = realCreate;
    if (releaseSecond) releaseSecond();
    if (releaseReload) releaseReload();
    if (releaseNext) releaseNext();
    await env.dispose();
  }
});

// 轮 20 P3（Claude）：按日白名单里 source:"none" 是合法成功出口（无缓存），必须走成功
// 路径渲染占位与覆盖说明、导出保持禁用；不能把 none 漏出白名单当坏响应。
test("行为：按日响应 source:none → 空缓存占位、覆盖说明与分页按 none 语义", async () => {
  const control = {};
  control.logsBodyFor = (url) => (url.includes("day=")
    ? {
      page: 1, pageSize: 50, total: 0, rows: [], source: "none", mode: "full", modeVerified: false,
      coverage: { scope: "cached_day", rows: 0 },
    }
    : null);
  const env = await bootApp({ routes: makeRoutes(control), profiles: [PROFILE], activeId: PROFILE_ID });
  try {
    await waitFor(() => env.el("export-btn").disabled === false, { label: "首屏实时明细完成" });
    env.el("day-input").value = todayStr();
    await env.el("log-filter").dispatch("submit", { preventDefault() {} });
    await waitFor(() => env.el("log-list").textContent === "该日没有缓存记录。", { label: "none 占位渲染" });
    assert.equal(env.el("logs-status").textContent, "", "none 是成功出口，不是坏响应");
    assert.equal(env.el("coverage-note").textContent, "该日没有缓存记录；服务端只保留实际查询过的日期的用量元数据。");
    assert.equal(env.el("export-btn").disabled, true, "按日无缓存不可导出");
    assert.equal(env.el("export-btn").title, "导出是实时接口，不支持按日缓存数据；清空日期后可导出。");
    assert.equal(env.el("pager").hidden, false, "none 语义仍显示分页条（与 error 不同）");
    assert.equal(env.el("prev-btn").disabled, true);
    assert.equal(env.el("next-btn").disabled, true);
    assert.equal(env.el("page-label").textContent, "该日没有缓存记录");
  } finally {
    await env.dispose();
  }
});

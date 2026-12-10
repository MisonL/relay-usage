// 按天趋势纯逻辑：每日 quota → 柱子几何与空状态判断（无 DOM，node --test 直接导入）。
// 页面按容器实际像素画柱，所以这里不做 viewBox 缩放，坐标即 CSS 像素。

export const TREND_LAYOUT = {
  width: 720,
  height: 180,
  labelPad: 22, // 轴线下方留给日期标签的高度
  gap: 4,
  headroom: 8, // 最高柱顶部留白
  minBarHeight: 2, // 有消耗但很小的天至少 2 高，保证看得见
};

// 容器实际像素 → 布局；宽高非法（0、NaN、负值）时退回默认 720x180。
export function trendLayoutFor(width, height) {
  const w = Number(width);
  const h = Number(height);
  const safeW = Number.isFinite(w) && w > 0 ? Math.round(w) : TREND_LAYOUT.width;
  const safeH = Number.isFinite(h) && h > 0 ? Math.round(h) : TREND_LAYOUT.height;
  return {
    ...TREND_LAYOUT,
    width: safeW,
    height: safeH,
    base: Math.max(safeH - TREND_LAYOUT.labelPad, 0),
  };
}

const num = (v) => {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
};

// 某日中午的本地时区偏移（东为正，分钟）。用中午而不是 0 点：DST 切换发生在凌晨，
// 中午的偏移才是这一天的主偏移；一天只取一个值，服务端 tz_offset 主键随之一致。
export function dayOffsetMin(day, DateImpl = Date) {
  const d = new DateImpl(`${day}T12:00:00`);
  const off = d.getTimezoneOffset();
  return Number.isFinite(off) ? -off : 0;
}

// 趋势缓存的键：偏移与日期一起进键，跨时区/跨 DST 的同一日不会串数据。
export function trendEntryKey(day, offsetMin) {
  return `${offsetMin}:${day}`;
}

export function defaultTrendKeyOf(day) {
  return trendEntryKey(day, dayOffsetMin(day));
}

// 批量趋势请求（/api/trend）的在途去重键：范围、逐日偏移与结束日一起进键，
// 切范围/跨天/重试时才不会串数据。offsets 可以是逐日数组或单个数字。
export function trendBatchKey(days, offsets, end) {
  const spec = Array.isArray(offsets) ? offsets.join(",") : String(offsets);
  return `batch:${days}:${spec}:${end}`;
}

// 今天永远重取（实时数据不复用旧值）；历史天只要 map 里有成功数据就不再请求。
// 错误占位（{error}）不是数据：切范围/重试时应重新请求，否则一次瞬时失败会在整页会话里
// 一直显示为错误。
export function trendNeedsFetch(day, today, key, map) {
  if (day === today) return true;
  const entry = map && typeof map.get === "function" ? map.get(key) : undefined;
  if (entry === undefined || entry === null) return true;
  return Boolean(entry.error);
}

// 批量加载后仍留错误占位的天（预算耗尽/限流/超时等都算）：前端据此逐日补齐，
// 已有成功数据（含快照恢复的天）不重复请求。
export function trendErrorDays(list, keyOf, map) {
  const out = [];
  for (const day of Array.isArray(list) ? list : []) {
    const key = typeof keyOf === "function" ? keyOf(day) : defaultTrendKeyOf(day);
    const entry = map && typeof map.get === "function" ? map.get(key) : undefined;
    if (entry && entry.error) out.push(day);
  }
  return out;
}

// 逐日补齐计划（批量失败后的 top-up）：
// - 只补缺失/出错的天；批量里已成功的天（包括今天）不重复请求——批量刚成功就是最新数据，
//   成功的天再逐个打一遍只会放大上游；
// - rate_limited 不补齐：429 是全局限流，批量已经暂停并整体重试过一次，逐日再试只会
//   加重限流；保留错误占位，等用户下次刷新。
// 返回 [{ day, key }]，与 trendFetchPlan 同形状。
export function trendTopUpPlan(list, keyOf, map) {
  const out = [];
  for (const day of Array.isArray(list) ? list : []) {
    const key = typeof keyOf === "function" ? keyOf(day) : defaultTrendKeyOf(day);
    const entry = map && typeof map.get === "function" ? map.get(key) : undefined;
    if (!entry) {
      out.push({ day, key });
      continue;
    }
    if (entry.error && entry.code !== "rate_limited") out.push({ day, key });
  }
  return out;
}

// 批量响应 → 趋势 map：只收本次范围内的天。错误占位不得覆盖已有成功数据（含快照恢复的
// 天）：一次失败不该把可用数据变成错误。code 只用于补齐计划判断（rate_limited 不重试），
// 不展示给用户；formatError 由页面注入（统一错误文案映射）。
export function trendApplyBatch(map, list, keyOf, series, formatError = String) {
  const inRange = new Set(Array.isArray(list) ? list : []);
  let applied = 0;
  for (const entry of Array.isArray(series) ? series : []) {
    if (!entry || typeof entry.day !== "string" || !inRange.has(entry.day)) continue;
    const key = typeof keyOf === "function" ? keyOf(entry.day) : defaultTrendKeyOf(entry.day);
    if (entry.error) {
      if (!trendShouldSetError(map.get(key))) continue;
      map.set(key, { error: formatError({ code: entry.error }), code: entry.error });
    } else {
      map.set(key, entry);
    }
    applied += 1;
  }
  return applied;
}

// 快照恢复：条目统一标 source:"snapshot"。它们不是本会话的新鲜数据，趋势提示不得据此
// 宣称「今天为实时数据」；真实加载会逐天覆盖。返回恢复的天数。
export function trendApplySnapshot(map, trend) {
  let restored = 0;
  for (const [key, body] of Object.entries(trend && typeof trend === "object" ? trend : {})) {
    if (!body || typeof body !== "object" || body.error) continue;
    map.set(key, { ...body, source: "snapshot" });
    restored += 1;
  }
  return restored;
}

// mode 切换（full↔limited）判据：旧模式的趋势条目带着另一套 complete/partial 与覆盖
// 范围口径，不能以新模式名义继续展示或写进快照；页面据此清空重取。首次确定 mode
//（null → full/limited）不算切换。
export function trendModeChanged(prevMode, nextMode) {
  const valid = (m) => m === "full" || m === "limited";
  return valid(prevMode) && valid(nextMode) && prevMode !== nextMode;
}

// 趋势批量一次尝试的归并（纯逻辑）：首轮 429 先置 batchFailed；调度器暂停后重试
// 成功（ok）必须把失败标记复位——否则整批会被误判为「更新失败」，既不提示正确的
// 状态也拒绝保存快照。error 码按语义分类：not_found 回退旧 Worker、unauthorized/
// no_data_yet 收尾、其余逐日占位。
export function trendBatchAttempt(outcome = {}) {
  if (outcome && outcome.ok === true) return { batchFailed: false, fatal: false, fallback: false };
  const code = outcome && outcome.error && outcome.error.code;
  const fallback = code === "not_found";
  const fatal = fallback || code === "unauthorized" || code === "no_data_yet";
  return { batchFailed: !fallback, fatal, fallback };
}

// 一次批量加载的尝试状态机（纯逻辑）：逐次喂 attempt(outcome)，429 重试成功后
// batchFailed 复位；fatal/fallback 一经出现保持为真（收尾/回退是终态）。
// 页面在循环后读 current() 得到最终状态，避免手写散落的赋值组合。
export function trendBatchRun() {
  const state = { batchFailed: false, fatal: false, fallback: false };
  return {
    attempt(outcome) {
      const next = trendBatchAttempt(outcome);
      state.batchFailed = next.batchFailed;
      state.fatal = state.fatal || next.fatal;
      state.fallback = state.fallback || next.fallback;
      return { ...state };
    },
    current() {
      return { ...state };
    },
  };
}

// 单日错误占位是否允许写入趋势 map：与 trendApplyBatch 同一规则——已有成功数据
// （含快照恢复的天）不被单日错误覆盖。返回 true 表示应写入/覆盖。
export function trendShouldSetError(existing) {
  return !existing || Boolean(existing.error);
}

// 一轮趋势加载结束时的最终判据（纯逻辑，按「本轮」实际结果，不用 map 反推）：
// - ok：没有错误占位、范围内有数据、本轮没有失败天且非致命错误——决定顶部提示是否
//   记 trend 失败。失败天即使保留了旧数据（没写错误占位）也算失败；fatal 至少记 1。
// - save：没有错误占位且本轮确实刷新了至少一天才写趋势区块。旧天保留在区块里并带
//   自己的 syncedAt，但只靠旧天/旧条目不算刷新——失败/全失败不写，旧区块与时间戳
//   原样保留。
export function trendLoadOutcome(list, keyOf, map, { allowSave = true, refreshedDays = 0, failedDays = 0, fatal = false } = {}) {
  const days = Array.isArray(list) ? list : [];
  const lookup = typeof keyOf === "function" ? keyOf : defaultTrendKeyOf;
  const errors = trendErrorDays(days, keyOf, map).length;
  const hasData = days.some((day) => {
    const entry = map && typeof map.get === "function" ? map.get(lookup(day)) : undefined;
    return Boolean(entry && !entry.error);
  });
  const refreshed = Math.max(0, Math.floor(Number(refreshedDays) || 0));
  const failed = Math.max(Math.floor(Number(failedDays) || 0), fatal ? 1 : 0);
  return {
    ok: errors === 0 && hasData && failed === 0,
    save: errors === 0 && refreshed > 0 && Boolean(allowSave),
  };
}

// 批量趋势请求的超时预算：服务端 /api/trend 按天并发 3、单天上游超时 15 秒，最坏约
// ceil(天数/3) 波 × 15s，再加 15s 余量；7 天约 60s、14 天约 90s、30 天封顶 120s
// （同时受服务端 10 次子请求预算约束）。默认 45s 会把合法的冷批量掐断、退化成逐日补齐。
// 下限取默认请求时限 45s（API_TIMEOUT_MS，两者必须一致）。
export function trendTimeoutMs(days) {
  const d = Math.max(1, Math.floor(Number(days) || 1));
  return Math.min(120_000, Math.max(45_000, Math.ceil(d / 3) * 15_000 + 15_000));
}

// 需要抓取的天：跳过 map 里已有成功数据的历史天。返回 [{ day, key }]。
export function trendFetchPlan(list, today, keyOf, map) {
  const out = [];
  for (const day of Array.isArray(list) ? list : []) {
    const key = keyOf(day);
    if (trendNeedsFetch(day, today, key, map)) out.push({ day, key });
  }
  return out;
}

// 同一天在同一页会话里只保留一个在途请求：切范围/重试并发时复用同一个 Promise。
// 结果统一包成 { ok:true, body } / { ok:false, error }，调用方不需要在渲染路径 try/catch。
// 在途项带截止时间：挂起的旧请求（网络卡死、标签页休眠）超过 TTL 后不再复用，
// 下一次加载会重新发起，不会让同一天被一个永远不结算的 Promise 锁死。
// TTL 必须 ≥ 所有调用方的请求时限；批量趋势最大 120 秒（trendTimeoutMs 的封顶值，
// 14/30 天批量分别允许 90/120 秒），否则合法的慢请求会在截止时间结算前被同一范围
// 再次发起——60 秒 TTL 时，60–90/120 秒窗口内的再次加载会打出两条完全相同的请求。
// 结算时先比对身份再删除：档案切换清空 inflight 后，旧 Promise 晚到不得误删同键的新项。
export const TREND_INFLIGHT_TTL_MS = 120_000;

export function trendSharedFetch(inflight, key, fetchDay, { ttlMs = TREND_INFLIGHT_TTL_MS, now = () => Date.now() } = {}) {
  const existing = inflight.get(key);
  if (existing && existing.promise && existing.expiresAt > now()) return existing.promise;
  const promise = Promise.resolve()
    .then(fetchDay)
    .then(
      (body) => ({ ok: true, body }),
      (error) => ({ ok: false, error }),
    )
    .finally(() => {
      const current = inflight.get(key);
      if (current && current.promise === promise) inflight.delete(key);
    });
  inflight.set(key, { promise, expiresAt: now() + ttlMs });
  return promise;
}

// 并行调度：最多 concurrency 个 runItem 同时执行；shouldContinue 变假后不再派新的一天
// （已在路上的由 runItem 自己按请求序号丢弃迟到结果）。
// 429 退避：runItem 返回 { rateLimited:true, retryAfterMs? } 时，暂停所有后续天的派发
// （默认 1.5 秒，Retry-After 上限 5 秒），对失败天重试一次；重试仍 429 就继续后面的天，
// 错误占位由 runItem 自己写进缓存（调度器不拆包、不把失败当成功）。只重试一次，
// 不会无限重试；并发中的多个 429 共用同一个暂停窗口，不叠加。
export const TREND_FETCH_CONCURRENCY = 3;
export const TREND_RATE_LIMIT_PAUSE_MS = 1500;
export const TREND_RATE_LIMIT_MAX_PAUSE_MS = 5000;
export const TREND_RATE_LIMIT_RETRIES = 1;

const defaultSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export async function runTrendFetches({
  items,
  concurrency = TREND_FETCH_CONCURRENCY,
  runItem,
  shouldContinue = () => true,
  rateLimitPauseMs = TREND_RATE_LIMIT_PAUSE_MS,
  maxRateLimitRetries = TREND_RATE_LIMIT_RETRIES,
  sleep = defaultSleep,
}) {
  const list = Array.isArray(items) ? items : [];
  if (list.length === 0) return;
  let next = 0;
  const workers = Math.max(1, Math.min(Math.floor(Number(concurrency)) || 1, list.length));
  let pause = null; // 429 后的全局派发闸门：暂停结算前，任何 worker 都不取新的一天

  const pauseFor = (ms) => {
    if (!pause) {
      const wait = Math.max(0, Math.min(Number(ms) || 0, TREND_RATE_LIMIT_MAX_PAUSE_MS));
      const current = Promise.resolve(sleep(wait))
        .catch(() => {})
        .finally(() => {
          if (pause === current) pause = null;
        });
      pause = current;
    }
    return pause;
  };

  const worker = async () => {
    for (;;) {
      // 没有暂停时同步取号，保持第一批请求同步启动；暂停时等它结算再继续。
      while (pause) await pause;
      if (!shouldContinue()) return;
      const i = next++;
      if (i >= list.length) return;
      let retries = 0;
      for (;;) {
        const outcome = await runItem(list[i], i);
        if (!outcome || outcome.rateLimited !== true) break;
        const retryAfterMs = Number(outcome.retryAfterMs);
        await pauseFor(Number.isFinite(retryAfterMs) && retryAfterMs > 0 ? retryAfterMs : rateLimitPauseMs);
        if (!shouldContinue()) return;
        if (retries >= maxRateLimitRetries) break;
        retries += 1;
      }
    }
  };
  await Promise.all(Array.from({ length: workers }, () => worker()));
}

// 「今天为实时数据」只在今天那条确实来自 live 时成立（缓存/stale/错误都不算）。
export function trendShowsLiveToday(list, map, today, keyOf = defaultTrendKeyOf) {
  if (!Array.isArray(list) || !list.includes(today)) return false;
  const key = typeof keyOf === "function" ? keyOf(today) : defaultTrendKeyOf(today);
  const entry = map && typeof map.get === "function" ? map.get(key) : undefined;
  return Boolean(entry && !entry.error && entry.source === "live");
}

const pad2 = (n) => String(n).padStart(2, "0");

// 本地时间戳（MM-DD HH:MM:SS）：失败注记里的「本次刷新失败（时间）」用。
function noteStamp(ms) {
  const t = Number(ms);
  if (!Number.isFinite(t) || t <= 0) return "";
  const d = new Date(t);
  if (Number.isNaN(d.getTime())) return "";
  return `${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`;
}

// 趋势失败注记（纯逻辑，三态）：
// - 一条成功数据都没有：没有可信数据可展示，直说暂无数据；
// - 本轮刷新了部分天：其余天失败，但页面主体是本次新数据，不能谎称「显示上次数据」；
// - 一天都没刷新、但有上次数据：明确「显示上次数据」，旧值不能被当成刚取回的新值。
// at 取本次失败时刻（state.trend.lastError），0 时省略时间。时间放在「本次刷新失败」
// 后面、属于失败本身——跟在上次数据后面会被读成数据时间（评审用 3 小时前的快照 + 401 复现）。
export function trendFailureNote({ loaded = 0, refreshed = 0, hasFailure = false, at = 0 } = {}) {
  if (!hasFailure) return "";
  const days = Math.max(0, Math.floor(Number(loaded) || 0));
  const fresh = Math.max(0, Math.floor(Number(refreshed) || 0));
  if (days === 0) return "本次刷新失败，暂无数据";
  if (fresh > 0) return "部分天数刷新失败，其余为本次新数据";
  const stamp = noteStamp(at);
  return stamp ? `本次刷新失败（${stamp}），显示上次数据` : "本次刷新失败，显示上次数据";
}

// entries: [{ day, quota, error? }]；error 天没有可信数据，按 0 处理。
// 返回每一天的几何 { day, quota, error, x, y, w, h }；h <= 0 表示这天不画柱子。
// 所有输出数值保证有限，非法输入一律当 0。
export function barGeometry(entries, layout = TREND_LAYOUT) {
  const list = Array.isArray(entries) ? entries : [];
  const n = list.length;
  if (n === 0) return [];
  const width = num(layout.width);
  const base = layout.base != null
    ? num(layout.base)
    : Math.max(num(layout.height) - num(layout.labelPad), 0);
  const gap = num(layout.gap);
  const usable = Math.max(base - num(layout.headroom), 0);
  const minBar = Math.max(num(layout.minBarHeight), 0);
  const bw = (width - gap * (n + 1)) / n;
  const quotas = list.map((e) => (e && !e.error ? Math.max(num(e.quota), 0) : 0));
  const max = Math.max(...quotas, 1);
  return list.map((e, i) => {
    const quota = quotas[i];
    const h = quota > 0 ? Math.max(minBar, (quota / max) * usable) : 0;
    return {
      day: e && e.day != null ? String(e.day) : "",
      quota,
      error: Boolean(e && e.error),
      x: num(gap + i * (bw + gap)),
      y: num(base - h),
      w: Math.max(num(bw), 1),
      h: num(h),
    };
  });
}

// list: 天数数组（YYYY-MM-DD）；map: day → /api/summary 的 { quota, complete, source, warning } 或 { error }。
// keyOf: day → map 键（页面用「偏移:day」，测试可直接用 day）。
// 返回 { bars, sum, loaded, firstErr, range, completeDays, cachedDays, staleDays, incompleteDays,
//        staleNameDays, contradictionDays, zeroDays, nameCheckDays }：
// bars 只含 h > 0、真正要画的柱子（透传 complete/source/warning 供页面选 class 与无障碍标签）；
// loaded 为成功加载的天数（map 里缺失或出错的天不计）；firstErr 是第一条错误文案；
// 各类天数按成功加载的天计数。
// 各类天数按成功加载的天计数；incompleteDays 排除 zero 天（真零消耗，不画柱子）与
// 「今天」（仍在累积，本来就不完整）。
export function buildTrendView(list, map, layout = TREND_LAYOUT, keyOf = defaultTrendKeyOf, today = null) {
  const days = Array.isArray(list) ? list : [];
  const lookup = typeof keyOf === "function" ? keyOf : defaultTrendKeyOf;
  const entries = days.map((day) => {
    const b = map && typeof map.get === "function" ? map.get(lookup(day)) : undefined;
    if (!b) return { day, quota: 0, missing: true };
    if (b.error) return { day, quota: 0, error: String(b.error) };
    const synced = Number(b.syncedAt);
    return {
      day,
      quota: Number(b.quota) || 0,
      complete: b.complete === true,
      zero: b.zero === true,
      source: typeof b.source === "string" ? b.source : null,
      warning: typeof b.warning === "string" ? b.warning : null,
      syncedAt: Number.isFinite(synced) && synced > 0 ? synced : null,
    };
  });
  const bars = barGeometry(entries, layout)
    .map((bar, i) => ({
      ...bar,
      complete: entries[i].complete === true,
      zero: entries[i].zero === true,
      source: entries[i].source ?? null,
      warning: entries[i].warning ?? null,
      syncedAt: entries[i].syncedAt ?? null,
    }))
    .filter((b) => b.h > 0);
  let sum = 0;
  let loaded = 0;
  let firstErr = "";
  let completeDays = 0;
  let cachedDays = 0;
  let staleDays = 0;
  let incompleteDays = 0;
  let staleNameDays = 0;
  let contradictionDays = 0;
  let zeroDays = 0;
  let nameCheckDays = 0;
  let snapshotDays = 0;
  for (const e of entries) {
    if (e.error !== undefined) {
      if (!firstErr) firstErr = `${e.day}：${e.error}`;
      continue;
    }
    if (e.missing) continue;
    sum += e.quota;
    loaded++;
    if (e.complete) completeDays++;
    else if (!e.zero && e.day !== today) incompleteDays++;
    if (e.zero) zeroDays++;
    if (e.source === "cache") cachedDays++;
    if (e.source === "stale") staleDays++;
    if (e.source === "snapshot") snapshotDays++; // 上次会话的快照值，尚未被真实响应覆盖
    if (e.warning === "stale_token_name") staleNameDays++;
    if (e.warning === "cache_contradiction") contradictionDays++;
    if (e.warning === "name_check_unavailable") nameCheckDays++;
  }
  return {
    bars,
    sum,
    loaded,
    firstErr,
    range: days.length ? { from: days[0], to: days[days.length - 1] } : null,
    completeDays,
    cachedDays,
    staleDays,
    incompleteDays,
    staleNameDays,
    contradictionDays,
    zeroDays,
    nameCheckDays,
    snapshotDays,
  };
}

// 趋势提示文案（纯函数，页面只负责渲染）：按固定顺序组装，返回句子数组。
// zero 天不进「不完整」计数，但改名场景下页面上仍是一片无提示的 0，需要单独说明。
export function trendNotes(view, { mode = null, liveToday = false, loading = false, failure = "" } = {}) {
  const notes = [];
  if (!view) return notes;
  if (view.staleDays > 0) notes.push("上游暂时不可用，部分天数为缓存数据。");
  if (view.incompleteDays > 0) notes.push(`其中 ${view.incompleteDays} 天不完整（可能缺早期数据）。`);
  if (view.zeroDays > 0) notes.push(`其中 ${view.zeroDays} 天无记录；若该密钥改过名，改名前历史可能不在当前名字下。`);
  if (view.staleNameDays > 0) notes.push("密钥名在当前账号里找不到（可能改过名），历史可能不完整。");
  if (view.contradictionDays > 0) notes.push("有天数与缓存明细矛盾（可能改过名），已按不完整处理。");
  if (view.nameCheckDays > 0) notes.push("名字校验暂时不可用，完整标记可能缺失。");
  if (view.snapshotDays > 0) {
    notes.push(loading ? `其中 ${view.snapshotDays} 天为上次缓存，正在更新。` : `其中 ${view.snapshotDays} 天为上次缓存。`);
  }
  if (mode === "limited") notes.push("注意：limited 模式下仅统计最近 1000 条日志覆盖到的范围，早于覆盖窗口的天数会偏低。");
  if (view.firstErr) notes.push(`部分天数加载失败：${view.firstErr}`);
  // 本轮刷新失败：明确说「显示上次数据」并抑制「今天为实时数据」，旧值不能被当成刚取回的新值。
  if (typeof failure === "string" && failure) notes.push(failure);
  if (liveToday && !failure) notes.push("今天为实时数据。");
  return notes;
}

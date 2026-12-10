// test/trend_fetch.test.js — 趋势逐日抓取的调度纯函数：
// 并行上限、同一键去重（在途复用/TTL）、旧请求停止与迟到结果不覆盖新在途项、
// 429 后暂停派发并重试一次；以及 app.js 的接线守卫（单天异常兜底、running 复位）。
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  TREND_FETCH_CONCURRENCY,
  TREND_INFLIGHT_TTL_MS,
  TREND_RATE_LIMIT_PAUSE_MS,
  runTrendFetches,
  trendApplyBatch,
  trendApplySnapshot,
  trendBatchAttempt,
  trendBatchKey,
  trendBatchRun,
  trendErrorDays,
  trendFetchPlan,
  trendModeChanged,
  trendLoadOutcome,
  trendSharedFetch,
  trendShouldSetError,
  trendShowsLiveToday,
  trendTimeoutMs,
  trendTopUpPlan,
} from "../public/trend.js";

const tick = () => new Promise((r) => setTimeout(r, 0));

test("trendTimeoutMs：批量趋势预算按天数放大（下限 45s、封顶 120s）", () => {
  assert.equal(trendTimeoutMs(1), 45_000, "1 天：下限 45 秒");
  assert.equal(trendTimeoutMs(7), 60_000, "7 天：ceil(7/3)*15s + 15s");
  assert.equal(trendTimeoutMs(14), 90_000, "14 天");
  assert.equal(trendTimeoutMs(30), 120_000, "30 天：封顶 120 秒");
  assert.equal(trendTimeoutMs(0), 45_000, "非法天数按 1 天处理");
  assert.equal(trendTimeoutMs("7"), 60_000, "字符串数字按数值处理");
});

test("TREND_INFLIGHT_TTL_MS：覆盖所有批量趋势时限（≥ 30 天的 120 秒）", () => {
  // 在途去重的 TTL 必须不小于所有调用方的请求时限：14/30 天批量分别允许 90/120 秒，
  // TTL 小于时限时，超时结算前的合法慢请求会被同一范围再次发起（两条完全相同的请求）。
  assert.ok(
    TREND_INFLIGHT_TTL_MS >= trendTimeoutMs(30),
    `TTL ${TREND_INFLIGHT_TTL_MS}ms 必须 ≥ 30 天批量时限 ${trendTimeoutMs(30)}ms`,
  );
});

test("trendBatchKey：范围/逐日偏移/结束日都进键，切范围或跨天不会串数据", () => {
  assert.equal(trendBatchKey(7, 480, "2026-12-09"), "batch:7:480:2026-12-09");
  assert.equal(trendBatchKey(2, [480, 60], "2026-12-09"), "batch:2:480,60:2026-12-09");
  assert.notEqual(trendBatchKey(7, 480, "2026-12-09"), trendBatchKey(14, 480, "2026-12-09"));
  assert.notEqual(trendBatchKey(7, 480, "2026-12-09"), trendBatchKey(7, 0, "2026-12-09"));
  assert.notEqual(trendBatchKey(7, 480, "2026-12-09"), trendBatchKey(7, 480, "2026-12-10"));
  // 跨 DST：同范围不同逐日偏移不得共用键（否则会拿旧窗口的数据）
  assert.notEqual(trendBatchKey(2, [120, 60], "2026-12-09"), trendBatchKey(2, [60, 60], "2026-12-09"));
});

test("trendErrorDays：只挑出错占位的天（预算耗尽/限流/超时），成功与快照恢复的天不重复请求", () => {
  const keyOf = (day) => day;
  const map = new Map([
    ["d1", { quota: 1 }],
    ["d2", { error: "本次请求预算耗尽，正在补齐剩余天数…" }],
    ["d3", { quota: 2 }],
    ["d4", { error: "上游限流，请等一分钟再试。" }],
  ]);
  assert.deepEqual(trendErrorDays(["d1", "d2", "d3", "d4", "d5"], keyOf, map), ["d2", "d4"], "缺失的天由 trendFetchPlan 处理，这里只挑错误占位");
  assert.deepEqual(trendErrorDays(["d1"], keyOf, new Map()), []);
  assert.deepEqual(trendErrorDays(null, keyOf, map), []);
});

test("trendFetchPlan：今天与失败天要取，已有成功数据的历史天跳过", () => {
  const keyOf = (day) => day;
  const map = new Map([
    ["d1", { quota: 1 }],
    ["d2", { error: "超时" }],
  ]);
  const plan = trendFetchPlan(["d1", "d2", "d3"], "d3", keyOf, map);
  assert.deepEqual(plan.map((x) => x.day), ["d2", "d3"]);
});

// ---- 逐日补齐计划（F7 / 追加项：今天不无条件重取、429 不逐日重试） ----

test("trendTopUpPlan：批量里今天已成功时只补历史失败/缺失天，不重取今天", () => {
  const keyOf = (day) => day;
  const map = new Map([
    ["d1", { quota: 1 }],
    ["d2", { error: "本次请求预算耗尽，正在补齐剩余天数…", code: "budget_exhausted" }],
    ["d3", { quota: 9, source: "live" }], // 今天：批量已成功
  ]);
  const plan = trendTopUpPlan(["d1", "d2", "d3"], keyOf, map);
  assert.deepEqual(plan.map((x) => x.day), ["d2"], "只补失败天；今天已成功不重取");
  // 缺失的天要补
  assert.deepEqual(trendTopUpPlan(["d1", "d9"], keyOf, map).map((x) => x.day), ["d9"]);
  // 空输入安全
  assert.deepEqual(trendTopUpPlan(null, keyOf, map), []);
});

test("trendTopUpPlan：rate_limited 不逐日补齐（限流是全局的，逐日重试只会放大上游）", () => {
  const keyOf = (day) => day;
  const map = new Map([
    ["d1", { error: "上游限流，请等一分钟再试。", code: "rate_limited" }],
    ["d2", { error: "上游响应超时，请稍后重试。", code: "timeout" }],
    ["d3", { error: "站点返回了无法识别的内容，请稍后重试。", code: "bad_response" }],
    ["d4", { error: "本次请求预算耗尽，正在补齐剩余天数…", code: "budget_exhausted" }],
  ]);
  const plan = trendTopUpPlan(["d1", "d2", "d3", "d4"], keyOf, map);
  assert.deepEqual(plan.map((x) => x.day), ["d2", "d3", "d4"], "429 之外的非限流错误才补齐");
  // 全部 429 的批量：补齐计划为空 → 不进入逐日路径
  assert.deepEqual(trendTopUpPlan(["d1"], keyOf, new Map([["d1", { error: "限流", code: "rate_limited" }]])), []);
});

// ---- 批量尝试归并（轮 3 追加 A1：429 重试成功必须复位失败态） ----

test("trendBatchAttempt：429 后重试成功必须复位 batchFailed（否则误报更新失败且不保存快照）", () => {
  // 首轮 429：批量为失败态，但不致命、不回退
  assert.deepEqual(trendBatchAttempt({ error: { code: "rate_limited" } }), { batchFailed: true, fatal: false, fallback: false });
  // 调度器暂停后重试成功（200）：整批改判为成功
  assert.deepEqual(trendBatchAttempt({ ok: true }), { batchFailed: false, fatal: false, fallback: false });
  // 多次尝试按最后一次结算：429 → 200 的最终状态不是失败
  let batchFailed = true;
  for (const outcome of [{ error: { code: "rate_limited" } }, { ok: true }]) batchFailed = trendBatchAttempt(outcome).batchFailed;
  assert.equal(batchFailed, false, "重试成功后不得残留失败态");
  // 其他结果分类不变
  assert.deepEqual(trendBatchAttempt({ error: { code: "not_found" } }), { batchFailed: false, fatal: true, fallback: true });
  assert.deepEqual(trendBatchAttempt({ error: { code: "unauthorized" } }), { batchFailed: true, fatal: true, fallback: false });
  assert.deepEqual(trendBatchAttempt({ error: { code: "timeout" } }), { batchFailed: true, fatal: false, fallback: false });
});

test("trendShouldSetError：已有成功数据（含快照恢复）不被单日错误覆盖", () => {
  assert.equal(trendShouldSetError(undefined), true, "缺失的天写入错误占位");
  assert.equal(trendShouldSetError({ error: "旧错误" }), true, "旧错误可被新错误覆盖");
  assert.equal(trendShouldSetError({ quota: 1 }), false, "成功数据不被覆盖");
  assert.equal(trendShouldSetError({ quota: 1, source: "snapshot" }), false, "快照恢复的天不被覆盖");
});

test("trendBatchRun：状态机按尝试序列归并（429 重试成功复位；fatal/fallback 保持）", () => {
  // 429 → 200：最终不是失败
  const okRun = trendBatchRun();
  assert.equal(okRun.attempt({ error: { code: "rate_limited" } }).batchFailed, true);
  assert.equal(okRun.attempt({ ok: true }).batchFailed, false, "重试成功必须复位失败态");
  assert.deepEqual(okRun.current(), { batchFailed: false, fatal: false, fallback: false });
  // 持续 429：最终仍失败
  const failRun = trendBatchRun();
  failRun.attempt({ error: { code: "rate_limited" } });
  failRun.attempt({ error: { code: "rate_limited" } });
  assert.deepEqual(failRun.current(), { batchFailed: true, fatal: false, fallback: false });
  // not_found：回退终态（不按失败处理、fatal 保持）
  const fb = trendBatchRun();
  fb.attempt({ error: { code: "not_found" } });
  assert.deepEqual(fb.current(), { batchFailed: false, fatal: true, fallback: true });
  fb.attempt({ ok: true });
  assert.deepEqual(fb.current(), { batchFailed: false, fatal: true, fallback: true }, "fatal/fallback 一经出现保持为真");
  // unauthorized：致命失败
  const unauth = trendBatchRun();
  unauth.attempt({ error: { code: "unauthorized" } });
  assert.deepEqual(unauth.current(), { batchFailed: true, fatal: true, fallback: false });
});

// ---- 轮 6：按本轮实际结果判保存（refreshedDays / failedDays / fatal） ----

test("trendLoadOutcome：ok 看本轮失败天与 fatal，save 看本轮刷新；不再用 map 反推", () => {
  const keyOf = (day) => day;
  const list = ["d1", "d2", "d3"];
  const full = new Map([["d1", { quota: 1 }], ["d2", { quota: 2 }], ["d3", { quota: 3 }]]);
  // 本轮三天都刷新、无失败：ok + save
  assert.deepEqual(trendLoadOutcome(list, keyOf, full, { refreshedDays: 3, failedDays: 0 }), { ok: true, save: true });
  // 有数据但本轮一天没刷新（全是旧条目）：不写区块
  assert.deepEqual(trendLoadOutcome(list, keyOf, full, { refreshedDays: 0, failedDays: 0 }), { ok: true, save: false }, "旧条目不等于本轮刷新");
  // 失败天即使保留了旧数据（map 里没有错误占位）也算失败；但确有刷新仍可写区块（旧天带自己的 syncedAt）
  assert.deepEqual(trendLoadOutcome(list, keyOf, full, { refreshedDays: 2, failedDays: 1 }), { ok: false, save: true }, "保留旧数据的失败天也要判失败");
  // 全失败：ok=false 且不写
  assert.deepEqual(trendLoadOutcome(list, keyOf, full, { refreshedDays: 0, failedDays: 3 }), { ok: false, save: false }, "全失败不写趋势区块");
  // 错误占位一律不写
  const withError = new Map([["d1", { quota: 1 }], ["d2", { error: "超时" }], ["d3", { quota: 3 }]]);
  assert.deepEqual(trendLoadOutcome(list, keyOf, withError, { refreshedDays: 2, failedDays: 1 }), { ok: false, save: false }, "有错误占位不写");
  // fatal 至少算一个失败天（ok=false），但 save 只看本轮刷新与错误占位
  assert.deepEqual(trendLoadOutcome(list, keyOf, full, { refreshedDays: 1, failedDays: 0, fatal: true }), { ok: false, save: true }, "fatal 同样判失败");
  assert.deepEqual(trendLoadOutcome(list, keyOf, full, { refreshedDays: 0, fatal: true }), { ok: false, save: false });
  // 没有数据不算成功
  assert.deepEqual(trendLoadOutcome(list, keyOf, new Map(), { refreshedDays: 0, failedDays: 0 }), { ok: false, save: false });
  // 调用方禁止保存（allowSave=false）时尊重开关
  assert.deepEqual(trendLoadOutcome(list, keyOf, full, { refreshedDays: 1, allowSave: false }), { ok: true, save: false });
  // 只靠快照旧天且本轮没刷新：ok 可是真（没失败）但绝不写
  const onlySnapshot = new Map([["d1", { quota: 1, source: "snapshot" }], ["d2", { quota: 2, source: "snapshot" }]]);
  assert.deepEqual(trendLoadOutcome(list, keyOf, onlySnapshot, { refreshedDays: 0 }), { ok: true, save: false }, "只靠旧快照天不写区块");
});

// ---- 批量应用与快照恢复（F6 / F8 纯函数） ----

test("trendApplyBatch：单日错误占位不得覆盖已有成功数据（含快照恢复的天）", () => {
  const keyOf = (day) => day;
  const map = new Map([
    ["d1", { day: "d1", quota: 5, source: "snapshot" }],
    ["d2", { day: "d2", quota: 6, source: "live" }],
    ["d3", { error: "旧错误", code: "timeout" }],
  ]);
  const series = [
    { day: "d1", error: "budget_exhausted" },
    { day: "d2", error: "timeout" },
    { day: "d3", error: "budget_exhausted" },
    { day: "d4", quota: 7 },
    { day: "d9", quota: 99 }, // 范围外：忽略
  ];
  const applied = trendApplyBatch(map, ["d1", "d2", "d3", "d4"], keyOf, series, ({ code }) => `文案:${code}`);
  assert.equal(applied, 2, "只有 d3（旧错误被新错误覆盖）与 d4（新数据）落进 map；d1/d2 不被错误覆盖，范围外不计");
  assert.equal(map.get("d1").quota, 5, "快照数据不被单日错误覆盖");
  assert.equal(map.get("d1").source, "snapshot");
  assert.equal(map.get("d2").quota, 6, "成功数据不被单日错误覆盖");
  assert.deepEqual(map.get("d3"), { error: "文案:budget_exhausted", code: "budget_exhausted" });
  assert.deepEqual(map.get("d4"), { day: "d4", quota: 7 });
  assert.equal(map.has("d9"), false, "范围外的天不进 map");
  // 没有已有数据时报错照常落占位（带 code，供补齐计划区分 429）
  const fresh = new Map();
  trendApplyBatch(fresh, ["d1"], keyOf, [{ day: "d1", error: "rate_limited" }], ({ code }) => `文案:${code}`);
  assert.deepEqual(fresh.get("d1"), { error: "文案:rate_limited", code: "rate_limited" });
});

test("trendApplySnapshot：恢复的条目标 source=snapshot，「今天为实时数据」不得成立", () => {
  const keyOf = (day) => day;
  const today = "2026-12-09";
  const map = new Map();
  const restored = trendApplySnapshot(map, {
    "480:2026-12-09": { day: today, quota: 3, source: "live", complete: true },
    "480:2026-12-08": { day: "2026-12-08", quota: 4 },
    "480:2026-12-07": { error: "超时" },
  });
  assert.equal(restored, 2, "错误占位不恢复");
  assert.equal(map.get(`480:${today}`).source, "snapshot", "快照条目必须标记来源");
  assert.equal(trendShowsLiveToday([today], map, today, keyOf), false, "快照数据不得宣称今天为实时");
  assert.equal(trendApplySnapshot(new Map(), null), 0);
});

test("trendModeChanged：full↔limited 才算模式切换，首次确定模式不算", () => {
  assert.equal(trendModeChanged("full", "limited"), true);
  assert.equal(trendModeChanged("limited", "full"), true);
  assert.equal(trendModeChanged("full", "full"), false);
  assert.equal(trendModeChanged("limited", "limited"), false);
  assert.equal(trendModeChanged(null, "full"), false, "首次确定模式不触发清空");
  assert.equal(trendModeChanged("full", null), false);
});

test("runTrendFetches：并发上限默认 3，且确实并行启动", async () => {
  const started = [];
  const gates = [];
  const p = runTrendFetches({
    items: [1, 2, 3, 4, 5, 6, 7],
    runItem: async (item) => {
      started.push(item);
      await new Promise((resolve) => gates.push(resolve));
    },
  });
  // 同步启动第一批：正好 TREND_FETCH_CONCURRENCY 个
  assert.deepEqual(started, [1, 2, 3]);
  assert.equal(gates.length, TREND_FETCH_CONCURRENCY);
  gates.splice(0).forEach((fn) => fn());
  await tick();
  assert.deepEqual(started, [1, 2, 3, 4, 5, 6]);
  gates.splice(0).forEach((fn) => fn());
  await tick();
  assert.deepEqual(started, [1, 2, 3, 4, 5, 6, 7]);
  gates.splice(0).forEach((fn) => fn());
  await p;
});

test("runTrendFetches：shouldContinue 变假后不再调度新的一天", async () => {
  let ok = true;
  const started = [];
  const gates = [];
  const p = runTrendFetches({
    items: [1, 2, 3, 4, 5],
    concurrency: 2,
    shouldContinue: () => ok,
    runItem: async (item) => {
      started.push(item);
      await new Promise((resolve) => gates.push(resolve));
    },
  });
  assert.deepEqual(started, [1, 2]);
  ok = false;
  gates.splice(0).forEach((fn) => fn());
  await p;
  assert.deepEqual(started, [1, 2], "旧请求收尾后不得再取新的一天");
});

test("trendSharedFetch：同一键在途时复用同一个 Promise，只打一次", async () => {
  const inflight = new Map();
  let calls = 0;
  let release;
  const fetchDay = () => {
    calls += 1;
    return new Promise((resolve) => { release = resolve; });
  };
  const p1 = trendSharedFetch(inflight, "480:d1", fetchDay);
  const p2 = trendSharedFetch(inflight, "480:d1", fetchDay);
  assert.equal(p1, p2, "在途去重是同步生效的");
  await tick(); // fetchDay 在微任务里启动
  assert.equal(calls, 1);
  assert.equal(inflight.size, 1);
  release({ quota: 7 });
  assert.deepEqual(await p1, { ok: true, body: { quota: 7 } });
  assert.deepEqual(await p2, { ok: true, body: { quota: 7 } });
  assert.equal(inflight.size, 0, "结算后清掉在途记录");
});

test("trendSharedFetch：失败包装为 {ok:false,error}，不抛给调用方", async () => {
  const inflight = new Map();
  const result = await trendSharedFetch(inflight, "k", async () => { throw { code: "timeout" }; });
  assert.equal(result.ok, false);
  assert.deepEqual(result.error, { code: "timeout" });
  assert.equal(inflight.size, 0);
});

test("trendSharedFetch：旧请求结算不得删掉同键的新在途项（跨档案切换）", async () => {
  const inflight = new Map();
  let releaseOld;
  const old = trendSharedFetch(inflight, "k", () => new Promise((resolve) => { releaseOld = resolve; }));
  await tick(); // fetchDay 在微任务里启动
  // 模拟档案切换后清空并放入新的在途项
  const replacement = { promise: Promise.resolve({ ok: true, body: { quota: 2 } }), expiresAt: Infinity };
  inflight.set("k", replacement);
  releaseOld({ quota: 1 });
  await old;
  assert.equal(inflight.get("k"), replacement, "旧 Promise 的 finally 不能误删新项");
});

test("trendSharedFetch：在途项超过 TTL 不再复用，挂起的旧 Promise 锁不住同一天", async () => {
  const inflight = new Map();
  let now = 1_000;
  const nowFn = () => now;
  const opts = { ttlMs: TREND_INFLIGHT_TTL_MS, now: nowFn };
  let calls = 0;
  let releaseOld;
  let releaseNew;
  const fetchDay = () => {
    calls += 1;
    if (calls === 1) return new Promise((resolve) => { releaseOld = resolve; });
    return new Promise((resolve) => { releaseNew = resolve; });
  };
  const old = trendSharedFetch(inflight, "480:d1", fetchDay, opts);
  await tick();
  now = 1_000 + TREND_INFLIGHT_TTL_MS - 1;
  assert.equal(trendSharedFetch(inflight, "480:d1", fetchDay, opts), old, "未到截止时间应复用");
  now = 1_000 + TREND_INFLIGHT_TTL_MS;
  const fresh = trendSharedFetch(inflight, "480:d1", fetchDay, opts);
  assert.notEqual(fresh, old, "超过 TTL 后不得复用挂起的旧 Promise");
  await tick();
  assert.equal(calls, 2, "过期后应重新发起请求");
  // 旧项晚到结算，不得删掉同键的新在途项
  releaseOld({ quota: 7 });
  assert.deepEqual(await old, { ok: true, body: { quota: 7 } });
  assert.equal(inflight.get("480:d1")?.promise, fresh);
  releaseNew({ quota: 42 });
  assert.deepEqual(await fresh, { ok: true, body: { quota: 42 } });
  assert.equal(inflight.size, 0);
});

// ---- 429 退避：暂停后续派发、最多重试一次 ----

test("runTrendFetches：429 后暂停派发（Retry-After 上限 5 秒），失败天重试成功后继续", async () => {
  const events = [];
  const pauses = [];
  const attempts = new Map();
  const pending = runTrendFetches({
    items: ["a", "b"],
    concurrency: 1,
    sleep: (ms) => {
      events.push(`pause:${ms}`);
      return new Promise((resolve) => pauses.push(resolve));
    },
    runItem: async (item) => {
      const n = (attempts.get(item) || 0) + 1;
      attempts.set(item, n);
      events.push(`run:${item}:${n}`);
      if (item === "a" && n === 1) return { rateLimited: true, retryAfterMs: 9000 };
      return undefined;
    },
  });
  await tick();
  assert.deepEqual(events, ["run:a:1", "pause:5000"], "429 后立即暂停，未派发新的一天；Retry-After 封顶 5 秒");
  pauses.shift()();
  await pending;
  assert.deepEqual(
    events,
    ["run:a:1", "pause:5000", "run:a:2", "run:b:1"],
    "暂停结束先重试失败天，重试成功后继续后面的天",
  );
});

test("runTrendFetches：429 的暂停闸门对其他 worker 同样生效", async () => {
  const events = [];
  const pauses = [];
  let releaseSlow;
  let aAttempts = 0;
  const pending = runTrendFetches({
    items: ["a", "b", "c", "d"],
    concurrency: 2,
    sleep: (ms) => {
      events.push(`pause:${ms}`);
      return new Promise((resolve) => pauses.push(resolve));
    },
    runItem: async (item) => {
      events.push(`run:${item}`);
      if (item === "a") {
        aAttempts += 1;
        return aAttempts === 1 ? { rateLimited: true } : undefined;
      }
      if (item === "b") await new Promise((resolve) => { releaseSlow = resolve; });
      return undefined;
    },
  });
  await tick();
  assert.deepEqual(events, ["run:a", "run:b", `pause:${TREND_RATE_LIMIT_PAUSE_MS}`]);
  releaseSlow(); // b 正常结束；暂停未结束，不得取 c
  await tick();
  await tick();
  assert.ok(!events.includes("run:c"), "暂停期间其他 worker 不得派发新天");
  pauses.shift()();
  await pending;
  assert.ok(events.filter((e) => e === "run:a").length === 2, "a 应在暂停后重试一次");
  assert.ok(events.includes("run:c") && events.includes("run:d"), "暂停结束后继续剩余的天");
});

test("runTrendFetches：持续 429 只重试一次，之后继续下一天，不会无限重试", async () => {
  const attempts = new Map();
  const sleeps = [];
  await runTrendFetches({
    items: ["a", "b"],
    concurrency: 1,
    sleep: (ms) => {
      sleeps.push(ms);
      return Promise.resolve();
    },
    runItem: async (item) => {
      attempts.set(item, (attempts.get(item) || 0) + 1);
      return { rateLimited: true };
    },
  });
  assert.equal(attempts.get("a"), 2, "同一天最多重试一次");
  assert.equal(attempts.get("b"), 2, "后面的天也各自最多重试一次");
  // 每次 429 都先暂停（含重试后仍 429 的那次），默认 1.5 秒
  assert.deepEqual(sleeps, Array(4).fill(TREND_RATE_LIMIT_PAUSE_MS));
});

test("runTrendFetches：非 429 失败不重试也不暂停", async () => {
  const calls = [];
  let sleeps = 0;
  await runTrendFetches({
    items: [1, 2],
    concurrency: 2,
    sleep: () => {
      sleeps += 1;
      return Promise.resolve();
    },
    runItem: async (item) => {
      calls.push(item);
    },
  });
  assert.deepEqual(calls, [1, 2]);
  assert.equal(sleeps, 0);
});

// ---- app.js 接线守卫 ----

function appFnBody(source, name) {
  const start = source.indexOf(`function ${name}`);
  assert.notEqual(start, -1, `app.js 找不到 function ${name}`);
  const rest = source.slice(start + 1);
  const next = rest.match(/\n(?:async )?function /);
  return next ? rest.slice(0, next.index) : rest;
}

test("app.js：loadTrend 走批量 /api/trend，旧 Worker 回退逐日，错误天逐日补齐，结束必复位 running", () => {
  const appJs = readFileSync(new URL("../public/app.js", import.meta.url), "utf8");
  const body = appFnBody(appJs, "loadTrend");
  assert.match(body, /try \{\s*await runTrendFetches\(/, "runTrendFetches 必须在 try 内");
  assert.match(body, /\/api\/trend\?days=/, "必须请求批量接口");
  assert.match(body, /const run = trendBatchRun\(\);/, "批量尝试状态必须走纯状态机");
  assert.match(body, /const attempt = run\.attempt\(result\);/, "每次批量尝试都喂给状态机（429 重试成功复位失败态）");
  assert.match(body, /if \(attempt\.fallback\) return;/, "not_found（attempt.fallback）必须终止批量并回退");
  assert.match(body, /const \{ batchFailed, fatal, fallback \} = run\.current\(\);/, "循环后按状态机最终状态判定");
  assert.match(body, /loadTrendPerDay\(/, "回退到逐日 /api/summary");
  assert.match(body, /rateLimited: code === "rate_limited"/, "429 必须以 rateLimited 交给调度器");
  assert.match(body, /stopTrendIfCurrent\(token\);/, "非补齐路径必须复位 running");
  assert.match(body, /offsets=\$\{offsets\.join\(",\"\)\}/, "批量请求必须带逐日 offsets");
  assert.match(body, /\{ timeoutMs: trendTimeoutMs\(days\) \}/, "批量请求按天数放大超时预算（7 天 60s、30 天 120s）");
  assert.match(body, /const keyOf = \(day\) => keyByDay\.get\(day\) \|\| defaultTrendKeyOf\(day\);/, "趋势键在发起时冻结（逐日偏移:天），响应到达不再重算");
  // F7 + 追加项：补齐计划只含缺失/非限流错误的天（批量里已成功的天包括今天不重取），
  // rate_limited 不逐日重试（限流是全局的）。
  assert.match(body, /trendTopUpPlan\(list, keyOf, state\.trend\.map\)/, "补齐必须走 trendTopUpPlan（排除已成功与 rate_limited）");
  assert.doesNotMatch(body, /if \(!fatal && trendErrorDays\(/, "不得再用未过滤的 trendErrorDays 直接补齐");
  // 轮 5：批量失败/致命错误直接判失败（提示与区块都不按成功收口）；成功路径按
  // trendLoadOutcome 判定「本轮实际刷新至少一天且无错误占位」才写趋势区块。
  assert.match(body, /const outcome = batchFailed \|\| fatal[\s\S]*?\{ ok: false, save: false \}/, "批量失败/致命错误直接判失败");
  assert.match(body, /: trendLoadOutcome\(list, keyOf, state\.trend\.map, \{ refreshedDays, failedDays: failedDays\.size \}\);/, "成功路径按本轮计数判定");
  assert.match(body, /let refreshedDays = 0;/);
  assert.match(body, /const failedDays = new Set\(\);/);
  assert.match(body, /const dataToken = state\.dataToken;/, "保存用会话代际（P1：不能拿范围序号顶替）");
  assert.match(body, /saveTrendOutcome\(outcome, list, keyOf, dataToken, profileId, today\);/, "收尾统一走 saveTrendOutcome（提示 + 按区块保存）");
  // 补齐与回退共用 loadTrendPerDay：它自己的 finally 复位 running（迟到加载不碰新加载）
  const perDay = appFnBody(appJs, "loadTrendPerDay");
  assert.match(perDay, /\}\s*finally\s*\{[\s\S]*?stopTrendIfCurrent\(token\);/, "loadTrendPerDay 的 finally 必须复位 running");
  assert.match(perDay, /Array\.isArray\(plan\) \? plan : trendFetchPlan\(/, "补齐用调用方 plan，回退才用 trendFetchPlan");
  assert.match(perDay, /refreshedDays \+= 1;/, "逐日成功计入本轮刷新");
  assert.match(perDay, /trendLoadOutcome\(list, keyOf, state\.trend\.map, \{[\s\S]*?failedDays: failedDays\.size, fatal: fatalHit,/, "逐日路径按本轮计数判定");
  assert.match(perDay, /saveTrendOutcome\(outcome, list, keyOf, dataToken, profileId, today\);/, "逐日路径收尾同样走 saveTrendOutcome");
  // api() 读取 Retry-After 并交给统一的 apiErrorOf（429 归类只维护一处）
  assert.match(appFnBody(appJs, "api"), /retry-after/i);
  assert.match(appFnBody(appJs, "api"), /apiErrorOf\(\{ status: res\.status, body, retryAfterSec: ra \}\)/);
  // 预算耗尽的文案存在（服务端 503 budget_exhausted）
  assert.match(appJs, /budget_exhausted: "本次请求预算耗尽/);
});

test("app.js：loadTrendPerDay 逐日兜底保留旧语义（单天异常记 error、429 重试、finally 复位）", () => {
  const appJs = readFileSync(new URL("../public/app.js", import.meta.url), "utf8");
  const body = appFnBody(appJs, "loadTrendPerDay");
  assert.match(body, /\/api\/summary\?day=/, "逐日路径仍用 /api/summary");
  assert.match(body, /catch \(e\)\s*\{[\s\S]*?trendShouldSetError\(state\.trend\.map\.get\(key\)\)[\s\S]*?failText\(e\)/, "runItem 必须把单天异常记为 error，但不覆盖已有成功数据");
  assert.match(body, /rateLimited: code === "rate_limited"/, "429 必须以 rateLimited 交给调度器");
  assert.match(body, /\}\s*finally\s*\{[\s\S]*?stopTrendIfCurrent\(token\);/, "finally 必须复位 running");
  // 轮 3 追加 A5：失败占位不得覆盖快照里的已有值；旧 Worker 回退路径也不保存快照
  assert.match(body, /trendShouldSetError\(state\.trend\.map\.get\(key\)\)/, "逐日错误只能落在缺失/错误的天上");
  const trend = appFnBody(appJs, "loadTrend");
  assert.match(trend, /if \(fallback\) \{[\s\S]*?keepSnapshot, dataToken, profileId, offsetByDay, run: ctx,/, "回退成功时按正常规则写趋势区块；失败天保留快照值");
});

// F8（修复轮 2）：full↔limited 切换时清空趋势缓存，且必须在写入新条目前同步（否则刚写的也会被清掉）。
test("app.js：syncMode 模式切换清空趋势缓存，写入条目之前先同步 mode", () => {
  const appJs = readFileSync(new URL("../public/app.js", import.meta.url), "utf8");
  const syncMode = appFnBody(appJs, "syncMode");
  assert.match(syncMode, /trendModeChanged\(state\.mode, next\.mode\)/, "必须用纯函数判定模式切换");
  assert.match(syncMode, /state\.trend\.map\.clear\(\);/, "切换时清空趋势缓存");
  // 轮 3 追加 A2：清图/清统计并按新模式重取；加载中则记 modeDirty，结束后统一重载
  assert.match(syncMode, /clearTrendChart\(\);/, "切换时必须清掉旧柱子");
  assert.match(syncMode, /el\("trend-total"\)\.textContent = "";/, "切换时必须清掉统计");
  assert.match(syncMode, /if \(state\.trend\.running\) \{\s*state\.trend\.modeDirty = true;/, "加载中不得递归重取，记 modeDirty 待结算后重载");
  assert.match(syncMode, /else if \(state\.connected && !state\.switching\) \{[\s\S]*?loadTrend\(state\.trend\.days \|\| 7\);/, "空闲时按新模式重取趋势（区块保存各自校验代际）");
  const perDay2 = appFnBody(appJs, "loadTrendPerDay");
  assert.match(perDay2, /if \(windowChanged\) \{[\s\S]*?return loadTrend\(state\.trend\.days \|\| 7, \{ keepSnapshot, run: ctx \}\);/, "加载结束发现窗口变化：按预算重载一次");
  assert.match(perDay2, /if \(state\.trend\.modeDirty\) \{[\s\S]*?return loadTrend\(state\.trend\.days \|\| 7, \{ keepSnapshot, run: ctx \}\);/, "加载结束发现模式变化：按预算重载一次");
  const batch = appFnBody(appJs, "applyTrendBatch");
  assert.match(batch, /syncMode\(b, \{ startGen: modeGen \}\);[\s\S]*trendApplyBatch\(/, "批量条目写入必须在 syncMode 之后（并带模式代际）");
  const perDay = appFnBody(appJs, "loadTrendPerDay");
  assert.match(perDay, /syncMode\(b, \{ startGen: modeGen \}\);[\s\S]*state\.trend\.map\.set\(key, b\)/, "逐日条目写入必须在 syncMode 之后（并带模式代际）");
});

// 轮 5：趋势区块保存只在「本轮实际刷新至少一天且无错误占位」时发生，error 占位不写入。
test("app.js：saveTrendOutcome 按 outcome.save 写趋势区块，错误占位与快照旧天分开处理", () => {
  const appJs = readFileSync(new URL("../public/app.js", import.meta.url), "utf8");
  const body = appFnBody(appJs, "saveTrendOutcome");
  assert.match(body, /noteSnapshotResult\("trend", outcome\.ok\);/, "提示按 outcome.ok 收口（来源只清 trend）");
  assert.match(body, /if \(!outcome\.save\) return;/, "未刷新/失败一律不写趋势区块");
  assert.match(body, /body\.error\) continue;/, "错误占位不得写入区块");
  assert.match(body, /for \(const day of Array\.isArray\(list\) \? list : \[\]\) \{[\s\S]*?const key = keyOf\(day\);/, "按当前 list 逐天用 keyOf 查 map（同一天的旧 offset 键不进区块）");
  assert.match(body, /saveSnapshotFor\("trend", \{ trendDays: state\.trend\.days \|\| 7, trend \}, \{ dataToken, profileId, today \}\);/, "趋势区块携带 trendDays 与当前 map");
  // 逐日路径也必须捕获/传递发起时的档案 id 与会话代际（旧会话迟到写入由 saveSnapshotFor 拒绝）；
  // dataToken 必填：缺失时显式抛错，不能默认 0 蒙混过去。
  const perDay = appFnBody(appJs, "loadTrendPerDay");
  assert.match(perDay, /if \(!dataToken\) throw new Error\("loadTrendPerDay 缺少 dataToken/, "缺少会话代际必须显式失败");
  assert.match(perDay, /if \(!profileId\) throw new Error\("loadTrendPerDay 缺少 profileId/, "缺少会话档案必须显式失败");
});

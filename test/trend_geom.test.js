// test/trend_geom.test.js
import test from "node:test";
import assert from "node:assert/strict";
import {
  TREND_LAYOUT,
  barGeometry,
  buildTrendView,
  dayOffsetMin,
  trendEntryKey,
  trendFailureNote,
  trendLayoutFor,
  trendNeedsFetch,
  trendNotes,
  trendShowsLiveToday,
} from "../public/trend.js";

// 小尺寸布局便于断言：可用高度 = base - headroom = 50。
const layout = { width: 100, base: 60, headroom: 10, gap: 2, minBarHeight: 2 };
// 测试里的「天」用 d1/d2 这类占位符，查找函数直接用 key 本身。
const dayKey = (day) => day;

test("容器像素布局：轴线按实际高度让出日期标签，非法尺寸退回默认", () => {
  const l = trendLayoutFor(696, 176);
  assert.equal(l.width, 696);
  assert.equal(l.height, 176);
  assert.equal(l.base, 154);
  assert.ok(l.base < l.height, "轴线要给日期标签留位置");

  for (const [w, h] of [[0, 0], [NaN, NaN], [-5, -1], [undefined, null]]) {
    const d = trendLayoutFor(w, h);
    assert.equal(d.width, TREND_LAYOUT.width);
    assert.equal(d.height, TREND_LAYOUT.height);
  }
  // 宽高各自独立回退：只有一边非法时，另一边保留实测值
  assert.equal(trendLayoutFor(-1, 176).width, TREND_LAYOUT.width);
  assert.equal(trendLayoutFor(-1, 176).height, 176);
});

test("不给 base 时按 height - labelPad 推轴线", () => {
  const bars = barGeometry([{ day: "d1", quota: 1 }], { width: 100, height: 100, labelPad: 20, gap: 2, headroom: 10, minBarHeight: 2 });
  assert.equal(bars[0].h, 70);
  assert.equal(bars[0].y, 10);
});

test("全 0：每根 h=0（不渲染线），坐标全部有限且等距", () => {
  const entries = Array.from({ length: 5 }, (_, i) => ({ day: `d${i + 1}`, quota: 0 }));
  const bars = barGeometry(entries, layout);
  assert.equal(bars.length, 5);
  for (const b of bars) {
    assert.equal(b.h, 0);
    assert.equal(b.y, layout.base);
    for (const k of ["x", "y", "w", "h"]) {
      assert.ok(Number.isFinite(b[k]), `${b.day}.${k} 应为有限数`);
    }
    assert.ok(b.w > 0, `${b.day}.w 应大于 0`);
  }
  for (let i = 1; i < bars.length; i++) {
    assert.ok(Math.abs(bars[i].x - bars[i - 1].x - (bars[i - 1].w + layout.gap)) < 1e-9, "柱子应等距排列");
  }
});

test("部分 0：0 的天不出柱子，最大的一天顶到可用高度", () => {
  const bars = barGeometry(
    [
      { day: "d1", quota: 0 },
      { day: "d2", quota: 50 },
      { day: "d3", quota: 25 },
      { day: "d4", quota: 0 },
    ],
    layout,
  );
  assert.equal(bars[0].h, 0);
  assert.equal(bars[3].h, 0);
  assert.equal(bars[1].h, 50); // 最高柱 = base - headroom
  assert.equal(bars[1].y, 10);
  assert.equal(bars[2].h, 25);
  assert.equal(bars[2].y, 35);
});

test("含 error：错误天按 0 处理不出柱子，错误只报第一条", () => {
  const view = buildTrendView(
    ["d1", "d2", "d3"],
    new Map([
      ["d1", { quota: 10 }],
      ["d2", { error: "上游超时" }],
      ["d3", { error: "限流" }],
    ]),
    layout,
    dayKey,
  );
  assert.equal(view.loaded, 1);
  assert.equal(view.bars.length, 1);
  assert.equal(view.bars[0].day, "d1");
  assert.equal(view.sum, 10);
  assert.equal(view.firstErr, "d2：上游超时");

  // 带 error 的条目即使带了 quota 也不画
  const bars = barGeometry([{ day: "x", quota: 99, error: "boom" }], layout);
  assert.equal(bars[0].h, 0);
  assert.equal(bars[0].quota, 0);
  assert.equal(bars[0].error, true);
});

test("单天：一根柱子占满宽度且不超过可用高度", () => {
  const bars = barGeometry([{ day: "d1", quota: 7 }], layout);
  assert.equal(bars.length, 1);
  assert.equal(bars[0].x, layout.gap);
  assert.equal(bars[0].w, layout.width - layout.gap * 2);
  assert.equal(bars[0].h, 50);
  assert.equal(bars[0].y, 10);
});

test("非法数值一律按 0：不出柱子，几何仍然有限", () => {
  const bars = barGeometry(
    [
      { day: "a", quota: NaN },
      { day: "b", quota: Infinity },
      { day: "c", quota: "abc" },
      { day: "d", quota: -5 },
      { day: "e", quota: undefined },
      { day: "f" },
    ],
    layout,
  );
  for (const b of bars) {
    assert.equal(b.h, 0, `${b.day} 不应有高度`);
    for (const k of ["x", "y", "w", "h"]) {
      assert.ok(Number.isFinite(b[k]), `${b.day}.${k} 应为有限数`);
    }
  }
});

test("空天数列表返回空数组；全 0 时 view 没有可画柱子但 loaded 正常", () => {
  assert.deepEqual(barGeometry([], layout), []);
  const view = buildTrendView(
    ["d1", "d2"],
    new Map([
      ["d1", { quota: 0 }],
      ["d2", { quota: 0 }],
    ]),
    layout,
    dayKey,
  );
  assert.equal(view.loaded, 2);
  assert.equal(view.bars.length, 0);
  assert.equal(view.sum, 0);
  assert.deepEqual(view.range, { from: "d1", to: "d2" });
});

test("缺失的天不计入已加载：7 天里只有 2 天抓到值", () => {
  const view = buildTrendView(
    ["d1", "d2", "d3", "d4", "d5", "d6", "d7"],
    new Map([
      ["d1", { quota: 0 }],
      ["d5", { quota: 120 }],
    ]),
    layout,
    dayKey,
  );
  // 缺失天（加载中途 break 没抓到的）不能被当成真实的 0 计入
  assert.equal(view.loaded, 2);
  assert.equal(view.sum, 120);
  assert.equal(view.bars.length, 1);
  assert.equal(view.bars[0].day, "d5");
  assert.equal(view.firstErr, "");
  assert.deepEqual(view.range, { from: "d1", to: "d7" });
});

test("小额度非零的天至少给 minBarHeight 高度，看得见", () => {
  const bars = barGeometry(
    [
      { day: "big", quota: 1000000 },
      { day: "tiny", quota: 1 },
    ],
    layout,
  );
  assert.equal(bars[1].h, 2);
  assert.equal(bars[1].y, layout.base - 2);
});

test("完整性统计：complete/cache/stale 透传到柱子并逐日计数", () => {
  const view = buildTrendView(
    ["d1", "d2", "d3", "d4"],
    new Map([
      ["d1", { quota: 10, complete: true, source: "cache" }],
      ["d2", { quota: 20, complete: false, source: "cache" }],
      ["d3", { quota: 30, complete: false, source: "stale" }],
      ["d4", { quota: 40, complete: false, source: "live" }],
    ]),
    layout,
    dayKey,
  );
  assert.equal(view.completeDays, 1);
  assert.equal(view.cachedDays, 2);
  assert.equal(view.staleDays, 1);
  assert.equal(view.loaded, 4);
  const byDay = new Map(view.bars.map((b) => [b.day, b]));
  assert.equal(byDay.get("d1").complete, true);
  assert.equal(byDay.get("d2").complete, false);
  assert.equal(byDay.get("d2").source, "cache");
  assert.equal(byDay.get("d3").source, "stale");
  assert.equal(byDay.get("d4").source, "live");
});

test("缺失与错误的天不参与完整性计数", () => {
  const view = buildTrendView(
    ["d1", "d2", "d3"],
    new Map([
      ["d1", { quota: 10, complete: true, source: "cache" }],
      ["d2", { error: "超时" }],
    ]),
    layout,
    dayKey,
  );
  assert.equal(view.loaded, 1);
  assert.equal(view.completeDays, 1);
  assert.equal(view.cachedDays, 1);
  assert.equal(view.staleDays, 0);
});

test("不完整天数与名字警告计数：只统计成功加载的天", () => {
  const view = buildTrendView(
    ["d1", "d2", "d3", "d4"],
    new Map([
      ["d1", { quota: 10, complete: true, source: "cache" }],
      ["d2", { quota: 20, complete: false, source: "live", warning: "stale_token_name" }],
      ["d3", { quota: 30, complete: false, source: "live", warning: "cache_contradiction" }],
      ["d4", { error: "超时" }],
    ]),
    layout,
    dayKey,
  );
  assert.equal(view.incompleteDays, 2);
  assert.equal(view.staleNameDays, 1);
  assert.equal(view.contradictionDays, 1);
  assert.equal(view.bars.length, 3);
  const byDay = new Map(view.bars.map((b) => [b.day, b]));
  assert.equal(byDay.get("d2").warning, "stale_token_name");
  assert.equal(byDay.get("d1").warning, null);
});

test("stale 天透传 syncedAt 供页面显示「数据截至」", () => {
  const view = buildTrendView(
    ["d1"],
    new Map([["d1", { quota: 10, complete: false, source: "stale", syncedAt: 1234567890 }]]),
    layout,
    dayKey,
  );
  assert.equal(view.bars[0].syncedAt, 1234567890);
  const noTs = buildTrendView(["d1"], new Map([["d1", { quota: 10 }]]), layout, dayKey);
  assert.equal(noTs.bars[0].syncedAt, null);
});

test("dayOffsetMin：取当天中午的本地偏移（东为正），用于 summary 与按日明细", () => {
  class East extends Date {
    getTimezoneOffset() {
      return -480;
    }
  }
  assert.equal(dayOffsetMin("2026-12-05", East), 480);
  class West extends Date {
    getTimezoneOffset() {
      return 300;
    }
  }
  assert.equal(dayOffsetMin("2026-12-05", West), -300);
  // 必须用中午而不是 0 点：DST 切换日凌晨的偏移不可靠
  let seen = null;
  class Spy extends Date {
    constructor(s) {
      super(s);
      seen = s;
    }
    getTimezoneOffset() {
      return 0;
    }
  }
  dayOffsetMin("2026-03-08", Spy);
  assert.equal(seen, "2026-03-08T12:00:00");
});

test("trendEntryKey / trendNeedsFetch：键带偏移；今天永远重取，历史天有缓存就不取，失败天允许重试", () => {
  assert.equal(trendEntryKey("2026-12-05", 480), "480:2026-12-05");
  const map = new Map([
    ["480:2026-12-04", { quota: 1 }],
    ["480:2026-12-05", { quota: 2 }],
  ]);
  assert.equal(trendNeedsFetch("2026-12-04", "2026-12-05", "480:2026-12-04", map), false);
  assert.equal(trendNeedsFetch("2026-12-05", "2026-12-05", "480:2026-12-05", map), true);
  assert.equal(trendNeedsFetch("2026-12-03", "2026-12-05", "480:2026-12-03", map), true);
  // 失败天只有一条错误占位，不是数据：切范围/重试时应重新请求
  const failed = new Map([["480:2026-12-04", { error: "上游超时" }]]);
  assert.equal(trendNeedsFetch("2026-12-04", "2026-12-05", "480:2026-12-04", failed), true);
});

test("trendShowsLiveToday：只有今天那条确实 source=live 才成立", () => {
  const today = "2026-12-05";
  const keyOf = (day) => trendEntryKey(day, 480);
  const list = ["2026-12-04", "2026-12-05"];
  assert.equal(trendShowsLiveToday(list, new Map([["480:2026-12-05", { quota: 1, source: "live" }]]), today, keyOf), true);
  assert.equal(trendShowsLiveToday(list, new Map([["480:2026-12-05", { quota: 1, source: "cache" }]]), today, keyOf), false);
  assert.equal(trendShowsLiveToday(list, new Map([["480:2026-12-05", { quota: 1, source: "stale" }]]), today, keyOf), false);
  assert.equal(trendShowsLiveToday(list, new Map([["480:2026-12-05", { error: "超时" }]]), today, keyOf), false);
  assert.equal(trendShowsLiveToday(list, new Map(), today, keyOf), false);
  assert.equal(trendShowsLiveToday(["2026-12-04"], new Map([["480:2026-12-05", { source: "live" }]]), today, keyOf), false);
});

test("buildTrendView 默认按「当天中午偏移:day」取键", () => {
  const day = "2026-12-05";
  const key = trendEntryKey(day, dayOffsetMin(day));
  const view = buildTrendView([day], new Map([[key, { quota: 10, complete: true, source: "live" }]]));
  assert.equal(view.loaded, 1);
  assert.equal(view.completeDays, 1);
  assert.equal(view.bars[0].day, day);
});

test("zero 天与今天不计入不完整天数（零消耗本来也不画柱子）", () => {
  const view = buildTrendView(
    ["d1", "d2", "d3"],
    new Map([
      ["d1", { quota: 0, complete: false, zero: true, source: "live" }],
      ["d2", { quota: 0, complete: false, source: "live" }], // 今天
      ["d3", { quota: 5, complete: false, source: "live" }],
    ]),
    layout,
    dayKey,
    "d2",
  );
  assert.equal(view.loaded, 3);
  assert.equal(view.incompleteDays, 1, "只有 d3 计入不完整");
  assert.equal(view.zeroDays, 1, "d1 是无记录天");
});

test("trendNotes：zero 天提示改名风险，不完整/限流/错误各自成句", () => {
  const view = buildTrendView(
    ["d1", "d2", "d3"],
    new Map([
      ["d1", { quota: 0, complete: false, zero: true, source: "live" }],
      ["d2", { quota: 20, complete: false, source: "live" }],
      ["d3", { error: "超时" }],
    ]),
    layout,
    dayKey,
  );
  const notes = trendNotes(view, { mode: "limited", liveToday: false });
  assert.ok(
    notes.some((n) => n.includes("其中 1 天无记录；若该密钥改过名，改名前历史可能不在当前名字下")),
    notes.join(" | "),
  );
  assert.ok(notes.some((n) => n.includes("其中 1 天不完整")), notes.join(" | "));
  assert.ok(notes.some((n) => n.startsWith("注意：limited 模式")), notes.join(" | "));
  assert.ok(notes.some((n) => n.startsWith("部分天数加载失败：d3")), notes.join(" | "));
});

test("trendNotes：名字校验不可用的天数单独提示", () => {
  const view = buildTrendView(
    ["d1"],
    new Map([["d1", { quota: 10, complete: false, source: "cache", warning: "name_check_unavailable" }]]),
    layout,
    dayKey,
  );
  assert.equal(view.nameCheckDays, 1);
  const notes = trendNotes(view, { mode: "limited" });
  assert.ok(notes.some((n) => n.includes("名字校验暂时不可用，完整标记可能缺失")), notes.join(" | "));
});

test("trendNotes/buildTrendView：快照保留的天计入 snapshotDays 并提示「上次缓存」（轮 3 追加 A3）", () => {
  const map = new Map([
    ["d1", { day: "d1", quota: 10, source: "snapshot" }],
    ["d2", { day: "d2", quota: 20, source: "live" }],
    ["d3", { error: "超时" }],
  ]);
  const view = buildTrendView(["d1", "d2", "d3"], map, layout, dayKey);
  assert.equal(view.snapshotDays, 1, "source=snapshot 的天要单独统计");
  assert.equal(view.loaded, 2);
  // 加载中：带「正在更新」；请求结束（loading=false）：不再声称正在更新（轮 4 追加 5）
  const loadingNotes = trendNotes(view, { mode: "full", loading: true });
  assert.ok(loadingNotes.some((n) => n.includes("1 天为上次缓存，正在更新。")), loadingNotes.join(" | "));
  const idleNotes = trendNotes(view, { mode: "full" });
  assert.ok(idleNotes.some((n) => n.includes("1 天为上次缓存。")), idleNotes.join(" | "));
  assert.ok(!idleNotes.some((n) => n.includes("正在更新")), "请求结束后不得再写正在更新");
  // 没有快照天时不出现该提示
  const clean = buildTrendView(["d2"], map, layout, dayKey);
  assert.equal(clean.snapshotDays, 0);
  assert.ok(!trendNotes(clean, { mode: "full" }).some((n) => n.includes("上次缓存")));
});

test("trendFailureNote：失败注记三态（暂无数据/部分刷新/显示上次数据）", () => {
  assert.equal(trendFailureNote({ hasFailure: false }), "", "没有失败就没有注记");
  assert.equal(trendFailureNote(), "", "缺省参数安全");
  assert.equal(trendFailureNote({ loaded: 0, refreshed: 0, hasFailure: true }), "本次刷新失败，暂无数据");
  assert.equal(trendFailureNote({ loaded: 7, refreshed: 3, hasFailure: true }), "部分天数刷新失败，其余为本次新数据");
  const at = new Date(2026, 11, 10, 8, 5, 3).getTime();
  assert.equal(
    trendFailureNote({ loaded: 7, refreshed: 0, hasFailure: true, at }),
    "本次刷新失败（12-10 08:05:03），显示上次数据",
    "时间属于失败本身，不能跟在上次数据后面（避免被读成数据时间）",
  );
  assert.equal(trendFailureNote({ loaded: 7, refreshed: 0, hasFailure: true }), "本次刷新失败，显示上次数据", "无时间戳时省略括号");
  assert.equal(trendFailureNote({ loaded: -3, refreshed: -1, hasFailure: true }), "本次刷新失败，暂无数据", "非法计数按 0 处理");
});

test("trendNotes：全部完整且实时时不产生任何提示", () => {
  const view = buildTrendView(["d1"], new Map([["d1", { quota: 1, complete: true, source: "live" }]]), layout, dayKey, "d1");
  assert.deepEqual(trendNotes(view, { mode: "full", liveToday: true }), ["今天为实时数据。"]);
  assert.deepEqual(trendNotes(buildTrendView(["d1"], new Map([["d1", { quota: 1, complete: true, source: "live" }]]), layout, dayKey), { mode: "full" }), []);
});

// ---- 跨 DST：逐日 offset 键（2026-12-09 修复轮 1 F3） ----

test("跨 DST：批量按逐日 offset 写 map，buildTrendView 全部 loaded（单一 today offset 会漏天）", () => {
  const list = ["2026-03-07", "2026-03-08", "2026-03-09"];
  // 3-08 之前是 UTC+2（120 分钟），之后是 UTC+1（60 分钟）：模拟跨 DST 的客户端。
  const offsets = { "2026-03-07": 120, "2026-03-08": 120, "2026-03-09": 60 };
  const perDay = (day) => trendEntryKey(day, offsets[day]);
  const map = new Map(list.map((day) => [perDay(day), { day, quota: 5, complete: true, source: "live" }]));
  const view = buildTrendView(list, map, layout, perDay, "2026-03-09");
  assert.equal(view.loaded, 3, "逐日键必须让每一天都命中");
  assert.equal(view.sum, 15);
  // 旧行为：所有天共用「今天的 offset」→ 只有今天命中，其余天丢失、合计偏小
  const singleOffset = (day) => trendEntryKey(day, 60);
  const oldView = buildTrendView(list, map, layout, singleOffset, "2026-03-09");
  assert.equal(oldView.loaded, 1);
  assert.equal(oldView.sum, 5);
  // 「今天实时」判定同样按逐日键
  assert.equal(trendShowsLiveToday(list, map, "2026-03-09", perDay), true);
});

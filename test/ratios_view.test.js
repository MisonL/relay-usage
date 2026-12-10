// test/ratios_view.test.js — 前端倍率视图的纯逻辑（public/ratios.js）与页面接线守卫。
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { buildRatiosView, filterRatioModels, formatRatio, isTokenUnavailable, ratiosAccessToken } from "../public/ratios.js";

const html = readFileSync(new URL("../public/index.html", import.meta.url), "utf8");

const MODELS = [
  { name: "deepseek-v4-pro", modelRatio: 4.5, completionRatio: 3, input: 0.234, output: 0.702, perUse: false },
  { name: "gpt-4o", modelRatio: 2.5, completionRatio: 4, input: 0.13, output: 0.52, perUse: false },
];

test("formatRatio：最多 4 位小数并去掉多余的 0；坏值显示 -", () => {
  assert.equal(formatRatio(0.234), "0.234");
  assert.equal(formatRatio(0.052), "0.052");
  assert.equal(formatRatio(4.5), "4.5");
  assert.equal(formatRatio(1), "1");
  assert.equal(formatRatio(0.0001), "0.0001");
  assert.equal(formatRatio(null), "-");
  assert.equal(formatRatio("0.5"), "-");
});

test("buildRatiosView(full)：分组行、来源说明与模型表", () => {
  const view = buildRatiosView({
    ok: true, mode: "full", group: { name: "vip", ratio: 0.052 }, models: MODELS, notes: [],
  });
  assert.match(view.head, /分组：vip/);
  assert.match(view.head, /0\.052/);
  assert.equal(view.note, "当前定价（非按天），来源：站点 /api/pricing");
  assert.equal(view.showTable, true);
  assert.equal(view.searchable, false);
  assert.deepEqual(view.models, MODELS);
});

test("buildRatiosView(full)：模型多于 20 个时提供搜索框", () => {
  const many = Array.from({ length: 21 }, (_, i) => ({ ...MODELS[0], name: `m${i}` }));
  const view = buildRatiosView({ ok: true, mode: "full", group: { name: "vip", ratio: 1 }, models: many, notes: [] });
  assert.equal(view.searchable, true);
});

test("buildRatiosView(full)：pricing_unavailable 时给出说明且不显示表格", () => {
  const view = buildRatiosView({
    ok: true, mode: "full", group: { name: "vip", ratio: null }, models: null, notes: ["pricing_unavailable"],
  });
  assert.match(view.head, /分组：vip/);
  assert.match(view.note, /暂时不可用/);
  assert.equal(view.showTable, false);
});

test("buildRatiosView(full)：分组未知时说明原因", () => {
  const view = buildRatiosView({ ok: true, mode: "full", group: null, models: null, notes: [] });
  assert.match(view.head, /无法确定.*分组|未能确定.*分组/);
  assert.equal(view.showTable, false);
});

test("buildRatiosView(limited)：显示最近使用分组与需登录说明；无分组只显示后半句", () => {
  const withGroup = buildRatiosView({
    ok: true, mode: "limited", group: { name: "vip", ratio: null }, models: null, notes: ["pricing_requires_auth"],
  });
  assert.equal(withGroup.head, "最近使用分组：vip（来自日志）");
  assert.equal(withGroup.note, "该站点定价需登录，无法获取倍率。");
  assert.equal(withGroup.showTable, false);

  const noGroup = buildRatiosView({
    ok: true, mode: "limited", group: null, models: null, notes: ["pricing_requires_auth"],
  });
  assert.equal(noGroup.head, "");
  assert.equal(noGroup.note, "该站点定价需登录，无法获取倍率。");
});

test("buildRatiosView(limited+访问令牌)：拿到 pricing 时按完整倍率展示", () => {
  const view = buildRatiosView({
    ok: true, mode: "limited", group: { name: "vip", ratio: 0.052 }, models: MODELS, notes: [],
  });
  assert.equal(view.head, "分组：vip · 倍率 ×0.052");
  assert.equal(view.note, "当前定价（非按天），来源：站点 /api/pricing");
  assert.equal(view.showTable, true);
});

test("buildRatiosView(limited)：访问令牌有效但拿不到分组 → 说明是分组未知", () => {
  const view = buildRatiosView({
    ok: true, mode: "limited", group: { name: "vip", ratio: null }, models: null,
    notes: ["pricing_requires_auth", "group_unknown"],
  });
  assert.match(view.note, /未能确定.*分组/);
  assert.ok(!/需登录/.test(view.note));
});

test("buildRatiosView(limited)：访问令牌无效时在说明里点出来", () => {
  const view = buildRatiosView({
    ok: true, mode: "limited", group: { name: "vip", ratio: null }, models: null,
    notes: ["pricing_requires_auth", "access_token_invalid"],
  });
  assert.match(view.note, /访问令牌无效/);
});

test("buildRatiosView：auto 动态分组提示「倍率不可预览」", () => {
  const view = buildRatiosView({
    ok: true, mode: "full", group: { name: "auto", ratio: null, auto: true }, models: null, notes: [],
  });
  assert.equal(view.head, "分组：auto");
  assert.equal(view.note, "auto 为动态分组，倍率不可预览。");
  assert.equal(view.showTable, false);
});

test("ratiosAccessToken：只有 limited 模式才把访问令牌发给服务端", () => {
  assert.equal(ratiosAccessToken("limited", "at-1"), "at-1");
  assert.equal(ratiosAccessToken("full", "at-1"), "");
  assert.equal(ratiosAccessToken(null, "at-1"), "");
  assert.equal(ratiosAccessToken("limited", ""), "");
  assert.equal(ratiosAccessToken("limited", null), "");
});

test("buildRatiosView：分组倍率缺失与空模型列表各有说明", () => {
  const noRatio = buildRatiosView({ ok: true, mode: "full", group: { name: "vip", ratio: null }, models: null, notes: [] });
  assert.match(noRatio.note, /未提供该分组的倍率/);
  const empty = buildRatiosView({ ok: true, mode: "full", group: { name: "vip", ratio: 1 }, models: [], notes: [] });
  assert.match(empty.note, /没有可展示的模型/);
  assert.equal(empty.showTable, false);
});

test("buildRatiosView：非 ok 响应返回 null", () => {
  assert.equal(buildRatiosView(null), null);
  assert.equal(buildRatiosView({ error: "bad_response" }), null);
});

test("filterRatioModels：大小写不敏感的子串过滤；空查询原样返回", () => {
  assert.deepEqual(filterRatioModels(MODELS, ""), MODELS);
  assert.deepEqual(filterRatioModels(MODELS, "  "), MODELS);
  assert.deepEqual(filterRatioModels(MODELS, "DEEPSEEK").map((m) => m.name), ["deepseek-v4-pro"]);
  assert.deepEqual(filterRatioModels(MODELS, "4o").map((m) => m.name), ["gpt-4o"]);
  assert.deepEqual(filterRatioModels(MODELS, "不存在"), []);
});

test("isTokenUnavailable：只认 limited + token_unavailable", () => {
  assert.equal(isTokenUnavailable("limited", "token_unavailable"), true);
  assert.equal(isTokenUnavailable("limited", "no_config"), false);
  assert.equal(isTokenUnavailable("limited", "account_mismatch"), false);
  assert.equal(isTokenUnavailable("full", "token_unavailable"), false);
  assert.equal(isTokenUnavailable(null, null), false);
});

test("index.html 包含倍率卡片与令牌失效横幅所需的元素 id", () => {
  for (const id of [
    "token-banner", "ratios-load", "ratios-status", "ratios-card", "ratios-head",
    "ratios-note", "ratios-source", "ratios-table-wrap", "ratios-tbody", "ratios-search",
  ]) {
    assert.ok(html.includes(`id="${id}"`), `index.html 缺少 #${id}`);
  }
  // 倍率区块在额度卡之后、明细表之前
  const quota = html.indexOf('class="quota"');
  const ratios = html.indexOf('id="ratios-card"');
  const logs = html.indexOf("<h2>请求明细</h2>");
  assert.ok(quota >= 0 && ratios > quota && logs > ratios, "倍率区块位置不对");
});

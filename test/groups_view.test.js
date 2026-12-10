// test/groups_view.test.js — 分组切换的前端纯逻辑与页面接线守卫。
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { buildGroupsView, canManageGroups, groupApplyEnabled, groupErrorText } from "../public/groups.js";

const html = readFileSync(new URL("../public/index.html", import.meta.url), "utf8");
const appJs = readFileSync(new URL("../public/app.js", import.meta.url), "utf8");

test("canManageGroups：只有保存了访问令牌的档案才开放切换", () => {
  assert.equal(canManageGroups({ accessToken: "at-123" }), true);
  assert.equal(canManageGroups({ accessToken: "" }), false);
  assert.equal(canManageGroups({}), false);
  assert.equal(canManageGroups(null), false);
});

test("groupApplyEnabled：空选择与当前分组都不发写请求", () => {
  assert.equal(groupApplyEnabled("vip", "default"), true);
  assert.equal(groupApplyEnabled("vip", "vip"), false);
  assert.equal(groupApplyEnabled("", "vip"), false);
  assert.equal(groupApplyEnabled(null, "vip"), false);
});

test("buildGroupsView：标记当前分组并整理字段", () => {
  const view = buildGroupsView({
    ok: true,
    currentGroup: "vip",
    groups: [
      { name: "default", ratio: 1, desc: "默认" },
      { name: "vip", ratio: 0.052, desc: "特惠" },
      { name: "", ratio: 1 },
      null,
    ],
  });
  assert.equal(view.ok, true);
  assert.equal(view.currentGroup, "vip");
  assert.deepEqual(view.groups, [
    { name: "default", ratio: 1, desc: "默认", current: false },
    { name: "vip", ratio: 0.052, desc: "特惠", current: true },
  ]);
});

test("buildGroupsView：ok:false 映射为固定中文文案", () => {
  for (const [reason, re] of [
    ["access_token_mismatch", /另一个账号/],
    ["access_denied", /profile:read[\s\S]*api_key:read/],
    ["token_not_found", /找不到当前这把密钥/],
    ["invalid_group", /分组列表/],
    ["update_failed", /拒绝/],
    ["未知原因", /稍后重试/],
    [undefined, /稍后重试/],
  ]) {
    const view = buildGroupsView({ ok: false, reason });
    assert.equal(view.ok, false);
    assert.match(view.text, re);
  }
});

test("groupErrorText：每个凭据类 reason 都有可读文案", () => {
  assert.match(groupErrorText("missing_credential"), /缺少/);
  assert.match(groupErrorText("access_token_invalid"), /访问令牌/);
  assert.match(groupErrorText("rate_limited"), /限流/);
  assert.match(groupErrorText("timeout"), /超时/);
});

// F4（修复轮 2）：429 的 JSON 体带 retryAfterMs，前端要用它给出具体秒数；
// 单请求预算耗尽（budget_exhausted）也要有自己的文案。
test("groupErrorText/buildGroupsView：429 优先用 retryAfterMs 给出秒数，budget_exhausted 有文案", () => {
  assert.match(groupErrorText("rate_limited", 3000), /3 秒后再试/);
  assert.match(groupErrorText("rate_limited", 60_000), /60 秒后再试/);
  assert.match(groupErrorText("rate_limited", 1500), /2 秒后再试/, "四舍五入到秒");
  assert.match(groupErrorText("rate_limited"), /等一分钟/, "没有 retryAfterMs 时退回固定文案");
  assert.match(groupErrorText("rate_limited", null), /等一分钟/);
  assert.match(groupErrorText("rate_limited", 0), /等一分钟/);
  assert.match(groupErrorText("budget_exhausted"), /预算/);
  const view = buildGroupsView({ ok: false, reason: "rate_limited", retryAfterMs: 5000 });
  assert.equal(view.ok, false);
  assert.match(view.text, /5 秒后再试/);
});

test("app.js：applyGroup 的 429 分支读取响应体 retryAfterMs", () => {
  assert.match(appJs, /groupErrorText\(b && b\.reason, b && b\.retryAfterMs\)/);
});

test("index.html 包含分组弹窗与访问令牌输入所需的元素 id", () => {
  for (const id of [
    "access-input", "p-access", "group-manage", "group-dialog", "group-key",
    "group-status", "group-list", "group-apply", "group-clear-token", "group-close",
  ]) {
    assert.ok(html.includes(`id="${id}"`), `index.html 缺少 #${id}`);
  }
  // 单选组语义：整组是 radiogroup，屏幕阅读器能读出「选择分组」
  assert.match(html, /id="group-list" role="radiogroup"/);
});

test("app.js：切换期间锁住分组控件，成功后作废在途请求并重拉", () => {
  // 写请求期间单选/应用/清除/倍率刷新都要禁用，避免并发写与旧响应回写
  assert.match(appJs, /function setGroupsBusy/);
  assert.match(appJs, /radio\.disabled = state\.groups\.busy/);
  // 成功后作废在途倍率请求，并静默重拉分组（焦点留在当前分组）
  assert.match(appJs, /state\.ratiosRequest\+\+;\s*\n\s*loadGroups\(\{ silent: true, focusCurrent: true \}\)/);
  // 独立入口清除访问令牌
  assert.match(appJs, /clearSavedAccessToken/);
  assert.match(appJs, /clearProfileAccessToken/);
});

// 取 app.js 里一个顶层函数体（到下一个顶层 function 声明为止），用于接线守卫。
function appFnBody(name) {
  const start = appJs.indexOf(`function ${name}`);
  assert.notEqual(start, -1, `app.js 找不到 function ${name}`);
  const rest = appJs.slice(start + 1);
  const next = rest.match(/\n(?:async )?function /);
  return next ? rest.slice(0, next.index) : rest;
}

test("app.js：切换期间禁用分组入口（SWITCHING_CONTROLS 含 group-manage）", () => {
  assert.match(appJs, /const SWITCHING_CONTROLS = \[[^\]]*"group-manage"/);
  // 三个入口（打开弹窗/加载列表/应用分组）都要在切换在途时直接返回
  for (const name of ["openGroupDialog", "loadGroups", "applyGroup"]) {
    const body = appFnBody(name);
    const head = body.slice(0, 400);
    assert.match(head, /if \(state\.switching/, `${name} 缺少 switching 守卫`);
  }
});

test("app.js：分组/倍率请求显式携带档案凭据三元组，await 之后复核档案未换人", () => {
  // 凭据整组来自 profileRequestPlan(p)，api 不再用全局 state.site/state.sk 兜底
  assert.match(appFnBody("loadGroups"), /const plan = profilePlan\(p\);/);
  assert.match(appFnBody("loadGroups"), /api\("\/api\/groups", "GET", plan,/);
  assert.match(appFnBody("loadGroups"), /if \(!profilePlan\(p\)\) return;/);
  assert.match(appFnBody("applyGroup"), /const plan = profilePlan\(p\);/);
  assert.match(appFnBody("applyGroup"), /api\("\/api\/group", "PUT", plan,/);
  assert.match(appFnBody("applyGroup"), /if \(!profilePlan\(p\)\) return;/);
  assert.match(appFnBody("loadRatios"), /const plan = profilePlan\(p\);/);
  assert.match(appFnBody("loadRatios"), /api\("\/api\/ratios", "GET", plan,/);
  assert.match(appFnBody("loadRatios"), /if \(!profilePlan\(p\)\) return;/);
  // api() 的请求头统一由显式凭据构造
  assert.match(appFnBody("api"), /buildApiHeaders\(/);
});

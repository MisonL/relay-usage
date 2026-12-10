// 分组切换的前端纯逻辑（无 DOM，node --test 直接导入）。
// 输入是 GET /api/groups 的响应；错误文案按固定 reason 映射，绝不拼接上游消息。

// 档案里填了访问令牌才开放「切换分组」。
export function canManageGroups(profile) {
  return Boolean(profile && typeof profile.accessToken === "string" && profile.accessToken !== "");
}

// 选中当前分组时按钮保持禁用：没有变化就不发写请求。
export function groupApplyEnabled(selected, current) {
  return typeof selected === "string" && selected !== "" && selected !== current;
}

const GROUP_ERROR_TEXT = {
  missing_credential: "缺少站点、密钥或访问令牌。",
  invalid_site: "站点地址不符合要求。",
  access_token_invalid: "站点访问令牌无效或已失效，请重新填写。",
  access_denied: "站点访问令牌权限不足：需要 profile:read、api_key:read / api_key:write 权限，请在站点重新生成。",
  access_token_mismatch: "该访问令牌属于另一个账号，与当前密钥不匹配。",
  token_not_found: "在账号下找不到当前这把密钥，无法切换分组。",
  invalid_group: "目标分组不在站点提供的分组列表里。",
  invalid_param: "请求参数不合法。",
  update_failed: "站点拒绝了分组更新，请稍后重试。",
  unauthorized: "密钥无效或已失效。",
  no_data_yet: "这把密钥还没有调用记录，无法确认身份。",
  rate_limited: "上游限流，请等一分钟再试。",
  budget_exhausted: "本次请求预算耗尽，请稍后重试。",
  timeout: "上游响应超时，请稍后重试。",
  bad_response: "站点返回了无法识别的内容，请稍后重试。",
  method_not_allowed: "页面内部错误：请求方法不被接受。",
  impl_error: "页面内部错误，请稍后重试。",
};

// 服务端在 429 的 JSON 体里带 retryAfterMs（与 Retry-After 头同口径，封顶 60 秒）：
// 页面优先用它给出具体秒数，拿不到再退回固定文案。
export function groupErrorText(reason, retryAfterMs = null) {
  if (reason === "rate_limited") {
    const ms = Number(retryAfterMs);
    if (Number.isFinite(ms) && ms > 0) return `上游限流，请 ${Math.max(1, Math.round(ms / 1000))} 秒后再试。`;
  }
  return (typeof reason === "string" && GROUP_ERROR_TEXT[reason]) || "分组操作失败，请稍后重试。";
}

// 响应 → 视图；当前分组标 current，便于列表里高亮。
export function buildGroupsView(payload) {
  if (!payload || payload.ok !== true) {
    return { ok: false, text: groupErrorText(payload && payload.reason, payload && payload.retryAfterMs) };
  }
  const current = typeof payload.currentGroup === "string" && payload.currentGroup !== "" ? payload.currentGroup : null;
  const groups = (Array.isArray(payload.groups) ? payload.groups : [])
    .filter((g) => g && typeof g.name === "string" && g.name !== "")
    .map((g) => ({
      name: g.name,
      ratio: typeof g.ratio === "number" && Number.isFinite(g.ratio) ? g.ratio : null,
      desc: typeof g.desc === "string" ? g.desc : "",
      current: g.name === current,
    }));
  return { ok: true, currentGroup: current, groups };
}

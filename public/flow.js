// 导出收尾决策与页内异步响应有效性判定：纯函数，无 DOM，node --test 直接导入。

// 重连保护：只有「曾经成功写入过 localStorage、且最新存储列表里已不存在」的档案，
// 才视为被其他标签页删除；仅存在于内存、从未写成功的档案允许 addProfile 并再次尝试持久化。
// latestIds 为 null 表示读不到存储，此时不拦。
export function shouldBlockReconnect({ latestIds, profileId, persistedIds } = {}) {
  if (!Array.isArray(latestIds)) return false;
  if (typeof profileId !== "string" || !profileId) return false;
  const persisted = persistedIds instanceof Set ? persistedIds : new Set(persistedIds || []);
  if (!persisted.has(profileId)) return false;
  return !latestIds.includes(profileId);
}


// 读存储得到的列表是基线；本次页面里从未成功持久化（id 不在 persistedIds）且存储中没有
// 相同 site+key 的档案补回列表尾部。这样连接/删除/恢复以存储为准时，不会把因写入失败
// 而只存在于内存的档案悄悄抹掉；已被其他标签页删除的已持久化档案也不会因此复活。
// profiles-clear 的语义是清空全部，不使用本函数。
export function mergeUnsavedProfiles({ stored, memory, persistedIds } = {}) {
  const base = Array.isArray(stored) ? stored : [];
  const mem = Array.isArray(memory) ? memory : [];
  const persisted = persistedIds instanceof Set ? persistedIds : new Set(persistedIds || []);
  const out = base.slice();
  const seen = new Set();
  for (const p of base) {
    if (p && typeof p.site === "string" && typeof p.key === "string") seen.add(`${p.site}\n${p.key}`);
  }
  for (const p of mem) {
    if (!p || typeof p.site !== "string" || typeof p.key !== "string") continue;
    const id = typeof p.id === "string" ? p.id : "";
    if (id && persisted.has(id)) continue; // 曾持久化、现已从存储消失 = 其他标签页删除，不复活
    const siteKey = `${p.site}\n${p.key}`;
    if (seen.has(siteKey)) continue;
    seen.add(siteKey);
    out.push(p);
  }
  return out;
}

// 本页会话是否还能继续：只有已连接、且会话档案仍在最终列表里才保留；
// 会话档案被其他标签页删除或写失败恢复后丢失时必须断开，不能继续展示无档案的会话。
export function shouldKeepSession({ profiles, sessionProfileId, connected } = {}) {
  if (connected !== true) return true;
  if (typeof sessionProfileId !== "string" || sessionProfileId === "") return true;
  return (Array.isArray(profiles) ? profiles : []).some((p) => p && p.id === sessionProfileId);
}

// 删除/清空档案写失败后的恢复决策：存储可读时以存储为基线、补回仅内存档案（mergeUnsavedProfiles）；
// 存储读不到时保留操作前的内存快照（此时不能假设任何档案已被删除）。
// keepSession=false 表示恢复后的列表已不含本页会话档案，调用方必须断开。
export function deleteFailureRecovery({ stored, memory, persistedIds, sessionProfileId, connected } = {}) {
  const profiles = stored === null || stored === undefined
    ? (Array.isArray(memory) ? memory.slice() : [])
    : mergeUnsavedProfiles({ stored, memory, persistedIds });
  return { profiles, keepSession: shouldKeepSession({ profiles, sessionProfileId, connected }) };
}

// 页内请求（如明细）是否仍然有效：自增序号被更新的请求取代，或档案切换让 dataToken 变化后即失效。
export function isCurrentRequest(seq, currentSeq, token, dataToken) {
  return seq === currentSeq && token === dataToken;
}

// 把一次数据响应里的 mode/limitedReason 合并进会话状态（无 DOM，便于单测）：
// - mode 缺失/空串表示该响应没有模式信息，原样保留；
// - limitedReason 为 undefined 表示响应没带这个字段（旧接口/导出），保留现有原因；
// - mode=full 时原因一律清空；mode=limited 且明确给出空值时才清空。
// 会话中途从 full 降级为 limited(token_unavailable) 时，页面靠这次合并显示横幅、
// 纠正 caps 文案；只在连接成功时记原因是不够的。
export function mergeSessionMode(current, incoming = {}) {
  const prev = current && typeof current === "object" ? current : {};
  const prevMode = typeof prev.mode === "string" && prev.mode !== "" ? prev.mode : null;
  const prevReason = typeof prev.limitedReason === "string" && prev.limitedReason !== "" ? prev.limitedReason : null;
  const mode = typeof incoming.mode === "string" && incoming.mode !== "" ? incoming.mode : null;
  if (mode === null) return { mode: prevMode, limitedReason: prevReason };
  let reason = incoming.limitedReason === undefined
    ? prevReason
    : (typeof incoming.limitedReason === "string" && incoming.limitedReason !== "" ? incoming.limitedReason : null);
  if (mode !== "limited") reason = null;
  return { mode, limitedReason: reason };
}

// 数据响应 → 会话模式更新：只有明确 modeVerified:true 的响应才允许改 mode/limitedReason。
// 未验证的响应（summary cache/stale、/api/logs?day= 纯缓存回读、旧格式）不能把已知的
// token_unavailable 冲掉；连接时 session 已经设置初始值，不受这里影响。
export function applyModeResponse(current, incoming = {}) {
  const prev = current && typeof current === "object" ? current : {};
  const mode = typeof prev.mode === "string" && prev.mode !== "" ? prev.mode : null;
  const limitedReason = typeof prev.limitedReason === "string" && prev.limitedReason !== "" ? prev.limitedReason : null;
  if (!incoming || incoming.modeVerified !== true) return { mode, limitedReason };
  return mergeSessionMode({ mode, limitedReason }, incoming);
}

// 导出循环结束后的收尾决策：只有全部页成功且有数据才生成文件。
// tokenChanged 来自断开/切换造成的 dataToken 变化，优先于取消与失败。
export function exportDecision({ rowCount, failureText, cancelled, tokenChanged, connected, sameProfile, truncated, limited }) {
  if (tokenChanged) {
    if (!connected) return { download: false, text: "连接已断开，导出已取消。" };
    if (sameProfile) return { download: false, text: "连接尝试已取消导出。" };
    return { download: false, text: "档案已切换，已取消导出。" };
  }
  if (cancelled) return { download: false, text: "已取消，未生成本次文件。" };
  if (failureText) {
    // failText 的句子自带句号；拼进「导出中断：…，未生成文件。」前去掉尾部标点
    const reason = String(failureText).replace(/[。，、；：\s]+$/u, "");
    return { download: false, text: `导出中断：${reason}，未生成文件。` };
  }
  if (!rowCount) return { download: false, text: "没有可导出的记录。" };
  let text = `完成：${rowCount} 行已下载。`;
  if (truncated) text += " 达到 20000 行上限已截断，更多历史建议走站点控制台导出。";
  if (limited) text += " limited 模式最多覆盖最近 1000 条。";
  return { download: true, text };
}

// ---- 档案级请求（分组、倍率）的凭据绑定 ----
// 凭据三元组（site / sk / accessToken）必须整组取自同一个档案对象，绝不回退全局
// state.site/state.sk：切换在途时 connectProfile 已把全局值换成新档案，而
// sessionProfile() 仍是旧档案，混发等于把 A 的账号级访问令牌发到 B 站点。
// 返回 null 表示本次请求不得发出；await 之后再用同一函数复核，返回 null 即丢弃响应
// （档案已换人 / 全局凭据已被切换改走 / 又进入切换）。
export function profileRequestPlan({ switching, profile, sessionProfileId, site, sk } = {}) {
  if (switching === true) return null;
  if (!profile || typeof profile !== "object") return null;
  if (typeof profile.id !== "string" || profile.id === "" || profile.id !== sessionProfileId) return null;
  if (typeof profile.site !== "string" || profile.site === "") return null;
  if (typeof profile.key !== "string" || profile.key === "") return null;
  if (site !== profile.site || sk !== profile.key) return null;
  return {
    site: profile.site,
    sk: profile.key,
    accessToken: typeof profile.accessToken === "string" ? profile.accessToken : "",
  };
}

// 请求头一律由显式凭据生成。非档案级端点由调用方传全局值（api() 里显式拼），
// 档案级端点只传 profileRequestPlan 的返回值，避免站点与访问令牌来自不同档案。
// 访问令牌为空时不发该头（不发空值头）。
export function buildApiHeaders(creds, accessToken) {
  const site = creds && typeof creds.site === "string" ? creds.site : "";
  const sk = creds && typeof creds.sk === "string" ? creds.sk : "";
  const headers = { "X-Strait-Site": site, "X-Strait-Key": sk };
  if (typeof accessToken === "string" && accessToken !== "") headers["X-Strait-Access-Token"] = accessToken;
  return headers;
}

// HTTP 错误 → 前端错误对象（api() 的唯一出口，429 归类只维护一处）。
// 非 JSON 的 429（WAF/网关拦截，没有 {error} 体）同样归类为 rate_limited，让趋势的
// 暂停/重试生效；退避时长优先读响应体里的 retryAfterMs（groups/ratios 的 200+ok:false
// 也用它），其次读 Retry-After 头（只接受正秒数，HTTP-date 经 Number() 得 NaN 按无头处理）。
export function apiErrorOf({ status, body, retryAfterSec } = {}) {
  const code = body && typeof body === "object" && typeof body.error === "string" && body.error !== ""
    ? body.error
    : (status === 429 ? "rate_limited" : undefined);
  const err = { status };
  if (code !== undefined) err.code = code;
  const bodyMs = Number(body && typeof body === "object" ? body.retryAfterMs : NaN);
  const sec = Number(retryAfterSec);
  err.retryAfterMs = Number.isFinite(bodyMs) && bodyMs > 0
    ? bodyMs
    : (Number.isFinite(sec) && sec > 0 ? sec * 1000 : null);
  return err;
}

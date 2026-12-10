// 倍率区块的前端纯逻辑（无 DOM，node --test 直接导入）。
// 输入是 GET /api/ratios 的响应；输出是卡片要渲染的文案与可见性。

// 倍率最多 4 位小数（服务端已四舍五入），显示时去掉多余的 0；坏值显示 -。
export function formatRatio(v) {
  if (typeof v !== "number" || !Number.isFinite(v)) return "-";
  return String(Number(v.toFixed(4)));
}

// 大小写不敏感的子串过滤；空查询原样返回（模型多时才显示搜索框）。
export function filterRatioModels(models, query) {
  const list = Array.isArray(models) ? models : [];
  const q = String(query || "").trim().toLowerCase();
  if (q === "") return list;
  return list.filter((m) => m && typeof m.name === "string" && m.name.toLowerCase().includes(q));
}

// 管理令牌失效（full 降级 limited）的横幅判据：只认这一个原因。
export function isTokenUnavailable(mode, limitedReason) {
  return mode === "limited" && limitedReason === "token_unavailable";
}

// /api/ratios 只在 limited 模式下才需要访问令牌：full 模式服务端用配置的管理令牌取数，
// 不该把账号级凭据多发一份；未连接/其他模式一律不带。
export function ratiosAccessToken(mode, token) {
  if (mode !== "limited") return "";
  return typeof token === "string" ? token : "";
}

const PRICING_SOURCE = "当前定价（非按天），来源：站点 /api/pricing";

// 响应 → 视图：
// - { head, note, showTable, searchable, models }
// - limited 且拿不到 pricing：显示最近日志分组 + 「需登录」说明；
// - full，或 limited + 访问令牌拿到 pricing：显示分组行与模型表。
export function buildRatiosView(payload) {
  if (!payload || payload.ok !== true) return null;
  const notes = Array.isArray(payload.notes) ? payload.notes : [];
  const models = Array.isArray(payload.models) ? payload.models : [];
  const hasModels = models.length > 0;
  const group = payload.group && typeof payload.group.name === "string" && payload.group.name !== "" ? payload.group : null;
  const ratioKnown = Boolean(group) && typeof group.ratio === "number" && Number.isFinite(group.ratio);
  const head = group
    ? (ratioKnown ? `分组：${group.name} · 倍率 ×${formatRatio(group.ratio)}` : `分组：${group.name}`)
    : "";

  if (notes.includes("pricing_requires_auth")) {
    let note;
    if (notes.includes("group_unknown")) {
      // 访问令牌有效，但站点没给出当前令牌的分组：pricing 不是被登录拦住的。
      note = "未能确定当前密钥所属分组，无法计算倍率。";
    } else {
      note = "该站点定价需登录，无法获取倍率。";
      if (notes.includes("access_token_invalid") || notes.includes("access_token_mismatch")) {
        note += "所填访问令牌无效，请重新填写。";
      }
    }
    return {
      head: group ? `最近使用分组：${group.name}（来自日志）` : "",
      note,
      showTable: false,
      searchable: false,
      models: [],
    };
  }

  let note = "";
  if (notes.includes("pricing_unavailable")) note = "站点定价接口暂时不可用，无法获取倍率。";
  else if (hasModels) note = PRICING_SOURCE;
  else if (notes.includes("group_unknown")) note = "未能确定当前密钥所属分组，无法计算倍率。";
  else if (group && !ratioKnown && group.auto === true) note = "auto 为动态分组，倍率不可预览。";
  else if (group && !ratioKnown) note = "站点未提供该分组的倍率，无法计算。";
  else if (group) note = "该分组下没有可展示的模型。";

  return {
    head: head || "未能确定当前密钥所属分组，无法计算倍率。",
    note,
    showTable: hasModels,
    searchable: models.length > 20,
    models,
  };
}

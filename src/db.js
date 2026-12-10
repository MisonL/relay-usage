// D1 访问层。纪律：
// - dbEnabled(env) === false 时全部返回 null/0，绝不抛错（不配 D1 的部署退化为无缓存）；
// - 真实 D1 错误向上抛，由路由层 safeCache 包成 console.warn，绝不改变主结果或状态码；
// - 只读写用量元数据；凭据（sk / 访问令牌）永不进 SQL 参数、日志或错误消息。
// - 所有读写都带 uid（上游 user_id）：同站点不同账号的 token_id 各自独立编号，只按
//   site+token_id 会让两个账号的同号令牌互相命中对方的数据。uid 必须为正整数才读写；
//   旧数据（迁移前的行）统一为 uid=0，不会被任何真实用户命中。
import { rowRecord, rowKeyOf } from "./lib/dbcache.js";

// 行键与入库共用同一函数（request_id > 上游 id > 关键字段组合）：路由层去重要用它算首行键。
export { rowKeyOf };

const WRITE_BATCH = 50; // D1 batch 每批语句数上限内的稳妥值

export function dbEnabled(env) {
  return Boolean(env && env.DB && typeof env.DB.prepare === "function");
}

const validUid = (uid) => Number.isInteger(uid) && uid > 0;
const enabledFor = (env, uid, tokenId) => dbEnabled(env) && validUid(uid) && Number.isInteger(tokenId);
const changesOf = (res) => Number(res?.meta?.changes) || 0;
const num = (v) => (Number.isFinite(Number(v)) ? Number(v) : 0);

export async function readDaily(env, { site, uid, tokenId, offsetMin, day }) {
  if (!enabledFor(env, uid, tokenId)) return null;
  const row = await env.DB.prepare(
    `SELECT quota, rows, prompt_tokens, completion_tokens, cache_tokens, complete, synced_at
     FROM daily WHERE site = ?1 AND uid = ?2 AND token_id = ?3 AND tz_offset = ?4 AND day = ?5`,
  )
    .bind(site, uid, tokenId, offsetMin, day)
    .first();
  if (!row) return null;
  return {
    quota: num(row.quota),
    rows: num(row.rows),
    prompt_tokens: num(row.prompt_tokens),
    completion_tokens: num(row.completion_tokens),
    cache_tokens: num(row.cache_tokens),
    complete: num(row.complete) === 1 ? 1 : 0,
    synced_at: num(row.synced_at),
  };
}

// upsert：complete 只增不减；旧行 complete=1 时聚合一律保留（历史不可被后续不完整结果
// 覆盖）；旧行 complete=0 时聚合取 MAX(daily, excluded)，更窄/更晚的窗口数出 0 也不能
// 把已有的部分总量冲掉。synced_at 始终取本次同步时间，用于刷新不完整日的 TTL 水位。
export async function writeDaily(env, { site, uid, tokenId, offsetMin, day }, agg, syncedAt) {
  if (!enabledFor(env, uid, tokenId)) return;
  await env.DB.prepare(
    `INSERT INTO daily (site, uid, token_id, tz_offset, day, quota, rows, prompt_tokens, completion_tokens, cache_tokens, complete, synced_at)
     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12)
     ON CONFLICT(site, uid, token_id, tz_offset, day) DO UPDATE SET
       quota = CASE WHEN daily.complete = 1 THEN daily.quota ELSE MAX(daily.quota, excluded.quota) END,
       rows = CASE WHEN daily.complete = 1 THEN daily.rows ELSE MAX(daily.rows, excluded.rows) END,
       prompt_tokens = CASE WHEN daily.complete = 1 THEN daily.prompt_tokens ELSE MAX(daily.prompt_tokens, excluded.prompt_tokens) END,
       completion_tokens = CASE WHEN daily.complete = 1 THEN daily.completion_tokens ELSE MAX(daily.completion_tokens, excluded.completion_tokens) END,
       cache_tokens = CASE WHEN daily.complete = 1 THEN daily.cache_tokens ELSE MAX(daily.cache_tokens, excluded.cache_tokens) END,
       synced_at = excluded.synced_at,
       complete = MAX(daily.complete, excluded.complete)`,
  )
    .bind(
      site,
      uid,
      tokenId,
      offsetMin,
      day,
      num(agg.quota),
      num(agg.rows),
      num(agg.prompt_tokens),
      num(agg.completion_tokens),
      num(agg.cache_tokens),
      agg.complete === 1 ? 1 : 0,
      syncedAt,
    )
    .run();
}

// D1 行 → 与 live 明细一致的形状（grp→group、path→request_path、is_stream 1/0→布尔）。
function shapeRow(r) {
  return {
    created_at: r.created_at,
    type: r.type,
    model_name: r.model_name,
    group: r.grp,
    quota: r.quota,
    prompt_tokens: r.prompt_tokens,
    completion_tokens: r.completion_tokens,
    cache_tokens: r.cache_tokens,
    use_time: r.use_time,
    is_stream: r.is_stream === null || r.is_stream === undefined ? null : r.is_stream === 1,
    request_path: r.path,
    status_code: r.status_code,
  };
}

export async function readLogRowsByDay(env, { site, uid, tokenId, startSec, endSec, modelName, page, pageSize }) {
  if (!enabledFor(env, uid, tokenId)) return { rows: [], total: 0 };
  const where = ["site = ?1", "uid = ?2", "token_id = ?3", "created_at >= ?4", "created_at <= ?5"];
  const args = [site, uid, tokenId, startSec, endSec];
  if (modelName) {
    where.push(`model_name = ?${args.length + 1}`);
    args.push(modelName);
  }
  const cond = where.join(" AND ");
  // 带模型过滤时钉住 model_page 索引：无统计信息时 SQLite 可能改选 idx_log_rows_page
  // （扫整个时间窗再过滤模型），模型筛选的收益就没了。INDEXED BY 让计划确定。
  const source = modelName ? "log_rows INDEXED BY idx_log_rows_model_page" : "log_rows";
  const countRow = await env.DB.prepare(`SELECT COUNT(*) AS n FROM ${source} WHERE ${cond}`)
    .bind(...args)
    .first();
  const total = num(countRow?.n);
  const res = await env.DB.prepare(
    `SELECT created_at, type, model_name, grp, quota, prompt_tokens, completion_tokens, cache_tokens, use_time, is_stream, path, status_code
     FROM ${source} WHERE ${cond} ORDER BY created_at DESC, row_key DESC LIMIT ?${args.length + 1} OFFSET ?${args.length + 2}`,
  )
    .bind(...args, pageSize, (page - 1) * pageSize)
    .all();
  return { rows: (res?.results || []).map(shapeRow), total };
}

// 该密钥已入库的最新 created_at（水位）；没有行或未启用返回 0。
export async function latestRowTs(env, { site, uid, tokenId }) {
  if (!enabledFor(env, uid, tokenId)) return 0;
  const row = await env.DB.prepare(`SELECT MAX(created_at) AS ts FROM log_rows WHERE site = ?1 AND uid = ?2 AND token_id = ?3`)
    .bind(site, uid, tokenId)
    .first();
  return num(row?.ts);
}

// 该密钥已入库的最新一行 {ts, rowKey}：与明细分页同序（created_at DESC, row_key DESC），
// 没有行或未启用返回 null。full 明细首页据此判断「这一页有没有新行」、跳过重复写库。
export async function readLatestRow(env, { site, uid, tokenId }) {
  if (!enabledFor(env, uid, tokenId)) return null;
  const row = await env.DB.prepare(
    `SELECT created_at AS ts, row_key FROM log_rows WHERE site = ?1 AND uid = ?2 AND token_id = ?3 ORDER BY created_at DESC, row_key DESC LIMIT 1`,
  )
    .bind(site, uid, tokenId)
    .first();
  if (!row || row.row_key === null || row.row_key === undefined) return null;
  return { ts: num(row.ts), rowKey: String(row.row_key) };
}

// 指定 rowKey 是否已入库（主键点查）。full 首页去重要用它确认「整页最后一行」已在 D1：
// 首行匹配最新行只能说明页首写过，上次批写若在后续批次失败，尾部行仍缺失。
export async function rowExists(env, { site, uid, tokenId, rowKey }) {
  if (!enabledFor(env, uid, tokenId)) return false;
  if (typeof rowKey !== "string" || rowKey === "") return false;
  const row = await env.DB.prepare(
    `SELECT 1 AS hit FROM log_rows WHERE site = ?1 AND uid = ?2 AND token_id = ?3 AND row_key = ?4 LIMIT 1`,
  )
    .bind(site, uid, tokenId, rowKey)
    .first();
  return row !== null && row !== undefined;
}

// 上游原始行（含 id/request_id）入库；按 row_key 去重，batch 每 50 条。返回通过水位筛选的条数。
// sinceTs > 0 时只写 created_at >= sinceTs 的行：调用方以「水位 - 300 秒重叠」传入，
// 已有行不再重复进 batch，只留一个窗口兜住迟到日志。
export async function writeLogRows(env, { site, uid, tokenId }, rows, { sinceTs = 0 } = {}) {
  if (!enabledFor(env, uid, tokenId)) return 0;
  const records = [];
  const floor = Number.isFinite(Number(sinceTs)) ? Number(sinceTs) : 0;
  for (const row of Array.isArray(rows) ? rows : []) {
    const rec = rowRecord(site, tokenId, row);
    if (!rec) continue;
    if (floor > 0 && rec.created_at < floor) continue;
    records.push(rec);
  }
  for (let i = 0; i < records.length; i += WRITE_BATCH) {
    const stmts = records.slice(i, i + WRITE_BATCH).map((rec) =>
      env.DB.prepare(
        `INSERT INTO log_rows (site, uid, token_id, row_key, created_at, model_name, grp, quota, prompt_tokens, completion_tokens, cache_tokens, use_time, is_stream, type, path, status_code)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16)
         ON CONFLICT(site, uid, token_id, row_key) DO NOTHING`,
      ).bind(rec.site, uid, rec.token_id, rec.row_key, rec.created_at, rec.model_name, rec.grp, rec.quota, rec.prompt_tokens, rec.completion_tokens, rec.cache_tokens, rec.use_time, rec.is_stream, rec.type, rec.path, rec.status_code),
    );
    await env.DB.batch(stmts);
  }
  return records.length;
}

// 某日窗口内已入库明细的行数与 quota 之和：stat=0 时用它做二次核对，
// 防止改名后的「幻觉 0」把真实消耗掩盖掉。
export async function dayRowSummary(env, { site, uid, tokenId, startSec, endSec }) {
  if (!enabledFor(env, uid, tokenId)) return { n: 0, q: 0 };
  const row = await env.DB.prepare(
    `SELECT COUNT(*) AS n, COALESCE(SUM(quota), 0) AS q FROM log_rows WHERE site = ?1 AND uid = ?2 AND token_id = ?3 AND created_at >= ?4 AND created_at <= ?5`,
  )
    .bind(site, uid, tokenId, startSec, endSec)
    .first();
  return { n: num(row?.n), q: num(row?.q) };
}

// 每轮最多删 limit 行，避免长事务；返回本轮实际删除数。清理按时间/日期面向所有 uid。
export async function purgeOld(env, { dayCutoff, tsCutoff, limit }) {
  if (!dbEnabled(env)) return { logRows: 0, daily: 0 };
  const logRes = await env.DB.prepare(
    `DELETE FROM log_rows WHERE rowid IN (SELECT rowid FROM log_rows WHERE created_at < ?1 LIMIT ?2)`,
  )
    .bind(tsCutoff, limit)
    .run();
  const dailyRes = await env.DB.prepare(
    `DELETE FROM daily WHERE rowid IN (SELECT rowid FROM daily WHERE day < ?1 LIMIT ?2)`,
  )
    .bind(dayCutoff, limit)
    .run();
  return { logRows: changesOf(logRes), daily: changesOf(dailyRes) };
}

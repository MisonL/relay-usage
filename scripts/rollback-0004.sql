-- rollback-0004.sql — 手动回滚 0004（账号维度数据缓存），把 daily / log_rows 恢复成
-- 0001–0003 的旧 schema（无 uid 列、旧主键与索引），让 0004 之前版本的 Worker 可以继续读写。
--
-- 注意：本脚本只恢复 schema，不保留 daily / log_rows 的缓存数据（两张表重建为空表）。
-- 执行前必须先备份（见下方用法），需要旧数据时从备份恢复，不能指望脚本保留。
--
-- 为什么放在 scripts/ 而不是 migrations/：wrangler 只按顺序执行 migrations/ 里的迁移，
-- 把 down 脚本放进去会在下次 `wrangler d1 migrations apply` 时被自动执行，把新表清空。
-- 本脚本只能由人手动执行。
--
-- 用法（执行前先读完「影响」并做好备份）：
--   wrangler d1 export <DB> --remote --output backup-before-rollback.sql
--   wrangler d1 execute <DB> --remote --file scripts/rollback-0004.sql
--
-- 影响：
-- - daily 与 log_rows 整表 DROP 后重建为空表：所有按日聚合与明细缓存数据丢弃，
--   旧 Worker 上线后随访问重新累积（不是账务数据；上游仍持有权威数据）。
-- - 0004 之前写入的真实数据（uid>0）与更早的旧数据（uid=0）一并丢弃，不做保留——
--   旧 schema 无法区分账号，复制回去只会重新串账号。
-- - 0003 的分页索引与 0002 的清理索引按旧定义重建，旧 Worker 的查询计划不受影响。
-- - 回滚后旧 Worker 可以运行，但「同站点不同账号同号 tokenId 互相命中缓存」的问题会回来；
--   确认根因已排除后再考虑重新升级（重新执行 0004 会再次按 uid 重建空表）。
-- - 执行窗口：先停流量/停止写入（或确认可接受丢缓存），执行本脚本，再部署旧 Worker。

DROP TABLE IF EXISTS daily;
CREATE TABLE daily (
  site TEXT NOT NULL,
  token_id INTEGER NOT NULL,
  tz_offset INTEGER NOT NULL DEFAULT 0,
  day TEXT NOT NULL,
  quota INTEGER NOT NULL DEFAULT 0,
  rows INTEGER NOT NULL DEFAULT 0,
  prompt_tokens INTEGER NOT NULL DEFAULT 0,
  completion_tokens INTEGER NOT NULL DEFAULT 0,
  cache_tokens INTEGER NOT NULL DEFAULT 0,
  complete INTEGER NOT NULL DEFAULT 0,
  synced_at INTEGER NOT NULL,
  PRIMARY KEY (site, token_id, tz_offset, day)
);
CREATE INDEX IF NOT EXISTS idx_daily_day ON daily(day);

DROP TABLE IF EXISTS log_rows;
CREATE TABLE log_rows (
  site TEXT NOT NULL,
  token_id INTEGER NOT NULL,
  row_key TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  model_name TEXT,
  grp TEXT,
  quota INTEGER,
  prompt_tokens INTEGER,
  completion_tokens INTEGER,
  cache_tokens INTEGER,
  use_time INTEGER,
  is_stream INTEGER,
  type INTEGER,
  path TEXT,
  status_code INTEGER,
  PRIMARY KEY (site, token_id, row_key)
);
CREATE INDEX IF NOT EXISTS idx_log_rows_created ON log_rows(created_at);
CREATE INDEX IF NOT EXISTS idx_log_rows_page ON log_rows(site, token_id, created_at DESC, row_key DESC);
CREATE INDEX IF NOT EXISTS idx_log_rows_model_page ON log_rows(site, token_id, model_name, created_at DESC, row_key DESC);

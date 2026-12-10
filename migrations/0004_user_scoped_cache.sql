-- 0004_user_scoped_cache.sql — 数据缓存按账号（uid）隔离。
-- 同站点不同账号的 token_id 各自独立编号：旧主键 (site, token_id, ...) 会让两个账号的
-- 同号令牌互相命中对方的数据（额度/摘要/明细都受影响）。重建两张表，主键加 uid；
-- 旧数据无法反推账号，统一复制为 uid=0：真实用户（uid>0）不再命中它们，行本身保留到
-- 180 天清理自然过期。uid 只存上游返回的 user_id（数字），不是任何凭据。
-- 索引同步重建（ALTER TABLE RENAME 会把旧索引带到旧表上，随 DROP TABLE 一起消失）。

ALTER TABLE daily RENAME TO daily_old;
CREATE TABLE daily (
  site TEXT NOT NULL,
  uid INTEGER NOT NULL,               -- 上游 user_id；旧数据为 0（不再被真实用户命中）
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
  PRIMARY KEY (site, uid, token_id, tz_offset, day)
);
INSERT INTO daily (site, uid, token_id, tz_offset, day, quota, rows, prompt_tokens, completion_tokens, cache_tokens, complete, synced_at)
  SELECT site, 0, token_id, tz_offset, day, quota, rows, prompt_tokens, completion_tokens, cache_tokens, complete, synced_at
  FROM daily_old;
DROP TABLE daily_old;
CREATE INDEX idx_daily_day ON daily(day, uid);

ALTER TABLE log_rows RENAME TO log_rows_old;
CREATE TABLE log_rows (
  site TEXT NOT NULL,
  uid INTEGER NOT NULL,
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
  PRIMARY KEY (site, uid, token_id, row_key)
);
INSERT INTO log_rows (site, uid, token_id, row_key, created_at, model_name, grp, quota, prompt_tokens, completion_tokens, cache_tokens, use_time, is_stream, type, path, status_code)
  SELECT site, 0, token_id, row_key, created_at, model_name, grp, quota, prompt_tokens, completion_tokens, cache_tokens, use_time, is_stream, type, path, status_code
  FROM log_rows_old;
DROP TABLE log_rows_old;
CREATE INDEX idx_log_rows_created ON log_rows(created_at, uid);
CREATE INDEX idx_log_rows_page ON log_rows(site, uid, token_id, created_at DESC, row_key DESC);
CREATE INDEX idx_log_rows_model_page ON log_rows(site, uid, token_id, model_name, created_at DESC, row_key DESC);

-- 0002_retention_indexes.sql — 清理与模型过滤的索引（设计稿「保留与清理」）。
-- 清理按 created_at/day 删除时不再全表扫描；按模型筛选走覆盖索引。

CREATE INDEX IF NOT EXISTS idx_log_rows_created ON log_rows(created_at);
CREATE INDEX IF NOT EXISTS idx_daily_day ON daily(day);
CREATE INDEX IF NOT EXISTS idx_log_rows_model ON log_rows(site, token_id, model_name, created_at DESC);

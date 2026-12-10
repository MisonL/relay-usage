-- 0003_log_rows_page_indexes.sql — 明细分页排序索引（EXPLAIN QUERY PLAN 实测依据）。
-- 原 idx_log_rows_scan / idx_log_rows_model 是这里两个新索引的严格前缀：
-- 旧查询在 ORDER BY created_at DESC, row_key DESC 上需要临时 B-Tree 排序（LIMIT/OFFSET
-- 之前要把当日窗口全部排完）；补上 row_key 后排序完全由索引满足，翻页只需扫
-- offset + limit 条索引项。
-- 用「删旧建新」而不是再加两个索引：索引数量保持 2 个，旧索引被新索引前缀覆盖，
-- 没有查询会失去索引；每条索引项多了 row_key，写入放大略增，换来翻页不再临时排序。
-- 只改索引结构，不动任何历史数据。

DROP INDEX IF EXISTS idx_log_rows_scan;
DROP INDEX IF EXISTS idx_log_rows_model;

CREATE INDEX IF NOT EXISTS idx_log_rows_page ON log_rows(site, token_id, created_at DESC, row_key DESC);
CREATE INDEX IF NOT EXISTS idx_log_rows_model_page ON log_rows(site, token_id, model_name, created_at DESC, row_key DESC);

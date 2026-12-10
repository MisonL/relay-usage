-- 0001_init.sql — 服务端 D1 入库（180 天保留）。
-- 只存用量元数据：不含 prompt/completion 正文，不含任何凭据。

-- 每日聚合：趋势与合计直接读这里。
-- 「天」按查看者时区切分（tz_offset 为分钟，东为正），同一账号被不同时区的人查互不污染。
CREATE TABLE IF NOT EXISTS daily (
  site TEXT NOT NULL,
  token_id INTEGER NOT NULL,
  tz_offset INTEGER NOT NULL DEFAULT 0,
  day TEXT NOT NULL,                   -- YYYY-MM-DD（该时区的本地日）
  quota INTEGER NOT NULL DEFAULT 0,
  rows INTEGER NOT NULL DEFAULT 0,
  prompt_tokens INTEGER NOT NULL DEFAULT 0,
  completion_tokens INTEGER NOT NULL DEFAULT 0,
  cache_tokens INTEGER NOT NULL DEFAULT 0,
  complete INTEGER NOT NULL DEFAULT 0, -- 1 = 整日总量已知（口径见设计稿）
  synced_at INTEGER NOT NULL,
  PRIMARY KEY (site, token_id, tz_offset, day)
);

-- 逐条明细：只存白名单字段。row_key 取上游 request_id / 行 id（不对外暴露），不是敏感信息。
CREATE TABLE IF NOT EXISTS log_rows (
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

CREATE INDEX IF NOT EXISTS idx_log_rows_scan ON log_rows(site, token_id, created_at DESC);

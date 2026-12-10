// test/sqlite_migrations.test.js — 迁移文件的真实 SQLite 验收：索引存在，且清理/明细/模型过滤
// 查询的 EXPLAIN QUERY PLAN 走 SEARCH（索引）而不是 SCAN（全表），分页排序不再建临时 B-Tree。
// 0004 起 daily / log_rows 的主键与查询都带 uid（账号隔离），索引列同样包含 uid。
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { migrate, migrationFiles, openMigratedDb } from "./helpers/sqlite-d1.js";

// 0004 的 down 脚本（手动执行，不在 migrations/ 里，wrangler 不会自动跑）。
const ROLLBACK_SQL = readFileSync(new URL("../scripts/rollback-0004.sql", import.meta.url), "utf8");

const planOf = (db, sql, ...args) =>
  db
    .prepare(`EXPLAIN QUERY PLAN ${sql}`)
    .all(...args)
    .map((r) => r.detail)
    .join(" | ");

const PAGE_SQL = `SELECT created_at, type, model_name, grp, quota, prompt_tokens, completion_tokens, cache_tokens, use_time, is_stream, path, status_code
     FROM log_rows WHERE site = ?1 AND uid = ?2 AND token_id = ?3 AND created_at >= ?4 AND created_at <= ?5 ORDER BY created_at DESC, row_key DESC LIMIT ?6 OFFSET ?7`;
// 与 src/db.js 的模型过滤查询一致：INDEXED BY 钉住 model_page 索引（无统计信息时
// SQLite 可能改选 idx_log_rows_page）。
const MODEL_PAGE_SQL = `SELECT created_at, type, model_name, grp, quota, prompt_tokens, completion_tokens, cache_tokens, use_time, is_stream, path, status_code
     FROM log_rows INDEXED BY idx_log_rows_model_page WHERE site = ?1 AND uid = ?2 AND token_id = ?3 AND created_at >= ?4 AND created_at <= ?5 AND model_name = ?6 ORDER BY created_at DESC, row_key DESC LIMIT ?7 OFFSET ?8`;

test("0002/0003/0004 索引齐全，分页用索引取代旧扫描索引，索引列包含 uid", () => {
  const db = openMigratedDb();
  const indexRows = db
    .prepare("SELECT name, sql FROM sqlite_master WHERE type = 'index' AND name LIKE 'idx_%'")
    .all();
  const names = indexRows.map((r) => r.name);
  for (const idx of [
    "idx_log_rows_created",
    "idx_daily_day",
    "idx_log_rows_page",
    "idx_log_rows_model_page",
  ]) {
    assert.ok(names.includes(idx), `缺少索引 ${idx}（实际：${names.join(",")}）`);
  }
  // 旧索引是新分页索引的严格前缀：0003 里删除，避免重复维护与写放大
  assert.ok(!names.includes("idx_log_rows_scan"), names.join(","));
  assert.ok(!names.includes("idx_log_rows_model"), names.join(","));
  for (const row of indexRows) {
    assert.match(row.sql || "", /\buid\b/i, `索引 ${row.name} 的列里必须包含 uid：${row.sql}`);
  }
});

test("0004：主键包含 uid，daily / log_rows 的 uid 为 NOT NULL", () => {
  const db = openMigratedDb();
  const pkOf = (table) => {
    const cols = db.prepare(`PRAGMA table_info(${table})`).all();
    return {
      uid: cols.find((c) => c.name === "uid"),
      pk: cols.filter((c) => c.pk > 0).sort((a, b) => a.pk - b.pk).map((c) => c.name),
    };
  };
  const daily = pkOf("daily");
  assert.deepEqual(daily.pk, ["site", "uid", "token_id", "tz_offset", "day"]);
  assert.equal(daily.uid.notnull, 1);
  const logRows = pkOf("log_rows");
  assert.deepEqual(logRows.pk, ["site", "uid", "token_id", "row_key"]);
  assert.equal(logRows.uid.notnull, 1);
});

test("0004：旧数据整表复制为 uid=0，真实 uid 查不到旧行，也不与旧主键冲突", () => {
  const db = new DatabaseSync(":memory:");
  const files = migrationFiles();
  const before = files.filter((f) => f < "0004");
  migrate(db, before);
  db.prepare(
    "INSERT INTO daily (site, token_id, tz_offset, day, quota, rows, prompt_tokens, completion_tokens, cache_tokens, complete, synced_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
  ).run("https://old.example.com", 42, 480, "2026-11-01", 900, 3, 10, 20, 30, 1, 1764547200);
  db.prepare(
    "INSERT INTO log_rows (site, token_id, row_key, created_at, model_name, quota) VALUES (?, ?, ?, ?, ?, ?)",
  ).run("https://old.example.com", 42, "req-old", 1764518400, "deepseek-chat", 900);
  migrate(db, files.filter((f) => f >= "0004"));

  const legacyDaily = db.prepare("SELECT uid, quota, complete FROM daily WHERE site = ? AND token_id = 42").all("https://old.example.com");
  assert.equal(legacyDaily.length, 1, "旧 daily 行必须保留（等 180 天清理自然过期）");
  assert.equal(legacyDaily[0].uid, 0, "旧数据无法反推账号，统一 uid=0");
  assert.equal(legacyDaily[0].quota, 900);
  assert.equal(legacyDaily[0].complete, 1);
  const legacyRows = db.prepare("SELECT uid, row_key FROM log_rows WHERE site = ?").all("https://old.example.com");
  assert.equal(legacyRows.length, 1);
  assert.equal(legacyRows[0].uid, 0);

  // 真实用户（uid>0）读不到旧行
  assert.equal(
    db.prepare("SELECT COUNT(*) AS n FROM daily WHERE site = ? AND uid = 7 AND token_id = 42 AND tz_offset = 480 AND day = ?").get("https://old.example.com", "2026-11-01").n,
    0,
  );
  assert.equal(
    db.prepare("SELECT COUNT(*) AS n FROM log_rows WHERE site = ? AND uid = 7 AND token_id = 42").get("https://old.example.com").n,
    0,
  );
  // 真实用户写入同 (site, token_id, ...) 主键不与 uid=0 的旧行冲突
  db.prepare(
    "INSERT INTO daily (site, uid, token_id, tz_offset, day, quota, rows, prompt_tokens, completion_tokens, cache_tokens, complete, synced_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
  ).run("https://old.example.com", 7, 42, 480, "2026-11-01", 5, 1, 0, 0, 0, 0, 1764547200);
  db.prepare(
    "INSERT INTO log_rows (site, uid, token_id, row_key, created_at, model_name, quota) VALUES (?, ?, ?, ?, ?, ?, ?)",
  ).run("https://old.example.com", 7, 42, "req-old", 1764518400, "deepseek-chat", 5);
  assert.equal(
    db.prepare("SELECT COUNT(*) AS n FROM daily WHERE site = ? AND day = ?").get("https://old.example.com", "2026-11-01").n,
    2,
    "旧行（uid=0）与新行（uid=7）共存",
  );
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM log_rows WHERE site = ?").get("https://old.example.com").n, 2);
});

test("保留期清理的 DELETE 子查询走索引 SEARCH，不是全表 SCAN", () => {
  const db = openMigratedDb();
  // 与 src/db.js purgeOld 的语句逐字一致
  const logPlan = planOf(db, "DELETE FROM log_rows WHERE rowid IN (SELECT rowid FROM log_rows WHERE created_at < ? LIMIT ?)", 1, 5000);
  assert.match(logPlan, /SEARCH log_rows USING COVERING INDEX idx_log_rows_created/, logPlan);
  assert.doesNotMatch(logPlan, /\bSCAN\b/, logPlan);

  const dailyPlan = planOf(db, "DELETE FROM daily WHERE rowid IN (SELECT rowid FROM daily WHERE day < ? LIMIT ?)", "2026-01-01", 5000);
  assert.match(dailyPlan, /SEARCH daily USING COVERING INDEX idx_daily_day/, dailyPlan);
  assert.doesNotMatch(dailyPlan, /\bSCAN\b/, dailyPlan);
});

test("明细分页（无模型过滤）走 idx_log_rows_page，排序不再建临时 B-Tree", () => {
  const db = openMigratedDb();
  const plan = planOf(db, PAGE_SQL, "https://site.example.com", 7, 42, 1, 2, 50, 0);
  assert.match(plan, /SEARCH log_rows USING INDEX idx_log_rows_page/, plan);
  assert.doesNotMatch(plan, /\bSCAN\b/, plan);
  assert.doesNotMatch(plan, /TEMP B-TREE/i, `排序应完全由索引满足：${plan}`);
});

test("按模型过滤的明细分页走 idx_log_rows_model_page，排序不再建临时 B-Tree", () => {
  const db = openMigratedDb();
  const plan = planOf(db, MODEL_PAGE_SQL, "https://site.example.com", 7, 42, 1, 2, "deepseek-chat", 50, 0);
  assert.match(plan, /SEARCH log_rows USING INDEX idx_log_rows_model_page/, plan);
  assert.doesNotMatch(plan, /\bSCAN\b/, plan);
  assert.doesNotMatch(plan, /TEMP B-TREE/i, `排序应完全由索引满足：${plan}`);
});

test("COUNT 查询由新索引覆盖，不读表", () => {
  const db = openMigratedDb();
  const plain = planOf(
    db,
    "SELECT COUNT(*) AS n FROM log_rows WHERE site = ?1 AND uid = ?2 AND token_id = ?3 AND created_at >= ?4 AND created_at <= ?5",
    "https://site.example.com", 7, 42, 1, 2,
  );
  assert.match(plain, /COVERING INDEX idx_log_rows_page/, plain);
  const filtered = planOf(
    db,
    "SELECT COUNT(*) AS n FROM log_rows WHERE site = ?1 AND uid = ?2 AND token_id = ?3 AND created_at >= ?4 AND created_at <= ?5 AND model_name = ?6",
    "https://site.example.com", 7, 42, 1, 2, "m",
  );
  assert.match(filtered, /COVERING INDEX idx_log_rows_model_page/, filtered);
});

// ---- 0004 前向不可逆：down 脚本把 schema 恢复到 0001–0003（手动执行，wrangler 不自动跑） ----

test("scripts/rollback-0004.sql：重建旧 schema（空表），旧 Worker 的 INSERT/SELECT 可用", () => {
  const db = openMigratedDb();
  // 0004 之后写入的真实数据（uid=7）与旧数据（uid=0）都在表里
  db.prepare(
    "INSERT INTO daily (site, uid, token_id, tz_offset, day, quota, rows, prompt_tokens, completion_tokens, cache_tokens, complete, synced_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
  ).run("https://site.example.com", 7, 42, 480, "2026-12-01", 100, 1, 1, 2, 0, 1, 1764547200);
  db.prepare("INSERT INTO log_rows (site, uid, token_id, row_key, created_at, model_name, quota) VALUES (?, ?, ?, ?, ?, ?, ?)")
    .run("https://site.example.com", 7, 42, "req-1", 1764518400, "deepseek-chat", 100);

  db.exec(ROLLBACK_SQL);

  // 旧 schema：没有 uid 列，主键回到 (site, token_id, tz_offset, day) / (site, token_id, row_key)
  const dailyCols = db.prepare("PRAGMA table_info(daily)").all().map((c) => c.name);
  assert.ok(!dailyCols.includes("uid"), `回滚后的 daily 不得有 uid：${dailyCols.join(",")}`);
  const logCols = db.prepare("PRAGMA table_info(log_rows)").all().map((c) => c.name);
  assert.ok(!logCols.includes("uid"), `回滚后的 log_rows 不得有 uid`);
  const dailyPk = db.prepare("PRAGMA table_info(daily)").all().filter((c) => c.pk > 0).sort((a, b) => a.pk - b.pk).map((c) => c.name);
  assert.deepEqual(dailyPk, ["site", "token_id", "tz_offset", "day"]);
  const logPk = db.prepare("PRAGMA table_info(log_rows)").all().filter((c) => c.pk > 0).sort((a, b) => a.pk - b.pk).map((c) => c.name);
  assert.deepEqual(logPk, ["site", "token_id", "row_key"]);

  // 重建为空表：新旧数据都丢弃（旧 schema 无法区分账号，复制回去只会重新串账号）
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM daily").get().n, 0, "回滚后 daily 必须为空");
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM log_rows").get().n, 0, "回滚后 log_rows 必须为空");

  // 0001–0003 定义的索引按旧形状重建（不含 uid），旧 Worker 的查询计划不受影响
  const indexes = db.prepare("SELECT name, sql FROM sqlite_master WHERE type = 'index' AND name LIKE 'idx_%'").all();
  const byName = new Map(indexes.map((r) => [r.name, r.sql || ""]));
  for (const name of ["idx_daily_day", "idx_log_rows_created", "idx_log_rows_page", "idx_log_rows_model_page"]) {
    assert.ok(byName.has(name), `回滚后缺少索引 ${name}`);
    assert.doesNotMatch(byName.get(name), /\buid\b/i, `回滚后的索引 ${name} 不得包含 uid`);
  }

  // 旧 Worker 的读写路径立即可用：旧 schema 的 INSERT / SELECT 不报错
  db.prepare(
    "INSERT INTO daily (site, token_id, tz_offset, day, quota, rows, prompt_tokens, completion_tokens, cache_tokens, complete, synced_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
  ).run("https://site.example.com", 42, 480, "2026-12-02", 5, 1, 0, 0, 0, 0, 1764547200);
  db.prepare("INSERT INTO log_rows (site, token_id, row_key, created_at, model_name, quota) VALUES (?, ?, ?, ?, ?, ?)")
    .run("https://site.example.com", 42, "req-2", 1764518400, "deepseek-chat", 5);
  assert.equal(
    db.prepare("SELECT quota FROM daily WHERE site = ? AND token_id = 42 AND tz_offset = 480 AND day = ?").get("https://site.example.com", "2026-12-02").quota,
    5,
  );
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM log_rows WHERE site = ? AND token_id = 42").get("https://site.example.com").n, 1);
});

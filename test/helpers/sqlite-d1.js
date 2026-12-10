// test/helpers/sqlite-d1.js — 用 node:sqlite 把真实 SQLite 包成最小 D1 接口，仅供测试。
// 支持 db.js 用到的 prepare(sql).bind(...).first()/all()/run() 与 batch(stmts)。
// 迁移按文件名顺序装入 :memory:，与 wrangler d1 migrations apply 的顺序一致。
import { DatabaseSync } from "node:sqlite";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const MIGRATIONS_DIR = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "migrations");

export function migrationFiles() {
  return readdirSync(MIGRATIONS_DIR)
    .filter((f) => /^\d+.*\.sql$/.test(f))
    .sort();
}

// files 缺省为全部迁移；测试可以只应用前几个，模拟「已有旧数据后再升级」的场景。
export function migrate(db, files = migrationFiles()) {
  for (const f of files) db.exec(readFileSync(join(MIGRATIONS_DIR, f), "utf8"));
  return files;
}

export function openMigratedDb() {
  const db = new DatabaseSync(":memory:");
  migrate(db);
  return db;
}

function statement(db, sql) {
  const stmt = {
    sql,
    args: [],
    bind(...a) {
      stmt.args = a;
      return stmt;
    },
    async first() {
      const row = db.prepare(sql).get(...stmt.args);
      return row === undefined ? null : row;
    },
    async all() {
      return { results: db.prepare(sql).all(...stmt.args), meta: {} };
    },
    async run() {
      const r = db.prepare(sql).run(...stmt.args);
      return { success: true, meta: { changes: Number(r.changes) } };
    },
  };
  return stmt;
}

// 返回 { DB, raw }：DB 可直接当 env.DB 用；raw 用来直接查表断言。
export function openD1() {
  const db = openMigratedDb();
  const DB = {
    prepare(sql) {
      return statement(db, sql);
    },
    async batch(stmts) {
      db.exec("BEGIN");
      try {
        const out = stmts.map((s) => {
          const r = db.prepare(s.sql).run(...s.args);
          return { success: true, meta: { changes: Number(r.changes) } };
        });
        db.exec("COMMIT");
        return out;
      } catch (e) {
        db.exec("ROLLBACK");
        throw e;
      }
    },
  };
  return { DB, raw: db };
}

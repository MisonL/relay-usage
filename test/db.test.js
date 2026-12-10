// test/db.test.js — D1 访问层：用记录型假 D1 断言 SQL 与参数，不做真实查询。
// 2026-12-09 修复轮 1 起所有读写都带 uid（账号隔离）；uid/tokenId 非法时一律不执行语句。
import test from "node:test";
import assert from "node:assert/strict";
import { dbEnabled, readDaily, writeDaily, readLogRowsByDay, writeLogRows, latestRowTs, dayRowSummary, purgeOld, readLatestRow, rowKeyOf } from "../src/db.js";

const SITE = "https://site.example.com";
const UID = 7;

// 记录型假 D1：prepare(sql).bind(...).first()/run()/all()；batch(stmts) 收集语句。
function recordingDb({ first = null, all = [], changes = 1 } = {}) {
  const calls = [];
  const batches = [];
  const makeStmt = (sql) => {
    const stmt = {
      sql,
      args: [],
      bind(...args) {
        stmt.args = args;
        return stmt;
      },
      async first() {
        calls.push({ sql, args: stmt.args, op: "first" });
        return first;
      },
      async run() {
        calls.push({ sql, args: stmt.args, op: "run" });
        return { meta: { changes } };
      },
      async all() {
        calls.push({ sql, args: stmt.args, op: "all" });
        return { results: all, meta: {} };
      },
    };
    return stmt;
  };
  const db = {
    prepare: makeStmt,
    async batch(stmts) {
      batches.push(stmts.map((s) => ({ sql: s.sql, args: s.args })));
      return stmts.map(() => ({ success: true }));
    },
  };
  return { db, calls, batches };
}

const envWith = (fake) => ({ DB: fake.db });
const dailyCtx = { site: SITE, uid: UID, tokenId: 42, offsetMin: 480, day: "2026-12-01" };
const rowCtx = { site: SITE, uid: UID, tokenId: 42 };
const agg = { quota: 500, rows: 3, prompt_tokens: 10, completion_tokens: 20, cache_tokens: 5, complete: 1 };

test("dbEnabled：没有 DB 绑定一律 false", () => {
  assert.equal(dbEnabled({}), false);
  assert.equal(dbEnabled(null), false);
  assert.equal(dbEnabled({ DB: null }), false);
  assert.equal(dbEnabled({ DB: {} }), false);
  assert.equal(dbEnabled(envWith(recordingDb())), true);
});

test("writeDaily：SQL 带 uid 列与主键冲突目标，upsert 冲突时 complete 取 MAX", async () => {
  const fake = recordingDb();
  await writeDaily(envWith(fake), dailyCtx, agg, 1764547200);
  const call = fake.calls.find((c) => c.op === "run");
  assert.match(call.sql, /INSERT INTO daily \(site, uid, token_id, tz_offset, day, quota/);
  assert.match(call.sql, /ON CONFLICT\(site, uid, token_id, tz_offset, day\)/);
}) ;

test("writeDaily：参数顺序 site/uid/tokenId/offset/day/聚合/complete/syncedAt", async () => {
  const fake = recordingDb();
  await writeDaily(envWith(fake), dailyCtx, agg, 1764547200);
  const call = fake.calls.find((c) => c.op === "run");
  assert.deepEqual(call.args, [SITE, UID, 42, 480, "2026-12-01", 500, 3, 10, 20, 5, 1, 1764547200]);
});

test("writeDaily：无 DB / uid 或 tokenId 非法时不执行任何语句", async () => {
  const fake = recordingDb();
  await writeDaily({}, dailyCtx, agg, 1);
  await writeDaily(envWith(fake), { ...dailyCtx, tokenId: null }, agg, 1);
  await writeDaily(envWith(fake), { ...dailyCtx, uid: null }, agg, 1);
  await writeDaily(envWith(fake), { ...dailyCtx, uid: 0 }, agg, 1);
  await writeDaily(envWith(fake), { ...dailyCtx, uid: 1.5 }, agg, 1);
  assert.equal(fake.calls.length, 0);
});

test("readDaily：按 (site,uid,token_id,tz_offset,day) 查一行并归一化；无行返回 null；无 DB 返回 null", async () => {
  const row = { quota: 100, rows: 2, prompt_tokens: 3, completion_tokens: 4, cache_tokens: 5, complete: 1, synced_at: 1764547200 };
  const fake = recordingDb({ first: row });
  assert.deepEqual(await readDaily(envWith(fake), dailyCtx), row);
  const call = fake.calls.find((c) => c.op === "first");
  assert.match(call.sql, /WHERE site = \?1 AND uid = \?2 AND token_id = \?3 AND tz_offset = \?4 AND day = \?5/);
  assert.deepEqual(call.args, [SITE, UID, 42, 480, "2026-12-01"]);
  assert.equal(await readDaily(envWith(recordingDb({ first: null })), dailyCtx), null);
  assert.equal(await readDaily({}, dailyCtx), null);
  assert.equal(await readDaily(envWith(recordingDb()), { ...dailyCtx, uid: 0 }), null);
});

test("readLogRowsByDay：带 modelName 时 WHERE 进 SQL 并钉住 model_page 索引，行形状映射回 live 字段", async () => {
  const dbRow = {
    created_at: 1764547200, type: 2, model_name: "deepseek-chat", grp: "g1", quota: 1200,
    prompt_tokens: 100, completion_tokens: 50, cache_tokens: 30, use_time: 3, is_stream: 1,
    path: "/v1/chat/completions", status_code: 200,
  };
  const fake = recordingDb({ first: { n: 7 }, all: [dbRow] });
  const out = await readLogRowsByDay(envWith(fake), {
    site: SITE, uid: UID, tokenId: 42, startSec: 100, endSec: 200, modelName: "deepseek-chat", page: 2, pageSize: 50,
  });
  assert.equal(out.total, 7);
  assert.deepEqual(out.rows, [
    {
      created_at: 1764547200, type: 2, model_name: "deepseek-chat", group: "g1", quota: 1200,
      prompt_tokens: 100, completion_tokens: 50, cache_tokens: 30, use_time: 3, is_stream: true,
      request_path: "/v1/chat/completions", status_code: 200,
    },
  ]);
  const count = fake.calls.find((c) => c.op === "first");
  assert.match(count.sql, /COUNT\(\*\)/);
  assert.match(count.sql, /INDEXED BY idx_log_rows_model_page/);
  assert.match(count.sql, /model_name = \?6/);
  assert.deepEqual(count.args, [SITE, UID, 42, 100, 200, "deepseek-chat"]);
  const list = fake.calls.find((c) => c.op === "all");
  assert.match(list.sql, /ORDER BY created_at DESC, row_key DESC LIMIT \?7 OFFSET \?8/);
  assert.deepEqual(list.args, [SITE, UID, 42, 100, 200, "deepseek-chat", 50, 50]);

  const plain = recordingDb({ first: { n: 0 }, all: [] });
  await readLogRowsByDay(envWith(plain), { site: SITE, uid: UID, tokenId: 42, startSec: 1, endSec: 2, modelName: null, page: 1, pageSize: 50 });
  assert.ok(!plain.calls.some((c) => c.sql.includes("model_name =")));
  assert.ok(!plain.calls.some((c) => c.sql.includes("INDEXED BY")), "无模型过滤时不钉索引");
  assert.deepEqual(await readLogRowsByDay({}, { site: SITE, uid: UID, tokenId: 42, startSec: 1, endSec: 2, page: 1, pageSize: 50 }), { rows: [], total: 0 });
});

test("writeLogRows：每 50 条一批，uid 入列、ON CONFLICT(site,uid,token_id,row_key) DO NOTHING，返回写入条数", async () => {
  const fake = recordingDb();
  const rows = Array.from({ length: 120 }, (_, i) => ({ created_at: 1764547200 + i, request_id: `r${i}`, quota: i }));
  const n = await writeLogRows(envWith(fake), rowCtx, rows);
  assert.equal(n, 120);
  assert.equal(fake.batches.length, 3);
  for (const batch of fake.batches) {
    assert.ok(batch.length <= 50);
    assert.match(batch[0].sql, /INSERT INTO log_rows \(site, uid, token_id, row_key/);
    assert.match(batch[0].sql, /ON CONFLICT\(site, uid, token_id, row_key\) DO NOTHING/);
    assert.deepEqual(batch[0].args.slice(0, 3), [SITE, UID, 42]);
  }
});

test("writeLogRows：sinceTs 过滤水位之前的行；相同 1000 行在水位之后不再产生 batch；0 时全写", async () => {
  const rows = Array.from({ length: 1000 }, (_, i) => ({ created_at: 1000 + i, request_id: `r${i}`, quota: i }));
  const none = recordingDb();
  assert.equal(await writeLogRows(envWith(none), rowCtx, rows, { sinceTs: 5000 }), 0);
  assert.equal(none.batches.length, 0);
  const all = recordingDb();
  assert.equal(await writeLogRows(envWith(all), rowCtx, rows, { sinceTs: 0 }), 1000);
  const some = recordingDb();
  assert.equal(await writeLogRows(envWith(some), rowCtx, rows, { sinceTs: 1990 }), 10);
});

test("latestRowTs：SELECT MAX(created_at)，带 uid；无行/无 DB/非法 uid 回 0", async () => {
  const fake = recordingDb({ first: { ts: 1764547200 } });
  assert.equal(await latestRowTs(envWith(fake), rowCtx), 1764547200);
  const call = fake.calls.find((c) => c.op === "first");
  assert.match(call.sql, /WHERE site = \?1 AND uid = \?2 AND token_id = \?3/);
  assert.deepEqual(call.args, [SITE, UID, 42]);
  assert.equal(await latestRowTs(envWith(recordingDb({ first: { ts: null } })), rowCtx), 0);
  assert.equal(await latestRowTs({}, rowCtx), 0);
  assert.equal(await latestRowTs(envWith(recordingDb()), { ...rowCtx, tokenId: null }), 0);
  assert.equal(await latestRowTs(envWith(recordingDb()), { ...rowCtx, uid: 0 }), 0);
});

test("readLatestRow：按分页同序取最新一行 {ts,rowKey}，带 uid；无行/无 DB 回 null", async () => {
  const fake = recordingDb({ first: { ts: 1764547200, row_key: "req-9" } });
  assert.deepEqual(await readLatestRow(envWith(fake), rowCtx), { ts: 1764547200, rowKey: "req-9" });
  const call = fake.calls.find((c) => c.op === "first");
  assert.match(call.sql, /WHERE site = \?1 AND uid = \?2 AND token_id = \?3 ORDER BY created_at DESC, row_key DESC LIMIT 1/);
  assert.equal(await readLatestRow(envWith(recordingDb({ first: null })), rowCtx), null);
  assert.equal(await readLatestRow({}, rowCtx), null);
  assert.equal(await readLatestRow(envWith(recordingDb()), { ...rowCtx, tokenId: null }), null);
  assert.equal(await readLatestRow(envWith(recordingDb()), { ...rowCtx, uid: null }), null);
});

test("writeLogRows：跳过无法入键的行；无 DB / uid 非法返回 0 且不抛错", async () => {
  const fake = recordingDb();
  const n = await writeLogRows(envWith(fake), rowCtx, [
    { created_at: 1764547200 + Math.random(), request_id: "dup", quota: 1 },
    { quota: 2 }, // 无 created_at 且无 id/request_id：无法入键
  ]);
  assert.equal(n, 1);
  assert.equal(await writeLogRows({}, rowCtx, [{ request_id: "x", created_at: 1 }]), 0);
  assert.equal(await writeLogRows(envWith(fake), { ...rowCtx, tokenId: null }, [{ request_id: "x", created_at: 1 }]), 0);
  assert.equal(await writeLogRows(envWith(fake), { ...rowCtx, uid: 0 }, [{ request_id: "x", created_at: 1 }]), 0);
});

test("dayRowSummary：COUNT + SUM(quota) 闭区间，带 uid；无 DB 回 {n:0,q:0}", async () => {
  const fake = recordingDb({ first: { n: 5, q: 120 } });
  assert.deepEqual(await dayRowSummary(envWith(fake), { site: SITE, uid: UID, tokenId: 42, startSec: 100, endSec: 200 }), { n: 5, q: 120 });
  const call = fake.calls.find((c) => c.op === "first");
  assert.match(call.sql, /WHERE site = \?1 AND uid = \?2 AND token_id = \?3 AND created_at >= \?4 AND created_at <= \?5/);
  assert.deepEqual(call.args, [SITE, UID, 42, 100, 200]);
  assert.deepEqual(await dayRowSummary({}, { site: SITE, uid: UID, tokenId: 42, startSec: 1, endSec: 2 }), { n: 0, q: 0 });
  assert.deepEqual(await dayRowSummary(envWith(recordingDb({ first: { n: null, q: null } })), { site: SITE, uid: UID, tokenId: 42, startSec: 1, endSec: 2 }), { n: 0, q: 0 });
});

test("purgeOld：两表按时间/日期分批删除（跨 uid），无 DB 返回 0", async () => {
  const fake = recordingDb({ changes: 3 });
  const out = await purgeOld(envWith(fake), { dayCutoff: "2026-06-01", tsCutoff: 1764547200, limit: 500 });
  assert.deepEqual(out, { logRows: 3, daily: 3 });
  assert.match(fake.calls[0].sql, /DELETE FROM log_rows WHERE rowid IN \(SELECT rowid FROM log_rows WHERE created_at < \?1 LIMIT \?2\)/);
  assert.match(fake.calls[1].sql, /DELETE FROM daily WHERE rowid IN \(SELECT rowid FROM daily WHERE day < \?1 LIMIT \?2\)/);
  assert.deepEqual(await purgeOld({}, { dayCutoff: "x", tsCutoff: 1, limit: 1 }), { logRows: 0, daily: 0 });
});

test("rowKeyOf：request_id 优先，其次 id，最后关键字段组合", () => {
  assert.equal(rowKeyOf({ request_id: "req-1", id: 5 }), "req-1");
  assert.equal(rowKeyOf({ id: 5 }), "id:5");
  assert.equal(rowKeyOf({ created_at: 1, type: 2, model_name: "m", quota: 3, prompt_tokens: 4, completion_tokens: 5 }), "1|2|m|3|4|5");
  assert.equal(rowKeyOf({ quota: 3 }), null);
});

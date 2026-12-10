// test/db-sqlite.test.js — 用真实 SQLite（node:sqlite）执行 src/db.js 的 SQL：
// writeDaily 的 complete 只增不减与保留语义、readDaily 回读、writeLogRows 去重、
// purgeOld 的真实删除行数。假 D1 只断言 SQL 文本，这一层保证 SQL 真能跑出预期结果。
import test from "node:test";
import assert from "node:assert/strict";
import { openD1 } from "./helpers/sqlite-d1.js";
import { readDaily, writeDaily, readLogRowsByDay, writeLogRows, dayRowSummary, purgeOld } from "../src/db.js";

const SITE = "https://site.example.com";
const UID = 7;
const ctx = { site: SITE, uid: UID, tokenId: 42, offsetMin: 480, day: "2026-12-01" };
const agg = (over = {}) => ({
  quota: 1000,
  rows: 10,
  prompt_tokens: 100,
  completion_tokens: 200,
  cache_tokens: 30,
  complete: 0,
  ...over,
});

test("writeDaily 真实 SQL：complete 0→1→late0 只增不减，complete=1 后聚合不再被覆盖", async () => {
  const { DB } = openD1();
  const env = { DB };

  await writeDaily(env, ctx, agg({ quota: 1000 }), 100);
  let row = await readDaily(env, ctx);
  assert.equal(row.quota, 1000);
  assert.equal(row.complete, 0);
  assert.equal(row.synced_at, 100);

  await writeDaily(env, ctx, agg({ quota: 1200, complete: 1 }), 200);
  row = await readDaily(env, ctx);
  assert.equal(row.quota, 1200);
  assert.equal(row.complete, 1);
  assert.equal(row.synced_at, 200);

  // 闭日之后又来了不完整结果（complete=0）：聚合保持，complete 保持 1，仅刷新 synced_at
  await writeDaily(env, ctx, agg({ quota: 0, rows: 0, complete: 0 }), 300);
  row = await readDaily(env, ctx);
  assert.equal(row.quota, 1200);
  assert.equal(row.rows, 10);
  assert.equal(row.complete, 1);
  assert.equal(row.synced_at, 300);
});

test("writeDaily 真实 SQL：complete=0 的日不被更窄窗口覆盖成 0（MAX 合并），synced_at 刷新", async () => {
  const { DB } = openD1();
  const env = { DB };
  // 第一次：窗口完整覆盖到 1000
  await writeDaily(env, ctx, agg({ quota: 1000, rows: 10, prompt_tokens: 100, completion_tokens: 200, cache_tokens: 30, complete: 0 }), 100);
  let row = await readDaily(env, ctx);
  assert.equal(row.quota, 1000);
  // 第二次：更窄/更晚的窗口只数到 0，不能把已有 1000 覆盖掉
  await writeDaily(env, ctx, agg({ quota: 0, rows: 0, prompt_tokens: 0, completion_tokens: 0, cache_tokens: 0, complete: 0 }), 200);
  row = await readDaily(env, ctx);
  assert.equal(row.quota, 1000);
  assert.equal(row.rows, 10);
  assert.equal(row.prompt_tokens, 100);
  assert.equal(row.completion_tokens, 200);
  assert.equal(row.cache_tokens, 30);
  assert.equal(row.complete, 0);
  assert.equal(row.synced_at, 200); // TTL 水位跟着最新一次同步刷新
  // 反向：更大窗口可以继续抬高
  await writeDaily(env, ctx, agg({ quota: 1200, rows: 12, complete: 0 }), 300);
  row = await readDaily(env, ctx);
  assert.equal(row.quota, 1200);
  assert.equal(row.rows, 12);
});

test("readLogRowsByDay 真实 SQL：modelName 过滤、created_at 与 row_key 降序、分页", async () => {
  const { DB } = openD1();
  const env = { DB };
  const rows = [
    { request_id: "a", created_at: 110, model_name: "m1", quota: 1 },
    { request_id: "b", created_at: 130, model_name: "m1", quota: 2 },
    { request_id: "c", created_at: 120, model_name: "m2", quota: 3 },
    { request_id: "d", created_at: 130, model_name: "m1", quota: 4 },
  ];
  assert.equal(await writeLogRows(env, { site: SITE, uid: UID, tokenId: 42 }, rows), 4);

  const page = await readLogRowsByDay(env, { site: SITE, uid: UID, tokenId: 42, startSec: 100, endSec: 200, modelName: "m1", page: 1, pageSize: 50 });
  assert.equal(page.total, 3);
  // created_at 相同时按 row_key 降序（d > b），排序稳定
  assert.deepEqual(page.rows.map((r) => r.created_at), [130, 130, 110]);
  assert.deepEqual(page.rows.map((r) => r.quota), [4, 2, 1]);
  const page2 = await readLogRowsByDay(env, { site: SITE, uid: UID, tokenId: 42, startSec: 100, endSec: 200, modelName: null, page: 2, pageSize: 3 });
  assert.equal(page2.total, 4);
  assert.equal(page2.rows.length, 1);
});

test("writeLogRows 真实 SQL：按 row_key 去重，重复写入不增加行数", async () => {
  const { DB, raw } = openD1();
  const env = { DB };
  const rows = [
    { id: 1, created_at: 100, request_id: "r1", quota: 5 },
    { id: 2, created_at: 101, request_id: "r2", quota: 6 },
  ];
  assert.equal(await writeLogRows(env, { site: SITE, uid: UID, tokenId: 42 }, rows), 2);
  // 同一批再写一次：ON CONFLICT DO NOTHING，真实行数不变
  assert.equal(await writeLogRows(env, { site: SITE, uid: UID, tokenId: 42 }, rows), 2);
  const n = raw.prepare("SELECT COUNT(*) AS n FROM log_rows WHERE site = ? AND uid = ? AND token_id = ?").get(SITE, UID, 42);
  assert.equal(Number(n.n), 2);
  // 不同 token_id 是不同命名空间
  await writeLogRows(env, { site: SITE, uid: UID, tokenId: 43 }, rows);
  // 同站点同 token_id、不同 uid 也是不同命名空间（账号隔离）
  await writeLogRows(env, { site: SITE, uid: 8, tokenId: 42 }, rows);
  const n2 = raw.prepare("SELECT COUNT(*) AS n FROM log_rows").get();
  assert.equal(Number(n2.n), 6);
});

test("writeLogRows 真实 SQL：sinceTs 只写水位之后的迟到行", async () => {
  const { DB, raw } = openD1();
  const env = { DB };
  const rows = [
    { request_id: "a", created_at: 1000 },
    { request_id: "b", created_at: 1400 },
  ];
  assert.equal(await writeLogRows(env, { site: SITE, uid: UID, tokenId: 42 }, rows, { sinceTs: 0 }), 2);
  // 同样的行再来一次，水位（调用方已扣掉 300 秒重叠）只放行 b
  assert.equal(await writeLogRows(env, { site: SITE, uid: UID, tokenId: 42 }, rows, { sinceTs: 1100 }), 1);
  assert.equal(await writeLogRows(env, { site: SITE, uid: UID, tokenId: 42 }, rows, { sinceTs: 2000 }), 0);
  const n = raw.prepare("SELECT COUNT(*) AS n FROM log_rows").get();
  assert.equal(Number(n.n), 2);
});

test("dayRowSummary 真实 SQL：窗口内行数与 quota 之和", async () => {
  const { DB } = openD1();
  const env = { DB };
  await writeLogRows(env, { site: SITE, uid: UID, tokenId: 42 }, [
    { request_id: "a", created_at: 110, quota: 100 },
    { request_id: "b", created_at: 190, quota: 20 },
    { request_id: "c", created_at: 250, quota: 999 }, // 窗口外
  ]);
  assert.deepEqual(await dayRowSummary(env, { site: SITE, uid: UID, tokenId: 42, startSec: 100, endSec: 200 }), { n: 2, q: 120 });
  assert.deepEqual(await dayRowSummary(env, { site: SITE, uid: UID, tokenId: 42, startSec: 300, endSec: 400 }), { n: 0, q: 0 });
  assert.deepEqual(await dayRowSummary(env, { site: SITE, uid: UID, tokenId: 43, startSec: 100, endSec: 200 }), { n: 0, q: 0 });
});

test("purgeOld 真实 SQL：按 created_at / day 删除并回报实际行数", async () => {
  const { DB, raw } = openD1();
  const env = { DB };
  await writeLogRows(env, { site: SITE, uid: UID, tokenId: 42 }, [
    { request_id: "old1", created_at: 100 },
    { request_id: "old2", created_at: 200 },
    { request_id: "new1", created_at: 900 },
  ]);
  for (const [day, synced] of [["2026-01-01", 1], ["2026-01-02", 2], ["2026-12-01", 3]]) {
    await writeDaily(env, { ...ctx, day }, agg({ quota: synced }), synced);
  }
  const out = await purgeOld(env, { dayCutoff: "2026-06-01", tsCutoff: 500, limit: 5000 });
  assert.deepEqual(out, { logRows: 2, daily: 2 });
  const rows = raw.prepare("SELECT row_key FROM log_rows ORDER BY row_key").all().map((r) => r.row_key);
  assert.deepEqual(rows, ["new1"]);
  const days = raw.prepare("SELECT day FROM daily ORDER BY day").all().map((r) => r.day);
  assert.deepEqual(days, ["2026-12-01"]);
});

test("purgeOld 真实 SQL：limit 生效，每次最多删 limit 行", async () => {
  const { DB, raw } = openD1();
  const env = { DB };
  await writeLogRows(env, { site: SITE, uid: UID, tokenId: 42 }, Array.from({ length: 7 }, (_, i) => ({ request_id: `r${i}`, created_at: 100 + i })));
  const out = await purgeOld(env, { dayCutoff: "2026-06-01", tsCutoff: 500, limit: 3 });
  assert.equal(out.logRows, 3);
  const n = raw.prepare("SELECT COUNT(*) AS n FROM log_rows").get();
  assert.equal(Number(n.n), 4);
});

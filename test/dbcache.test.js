// test/dbcache.test.js — 入库纯函数：行键、行记录映射、窗口聚合、完整性判定。
import test from "node:test";
import assert from "node:assert/strict";
import { rowKeyOf, rowRecord, summarizeRows, windowCoversDay } from "../src/lib/dbcache.js";

const OTHER = JSON.stringify({ cache_tokens: 30, request_path: "/v1/chat/completions", status_code: 200 });

const UP_ROW = {
  id: 42, created_at: 1764547200, type: 2, model_name: "deepseek-chat", group: "g1", quota: 1200,
  prompt_tokens: 100, completion_tokens: 50, use_time: 3, is_stream: true, request_id: "req-1",
  user_id: 7, username: "owner", token_id: 9, token_name: "k",
  other: OTHER,
};

// ---- summarizeRows ----

test("summarizeRows：created_at 闭区间求和，负 quota 照加，cache_tokens 从 other 取", () => {
  const rows = [
    { created_at: 100, quota: 10, prompt_tokens: 1, completion_tokens: 2, other: { cache_tokens: 3 } },
    { created_at: 200, quota: -5, prompt_tokens: 10, completion_tokens: 20, other: JSON.stringify({ cache_tokens: 7 }) },
    { created_at: 201, quota: 999, prompt_tokens: 999, completion_tokens: 999, other: { cache_tokens: 999 } }, // 越界
    { created_at: 99, quota: 999, prompt_tokens: 999, completion_tokens: 999 }, // 越界
    { created_at: "bad", quota: 999 }, // created_at 非法，不计
  ];
  const agg = summarizeRows(rows, 100, 200);
  assert.deepEqual(agg, { quota: 5, rows: 2, prompt_tokens: 11, completion_tokens: 22, cache_tokens: 10 });
});

test("summarizeRows：空窗口与非法数值一律按 0", () => {
  assert.deepEqual(summarizeRows([], 0, 10), { quota: 0, rows: 0, prompt_tokens: 0, completion_tokens: 0, cache_tokens: 0 });
  const agg = summarizeRows([{ created_at: 5, quota: null, prompt_tokens: "x", completion_tokens: undefined, other: "broken" }], 0, 10);
  assert.equal(agg.quota, 0);
  assert.equal(agg.rows, 1);
  assert.equal(agg.cache_tokens, 0);
});

// ---- windowCoversDay ----

const DAY_START = 1764547200; // 2026-12-01T00:00:00Z
const DAY_END = DAY_START + 86399;
const NOW = DAY_END + 1000; // 已闭日

function rowsWithMin(minCreatedAt, count = 1000) {
  return Array.from({ length: count }, (_, i) => ({ created_at: minCreatedAt + i }));
}

test("windowCoversDay：非闭日 false", () => {
  assert.equal(windowCoversDay(rowsWithMin(DAY_START, 5), DAY_START, DAY_END, DAY_END), false);
});

test("windowCoversDay：返回行数 < 1000 → 窗口就是全量，true", () => {
  assert.equal(windowCoversDay(rowsWithMin(DAY_START - 10, 999), DAY_START, DAY_END, NOW), true);
});

test("windowCoversDay：1000 行且窗口下界早于日界 → true", () => {
  assert.equal(windowCoversDay(rowsWithMin(DAY_START - 1), DAY_START, DAY_END, NOW), true);
});

test("windowCoversDay：1000 行且窗口下界不早于日界 → false（可能缺早期数据）", () => {
  assert.equal(windowCoversDay(rowsWithMin(DAY_START), DAY_START, DAY_END, NOW), false);
  assert.equal(windowCoversDay(rowsWithMin(DAY_START + 5), DAY_START, DAY_END, NOW), false);
});

// ---- rowKeyOf ----

test("rowKeyOf：request_id 优先，其次 id，最后组合键", () => {
  assert.equal(rowKeyOf(UP_ROW), "req-1");
  assert.equal(rowKeyOf({ ...UP_ROW, request_id: undefined }), "id:42");
  assert.equal(rowKeyOf({ ...UP_ROW, request_id: "", id: undefined }), `${UP_ROW.created_at}|2|deepseek-chat|1200|100|50`);
});

test("rowKeyOf：created_at 非有限数且无 request_id/id → null；空字符串 request_id 不算键", () => {
  assert.equal(rowKeyOf({ type: 2, model_name: "m" }), null);
  assert.equal(rowKeyOf({ created_at: NaN, request_id: "" }), null);
  assert.equal(rowKeyOf({ created_at: "1764547200", id: 3 }), "id:3");
});

// ---- rowRecord ----

test("rowRecord：白名单列映射，path/status_code 取自 other", () => {
  const rec = rowRecord("https://site.example", 9, UP_ROW);
  assert.deepEqual(rec, {
    site: "https://site.example",
    token_id: 9,
    row_key: "req-1",
    created_at: 1764547200,
    model_name: "deepseek-chat",
    grp: "g1",
    quota: 1200,
    prompt_tokens: 100,
    completion_tokens: 50,
    cache_tokens: 30,
    use_time: 3,
    is_stream: 1,
    type: 2,
    path: "/v1/chat/completions",
    status_code: 200,
  });
});

test("rowRecord：缺字段留 null，other 缺失不报错，非法 created_at/tokenId → null", () => {
  const rec = rowRecord("https://s.example", 1, { created_at: 100, request_id: "r1" });
  assert.equal(rec.model_name, null);
  assert.equal(rec.grp, null);
  assert.equal(rec.quota, null);
  assert.equal(rec.cache_tokens, null);
  assert.equal(rec.is_stream, null);
  assert.equal(rec.path, null);
  assert.equal(rec.status_code, null);
  assert.equal(rowRecord("https://s.example", 1, { request_id: "r1" }), null);
  assert.equal(rowRecord("https://s.example", null, UP_ROW), null);
});

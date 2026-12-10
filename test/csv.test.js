// test/csv.test.js
import test from "node:test";
import assert from "node:assert/strict";
import { csvCell, logsToCsv } from "../src/lib/csv.js";

test("公式注入被中和", () => {
  assert.equal(csvCell("=cmd|calc"), "'=cmd|calc");
  assert.equal(csvCell("+1"), "'+1");
  assert.equal(csvCell("@SUM(A1)"), "'@SUM(A1)");
  assert.equal(csvCell("普通文本"), "普通文本");
});

test("引号逗号换行按 RFC4180", () => {
  assert.equal(csvCell('a,b'), '"a,b"');
  assert.equal(csvCell('he said "hi"'), '"he said ""hi"""');
  assert.equal(csvCell("l1\nl2"), '"l1\nl2"');
});

test("整表带表头", () => {
  const csv = logsToCsv([{ created_at: 1796454110, model_name: "deepseek-flash", quota: 2, prompt_tokens: 32, completion_tokens: 4 }]);
  const lines = csv.trim().split("\n");
  assert.equal(lines.length, 2);
  assert.ok(lines[0].startsWith("时间,模型,分组"));
  assert.ok(lines[1].includes("deepseek-flash"));
});

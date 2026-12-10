// test/logrow.test.js
import test from "node:test";
import assert from "node:assert/strict";
import { trimLogRow, cachePercent, tokensPerSecond, firstTokenSeconds } from "../src/lib/logrow.js";

const row = {
  id: 1, user_id: 1234, username: "demo", created_at: 1796454110, type: 2, content: "",
  token_name: "my-key", model_name: "deepseek-flash", quota: 2, prompt_tokens: 32, completion_tokens: 4,
  use_time: 1, is_stream: false, channel: 0, channel_name: "example-channel", token_id: 42, group: "default",
  ip: "203.0.113.5", request_id: "abc", upstream_request_id: "def",
  other: JSON.stringify({ cache_tokens: 0, cache_ratio: 0.02, frt: -1000, model_ratio: 1, completion_ratio: 4, group_ratio: 0.052, request_path: "/v1/chat/completions" }),
};

test("裁剪后不含账号与渠道字段", () => {
  const t = trimLogRow(row);
  for (const k of ["user_id", "username", "ip", "channel", "channel_name", "token_id", "upstream_request_id", "other"]) {
    assert.equal(k in t, false, k);
  }
  assert.equal(t.model_name, "deepseek-flash");
  assert.equal(t.frt, -1000);
  assert.equal(t.request_path, "/v1/chat/completions");
});

test("缓存率与 t/s 与首字", () => {
  assert.equal(cachePercent(100, 25), 25);
  assert.equal(cachePercent(0, 0), null);
  assert.equal(tokensPerSecond(113, 11), 10.27);
  assert.equal(tokensPerSecond(0, 0), null);
  assert.equal(firstTokenSeconds(-1000), null);
  assert.equal(firstTokenSeconds(3600), 3.6);
});

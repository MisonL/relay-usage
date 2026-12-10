// test/quota.test.js
import test from "node:test";
import assert from "node:assert/strict";
import { quotaToUsd, formatUsd, QUOTA_PER_USD } from "../src/lib/quota.js";

test("quota 500000 等于 1 美元", () => {
  assert.equal(QUOTA_PER_USD, 500000);
  assert.equal(quotaToUsd(409875), 0.81975);
  assert.equal(formatUsd(409875), "$0.8198");
});

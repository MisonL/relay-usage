// test/money.test.js
import test from "node:test";
import assert from "node:assert/strict";
import { formatUsdPrecise } from "../public/money.js";

// quota 整数单位：500000 quota = $1。
test("0 显示 $0", () => {
  assert.equal(formatUsdPrecise(0), "$0");
});

test("小额（< $0.01）显示 6 位小数", () => {
  assert.equal(formatUsdPrecise(2), "$0.000004"); // 2 quota = $0.000004
  assert.equal(formatUsdPrecise(4999), "$0.009998"); // $0.009998
  assert.equal(formatUsdPrecise(4999.5), "$0.009999"); // $0.009999
});

test("$0.01 及以上保持 4 位小数", () => {
  assert.equal(formatUsdPrecise(5000), "$0.0100"); // $0.01
  assert.equal(formatUsdPrecise(617250), "$1.2345"); // $1.2345
  assert.equal(formatUsdPrecise(409875), "$0.8198"); // 整数舍入，无浮点尾差
});

test("负数保留符号", () => {
  assert.equal(formatUsdPrecise(-2), "-$0.000004");
  assert.equal(formatUsdPrecise(-617250), "-$1.2345");
});

test("非法数值按 0 处理", () => {
  for (const v of [NaN, Infinity, -Infinity, undefined, null, "abc", {}]) {
    assert.equal(formatUsdPrecise(v), "$0");
  }
});

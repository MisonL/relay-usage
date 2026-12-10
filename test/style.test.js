// test/style.test.js — 静态样式守卫：防止 .bar 规则再次压扁 SVG 趋势柱。
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const css = readFileSync(new URL("../public/style.css", import.meta.url), "utf8");
const html = readFileSync(new URL("../public/index.html", import.meta.url), "utf8");

test("style.css 不存在无作用域的 .bar 高度规则，导出外框使用 export-progress", () => {
  // 只有带作用域的 #trend-chart .bar 可以存在；裸 .bar { ... height ... } 会覆盖 SVG rect 的几何属性
  assert.ok(!/(^|\})\s*\.bar\s*\{[^}]*height\s*:/m.test(css), "出现了无作用域 .bar 高度规则");
  assert.match(css, /#trend-chart \.bar\s*\{[^}]*fill:/);
  assert.match(css, /\.export-progress\s*\{[^}]*height:\s*6px/);
});

test("index.html 使用 export-progress 而不是 bar 作为进度条外框", () => {
  assert.ok(html.includes('class="export-progress"'));
  assert.ok(!/class="bar"/.test(html));
  assert.ok(!/class="bar\s/.test(html));
});

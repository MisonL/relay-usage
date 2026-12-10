// test/contrast.test.js — 强调文字与主按钮的 WCAG 对比度：直接读取 style.css 的配色 token 校验。
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const css = readFileSync(new URL("../public/style.css", import.meta.url), "utf8");

function cssBlock(re) {
  const m = css.match(re);
  assert.ok(m, `style.css 缺少匹配 ${re} 的区块`);
  return m[1];
}

function tokens(text) {
  const out = {};
  for (const m of text.matchAll(/--([a-z-]+):\s*(#[0-9a-fA-F]{6})/g)) out[m[1]] = m[2];
  return out;
}

const light = tokens(cssBlock(/:root\s*\{([^}]*)\}/));
const dark = tokens(cssBlock(/@media \(prefers-color-scheme: dark\)\s*\{\s*:root\s*\{([^}]*)\}/));

function channel(v) {
  const c = v / 255;
  return c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
}

function luminance(hex) {
  const h = hex.replace("#", "");
  const [r, g, b] = [0, 2, 4].map((i) => channel(parseInt(h.slice(i, i + 2), 16)));
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function contrastRatio(a, b) {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
}

test("contrastRatio: 黑白为 21:1，原珊瑚强调色在浅色底上不足 4.5", () => {
  assert.equal(Math.round(contrastRatio("#000000", "#ffffff")), 21);
  assert.ok(contrastRatio("#d1603d", "#faf8f5") < 4.5);
});

for (const [theme, t] of [["浅色", light], ["深色", dark]]) {
  test(`${theme}主题：强调文字与主按钮文字达到 WCAG AA（≥4.5:1）`, () => {
    for (const bg of ["bg", "card"]) {
      const ratio = contrastRatio(t["accent-text"], t[bg]);
      assert.ok(ratio >= 4.5, `accent-text ${t["accent-text"]} on ${bg} ${t[bg]} = ${ratio.toFixed(2)}`);
    }
    const buttonRatio = contrastRatio(t["accent-btn-text"], t["accent-btn"]);
    assert.ok(buttonRatio >= 4.5, `按钮文字 ${t["accent-btn-text"]} on ${t["accent-btn"]} = ${buttonRatio.toFixed(2)}`);
  });
}

function ruleBody(re) {
  const m = css.match(re);
  assert.ok(m, `style.css 缺少匹配 ${re} 的规则`);
  return m[1];
}

test("样式规则确实引用达标 token（改回 var(--accent) 时测试会红）", () => {
  assert.match(ruleBody(/\.chip\.accent\s*\{([^}]*)\}/), /color:\s*var\(--accent-text\)/);
  assert.match(ruleBody(/\.error-text\s*\{([^}]*)\}/), /color:\s*var\(--accent-text\)/);
  const baseButton = ruleBody(/^button\s*\{([^}]*)\}/m);
  assert.match(baseButton, /background:\s*var\(--accent-btn\)/);
  assert.match(baseButton, /color:\s*var\(--accent-btn-text\)/);
  assert.match(ruleBody(/button\.ghost\.active\s*\{([^}]*)\}/), /color:\s*var\(--accent-text\)/);
  assert.match(ruleBody(/#connect-status\.error\s*\{([^}]*)\}/), /color:\s*var\(--accent-text\)/);
  assert.match(ruleBody(/#profile-status\.error\s*\{([^}]*)\}/), /color:\s*var\(--accent-text\)/);
});

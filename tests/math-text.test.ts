import assert from "node:assert/strict";
import test from "node:test";
import { mathParts } from "../lib/math-text";

test("bare TeX preserves surrounding Chinese, punctuation and blanks", () => {
  for (const [before, formula, after] of [
    ["求极限 ", String.raw`\lim_{x\to 3}\frac{x^2-9}{x-3}`, " 的值。"],
    ["先求原函数，再计算定积分：", String.raw`\int_{1}^{2} 6x\,dx =`, " ________。"],
    ["设 ", String.raw`g(x)=\frac{x^2-9}{x-3}`, "（x≠3），且 g(3)=5。"],
    ["", "$x^2$", "。"],
    ["", "$$x^2$$", "。"],
    ["", String.raw`\(\frac{1}{2}\)`, "。"],
    ["设 ", "y=x^2+3x", "。"],
  ]) {
    assert.deepEqual(mathParts(before + formula + after), [before, formula, after]);
  }
});

test("formula detection remains bounded and preserves raw input", () => {
  for (const text of [
    String.raw`C:\notes\final.doc`,
    "普通文本与 ______",
    "\\frac{" + "1".repeat(1000) + "}",
  ]) {
    assert.deepEqual(mathParts(text), [text]);
  }
  const many = "$x$。".repeat(80);
  assert.equal(mathParts(many).join(""), many);
  assert.equal(mathParts(many).length, 101);
});

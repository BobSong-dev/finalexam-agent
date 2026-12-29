// Preserve mathematical structure. In particular, NFKC alone collapses x² into x2.
export function normalizeAnswer(value: string): string {
  const normalized = value
    .replace(/[⁰¹²³⁴⁵⁶⁷⁸⁹]+/gu, (digits) => "^" + digits.normalize("NFKC"))
    .normalize("NFKC")
    .replace(/−/g, "-")
    .replace(/×/g, "*")
    .replace(/÷/g, "/")
    .replace(/[\s　]+/g, "")
    .replace(/[。；;？?]+$/g, "");
  return /^[+-]?\d{1,3}(,\d{3})+(\.\d+)?$/.test(normalized)
    ? normalized.replaceAll(",", "")
    : normalized;
}

const label = /^[a-j][.、:)]/i;
export function choiceValue(choice: string): string {
  return normalizeAnswer(choice).replace(label, "");
}

export function resolveChoice(choices: string[], answer: string): number {
  const value = normalizeAnswer(answer);
  if (!value) return -1;
  const exact = choices.findIndex((c) => normalizeAnswer(c) === value);
  if (exact >= 0) return exact;
  const letter = /^([a-j])(?:[.、:)](.*))?$/i.exec(value);
  if (letter) {
    const index = letter[1].toUpperCase().charCodeAt(0) - 65;
    return index < choices.length && (!letter[2] || choiceValue(choices[index]) === letter[2])
      ? index
      : -1;
  }
  const number = "一二三四五六七八九十".indexOf(value);
  if (value.length === 1 && number >= 0 && number < choices.length) return number;
  return choices.findIndex((c) => choiceValue(c) === value);
}

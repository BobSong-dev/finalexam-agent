import { choiceValue, normalizeAnswer, resolveChoice } from "./answers";
import type { Question } from "./types";

export function standalonePrompt(prompt: string) {
  return (
    Boolean(prompt.trim()) &&
    !/(?:上|前|下)(?:一|两|几)?(?:小)?题(?:中|的|所|已|可|结果|[，,。:：\s]|$)|(?:承|接|续|同|沿用|根据|结合|利用|由)(?:上|前)(?:一)?(?:题|问|小问)|(?:如|见|根据|结合|由|参照)(?:上图|下图|图示|图所示|上表|下表)|(?:承接|沿用|结合|根据|利用|由)第[一二三四五六七八九十0-9]+[题问]|\b(?:previous|preceding|following) question\b/iu.test(
      prompt,
    )
  );
}

function comparableAnswer(answer: string) {
  return normalizeAnswer(answer)
    .replace(/^\$(.+)\$$/u, "$1")
    .replace(/\^\{(\d+)\}/gu, "^$1");
}

export function questionSignature(question: Question, answer: string) {
  const choices = question.choices ?? [];
  const index = question.type === "单选" ? resolveChoice(choices, answer) : -1;
  const answers =
    index >= 0
      ? [comparableAnswer(choiceValue(choices[index]))]
      : answer.split("|").map(comparableAnswer).filter(Boolean);
  const stem = comparableAnswer(question.prompt)
    .replace(/^(?:已知|若)|[,，]则|[，,。？?：:；;$]|\(\)|_{2,}/gu, "")
    .replace(/为$/u, "");
  const pairs = new Set<string>();
  for (let i = 1; i < stem.length; i++) pairs.add(stem.slice(i - 1, i + 1));
  return { stem, answers, pairs, numbers: stem.match(/[+\-]?\d+(?:\.\d+)?/g)?.join(",") };
}

type Signature = ReturnType<typeof questionSignature>;

// 不按答案本身去重。只有条件数字一致、答案等价、且题干高度重合才合并改写题。
export function sameExercise(a: Signature, b: Signature) {
  if (a.stem && a.stem === b.stem) return true;
  if (
    a.numbers !== b.numbers ||
    !a.answers.some((value) => b.answers.includes(value)) ||
    Math.min(a.pairs.size, b.pairs.size) < 8
  )
    return false;
  let shared = 0;
  for (const pair of a.pairs) if (b.pairs.has(pair)) shared++;
  return (2 * shared) / (a.pairs.size + b.pairs.size) >= 0.72;
}

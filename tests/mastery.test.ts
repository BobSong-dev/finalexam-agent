import assert from "node:assert/strict";
import test from "node:test";
import { createMasteryReader, masteryLabel } from "../lib/learning/mastery";
import type { AssessmentAttempt } from "../lib/workspace-types";
import type { PracticeGrade } from "../lib/types";

const today = "2026-12-23";
const record = {
  key: "极限计算",
  title: "极限计算",
  attempts: 2,
  correct: 0,
  mastery: 0,
  due: today,
  lastPracticedAt: "2026-12-22T20:00:00Z",
};
function round(grade: PracticeGrade, courseId = "a"): AssessmentAttempt {
  return {
    id: grade,
    courseId,
    createdAt: record.lastPracticedAt,
    questionIds: ["q"],
    answers: { q: "private" },
    items: [
      {
        questionId: "q",
        knowledge: record.title,
        knowledgeKey: record.key,
        grade,
        prompt: "求极限",
        answer: "private",
        feedback: "检查左右极限",
      },
    ],
    correct: 0,
    total: 1,
    graded: grade === "pending" ? 0 : 1,
    score: 0,
  };
}
function read(assessmentAttempts: AssessmentAttempt[], data = record) {
  return createMasteryReader(
    {
      profile: { timezone: "Asia/Shanghai" },
      knowledgeMastery: {
        a: {
          极限计算: data,
          极限计算题: {
            ...record,
            key: "极限计算题",
            mastery: 80,
            attempts: 4,
            correct: 4,
            due: "2026-12-25",
          },
        },
      },
      assessmentAttempts,
    },
    today,
  );
}
test("无数据、未判分、已练零分分别处理，按学习者时区显示最近练习", () => {
  const explain = read([round("pending"), round("wrong"), round("partial", "b")]);
  assert.equal(masteryLabel(explain("b", "极限计算")), "尚无练习数据");
  const value = explain("a", "极限 计算！");
  assert.equal(value.mastery, 0);
  assert.equal(value.correctRate, 0);
  assert.equal(value.rounds, 1);
  assert.equal(value.status, "证据不足");
  assert.equal(value.lastPracticedAt, today);
  assert.equal(value.dueCount, 1);
  assert.equal(value.recentGrade, "全部答错");
  assert.equal(value.change, undefined);
  assert.ok(!JSON.stringify(value).includes("private"));
});
test("保留记录中的部分正确与重复失分有据可查，跨课程不混用", () => {
  const explain = read([round("partial"), round("partial"), round("wrong", "b")]);
  const value = explain("a", record.title);
  assert.equal(value.status, "优先补强");
  assert.equal(value.errors, 2);
  assert.equal(value.feedback, "检查左右极限");
  assert.match(value.commonMistake!, /2 题/);
  assert.match(value.next, /到期/);
});
test("课程按知识点等权，正确率按已判分题数计算，近似标题仅作兜底", () => {
  const explain = read([round("wrong")]);
  assert.equal(explain("a").mastery, 40);
  assert.equal(explain("a").correctRate, 67);
  assert.equal(explain("a").dueCount, 1);
  assert.equal(explain("a", "极限计算").topics, 1);
  assert.equal(explain("a", "极限计").topics, 2);
  assert.equal(explain("a", "导数").mastery, null);
});
test("两轮后按 60 和 80 的边界解释，未到期不提示到期", () => {
  for (const [mastery, status] of [
    [59, "优先补强"],
    [60, "需巩固"],
    [79, "需巩固"],
    [80, "已掌握"],
  ] as const) {
    const value = read([round("correct"), round("correct")], {
      ...record,
      mastery,
      correct: 2,
      due: "2026-12-24",
    })("a", record.title);
    assert.equal(value.status, status);
    assert.equal(value.dueCount, 0);
  }
});

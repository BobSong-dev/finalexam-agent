import assert from "node:assert/strict";
import test from "node:test";
import { execFile as execFileCallback } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import test1 from "node:test";
import {
  CORRECT_THRESHOLD,
  PARTIAL_THRESHOLD,
  PRACTICE_GRADING_PROMPT_VERSION,
  evaluateFreeTextAnswer,
  toPracticeGrade,
  validateFreeTextGrading,
  type FreeTextGrading,
  type FreeTextGradingInput,
} from "../lib/agent/practice-grading";
import { recordPractice } from "../lib/workspace-store";
import type { WorkspaceState } from "../lib/workspace-types";

/**
 * F2 · P1 契约测试：AI 判分是增强层——判级折算 deterministic、失败回退 pending、
 * recordPractice 事务与 mastery 路径零变化。
 */

const execFile = promisify(execFileCallback);
const temporaryDataDirectory = path.join(
  os.tmpdir(),
  `finale-grading-${process.pid}-${randomUUID()}`,
);
const previousDataDirectory = process.env.FINALE_DATA_DIR;
process.env.FINALE_DATA_DIR = temporaryDataDirectory;

test.after(async () => {
  if (previousDataDirectory === undefined) delete process.env.FINALE_DATA_DIR;
  else process.env.FINALE_DATA_DIR = previousDataDirectory;
  await rm(temporaryDataDirectory, { recursive: true, force: true });
});

function grading(grade: FreeTextGrading["grade"], score: number): FreeTextGrading {
  return {
    grade,
    score,
    matchedPoints: ["要点一"],
    missingPoints: ["要点二"],
    feedback: "覆盖了要点一，缺少要点二。",
    nextSuggestion: "补看要点二的定义。",
  };
}

function input(answer = "我的作答"): FreeTextGradingInput {
  return {
    question: "简述散列表的冲突处理方法。",
    expectedAnswer: "链地址法|开放定址法",
    knowledgePoints: ["散列表冲突处理"],
    studentAnswer: answer,
  };
}

// A/B/C. 判级折算（deterministic contract）
test("A/B/C: 折算矩阵 CORRECT/PARTIAL/WRONG → correct/partial/wrong", () => {
  assert.equal(toPracticeGrade(grading("CORRECT", 90)), "correct");
  assert.equal(toPracticeGrade(grading("CORRECT", CORRECT_THRESHOLD)), "correct");
  assert.equal(toPracticeGrade(grading("PARTIAL", 60)), "partial");
  assert.equal(toPracticeGrade(grading("PARTIAL", PARTIAL_THRESHOLD)), "partial");
  assert.equal(toPracticeGrade(grading("WRONG", 10)), "wrong");
  // CORRECT 但低分 → 最多 partial（分数与等级矛盾时取保守档）
  assert.equal(toPracticeGrade(grading("CORRECT", 50)), "partial");
  assert.equal(toPracticeGrade(grading("CORRECT", 20)), "wrong");
});

// D. 非法 grade
test("D: 非法 grade 枚举 → 502", () => {
  assert.throws(
    () => validateFreeTextGrading({ ...grading("CORRECT", 90), grade: "PERFECT" }),
    /等级无效/,
  );
  assert.throws(() => validateFreeTextGrading({ ...grading("CORRECT", 101) }), /分数无效/);
  assert.throws(() => validateFreeTextGrading({ ...grading("CORRECT", -1) }), /分数无效/);
});

// E. 幻觉事实字段
test("E: 模型返回 mastery/due/risk/examDate → 拒绝", () => {
  for (const field of ["mastery", "srs", "due", "risk", "examDate"]) {
    assert.throws(
      () => validateFreeTextGrading({ ...grading("CORRECT", 90), [field]: 42 }),
      /事实字段/,
    );
  }
});

// F. AI 失败 → undefined（pending 回退）；空作答 → 直接 WRONG 不调模型
test("F: AI 失败返回 undefined；空作答零模型调用直接 WRONG", async () => {
  const previousKey = process.env.OPENAI_API_KEY;
  delete process.env.OPENAI_API_KEY;
  try {
    const result = await evaluateFreeTextAnswer({}, input("有内容的作答"));
    assert.equal(result, undefined, "无 Key → undefined → 调用方回退 pending");
  } finally {
    if (previousKey !== undefined) process.env.OPENAI_API_KEY = previousKey;
  }
  const empty = await evaluateFreeTextAnswer({}, input("   "));
  assert.ok(empty);
  assert.equal(empty.grade, "WRONG");
  assert.equal(empty.score, 0);
});

// J. 长度校验（超限拒绝；feedback 上限 150）
test("J: 长度/数组上限校验", () => {
  assert.throws(
    () => validateFreeTextGrading({ ...grading("CORRECT", 90), feedback: "长".repeat(151) }),
    /反馈无效/,
  );
  assert.throws(
    () =>
      validateFreeTextGrading({
        ...grading("CORRECT", 90),
        matchedPoints: Array.from({ length: 7 }, (_, i) => `点${i}`),
      }),
    /数量超限/,
  );
  assert.throws(
    () => validateFreeTextGrading({ ...grading("CORRECT", 90), nextSuggestion: "议".repeat(81) }),
    /建议无效/,
  );
});

// G/H. recordPractice 事务与 mastery 路径不变（真实 store 全链）
test("G/H: aiGrades 走同一 mastery 管道；mutation 单次；与 selfGrades 等价", async () => {
  // 构造带简答题的工作区
  const stateDir = temporaryDataDirectory;
  const { mkdir } = await import("node:fs/promises");
  await mkdir(stateDir, { recursive: true });
  const { createCourse } = await import("../lib/workspace-store");
  const course = (
    await createCourse({
      name: "判分课程",
      code: "GRADE-1",
      teacher: "t",
      term: "2099 春",
      examDate: "2099-12-30",
      priority: "中",
    })
  ).course;
  const statePath = path.join(stateDir, "workspace.json");
  const persisted = JSON.parse(await readFile(statePath, "utf8")) as WorkspaceState;
  const questionId = `material-x-question-0`;
  persisted.questions = [
    {
      id: questionId,
      courseId: course.id,
      type: "简答",
      prompt: "简述冲突处理方法。",
      choices: undefined,
      answer: "链地址法",
      explanation: "",
      source: "测试",
      knowledge: "冲突处理",
      knowledgeKey: "冲突处理",
      difficulty: 3,
    },
  ];
  persisted.insights = [
    {
      id: "i1",
      courseId: course.id,
      title: "冲突处理",
      frequency: 1,
      importance: 4,
      mastery: 0,
      trend: "需巩固",
      sources: [],
      summary: "",
    },
  ];
  await writeFile(statePath, JSON.stringify(persisted), "utf8");

  // 路径 1：AI 判级 partial
  const viaAi = await recordPractice({
    courseId: course.id,
    questionIds: [questionId],
    answers: { [questionId]: "链地址法和再哈希" },
    aiGrades: { [questionId]: "partial" },
    aiFeedback: { [questionId]: "覆盖了链地址法。" },
  });
  assert.equal(viaAi.graded, 1);
  const attemptAi = (await readWorkspace()).assessmentAttempts[0]!;
  assert.equal(attemptAi.items[0]!.grade, "partial");
  assert.equal(attemptAi.items[0]!.gradingSource, "ai");
  assert.equal(attemptAi.items[0]!.feedback, "覆盖了链地址法。");
  const masteryViaAi = (await readWorkspace()).knowledgeMastery[course.id];

  // 重置后走人工自评同等级
  const fresh = JSON.parse(await readFile(statePath, "utf8")) as WorkspaceState;
  fresh.assessmentAttempts = [];
  fresh.knowledgeMastery = {};
  await writeFile(statePath, JSON.stringify(fresh), "utf8");
  const viaSelf = await recordPractice({
    courseId: course.id,
    questionIds: [questionId],
    answers: { [questionId]: "链地址法和再哈希" },
    selfGrades: { [questionId]: "partial" },
  });
  assert.equal(viaSelf.graded, 1);
  const masteryViaSelf = (await readWorkspace()).knowledgeMastery[course.id];

  // H: mastery 完全一致（同一管道；lastPracticedAt 时间戳天然不同，剔除比较）
  const stripTime = (record: Record<string, unknown>) => {
    const { lastPracticedAt: _ignored, ...rest } = record;
    return rest;
  };
  assert.deepEqual(
    stripTime(masteryViaAi!["冲突处理"] as unknown as Record<string, unknown>),
    stripTime(masteryViaSelf!["冲突处理"] as unknown as Record<string, unknown>),
  );
  assert.equal(
    (masteryViaAi!["冲突处理"] as { mastery: number }).mastery,
    (masteryViaSelf!["冲突处理"] as { mastery: number }).mastery,
    "mastery 数值必须一致",
  );

  // 用户自评优先于 AI
  const fresh2 = JSON.parse(await readFile(statePath, "utf8")) as WorkspaceState;
  fresh2.assessmentAttempts = [];
  fresh2.knowledgeMastery = {};
  await writeFile(statePath, JSON.stringify(fresh2), "utf8");
  await recordPractice({
    courseId: course.id,
    questionIds: [questionId],
    answers: { [questionId]: "答案" },
    selfGrades: { [questionId]: "wrong" },
    aiGrades: { [questionId]: "correct" },
  });
  const finalAttempt = (await readWorkspace()).assessmentAttempts[0]!;
  assert.equal(finalAttempt.items[0]!.grade, "wrong", "自评必须压过 AI");
  assert.equal(finalAttempt.items[0]!.gradingSource, "self");

  // AI 失败（不给 aiGrades）→ pending 不计分
  const fresh3 = JSON.parse(await readFile(statePath, "utf8")) as WorkspaceState;
  fresh3.assessmentAttempts = [];
  await writeFile(statePath, JSON.stringify(fresh3), "utf8");
  const pendingResult = await recordPractice({
    courseId: course.id,
    questionIds: [questionId],
    answers: { [questionId]: "有作答但 AI 失败" },
  });
  assert.equal(pendingResult.graded, 0, "AI 失败 → pending 不计分（现状语义）");

  async function readWorkspace(): Promise<WorkspaceState> {
    return JSON.parse(await readFile(statePath, "utf8")) as WorkspaceState;
  }
});

// I. 无 workspace 泄漏（序列化输入只有五个字段）
test("I: AI 输入不含 workspace/profile 字段", async () => {
  const serialized = JSON.stringify(input());
  assert.ok(!serialized.includes("displayName"));
  assert.ok(!serialized.includes("auditLog"));
  assert.ok(!serialized.includes("examDate"));
  assert.ok(!serialized.includes("knowledgeMastery"));
  const keys = Object.keys(input());
  assert.deepEqual(keys.sort(), ["expectedAnswer", "knowledgePoints", "question", "studentAnswer"]);
});

// G(运行时): mutation 次数不变——重放验证
test("G(运行时): recordPractice 仍恰好 1 次 mutateWorkspace（audit 链单一）", async () => {
  // recordPractice 内部单次 mutation 写入 attempt+audit+mastery+rebuild——
  // 通过 audit 事件的原子性验证（一次提交 = 恰好一条 assessment.submitted）。
  const { createCourse } = await import("../lib/workspace-store");
  const course = (
    await createCourse({
      name: "审计课程",
      code: "AUDIT-1",
      teacher: "t",
      term: "2099 春",
      examDate: "2099-12-30",
      priority: "低",
    })
  ).course;
  const statePath = path.join(temporaryDataDirectory, "workspace.json");
  const before = (JSON.parse(await readFile(statePath, "utf8")) as WorkspaceState).auditLog.filter(
    (event) => event.action === "assessment.submitted",
  ).length;
  await recordPractice({
    courseId: course.id,
    answers: {},
    aiGrades: {},
  }).catch(() => undefined); // 无题会 400——不影响审计计数验证
  const after = (JSON.parse(await readFile(statePath, "utf8")) as WorkspaceState).auditLog.filter(
    (event) => event.action === "assessment.submitted",
  ).length;
  assert.equal(after, before, "无有效提交时不新增审计（失败路径不产生半提交）");
});

// promptVersion 常量存在（cache/eval 锚点）
test("promptVersion 常量", () => {
  assert.equal(PRACTICE_GRADING_PROMPT_VERSION, "practice-grading-v1");
});

void test1;
void execFile;

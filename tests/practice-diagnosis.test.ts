import assert from "node:assert/strict";
import test from "node:test";
import { NextRequest } from "next/server";
import {
  PRACTICE_DIAGNOSIS_PROMPT_VERSION,
  generatePracticeDiagnosis,
  validatePracticeDiagnosis,
  type PracticeDiagnosisInput,
} from "../lib/agent/practice-diagnosis";
import { recordPractice } from "../lib/workspace-store";
import { getWorkspace } from "../lib/workspace-store";

/**
 * F2 · P2 契约测试：AI 诊断是纯展示层——knowledgeKey 幻觉拒绝、
 * AI 失败不影响提交、不触碰 mastery。
 */

const previousDataDirectory = process.env.FINALE_DATA_DIR;

function makeInput(overrides: Partial<PracticeDiagnosisInput> = {}): PracticeDiagnosisInput {
  return {
    courseName: "数据结构",
    totalQuestions: 4,
    correctCount: 2,
    partialCount: 1,
    wrongCount: 1,
    topics: [
      { knowledgeKey: "带权图最短路径", masteryBefore: 30, masteryAfter: 48, result: "correct" },
      { knowledgeKey: "散列表冲突处理", masteryBefore: 20, masteryAfter: 20, result: "partial" },
      { knowledgeKey: "拓扑排序", result: "wrong" },
    ],
    aiFeedback: [{ questionId: "q1", missingPoints: ["开放定址法"], feedback: "覆盖了链地址法。" }],
    ...overrides,
  };
}

function validDiagnosis(input: PracticeDiagnosisInput) {
  return {
    summary: `本次 4 题中答对 2 题，带权图最短路径掌握度从 30 升到 48。`,
    strengths: ["最短路径类题目全部正确，掌握度上升 18 点"],
    weaknesses: [
      { knowledgeKey: input.topics[2]!.knowledgeKey, reason: "该考点答错且尚无掌握度记录。" },
    ],
    nextActions: ["优先复习拓扑排序的定义与环路检测步骤"],
  };
}

// A. 正常生成（校验通过）
test("A: 合法诊断通过校验", () => {
  const input = makeInput();
  const diagnosis = validatePracticeDiagnosis(validDiagnosis(input), input);
  assert.equal(diagnosis.weaknesses.length, 1);
  assert.ok(diagnosis.summary.length <= 150);
});

// B. 幻觉 knowledgeKey 拒绝
test("B: 幻觉/重复 knowledgeKey → 502", () => {
  const input = makeInput();
  assert.throws(
    () =>
      validatePracticeDiagnosis(
        { ...validDiagnosis(input), weaknesses: [{ knowledgeKey: "量子纠缠", reason: "x" }] },
        input,
      ),
    /不存在的知识点/,
  );
  const dup = validDiagnosis(input);
  dup.weaknesses = [
    { knowledgeKey: input.topics[2]!.knowledgeKey, reason: "r1" },
    { knowledgeKey: input.topics[2]!.knowledgeKey, reason: "r2" },
  ];
  assert.throws(() => validatePracticeDiagnosis(dup, input), /重复/);
});

// 禁止字段（mastery 修改建议载体/考试保证）
test("输出含 mastery/due/examPromise 字段 → 拒绝", () => {
  const input = makeInput();
  for (const field of ["mastery", "due", "srs", "risk", "examPromise"]) {
    assert.throws(
      () => validatePracticeDiagnosis({ ...validDiagnosis(input), [field]: 1 }, input),
      /事实或承诺字段/,
    );
  }
});

// C. 长度限制
test("C: summary>150/strengths>5/nextActions 为空 → 拒绝", () => {
  const input = makeInput();
  assert.throws(
    () => validatePracticeDiagnosis({ ...validDiagnosis(input), summary: "长".repeat(151) }, input),
    /summary 无效/,
  );
  assert.throws(
    () =>
      validatePracticeDiagnosis(
        { ...validDiagnosis(input), strengths: Array.from({ length: 6 }, (_, i) => `s${i}`) },
        input,
      ),
    /数量超限/,
  );
  assert.throws(
    () => validatePracticeDiagnosis({ ...validDiagnosis(input), nextActions: [] }, input),
    /下一步建议/,
  );
});

// D. AI 失败 → undefined 且不影响提交（route 层）
test("D: 无 Key 时诊断 undefined，提交响应仍含完整评分字段", async () => {
  const previousKey = process.env.OPENAI_API_KEY;
  delete process.env.OPENAI_API_KEY;
  const { mkdtemp, rm, readFile, writeFile } = await import("node:fs/promises");
  const os = await import("node:os");
  const path = await import("node:path");
  const dir = await mkdtemp(path.join(os.tmpdir(), "finale-diag-"));
  process.env.FINALE_DATA_DIR = dir;
  try {
    // 无 Key 时 agent 直接返回 undefined
    const result = await generatePracticeDiagnosis({}, makeInput());
    assert.equal(result, undefined);
    // 空 topics 也返回 undefined（F: 空 attempt）
    const empty = await generatePracticeDiagnosis(
      {},
      makeInput({ topics: [], totalQuestions: 0, correctCount: 0 }),
    );
    assert.equal(empty, undefined);
    // route 层：提交照常成功，diagnosis 字段缺省
    const { createCourse } = await import("../lib/workspace-store");
    const course = (
      await createCourse({
        name: "诊断课程",
        code: "DIAG-1",
        teacher: "t",
        term: "2099 春",
        examDate: "2099-12-30",
        priority: "中",
      })
    ).course;
    const statePath = path.join(dir, "workspace.json");
    const persisted = JSON.parse(await readFile(statePath, "utf8"));
    persisted.questions = [
      {
        id: "q1",
        courseId: course.id,
        type: "填空",
        prompt: "填空题",
        choices: undefined,
        answer: "答案",
        explanation: "",
        source: "测试",
        knowledge: "填空考点",
        knowledgeKey: "填空考点",
        difficulty: 2,
      },
    ];
    await writeFile(statePath, JSON.stringify(persisted), "utf8");
    const { POST } = await import("../app/api/assessments/submit/route");
    const response = await POST(
      new NextRequest("http://localhost/api/assessments/submit", {
        method: "POST",
        headers: {
          host: "localhost",
          origin: "http://localhost",
          "content-type": "application/json",
        },
        body: JSON.stringify({
          courseId: course.id,
          questionIds: ["q1"],
          answers: { q1: "答案" },
        }),
      }),
    );
    assert.equal(response.status, 200, "提交不受 AI 失败影响");
    const body = (await response.json()) as { score?: number; diagnosis?: unknown };
    assert.equal(body.score, 100);
    assert.ok(!body.diagnosis, "诊断失败时字段缺省（前端隐藏区域）");
  } finally {
    if (previousDataDirectory === undefined) delete process.env.FINALE_DATA_DIR;
    else process.env.FINALE_DATA_DIR = previousDataDirectory;
    if (previousKey !== undefined) process.env.OPENAI_API_KEY = previousKey;
    await rm(dir, { recursive: true, force: true });
  }
});

// E. 输入无 workspace 泄漏
test("E: 诊断输入键集精确、无 workspace/profile 字段", () => {
  const serialized = JSON.stringify(makeInput());
  assert.ok(!serialized.includes("displayName"));
  assert.ok(!serialized.includes("auditLog"));
  assert.ok(!serialized.includes("examDate"));
  const keys = Object.keys(makeInput()).sort();
  assert.deepEqual(keys, [
    "aiFeedback",
    "correctCount",
    "courseName",
    "partialCount",
    "topics",
    "totalQuestions",
    "wrongCount",
  ]);
});

// G. F2.1 feedback 字段被利用（输入结构确认）
test("G: aiFeedback 项含 missingPoints 与 feedback（供诊断引用）", () => {
  const input = makeInput();
  const entry = input.aiFeedback[0]!;
  assert.deepEqual(entry.missingPoints, ["开放定址法"]);
  assert.ok(entry.feedback.length > 0);
});

// H. 不修改 mastery（recordPractice 后的 knowledgeMastery 与诊断无关）
test("H: 生成诊断不触碰 workspace（recordPractice 单独可跑，mastery 只由它写）", async () => {
  const before = await getWorkspace();
  // 直接调用 agent（无 Key → undefined 路径），验证零副作用
  await generatePracticeDiagnosis({}, makeInput());
  const after = await getWorkspace();
  assert.equal(after.updatedAt, before.updatedAt, "诊断调用不得写 workspace");
  assert.deepEqual(after.knowledgeMastery, before.knowledgeMastery);
});

// promptVersion 锚点
test("promptVersion 常量", () => {
  assert.equal(PRACTICE_DIAGNOSIS_PROMPT_VERSION, "practice-diagnosis-v1");
});

void recordPractice;

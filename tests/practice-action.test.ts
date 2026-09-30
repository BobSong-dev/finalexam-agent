import assert from "node:assert/strict";
import test from "node:test";
import { NextRequest } from "next/server";
import {
  PRACTICE_ACTION_PROMPT_VERSION,
  buildCandidateActions,
  emptyActionResult,
  generatePracticeActions,
  validatePracticeActions,
  type PracticeActionInput,
} from "../lib/agent/practice-action";
import { getWorkspace } from "../lib/workspace-store";

/**
 * F2 · P3 契约测试：行动建议 = 确定性候选 + AI 仅排序/润色。
 * knowledgeKey 幻觉、类型篡改、禁字段全部 502；AI 失败缺省不阻塞。
 */

function makeInput(overrides: Partial<PracticeActionInput> = {}): PracticeActionInput {
  return {
    practiceSummary: "本次练习 4 题，答对 2 题。",
    weakTopics: [
      { knowledgeKey: "拓扑排序", mastery: 20, wrongCount: 2, partialCount: 0 },
      { knowledgeKey: "散列表冲突处理", mastery: 55, wrongCount: 0, partialCount: 1 },
    ],
    dueTopics: ["拓扑排序"],
    candidates: buildCandidateActions(
      [
        { knowledgeKey: "拓扑排序", mastery: 20, wrongCount: 2, partialCount: 0 },
        { knowledgeKey: "散列表冲突处理", mastery: 55, wrongCount: 0, partialCount: 1 },
      ],
      ["拓扑排序"],
    ),
    ...overrides,
  };
}

function validActions(input: PracticeActionInput) {
  return {
    summary: `优先补救拓扑排序：本次答错 2 次，掌握度仅 20%。`,
    actions: input.candidates.slice(0, 2).map((candidate) => ({
      type: candidate.type,
      knowledgeKey: candidate.knowledgeKey,
      reason: candidate.evidence,
    })),
  };
}

// A. 正常生成
test("A: 合法建议通过校验", () => {
  const input = makeInput();
  const result = validatePracticeActions(validActions(input), input);
  assert.equal(result.actions.length, 2);
  assert.ok(result.summary.length <= 150);
});

// 候选生成：类型规则 + 优先级 + due 加成（deterministic contract）
test("buildCandidateActions：低掌握答错→READ_MATERIAL；partial→RETRY；due 加成排序", () => {
  const candidates = buildCandidateActions(
    [
      { knowledgeKey: "拓扑排序", mastery: 20, wrongCount: 2, partialCount: 0 },
      { knowledgeKey: "图的遍历", mastery: 50, wrongCount: 1, partialCount: 0 },
      { knowledgeKey: "散列表冲突处理", mastery: 55, wrongCount: 0, partialCount: 1 },
      { knowledgeKey: "无错的", mastery: 80, wrongCount: 0, partialCount: 0 },
    ],
    ["图的遍历"],
  );
  assert.equal(candidates.length, 3, "无错无 partial 的考点不产生候选");
  const byKey = new Map(candidates.map((item) => [item.knowledgeKey, item]));
  assert.equal(byKey.get("拓扑排序")!.type, "READ_MATERIAL");
  assert.equal(byKey.get("图的遍历")!.type, "REVIEW_KNOWLEDGE");
  assert.equal(byKey.get("散列表冲突处理")!.type, "RETRY_PRACTICE");
  // due 加成让"图的遍历"（1 错+due）超过"散列表"（0.5 partial 权重）
  assert.ok(byKey.get("图的遍历")!.priority > byKey.get("散列表冲突处理")!.priority);
  // 掌握度最低+双错的拓扑排序最优先
  assert.equal(candidates[0]!.knowledgeKey, "拓扑排序");
});

// B. knowledgeKey 幻觉拒绝
test("B: 幻觉/重复 knowledgeKey → 502", () => {
  const input = makeInput();
  assert.throws(
    () =>
      validatePracticeActions(
        {
          ...validActions(input),
          actions: [{ type: "REVIEW_KNOWLEDGE", knowledgeKey: "量子力学", reason: "x" }],
        },
        input,
      ),
    /不存在的知识点/,
  );
  const dup = validActions(input);
  if (dup.actions.length >= 2) dup.actions[1] = { ...dup.actions[0]! };
  assert.throws(() => validatePracticeActions(dup, input), /重复/);
});

// C. 非法 action 拒绝（未知 type + 类型篡改）
test("C: 未知枚举 + 更改候选类型 → 502", () => {
  const input = makeInput();
  assert.throws(
    () =>
      validatePracticeActions(
        {
          ...validActions(input),
          actions: [{ type: "DO_MAGIC", knowledgeKey: "拓扑排序", reason: "x" }],
        },
        input,
      ),
    /类型无效/,
  );
  // 候选是 READ_MATERIAL，输出改成 RETRY_PRACTICE → 篡改拒绝
  const tampered = validActions(input);
  tampered.actions = [{ type: "RETRY_PRACTICE", knowledgeKey: "拓扑排序", reason: "篡改类型" }];
  assert.throws(() => validatePracticeActions(tampered, input), /不得更改候选动作的类型/);
});

// 禁字段（mastery/plan/examPromise）
test("输出含 mastery/plan/examPromise 字段 → 拒绝", () => {
  const input = makeInput();
  for (const field of ["mastery", "due", "srs", "risk", "plan", "examPromise"]) {
    assert.throws(
      () => validatePracticeActions({ ...validActions(input), [field]: 1 }, input),
      /计划或事实字段/,
    );
  }
});

// D. 空输入（无错题）→ 确定性空建议，不调模型
test("D: 无候选时返回确定性空建议（零模型调用）", async () => {
  const empty = makeInput({ weakTopics: [], candidates: [] });
  const previousKey = process.env.OPENAI_API_KEY;
  delete process.env.OPENAI_API_KEY;
  try {
    const result = await generatePracticeActions({}, empty);
    assert.deepEqual(result, emptyActionResult());
    assert.equal(result!.actions.length, 0);
  } finally {
    if (previousKey !== undefined) process.env.OPENAI_API_KEY = previousKey;
  }
});

// E. 不修改 workspace
test("E: 生成建议不触碰 workspace", async () => {
  const before = await getWorkspace();
  await generatePracticeActions({}, makeInput()); // 无 Key → undefined 路径
  const after = await getWorkspace();
  assert.equal(after.updatedAt, before.updatedAt);
  assert.deepEqual(after.knowledgeMastery, before.knowledgeMastery);
});

// F. 与 diagnosis 联动（route 全链：提交后 diagnosis+actions 同时返回）
test("F: 提交响应同时携带 diagnosis 缺省与 actions（无 Key 环境）", async () => {
  const { mkdtemp, rm, readFile, writeFile } = await import("node:fs/promises");
  const os = await import("node:os");
  const path = await import("node:path");
  const dir = await mkdtemp(path.join(os.tmpdir(), "finale-action-"));
  const previous = process.env.FINALE_DATA_DIR;
  process.env.FINALE_DATA_DIR = dir;
  try {
    const { createCourse } = await import("../lib/workspace-store");
    const course = (
      await createCourse({
        name: "行动课程",
        code: "ACT-1",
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
        answer: "正确答案",
        explanation: "",
        source: "测试",
        knowledge: "薄弱考点",
        knowledgeKey: "薄弱考点",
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
          answers: { q1: "错误答案" },
        }),
      }),
    );
    assert.equal(response.status, 200, "提交不受 AI 失败影响");
    const body = (await response.json()) as {
      score?: number;
      diagnosis?: unknown;
      actions?: { actions: unknown[]; summary: string } | null;
    };
    assert.equal(body.score, 0);
    assert.ok(!body.diagnosis, "无 Key 时诊断缺省");
    // 有薄弱考点但 AI 失败 → actions 仍缺省（generatePracticeActions catch → undefined）
    assert.ok(!body.actions, "AI 失败时建议缺省（前端隐藏）");
  } finally {
    if (previous === undefined) delete process.env.FINALE_DATA_DIR;
    else process.env.FINALE_DATA_DIR = previous;
    await rm(dir, { recursive: true, force: true });
  }
});

// G. AI 失败 fallback（无 Key → undefined）
test("G: 无 Key 时 generatePracticeActions 返回 undefined", async () => {
  const previousKey = process.env.OPENAI_API_KEY;
  delete process.env.OPENAI_API_KEY;
  try {
    const result = await generatePracticeActions({}, makeInput());
    assert.equal(result, undefined);
  } finally {
    if (previousKey !== undefined) process.env.OPENAI_API_KEY = previousKey;
  }
});

// promptVersion 锚点
test("promptVersion 常量", () => {
  assert.equal(PRACTICE_ACTION_PROMPT_VERSION, "practice-action-v1");
});

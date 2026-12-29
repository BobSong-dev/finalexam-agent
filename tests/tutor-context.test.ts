import assert from "node:assert/strict";
import test from "node:test";
import { buildTutorContext, TUTOR_CONTEXT_MAX_BYTES } from "../lib/learning/tutor-context";
import type { WorkspaceState } from "../lib/workspace-types";
import { WORKSPACE_SCHEMA_VERSION } from "../lib/workspace-types";

/**
 * F3 · Phase 3 契约测试：Tutor Context 只组装局部证据——
 * - 有大小预算（序列化 ≤2KB，超限走确定性裁剪阶梯）；
 * - 不返回/不泄漏整个 workspace（无 email/answers/auditLog/objectKey）；
 * - 纯函数：同输入同输出；考点或课程不存在 → undefined。
 */

const TODAY = "2026-09-30";

function makeState(overrides: Partial<WorkspaceState> = {}): WorkspaceState {
  return {
    version: WORKSPACE_SCHEMA_VERSION,
    updatedAt: "2026-09-30T00:00:00.000Z",
    planSource: "schedule",
    profile: {
      id: "test",
      displayName: "",
      email: "secret@example.edu",
      school: "",
      verified: false,
      credits: 999,
      examGoal: "",
      timezone: "Asia/Shanghai",
      studyDayStart: "18:30",
    },
    courses: [
      {
        id: "course-a",
        name: "高等数学",
        code: "MATH101",
        teacher: "t",
        term: "2026 秋",
        examDate: "2026-10-10",
        priority: "高",
        mastery: 30,
        highFrequencyWeight: 0.6,
        color: "#000",
      },
    ],
    availability: [{ date: TODAY, minutes: 120 }],
    materials: [],
    insights: [
      {
        id: "insight-limits",
        courseId: "course-a",
        title: "极限计算",
        frequency: 3,
        importance: 5,
        mastery: 25,
        trend: "高频",
        sources: ["期末试卷A.pdf · 第3页", "课程讲义B · 第2章 极限"],
        summary: "极限的左右极限、夹逼准则与洛必达法则。",
      },
    ],
    questions: [],
    tasks: [],
    sharedMaterials: [],
    ledger: [],
    documentAnalyses: {},
    courseSyntheses: {},
    assessmentAttempts: [
      // 最新在前（store unshift 语义）。
      {
        id: "attempt-2",
        courseId: "course-a",
        questionIds: ["q0"],
        answers: { q0: "SECRET-ANSWER-NEW" },
        items: [
          {
            questionId: "q0",
            knowledgeKey: "极限计算",
            knowledge: "极限计算",
            prompt: "求 x→0 时 sin x / x 的极限",
            answer: "1",
            grade: "partial",
            feedback: "结论对，但缺少夹逼说明。",
          },
        ],
        correct: 0,
        total: 1,
        graded: 1,
        score: 50,
        createdAt: "2026-09-29T10:00:00.000Z",
      },
      {
        id: "attempt-1",
        courseId: "course-a",
        questionIds: ["q0"],
        answers: { q0: "SECRET-ANSWER-OLD" },
        items: [
          {
            questionId: "q0",
            knowledgeKey: "极限计算",
            knowledge: "极限计算",
            prompt: "求 x→0 时 sin x / x 的极限",
            answer: "1",
            grade: "wrong",
          },
          {
            questionId: "q1",
            knowledgeKey: "链式法则",
            knowledge: "链式法则",
            prompt: "无关题目",
            answer: "x",
            grade: "correct",
          },
        ],
        correct: 1,
        total: 2,
        graded: 2,
        score: 50,
        createdAt: "2026-09-20T10:00:00.000Z",
      },
    ],
    knowledgeMastery: {},
    practiceSessions: [],
    auditLog: [
      {
        id: "audit-1",
        action: "assessment.submitted",
        resource: "course-a",
        createdAt: "2026-09-29T10:00:00.000Z",
      },
    ],
    sharedMaterialRecords: [],
    sharedReports: [],
    unlockGrants: [],
    otpChallenges: [],
    missedTasks: [],
    processingJobs: [],
    processingErrors: [],
    hiddenInsights: [],
    answerOverrides: {},
    learningProfile: {
      updatedAt: "2026-09-29T00:00:00.000Z",
      promptVersion: "learning-profile-v1",
      inputFingerprint: "f".repeat(64),
      narrative:
        "近 28 天练习集中在极限与求导：链式法则较扎实，极限计算仍薄弱且已到复习期，整体在提升。",
      strengths: [{ knowledgeKey: "链式法则", title: "链式法则", note: "掌握度 80 分档。" }],
      weaknesses: [{ knowledgeKey: "极限计算", title: "极限计算", note: "掌握度 20 分档。" }],
      commonMistakes: [
        { knowledgeKey: "极限计算", title: "极限计算", note: "缺少夹逼与左右极限讨论。" },
      ],
      learningStyleNotes: ["自评偏高。"],
    },
    ...overrides,
  };
}

test("Tutor 使用已判分记录解释掌握度，忽略过期的卡片百分比", () => {
  const state = makeState({
    knowledgeMastery: {
      "course-a": {
        极限计算: {
          key: "极限计算",
          title: "极限计算",
          mastery: 18,
          attempts: 2,
          correct: 0,
          due: TODAY,
        },
      },
    },
  });
  const block = buildTutorContext(state, "insight-limits", TODAY)!.insight;
  assert.equal(block.mastery, 18);
  assert.equal(block.practice.recentGrade, "部分正确");
  assert.equal(block.practice.dueCount, 1);
  assert.equal(block.practice.status, "优先补强");
  assert.equal(buildTutorContext(makeState(), "insight-limits", TODAY)!.insight.mastery, null);
});
// ── 基本组装 ─────────────────────────────────────────────────────────

test("正常数据：五块齐备，masteryHistory 时间正序、只含匹配考点", () => {
  const context = buildTutorContext(makeState(), "insight-limits", TODAY);
  assert.ok(context);
  assert.equal(context.insight.id, "insight-limits");
  assert.equal(context.insight.courseName, "高等数学");
  assert.equal(context.insight.daysToExam, 10);
  // 时间正序：旧 → 新；链式法则的 item 不进入该考点的历史。
  assert.deepEqual(
    context.masteryHistory.map((entry) => entry.grade),
    ["wrong", "partial"],
  );
  assert.deepEqual(
    context.masteryHistory.map((entry) => entry.date),
    ["2026-09-20", "2026-09-29"],
  );
  // 最近错误按新 → 旧排列：最新 partial（带反馈快照）在前，旧 wrong 在后。
  assert.equal(context.recentMistakes.length, 2);
  assert.equal(context.recentMistakes[0].grade, "partial");
  assert.equal(context.recentMistakes[0].feedback, "结论对，但缺少夹逼说明。");
  assert.equal(context.recentMistakes[1].grade, "wrong");
  assert.equal(context.recentMistakes[1].feedback, undefined);
  assert.ok(context.learningProfile);
  assert.equal(context.learningProfile.weaknesses[0], "极限计算");
  // 风险摘要点来自确定性引擎（该课程考试 10 天内 + 掌握度低 → 至少一条）。
  assert.ok(context.riskSummary.length >= 1);
  assert.ok(context.riskSummary.every((risk) => risk.severity !== "INFO"));
  assert.ok(context.budget.bytes > 0);
  // F4：sources 是 citation 的合法集合——sourceId 为确定性哈希，标签为真实来源串。
  assert.equal(context.sources.length, 2);
  assert.ok(context.sources.every((source) => /^src-[0-9a-f]{10}$/.test(source.sourceId)));
  assert.deepEqual(context.sources.map((source) => source.label).sort(), [
    "期末试卷A.pdf · 第3页",
    "课程讲义B · 第2章 极限",
  ]);
});

test("考点不存在 / 课程已删除 → undefined", () => {
  assert.equal(buildTutorContext(makeState(), "no-such-insight", TODAY), undefined);
  const orphan = makeState({
    insights: [{ ...makeState().insights[0], id: "insight-orphan", courseId: "course-deleted" }],
  });
  assert.equal(buildTutorContext(orphan, "insight-orphan", TODAY), undefined);
});

// ── 无 workspace 泄漏 ────────────────────────────────────────────────

test("输出不含 workspace 敏感字段：无 email/answers/auditLog/objectKey", () => {
  const context = buildTutorContext(makeState(), "insight-limits", TODAY);
  assert.ok(context);
  const serialized = JSON.stringify(context);
  for (const banned of [
    "secret@example.edu",
    "SECRET-ANSWER",
    "audit-1",
    "assessment.submitted",
    "objectKey",
    "credits",
    "apiKey",
  ]) {
    assert.ok(!serialized.includes(banned), `tutor context 不应泄漏 ${banned}`);
  }
  // 顶层键封闭：只有约定的块（+budget/evidence），没有 workspace 字段混入。
  assert.deepEqual(Object.keys(context).sort(), [
    "budget",
    "evidence",
    "insight",
    "learningProfile",
    "masteryHistory",
    "recentMistakes",
    "riskSummary",
    "sources",
  ]);
});

// ── 大小预算 ─────────────────────────────────────────────────────────

test("大小预算：超大 summary/title + 大量历史 → 序列化仍 ≤2KB（阶梯裁剪）", () => {
  const hostile = makeState({
    insights: [
      {
        ...makeState().insights[0],
        title: "极限计算（超长标题）".repeat(30),
        summary: "超长摘要".repeat(1000),
      },
    ],
    learningProfile: {
      ...makeState().learningProfile!,
      narrative: "画像叙事".repeat(500),
    },
  });
  // 追加 40 个历史条目（4 个 attempt × 10 items）。
  hostile.assessmentAttempts = Array.from({ length: 20 }, (_, index) => ({
    id: `bulk-${index}`,
    courseId: "course-a",
    questionIds: [],
    answers: {},
    items: Array.from({ length: 10 }, (_, item) => ({
      questionId: `q${item}`,
      knowledgeKey: "极限计算",
      knowledge: "极限计算",
      prompt: "求极限的题目题干占位文本",
      answer: "1",
      grade: "wrong",
    })),
    correct: 0,
    total: 10,
    graded: 10,
    score: 0,
    createdAt: `2026-09-${String(1 + (index % 28)).padStart(2, "0")}T10:00:00.000Z`,
  }));
  const context = buildTutorContext(hostile, hostile.insights[0].id, TODAY);
  assert.ok(context);
  const bytes = Buffer.byteLength(JSON.stringify(context), "utf8");
  assert.ok(bytes <= TUTOR_CONTEXT_MAX_BYTES, `实际 ${bytes} 字节超过预算`);
  assert.ok(context.masteryHistory.length <= 10);
  assert.ok(context.recentMistakes.length <= 3);
  // 锚点块永远存在（哪怕被截短）。
  assert.ok(context.insight.title.length);
});

// ── 纯函数 ───────────────────────────────────────────────────────────

test("纯函数：同输入两次调用 deepEqual；输入 state 不被修改", () => {
  const state = makeState();
  const before = JSON.stringify(state);
  const first = buildTutorContext(state, "insight-limits", TODAY);
  const second = buildTutorContext(state, "insight-limits", TODAY);
  assert.deepEqual(first, second);
  assert.equal(JSON.stringify(state), before);
});

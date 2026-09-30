import assert from "node:assert/strict";
import test from "node:test";
import { deriveLearningSignals } from "../lib/learning/learning-signals";
import type { WorkspaceState } from "../lib/workspace-types";
import { WORKSPACE_SCHEMA_VERSION } from "../lib/workspace-types";

/**
 * F3 · Phase 1 契约测试：学习信号派生层必须完全确定性（同输入同输出）、
 * 只读事实（deep-freeze 下不炸且状态不变）、对 NaN mastery 防御。
 */

const TODAY = "2026-09-30";

function makeCourse(overrides: Partial<WorkspaceState["courses"][number]> = {}) {
  return {
    id: "course-a",
    name: "高等数学",
    code: "MATH101",
    teacher: "t",
    term: "2026 秋",
    examDate: "2026-12-30",
    priority: "中" as const,
    mastery: 0,
    highFrequencyWeight: 0.5,
    color: "#000",
    ...overrides,
  };
}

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
      credits: 0,
      examGoal: "",
      timezone: "Asia/Shanghai",
      studyDayStart: "18:30",
    },
    courses: [makeCourse()],
    availability: [],
    materials: [],
    insights: [],
    questions: [],
    tasks: [],
    sharedMaterials: [],
    ledger: [],
    documentAnalyses: {},
    courseSyntheses: {},
    assessmentAttempts: [],
    knowledgeMastery: {},
    practiceSessions: [],
    auditLog: [],
    sharedMaterialRecords: [],
    sharedReports: [],
    unlockGrants: [],
    otpChallenges: [],
    missedTasks: [],
    processingJobs: [],
    processingErrors: [],
    hiddenInsights: [],
    answerOverrides: {},
    ...overrides,
  };
}

function mastery(
  key: string,
  title: string,
  value: number,
  attempts: number,
  extra: Partial<WorkspaceState["knowledgeMastery"][string][string]> = {},
) {
  return { key, title, mastery: value, attempts, correct: 0, ...extra };
}

function attempt(
  createdAt: string,
  items: Array<{
    knowledgeKey: string;
    knowledge: string;
    grade: "correct" | "partial" | "wrong" | "pending";
    feedback?: string;
  }>,
  extra: Partial<WorkspaceState["assessmentAttempts"][number]> = {},
) {
  const correct = items.filter((item) => item.grade === "correct").length;
  const graded = items.filter((item) => item.grade !== "pending").length;
  return {
    id: `attempt-${createdAt}-${items.length}`,
    courseId: "course-a",
    questionIds: items.map((_, index) => `q${index}`),
    answers: {},
    items: items.map((item, index) => ({
      questionId: `q${index}`,
      knowledgeKey: item.knowledgeKey,
      knowledge: item.knowledge,
      prompt: `${item.knowledge}的题目`,
      answer: "作答",
      grade: item.grade,
      ...(item.feedback ? { feedback: item.feedback } : {}),
    })),
    correct,
    total: items.length,
    graded,
    score: graded ? Math.round((correct / graded) * 100) : 0,
    createdAt,
    ...extra,
  };
}

function deepFreeze<T>(value: T): T {
  if (value && typeof value === "object") {
    for (const key of Object.keys(value as Record<string, unknown>)) {
      deepFreeze((value as Record<string, unknown>)[key]);
    }
    Object.freeze(value);
  }
  return value;
}

// ── 空数据 ───────────────────────────────────────────────────────────

test("空数据：全部信号为空态，不产生任何凭空数值", () => {
  const signals = deriveLearningSignals(makeState(), TODAY);
  assert.deepEqual(signals.knowledgeStrengths, []);
  assert.deepEqual(signals.knowledgeWeaknesses, []);
  assert.deepEqual(signals.mistakePatterns, []);
  assert.equal(signals.confidenceCalibration.sampleSize, 0);
  assert.equal(signals.confidenceCalibration.summary, "insufficient-data");
  assert.equal(signals.studyRhythm.frequency, "inactive");
  assert.equal(signals.studyRhythm.lastStudyDate, null);
  assert.equal(signals.studyRhythm.activeDays, 0);
  assert.equal(signals.reviewBurden.overdueCount, 0);
  assert.equal(signals.reviewBurden.dueSoonCount, 0);
  assert.equal(signals.trendWindows.overall, "insufficient-data");
  assert.equal(signals.trendWindows.windowAttempts, 0);
});

// ── 优势 / 薄弱点阈值 ────────────────────────────────────────────────

test("优势：mastery>=70 且 attempts>=3；薄弱点：mastery<40 且 attempts>=1", () => {
  const state = makeState({
    knowledgeMastery: {
      "course-a": {
        strong: mastery("strong", "洛必达法则", 85, 4),
        stronger: mastery("stronger", "链式法则", 92, 6),
        weak: mastery("weak", "极限计算", 25, 2, { due: "2026-09-20" }),
        weak_but_unpracticed: mastery("weak_but_unpracticed", "泰勒展开", 10, 0),
        middle: mastery("middle", "积分换元", 65, 5),
      },
    },
  });
  const signals = deriveLearningSignals(state, TODAY);
  assert.deepEqual(
    signals.knowledgeStrengths.map((entry) => entry.knowledgeKey),
    ["stronger", "strong"],
  );
  assert.deepEqual(
    signals.knowledgeWeaknesses.map((entry) => entry.knowledgeKey),
    ["weak"],
  );
  assert.equal(signals.knowledgeWeaknesses[0].due, "2026-09-20");
  assert.equal(signals.knowledgeStrengths[0].mastery, 92);
});

test("NaN / 非数字 mastery：直接跳过，不污染任何输出", () => {
  const state = makeState({
    knowledgeMastery: {
      "course-a": {
        nan: { key: "nan", title: "坏数据", mastery: Number.NaN, attempts: 3, correct: 0 },
        infinite: {
          key: "infinite",
          title: "坏数据2",
          mastery: Number.POSITIVE_INFINITY,
          attempts: 2,
          correct: 0,
        },
      },
    },
  });
  const signals = deriveLearningSignals(state, TODAY);
  assert.deepEqual(signals.knowledgeStrengths, []);
  assert.deepEqual(signals.knowledgeWeaknesses, []);
  // 全量输出中不允许出现 NaN / Infinity 序列化痕迹。
  assert.ok(!/NaN|Infinity/.test(JSON.stringify(signals)));
});

// ── 错题模式 ─────────────────────────────────────────────────────────

test("错题模式：按 knowledgeKey 聚合 wrong/partial，保留最近反馈", () => {
  const state = makeState({
    assessmentAttempts: [
      // store 内最新在前（unshift）。
      attempt("2026-09-29T10:00:00.000Z", [
        {
          knowledgeKey: "极限计算",
          knowledge: "极限计算",
          grade: "wrong",
          feedback: "未讨论左右极限。",
        },
        { knowledgeKey: "链式法则", knowledge: "链式法则", grade: "partial" },
      ]),
      attempt("2026-09-20T10:00:00.000Z", [
        { knowledgeKey: "极限计算", knowledge: "极限计算", grade: "wrong", feedback: "旧反馈" },
      ]),
      attempt("2026-09-10T10:00:00.000Z", [
        { knowledgeKey: "积分换元", knowledge: "积分换元", grade: "correct" },
      ]),
    ],
  });
  const signals = deriveLearningSignals(state, TODAY);
  assert.equal(signals.mistakePatterns.length, 2);
  const limits = signals.mistakePatterns[0];
  assert.equal(limits.knowledgeKey, "极限计算");
  assert.equal(limits.wrongCount, 2);
  assert.equal(limits.partialCount, 0);
  assert.equal(limits.lastSeenAt, "2026-09-29T10:00:00.000Z");
  assert.equal(limits.latestFeedback, "未讨论左右极限。");
  const chain = signals.mistakePatterns[1];
  assert.equal(chain.partialCount, 1);
  assert.equal(chain.wrongCount, 0);
});

// ── 信心校准 ─────────────────────────────────────────────────────────

test("信心校准：自评 5 全错 → overconfident；自评 1 全对 → underconfident", () => {
  const over = deriveLearningSignals(
    makeState({
      assessmentAttempts: [
        attempt(
          "2026-09-28T10:00:00.000Z",
          [{ knowledgeKey: "极限计算", knowledge: "极限计算", grade: "wrong" }],
          { selfRating: 5, score: 0 },
        ),
        attempt(
          "2026-09-27T10:00:00.000Z",
          [{ knowledgeKey: "极限计算", knowledge: "极限计算", grade: "wrong" }],
          { selfRating: 5, score: 0 },
        ),
        attempt(
          "2026-09-26T10:00:00.000Z",
          [{ knowledgeKey: "链式法则", knowledge: "链式法则", grade: "partial" }],
          { selfRating: 5, score: 50 },
        ),
      ],
    }),
    TODAY,
  );
  assert.equal(over.confidenceCalibration.summary, "overconfident");
  assert.equal(over.confidenceCalibration.sampleSize, 3);
  assert.ok(over.confidenceCalibration.examples.length >= 1);
  assert.equal(over.confidenceCalibration.examples[0].kind, "over");

  const under = deriveLearningSignals(
    makeState({
      assessmentAttempts: [
        attempt(
          "2026-09-28T10:00:00.000Z",
          [{ knowledgeKey: "极限计算", knowledge: "极限计算", grade: "correct" }],
          { selfRating: 1, score: 100 },
        ),
        attempt(
          "2026-09-27T10:00:00.000Z",
          [{ knowledgeKey: "极限计算", knowledge: "极限计算", grade: "correct" }],
          { selfRating: 1, score: 100 },
        ),
        attempt(
          "2026-09-26T10:00:00.000Z",
          [{ knowledgeKey: "链式法则", knowledge: "链式法则", grade: "correct" }],
          { selfRating: 1, score: 100 },
        ),
      ],
    }),
    TODAY,
  );
  assert.equal(under.confidenceCalibration.summary, "underconfident");
  assert.equal(under.confidenceCalibration.examples[0].kind, "under");
});

// ── 学习节奏 ─────────────────────────────────────────────────────────

test("学习节奏：窗口内日期去重、任务完成计次、频率分档", () => {
  const attempts = [3, 2, 1].map((offset) =>
    attempt(`2026-09-${String(30 - offset).padStart(2, "0")}T09:00:00.000Z`, [
      { knowledgeKey: "极限计算", knowledge: "极限计算", grade: "correct" },
    ]),
  );
  const state = makeState({
    assessmentAttempts: attempts,
    auditLog: [
      {
        id: "a1",
        action: "task.completed",
        resource: "workspace",
        createdAt: "2026-09-26T12:00:00.000Z",
      },
      {
        id: "a2",
        action: "task.completed",
        resource: "workspace",
        createdAt: "2025-01-01T12:00:00.000Z",
      },
      {
        id: "a3",
        action: "assessment.submitted",
        resource: "course-a",
        createdAt: "2026-09-27T12:00:00.000Z",
      },
    ],
    missedTasks: [
      {
        id: "m1",
        courseId: "course-a",
        date: "2026-09-25",
        start: "18:30",
        duration: 30,
        title: "复习",
        type: "复习",
        status: "已错过",
        reason: "",
      },
    ],
  });
  const rhythm = deriveLearningSignals(state, TODAY).studyRhythm;
  // 练习日 {27,28,29} + 任务完成日 26（去重后 4 天）；窗口外的 2025 年不计。
  assert.equal(rhythm.activeDays, 4);
  assert.equal(rhythm.practiceCount, 3);
  assert.equal(rhythm.completedTasks, 1);
  assert.equal(rhythm.missedTasks, 1);
  assert.equal(rhythm.frequency, "sparse");
  assert.equal(rhythm.lastStudyDate, "2026-09-29");
});

// ── 复习负担 ─────────────────────────────────────────────────────────

test("复习负担：过期 / 3 天内到期 / 窗口外三档", () => {
  const state = makeState({
    knowledgeMastery: {
      "course-a": {
        overdue: mastery("overdue", "过期考点", 50, 2, { due: "2026-09-29" }),
        today: mastery("today", "今天到期", 50, 2, { due: TODAY }),
        soon: mastery("soon", "即将到期", 50, 2, { due: "2026-10-02" }),
        later: mastery("later", "远期", 50, 2, { due: "2026-10-10" }),
        unpracticed_due: mastery("unpracticed_due", "没练过", 0, 0, { due: "2026-09-01" }),
      },
    },
  });
  const burden = deriveLearningSignals(state, TODAY).reviewBurden;
  assert.equal(burden.overdueCount, 2); // overdue + today（due <= today）
  assert.equal(burden.dueSoonCount, 1); // soon（today < due <= today+3）
});

// ── 趋势窗口 ─────────────────────────────────────────────────────────

test("趋势：旧弱新强 → improving（含逐知识点 delta）；旧强新弱 → declining", () => {
  const improving = deriveLearningSignals(
    makeState({
      assessmentAttempts: [
        attempt("2026-09-29T10:00:00.000Z", [
          { knowledgeKey: "极限计算", knowledge: "极限计算", grade: "correct" },
        ]),
        attempt("2026-09-20T10:00:00.000Z", [
          { knowledgeKey: "极限计算", knowledge: "极限计算", grade: "wrong" },
        ]),
      ],
    }),
    TODAY,
  );
  assert.equal(improving.trendWindows.overall, "improving");
  assert.deepEqual(
    improving.trendWindows.improving.map((entry) => entry.knowledgeKey),
    ["极限计算"],
  );
  assert.equal(improving.trendWindows.improving[0].delta, 1);

  const declining = deriveLearningSignals(
    makeState({
      assessmentAttempts: [
        attempt("2026-09-29T10:00:00.000Z", [
          { knowledgeKey: "极限计算", knowledge: "极限计算", grade: "wrong" },
        ]),
        attempt("2026-09-20T10:00:00.000Z", [
          { knowledgeKey: "极限计算", knowledge: "极限计算", grade: "correct" },
        ]),
      ],
    }),
    TODAY,
  );
  assert.equal(declining.trendWindows.overall, "declining");
  assert.deepEqual(
    declining.trendWindows.declining.map((entry) => entry.knowledgeKey),
    ["极限计算"],
  );
});

// ── 纯函数契约 ───────────────────────────────────────────────────────

test("纯函数：deep-freeze 输入不炸、状态不变、同输入两次输出 deepEqual", () => {
  const state = makeState({
    knowledgeMastery: {
      "course-a": {
        weak: mastery("weak", "极限计算", 25, 2, { due: "2026-09-20" }),
        strong: mastery("strong", "链式法则", 85, 4),
      },
    },
    assessmentAttempts: [
      attempt("2026-09-29T10:00:00.000Z", [
        { knowledgeKey: "极限计算", knowledge: "极限计算", grade: "wrong", feedback: "f" },
      ]),
    ],
  });
  const before = JSON.stringify(state);
  const frozen = deepFreeze(structuredClone(state));
  const first = deriveLearningSignals(frozen, TODAY);
  const second = deriveLearningSignals(frozen, TODAY);
  assert.deepEqual(first, second);
  assert.equal(JSON.stringify(state), before);
  // 派生结果同样与未冻结输入一致（证明不依赖输入的可变性）。
  assert.deepEqual(deriveLearningSignals(state, TODAY), first);
});

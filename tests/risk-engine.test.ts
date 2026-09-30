import assert from "node:assert/strict";
import test from "node:test";
import { computeStudyRisks, type StudyRisk } from "../lib/agent/risk";
import type { WorkspaceState } from "../lib/workspace-types";
import { WORKSPACE_SCHEMA_VERSION } from "../lib/workspace-types";

/**
 * F1 · R1 契约测试：风险引擎必须完全确定性——同 (state, today) 同输出。
 * fixture 只构造引擎真正读取的字段（其余走 WorkspaceState 类型必填项的最小值）。
 */

const TODAY = "2026-09-30";

function makeCourse(overrides: Partial<WorkspaceState["courses"][number]> = {}) {
  return {
    id: "course-a",
    name: "课程A",
    code: "A101",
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
      email: "",
      school: "",
      verified: false,
      credits: 0,
      examGoal: "",
      timezone: "Asia/Shanghai",
      studyDayStart: "18:30",
    },
    courses: [makeCourse()],
    availability: Array.from({ length: 7 }, (_, index) => ({
      date: `2026-09-${30 + index > 9 ? "30" : `0${30 + index}`}`,
      minutes: 120,
    })).map((day, index) => ({ date: shift(TODAY, index), minutes: 120 })),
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

function shift(date: string, offset: number): string {
  const value = new Date(`${date}T00:00:00.000Z`);
  value.setUTCDate(value.getUTCDate() + offset);
  return value.toISOString().slice(0, 10);
}

function insight(title: string, importance: number, courseId = "course-a") {
  return {
    id: `i-${title}`,
    courseId,
    title,
    frequency: 1,
    importance,
    mastery: 0,
    trend: "需巩固" as const,
    sources: [],
    summary: "",
  };
}

function task(overrides: Partial<WorkspaceState["tasks"][number]> = {}) {
  return {
    id: "t1",
    courseId: "course-a",
    date: TODAY,
    start: "18:30",
    duration: 45,
    title: "复习",
    type: "复习" as const,
    status: "待完成" as const,
    reason: "",
    ...overrides,
  };
}

function riskOf(risks: StudyRisk[], type: string): StudyRisk | undefined {
  return risks.find((risk) => risk.type === type);
}

// ── 1. 完全无风险 ─────────────────────────────────────────────
test("无课程/无任务/无考点 → 零风险", () => {
  const report = computeStudyRisks(makeState({ courses: [] }), TODAY);
  assert.deepEqual(report.risks, []);
  assert.deepEqual(report.courseSeverity, {});
});

// ── 2-6. S1 考试临近各档 ──────────────────────────────────────
test("S1 daysToExam=30：刚进入窗口，低分（无练习→weakness 0.6）", () => {
  const state = makeState({ courses: [makeCourse({ examDate: shift(TODAY, 30) })] });
  const risk = riskOf(computeStudyRisks(state, TODAY).risks, "EXAM_DEADLINE_RISK");
  // urgency=0, weakness=0.6 → 0.24*100=24 → 低于 35 不产出
  assert.equal(risk, undefined);
});

test("S1 daysToExam=14：MEDIUM 或以上", () => {
  const state = makeState({ courses: [makeCourse({ examDate: shift(TODAY, 14) })] });
  const risk = riskOf(computeStudyRisks(state, TODAY).risks, "EXAM_DEADLINE_RISK");
  // urgency=16/30≈0.533, weakness=0.6 → (0.32+0.24)*100=56 → HIGH
  assert.ok(risk);
  assert.equal(risk!.severity, "HIGH");
  assert.equal(risk!.score, 56);
  assert.equal(risk!.metrics.practiceAttempts, 0);
});

test("S1 daysToExam=7：更高分", () => {
  const state = makeState({ courses: [makeCourse({ examDate: shift(TODAY, 7) })] });
  const risk = riskOf(computeStudyRisks(state, TODAY).risks, "EXAM_DEADLINE_RISK");
  // urgency=23/30, weakness=0.6 → (0.46+0.24)*100=70 → HIGH
  assert.ok(risk);
  assert.equal(risk!.severity, "HIGH");
  assert.equal(risk!.score, 70);
});

test("S1 daysToExam=3：CRITICAL", () => {
  const state = makeState({ courses: [makeCourse({ examDate: shift(TODAY, 3) })] });
  const risk = riskOf(computeStudyRisks(state, TODAY).risks, "EXAM_DEADLINE_RISK");
  // urgency=27/30=0.9, weakness=0.6 → (0.54+0.24)*100=78
  assert.ok(risk);
  assert.equal(risk!.severity, "CRITICAL");
  assert.equal(risk!.score, 78);
});

test("S1 daysToExam=0：考试当天仍触发（最高 urgency）", () => {
  const state = makeState({ courses: [makeCourse({ examDate: TODAY })] });
  const risk = riskOf(computeStudyRisks(state, TODAY).risks, "EXAM_DEADLINE_RISK");
  assert.ok(risk);
  // urgency=1, weakness=0.6 → (0.6 + 0.24)*100 = 84 → CRITICAL（≥75）
  assert.equal(risk!.score, 84);
  assert.equal(risk!.severity, "CRITICAL");
});

// ── 7-8. 考试已过 ────────────────────────────────────────────
test("考试已过 → INFO 通知 + 抑制 S1-S4", () => {
  const state = makeState({
    courses: [makeCourse({ examDate: shift(TODAY, -17), mastery: 10 })],
    missedTasks: Array.from({ length: 5 }, (_, i) =>
      task({ id: `m${i}`, status: "已错过" as const }),
    ),
    insights: Array.from({ length: 5 }, (_, i) => insight(`点${i}`, 5)),
  });
  const report = computeStudyRisks(state, TODAY);
  const passed = riskOf(report.risks, "EXAM_PASSED");
  assert.ok(passed);
  assert.equal(passed!.severity, "INFO");
  assert.equal(passed!.score, 0);
  assert.equal(passed!.suggestedAction, "NONE");
  assert.equal(passed!.metrics.daysSinceExam, 17);
  // S1-S4 全部被抑制
  assert.equal(riskOf(report.risks, "EXAM_DEADLINE_RISK"), undefined);
  assert.equal(riskOf(report.risks, "PLAN_FALLING_BEHIND"), undefined);
  assert.equal(riskOf(report.risks, "HIGH_STAKES_UNPRACTICED"), undefined);
  // INFO 不进入 courseSeverity
  assert.deepEqual(report.courseSeverity, {});
});

// ── 9-11. mastery / practice ──────────────────────────────────
test("mastery 很低且练习充足 → weakness 取真实值", () => {
  const state = makeState({
    courses: [makeCourse({ examDate: shift(TODAY, 7), mastery: 10 })],
    assessmentAttempts: [
      {
        id: "a1",
        courseId: "course-a",
        questionIds: [],
        answers: {},
        items: [],
        correct: 1,
        total: 1,
        graded: 1,
        score: 100,
        createdAt: "2026-09-29T00:00:00Z",
      },
      {
        id: "a2",
        courseId: "course-a",
        questionIds: [],
        answers: {},
        items: [],
        correct: 0,
        total: 1,
        graded: 1,
        score: 0,
        createdAt: "2026-09-28T00:00:00Z",
      },
    ],
  });
  const risk = riskOf(computeStudyRisks(state, TODAY).risks, "EXAM_DEADLINE_RISK");
  // urgency=23/30≈0.7667, weakness=0.9 → (0.46+0.36)*100=82
  assert.ok(risk);
  assert.equal(risk!.score, 82);
  assert.equal(risk!.metrics.practiceAttempts, 2);
});

test("0 practice → weakness 固定 0.6", () => {
  const state = makeState({ courses: [makeCourse({ examDate: shift(TODAY, 14), mastery: 90 })] });
  const risk = riskOf(computeStudyRisks(state, TODAY).risks, "EXAM_DEADLINE_RISK");
  // mastery 90 但无练习 → weakness 仍 0.6 → 56
  assert.ok(risk);
  assert.equal(risk!.score, 56);
});

// ── 12-14. S2 miss ratio ─────────────────────────────────────
test("miss 未达阈值（1 miss）→ 不触发", () => {
  const state = makeState({
    courses: [makeCourse({ examDate: shift(TODAY, 60) })],
    missedTasks: [task({ id: "m1", status: "已错过" as const })],
  });
  assert.equal(riskOf(computeStudyRisks(state, TODAY).risks, "PLAN_FALLING_BEHIND"), undefined);
});

test("miss ratio 达阈值 → 触发且分数为中间值（round-precedence 回归）", () => {
  // 3 missed / 1 done：ratio=0.75, min(1,0.3)*0.5+0.75*0.5=0.525 → 53（<55 MEDIUM 边界下不触发？）
  // 53 < 55 → MEDIUM 不触发？不对——53 ≥ 35 是 MEDIUM。再核对：min(1, 3/10)=0.3 → 0.15 + 0.375 = 0.525 → 53 → MEDIUM
  const state = makeState({
    courses: [makeCourse({ examDate: shift(TODAY, 60) })],
    missedTasks: [
      task({ id: "m1", status: "已错过" as const }),
      task({ id: "m2", status: "已错过" as const }),
      task({ id: "m3", status: "已错过" as const }),
    ],
    tasks: [task({ status: "已完成" as const })],
  });
  const risk = riskOf(computeStudyRisks(state, TODAY).risks, "PLAN_FALLING_BEHIND");
  assert.ok(risk);
  assert.equal(risk!.score, 53); // 中间值，非 0/100
  assert.equal(risk!.severity, "MEDIUM");
});

test("S2 中间值矩阵（round precedence 防回归）", () => {
  // 逐档精确断言（防 round 优先级 bug 回归——0/100 之外必须能出现 43/50/75 等值）：
  const cases: Array<{ missed: number; done: number; expected: number }> = [
    // min(1,m/10)*0.5 + ratio*0.5，×100 后 round：
    { missed: 2, done: 4, expected: 42 }, // .1 + (2/6)*.5=.1+.1667=.2667→27? 重算见下
  ];
  // 精确手算（避免注释与断言漂移）：
  // missed=2,done=4: min=.2→.1; ratio=2/6=.3333→.1667; 合计 .2667 → 27（<35 不触发）
  // missed=3,done=1: min=.3→.15; ratio=.75→.375; 合计 .525 → 53
  // missed=4,done=4: min=.4→.2; ratio=.5→.25;  合计 .45  → 45
  // missed=5,done=5: min=.5→.25; ratio=.5→.25; 合计 .5   → 50
  // missed=8,done=0: min=.8→.4;  ratio=1→.5;   合计 .9   → 90
  const exact: Array<{ missed: number; done: number; expected: number; triggers: boolean }> = [
    { missed: 2, done: 4, expected: 27, triggers: false },
    { missed: 3, done: 1, expected: 53, triggers: true },
    { missed: 4, done: 4, expected: 45, triggers: true },
    { missed: 5, done: 5, expected: 50, triggers: true },
    { missed: 8, done: 0, expected: 90, triggers: true },
  ];
  void cases;
  for (const { missed, done, expected, triggers } of exact) {
    const state = makeState({
      courses: [makeCourse({ examDate: shift(TODAY, 60) })],
      missedTasks: Array.from({ length: missed }, (_, i) =>
        task({ id: `m${i}`, status: "已错过" as const }),
      ),
      tasks: Array.from({ length: done }, (_, i) =>
        task({ id: `d${i}`, status: "已完成" as const }),
      ),
    });
    const risk = riskOf(computeStudyRisks(state, TODAY).risks, "PLAN_FALLING_BEHIND");
    if (!triggers) {
      assert.equal(risk, undefined, `missed=${missed} done=${done} 应不触发`);
      continue;
    }
    assert.ok(risk, `missed=${missed} done=${done}`);
    assert.equal(risk!.score, expected, `missed=${missed} done=${done}`);
    assert.ok(risk!.score > 0 && risk!.score < 100, "必须是中间值");
  }
});

// ── 15-17. S3 capacity ────────────────────────────────────────
test("capacity 恰好相等 → 不触发", () => {
  const state = makeState({
    courses: [makeCourse({ examDate: shift(TODAY, 2) })],
    availability: [{ date: TODAY, minutes: 100 }],
    tasks: [task({ duration: 100, date: TODAY })],
  });
  assert.equal(riskOf(computeStudyRisks(state, TODAY).risks, "CAPACITY_OVERCOMMITTED"), undefined);
});

test("capacity 超载 → 触发且含窗口语义", () => {
  const state = makeState({
    courses: [makeCourse({ examDate: shift(TODAY, 2) })],
    availability: [{ date: TODAY, minutes: 100 }],
    tasks: [task({ duration: 150, date: TODAY })],
  });
  const risk = riskOf(computeStudyRisks(state, TODAY).risks, "CAPACITY_OVERCOMMITTED");
  assert.ok(risk);
  // overload=1.5 → min(1, 0.5*2+0.4)=1 → 100
  assert.equal(risk!.score, 100);
  assert.equal(risk!.metrics.plannedMinutes, 150);
  assert.equal(risk!.metrics.availableMinutes, 100);
  assert.ok(risk!.title.includes("未来"));
});

test("考试日超出 availability horizon → 只比真实窗口，禁止外推", () => {
  // 考试在 20 天后，但 availability 只有今天 1 天（120 分钟）。
  // 任务排在第 8 天（窗口外）——不计入 planned；排在今天（窗口内）100 分钟 < 120 不触发。
  const state = makeState({
    courses: [makeCourse({ examDate: shift(TODAY, 20) })],
    availability: [{ date: TODAY, minutes: 120 }],
    tasks: [
      task({ id: "in", duration: 100, date: TODAY }),
      task({ id: "out", duration: 500, date: shift(TODAY, 8) }),
    ],
  });
  assert.equal(riskOf(computeStudyRisks(state, TODAY).risks, "CAPACITY_OVERCOMMITTED"), undefined);
  // 反例：窗口内超载才触发，且 horizonDays 只覆盖真实窗口。
  const overloaded = makeState({
    courses: [makeCourse({ examDate: shift(TODAY, 20) })],
    availability: [{ date: TODAY, minutes: 120 }],
    tasks: [task({ duration: 240, date: TODAY })],
  });
  const risk = riskOf(computeStudyRisks(overloaded, TODAY).risks, "CAPACITY_OVERCOMMITTED");
  assert.ok(risk);
  assert.equal(risk!.metrics.horizonDays, 1);
});

// ── 18-20. S4 high stakes ─────────────────────────────────────
test("高重要考点不足 3 个 → 不触发", () => {
  const state = makeState({
    courses: [makeCourse({ examDate: shift(TODAY, 60) })],
    insights: [insight("a", 5), insight("b", 5)],
  });
  assert.equal(riskOf(computeStudyRisks(state, TODAY).risks, "HIGH_STAKES_UNPRACTICED"), undefined);
});

test("高重要全裸奔 → 触发且含 weight（round-precedence 回归）", () => {
  const state = makeState({
    courses: [makeCourse({ examDate: shift(TODAY, 60), highFrequencyWeight: 0.8 })],
    insights: [insight("a", 5), insight("b", 4), insight("c", 5), insight("d", 4)],
  });
  const risk = riskOf(computeStudyRisks(state, TODAY).risks, "HIGH_STAKES_UNPRACTICED");
  assert.ok(risk);
  // bareRatio=1.0, weight=0.8 → (0.7 + 0.24)*100=94
  assert.equal(risk!.score, 94);
  assert.equal(risk!.metrics.highImportanceCount, 4);
  assert.equal(risk!.metrics.bareCount, 4);
});

test("S4 中间值：一半裸奔 + 中等权重", () => {
  const state = makeState({
    courses: [makeCourse({ examDate: shift(TODAY, 60), highFrequencyWeight: 0.5 })],
    insights: [insight("a", 5), insight("b", 4), insight("c", 5), insight("d", 4)],
    knowledgeMastery: {
      "course-a": {
        a: { key: "a", title: "a", mastery: 50, attempts: 3, correct: 2 },
        b: { key: "b", title: "b", mastery: 40, attempts: 2, correct: 1 },
      },
    },
  });
  const risk = riskOf(computeStudyRisks(state, TODAY).risks, "HIGH_STAKES_UNPRACTICED");
  assert.ok(risk);
  // bareRatio=0.5, weight=0.5 → (0.35+0.15)*100=50
  assert.equal(risk!.score, 50);
  assert.ok(risk!.score > 0 && risk!.score < 100);
});

// ── 21. 多课程互不污染 ───────────────────────────────────────
test("多课程各自成险，互不污染", () => {
  const state = makeState({
    courses: [
      makeCourse({ id: "c1", name: "课1", examDate: shift(TODAY, 3) }),
      makeCourse({ id: "c2", name: "课2", examDate: shift(TODAY, 90), mastery: 95 }),
    ],
    missedTasks: Array.from({ length: 4 }, (_, i) =>
      task({ id: `m${i}`, courseId: "c1", status: "已错过" as const }),
    ),
    tasks: [task({ courseId: "c1", status: "已完成" as const })],
  });
  const report = computeStudyRisks(state, TODAY);
  const c1 = report.risks.filter((risk) => risk.courseId === "c1");
  const c2 = report.risks.filter((risk) => risk.courseId === "c2");
  assert.ok(c1.length >= 2);
  assert.equal(c2.length, 0); // 90 天外 + 无 miss + 无考点
  assert.equal(report.courseSeverity["c2"], undefined);
  assert.ok(report.courseSeverity["c1"] === "CRITICAL" || report.courseSeverity["c1"] === "HIGH");
});

// ── 22. INFO 不进 courseSeverity ─────────────────────────────
test("INFO 永不进入 courseSeverity（已在考试已过用例覆盖，此处独立断言排序末尾）", () => {
  const state = makeState({
    courses: [
      makeCourse({ id: "c1", examDate: shift(TODAY, -5) }),
      makeCourse({ id: "c2", examDate: shift(TODAY, 3) }),
    ],
  });
  const report = computeStudyRisks(state, TODAY);
  assert.equal(report.risks[0]!.type, "EXAM_DEADLINE_RISK"); // actionable 在前
  assert.equal(report.risks[report.risks.length - 1]!.severity, "INFO"); // INFO 最后
});

// ── 23. severity 排序 ────────────────────────────────────────
test("risks 按 severity desc → score desc 排序", () => {
  const state = makeState({
    courses: [
      makeCourse({ id: "c1", examDate: shift(TODAY, 0) }), // CRITICAL 100
      makeCourse({ id: "c2", examDate: shift(TODAY, 14) }), // HIGH 56
      makeCourse({ id: "c3", examDate: shift(TODAY, 20) }), // MEDIUM ~44
    ],
  });
  const risks = computeStudyRisks(state, TODAY).risks;
  const scores = risks.map((risk) => risk.score);
  assert.deepEqual(
    [...scores].sort((a, b) => b - a),
    scores,
  );
  const severities = risks.map((risk) => risk.severity);
  assert.deepEqual(
    [...severities].sort((a, b) => {
      const order = { CRITICAL: 3, HIGH: 2, MEDIUM: 1, INFO: 0 } as const;
      return order[b as keyof typeof order] - order[a as keyof typeof order];
    }),
    severities,
  );
});

// ── 24. 确定性 ───────────────────────────────────────────────
test("同输入永远同输出（含 caller 显式传 today 的时区确定性）", () => {
  const state = makeState({
    courses: [makeCourse({ examDate: shift(TODAY, 7) })],
    missedTasks: Array.from({ length: 3 }, (_, i) =>
      task({ id: `m${i}`, status: "已错过" as const }),
    ),
  });
  const a = computeStudyRisks(state, TODAY);
  const b = computeStudyRisks(structuredClone(state), TODAY);
  assert.deepEqual(a, b);
  // 换 today（模拟学习者时区差异）→ 结果确定性变化（3 天后同课程更紧迫）
  const later = computeStudyRisks(structuredClone(state), shift(TODAY, 3));
  const riskNow = riskOf(a.risks, "EXAM_DEADLINE_RISK");
  const riskLater = riskOf(later.risks, "EXAM_DEADLINE_RISK");
  assert.ok(riskNow && riskLater);
  assert.ok(riskLater!.score > riskNow!.score);
});

test("id 稳定性：{type}:{courseId}", () => {
  const state = makeState({ courses: [makeCourse({ examDate: shift(TODAY, 3) })] });
  const risk = computeStudyRisks(state, TODAY).risks[0]!;
  assert.equal(risk.id, `${risk.type}:${risk.courseId}`);
});

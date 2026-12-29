import "server-only";
import { MIN_GRADED_ROUNDS } from "../learning/mastery";

import type { WorkspaceState } from "../workspace-types";
import { knowledgeKeysRelated, normalizeKnowledgeKey } from "../knowledge";

/**
 * F1 · R1：确定性学习风险引擎。
 *
 * 纯函数约束：无 IO、无 mutation、无 AI、无隐藏时间依赖——
 * “今天”由调用方显式传入（route 层用 store/core 的 workspaceToday
 * 按学习者时区算好），引擎对时间完全确定，可离线复现。
 *
 * 职责边界（F1 设计）：本引擎独立决定“有没有风险、多严重”；
 * 后续 R2 的 AI 只解释、R3 的 rescue 只消费 RiskReport，
 * 均不得改写 score/severity/增删风险。
 */

export type RiskSeverity = "INFO" | "MEDIUM" | "HIGH" | "CRITICAL";

export type RiskType =
  | "EXAM_DEADLINE_RISK"
  | "PLAN_FALLING_BEHIND"
  | "CAPACITY_OVERCOMMITTED"
  | "HIGH_STAKES_UNPRACTICED"
  | "EXAM_PASSED";

export type SuggestedAction = "RESCUE_PLAN" | "PRACTICE_FOCUS" | "ADD_CAPACITY" | "NONE";

export interface StudyRisk {
  /** 稳定 id：`{type}:{courseId}`——同一课程同类风险跨刷新可比对。 */
  id: string;
  courseId: string;
  courseName: string;
  type: RiskType;
  severity: RiskSeverity;
  /** 0–100，由确定性公式产出；INFO 固定 0。 */
  score: number;
  title: string;
  /** 每条含真实数字的确定性模板文案，禁止推测措辞。 */
  reasons: string[];
  /** 参与计算的原始机器可读数值；UI/AI 只准读 metrics，不准反向解析文案。 */
  metrics: Record<string, number | string>;
  suggestedAction: SuggestedAction;
}

export interface RiskReport {
  /** 由 route 层补充（保持引擎纯函数）；引擎内部不读时钟。 */
  generatedAt: string;
  today: string;
  /** severity desc → score desc 排序；INFO 排在最后。 */
  risks: StudyRisk[];
  /** courseId → 该课程最高 actionable 严重度（INFO 不计入）。 */
  courseSeverity: Record<string, RiskSeverity>;
}

const SEVERITY_ORDER: Record<RiskSeverity, number> = { CRITICAL: 3, HIGH: 2, MEDIUM: 1, INFO: 0 };

function clamp(value: number, lower: number, upper: number): number {
  return Math.max(lower, Math.min(upper, value));
}

function daysBetween(from: string, to: string): number {
  return Math.round(
    (Date.parse(`${to}T00:00:00.000Z`) - Date.parse(`${from}T00:00:00.000Z`)) / 86_400_000,
  );
}

function severityFromScore(score: number): RiskSeverity | undefined {
  if (score >= 75) return "CRITICAL";
  if (score >= 55) return "HIGH";
  if (score >= 35) return "MEDIUM";
  return undefined;
}

/**
 * ── S1 EXAM_DEADLINE_RISK ───────────────────────────────────────────────
 * urgency 随 30 天窗口线性上升；weakness 在练习不足（<2 次）时固定 0.6
 * （掌握度尚不可信，“未知视为偏弱”），否则取真实缺口。
 */
function examDeadlineRisk(
  state: WorkspaceState,
  courseId: string,
  today: string,
): StudyRisk | undefined {
  const course = state.courses.find((item) => item.id === courseId)!;
  const daysToExam = daysBetween(today, course.examDate);
  if (daysToExam < 0 || daysToExam > 30) return undefined;
  const practiceAttempts = state.assessmentAttempts.filter(
    (attempt) => attempt.courseId === courseId && attempt.graded > 0,
  ).length;
  const mastery = course.mastery;
  const weakness = practiceAttempts < MIN_GRADED_ROUNDS ? 0.6 : 1 - mastery / 100;
  const score = clamp(
    Math.round(((30 - daysToExam) / 30) * 0.6 * 100 + weakness * 0.4 * 100),
    0,
    100,
  );
  const severity = severityFromScore(score);
  if (!severity) return undefined;
  return {
    id: `EXAM_DEADLINE_RISK:${courseId}`,
    courseId,
    courseName: course.name,
    type: "EXAM_DEADLINE_RISK",
    severity,
    score,
    title: `距考试还有 ${daysToExam} 天${
      practiceAttempts < MIN_GRADED_ROUNDS ? "，且练习记录不足" : `，课程掌握度 ${mastery}%`
    }`,
    reasons: [
      `距考试还有 ${daysToExam} 天`,
      practiceAttempts < MIN_GRADED_ROUNDS
        ? `练习记录不足（${practiceAttempts} 次），掌握度尚不可信`
        : `课程掌握度 ${mastery}%（${practiceAttempts} 次练习）`,
    ],
    metrics: { daysToExam, courseMastery: mastery, practiceAttempts },
    suggestedAction: practiceAttempts < MIN_GRADED_ROUNDS ? "PRACTICE_FOCUS" : "RESCUE_PLAN",
  };
}

/**
 * ── S2 PLAN_FALLING_BEHIND ──────────────────────────────────────────────
 * 错过规模与错过比例各占一半；missed≥2 且 ratio≥0.3 才成为候选。
 */
function planFallingBehindRisk(state: WorkspaceState, courseId: string): StudyRisk | undefined {
  const course = state.courses.find((item) => item.id === courseId)!;
  const missed = state.missedTasks.filter((task) => task.courseId === courseId).length;
  const done = state.tasks.filter(
    (task) => task.courseId === courseId && task.status === "已完成",
  ).length;
  const ratio = missed / Math.max(1, missed + done);
  if (missed < 2 || ratio < 0.3) return undefined;
  const score = clamp(Math.round((Math.min(1, missed / 10) * 0.5 + ratio * 0.5) * 100), 0, 100);
  const severity = severityFromScore(score);
  if (!severity) return undefined;
  return {
    id: `PLAN_FALLING_BEHIND:${courseId}`,
    courseId,
    courseName: course.name,
    type: "PLAN_FALLING_BEHIND",
    severity,
    score,
    title: `已错过 ${missed} 个任务，占已排任务的 ${Math.round(ratio * 100)}%`,
    reasons: [
      `已错过 ${missed} 个任务`,
      `已完成 ${done} 个任务`,
      `错过比例 ${Math.round(ratio * 100)}%`,
    ],
    metrics: { missedTasks: missed, completedTasks: done, missRatio: Math.round(ratio * 100) },
    suggestedAction: "RESCUE_PLAN",
  };
}

/**
 * ── S3 CAPACITY_OVERCOMMITTED ───────────────────────────────────────────
 * 只在真实可观察窗口内比较：[today, min(考试日, availability 最后有效日)]。
 * 禁止用 7 天窗口外推更远容量——文案明确说“未来 N 天”。
 */
function capacityOvercommittedRisk(
  state: WorkspaceState,
  courseId: string,
  today: string,
): StudyRisk | undefined {
  const course = state.courses.find((item) => item.id === courseId)!;
  const dates = state.availability.map((day) => day.date).sort();
  if (!dates.length) return undefined;
  const horizonEnd =
    course.examDate < dates[dates.length - 1]! ? course.examDate : dates[dates.length - 1]!;
  if (horizonEnd < today) return undefined;
  const inWindow = (date: string) => date >= today && date <= horizonEnd;
  const availableMinutes = state.availability
    .filter((day) => inWindow(day.date))
    .reduce((total, day) => total + day.minutes, 0);
  const plannedMinutes = state.tasks
    .filter((task) => task.courseId === courseId && task.status !== "已完成" && inWindow(task.date))
    .reduce((total, task) => total + task.duration, 0);
  if (plannedMinutes <= availableMinutes) return undefined;
  const overload = plannedMinutes / Math.max(1, availableMinutes);
  const score = clamp(Math.round(Math.min(1, (overload - 1) * 2 + 0.4) * 100), 0, 100);
  const severity = severityFromScore(score);
  if (!severity) return undefined;
  const horizonDays = daysBetween(today, horizonEnd) + 1;
  return {
    id: `CAPACITY_OVERCOMMITTED:${courseId}`,
    courseId,
    courseName: course.name,
    type: "CAPACITY_OVERCOMMITTED",
    severity,
    score,
    title: `未来 ${horizonDays} 天已排 ${plannedMinutes} 分钟任务，超过可用 ${availableMinutes} 分钟`,
    reasons: [
      `未来 ${horizonDays} 天（截至 ${horizonEnd}）窗口内已排未完成任务 ${plannedMinutes} 分钟`,
      `同一窗口内可用学习时间 ${availableMinutes} 分钟`,
      `超出 ${Math.round((overload - 1) * 100)}%`,
    ],
    metrics: {
      plannedMinutes,
      availableMinutes,
      overloadPercent: Math.round((overload - 1) * 100),
      horizonDays,
    },
    suggestedAction: "ADD_CAPACITY",
  };
}

/**
 * ── S4 HIGH_STAKES_UNPRACTICED ──────────────────────────────────────────
 * 高重要（importance≥4）考点中从未进入练习的部分占比；weight 为写入方
 * 已 clamp 到 [0.2,1] 的课程考点重要度权重，此处再防御性 clamp 到 [0,1]。
 */
function highStakesUnpracticedRisk(state: WorkspaceState, courseId: string): StudyRisk | undefined {
  const course = state.courses.find((item) => item.id === courseId)!;
  const bucket = state.knowledgeMastery[courseId] ?? {};
  // 与练习/抽题同一套知识点匹配器：规范化键 + 包含关系（knowledge.ts）。
  const practicedKeys = Object.values(bucket)
    .filter((record) => record.attempts > 0)
    .map((record) => record.key || normalizeKnowledgeKey(record.title));
  const hidden = new Set(state.hiddenInsights);
  const highStakes = state.insights.filter(
    (item) => item.courseId === courseId && item.importance >= 4 && !hidden.has(item.id),
  );
  if (highStakes.length < 3) return undefined;
  const bareCount = highStakes.filter((insight) => {
    const key = normalizeKnowledgeKey(insight.title);
    return !practicedKeys.some((practiced) => knowledgeKeysRelated(practiced, key));
  }).length;
  const bareRatio = bareCount / highStakes.length;
  if (bareRatio < 0.5) return undefined;
  const normalizedWeight = clamp(course.highFrequencyWeight, 0, 1);
  const score = clamp(Math.round((bareRatio * 0.7 + normalizedWeight * 0.3) * 100), 0, 100);
  const severity = severityFromScore(score);
  if (!severity) return undefined;
  return {
    id: `HIGH_STAKES_UNPRACTICED:${courseId}`,
    courseId,
    courseName: course.name,
    type: "HIGH_STAKES_UNPRACTICED",
    severity,
    score,
    title: `${bareCount}/${highStakes.length} 个高重要考点还没有练习记录`,
    reasons: [
      `高重要考点（重要度≥4）共 ${highStakes.length} 个`,
      `其中 ${bareCount} 个从未出现在任何练习记录中`,
      `课程考点重要度权重 ${normalizedWeight.toFixed(2)}`,
    ],
    metrics: {
      highImportanceCount: highStakes.length,
      bareCount,
      bareRatio: Math.round(bareRatio * 100),
      courseWeight: Number(normalizedWeight.toFixed(2)),
    },
    suggestedAction: "PRACTICE_FOCUS",
  };
}

/**
 * ── S5 EXAM_PASSED（INFO 通知，不是风险）─────────────────────────────────
 * 考试日期已过：产出 INFO 通知，并抑制该课程的 S1–S4。
 */
function examPassedNotice(
  state: WorkspaceState,
  courseId: string,
  today: string,
): StudyRisk | undefined {
  const course = state.courses.find((item) => item.id === courseId)!;
  const daysSinceExam = -daysBetween(today, course.examDate);
  if (daysSinceExam <= 0) return undefined;
  return {
    id: `EXAM_PASSED:${courseId}`,
    courseId,
    courseName: course.name,
    type: "EXAM_PASSED",
    severity: "INFO",
    score: 0,
    title: `考试日期已过去 ${daysSinceExam} 天`,
    reasons: [
      `考试日期为 ${course.examDate}，已过去 ${daysSinceExam} 天`,
      "如已改期，请更新课程考试日期以恢复风险监控",
    ],
    metrics: { daysSinceExam, examDate: course.examDate },
    suggestedAction: "NONE",
  };
}

/**
 * 计算全部课程的风险报告。纯函数：同一 (state, today) 输入永远得到同一输出。
 */
export function computeStudyRisks(
  state: WorkspaceState,
  today: string,
): Omit<RiskReport, "generatedAt"> {
  const risks: StudyRisk[] = [];
  for (const course of state.courses) {
    const passed = examPassedNotice(state, course.id, today);
    if (passed) {
      // 考试已过：S1–S4 全部抑制，只保留 INFO 通知。
      risks.push(passed);
      continue;
    }
    const candidates = [
      examDeadlineRisk(state, course.id, today),
      planFallingBehindRisk(state, course.id),
      capacityOvercommittedRisk(state, course.id, today),
      highStakesUnpracticedRisk(state, course.id),
    ].filter((risk): risk is StudyRisk => Boolean(risk));
    risks.push(...candidates);
  }
  risks.sort(
    (left, right) =>
      SEVERITY_ORDER[right.severity] - SEVERITY_ORDER[left.severity] ||
      right.score - left.score ||
      left.id.localeCompare(right.id),
  );
  const courseSeverity: Record<string, RiskSeverity> = {};
  for (const risk of risks) {
    if (risk.severity === "INFO") continue;
    const current = courseSeverity[risk.courseId];
    if (!current || SEVERITY_ORDER[risk.severity] > SEVERITY_ORDER[current]) {
      courseSeverity[risk.courseId] = risk.severity;
    }
  }
  return { today, risks, courseSeverity };
}

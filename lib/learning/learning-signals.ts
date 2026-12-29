import "server-only";

import { normalizeKnowledgeKey } from "../knowledge";
import type { PracticeGrade } from "../types";
import type { WorkspaceState } from "../workspace-types";

/**
 * F3 · Phase 1：学习信号派生层（纯函数）。
 *
 * 职责边界：只读事实数据（assessmentAttempts / knowledgeMastery / auditLog /
 * missedTasks / courses），派生跨课程的长期学习信号；供
 * - Phase 2 学习画像（lib/agent/profile-summary.ts）做 AI 总结输入；
 * - Phase 3 Tutor Context（lib/learning/tutor-context.ts）做上下文底座；
 * - GET /api/profile/learning 做确定性展示兜底。
 *
 * 纯函数约束（与 lib/agent/risk.ts 同一套纪律）：无 IO、无 mutation、无 AI、
 * 无隐藏时钟——"今天"由调用方显式传入；同一 (state, today) 永远得到同一输出，
 * 可离线复现。所有排序都带确定性 tiebreaker，不依赖对象键序。
 *
 * 数据防御：真实数据中 knowledgeMastery 存在非数字 mastery（NaN），
 * 一切掌握度读取必须过 Number.isFinite；日期一律校验 YYYY-MM-DD 再比较。
 */

export interface KnowledgeStrengthSignal {
  courseId: string;
  courseName: string;
  knowledgeKey: string;
  title: string;
  /** 0–100；进入本列表前已通过 Number.isFinite 校验。 */
  mastery: number;
  attempts: number;
}

export interface KnowledgeWeaknessSignal {
  courseId: string;
  courseName: string;
  knowledgeKey: string;
  title: string;
  mastery: number;
  attempts: number;
  /** 间隔复习到期日（YYYY-MM-DD）；无排期为空。 */
  due?: string;
}

export interface MistakePatternSignal {
  courseId: string;
  courseName: string;
  knowledgeKey: string;
  title: string;
  wrongCount: number;
  partialCount: number;
  /** 最近一次出错所在的练习提交时间（ISO）。 */
  lastSeenAt: string;
  /** 最近一次出错的 AI 反馈快照（≤150 字，可能缺省）。 */
  latestFeedback?: string;
}

export interface CalibrationExampleSignal {
  courseId: string;
  courseName: string;
  knowledgeKey: string;
  title: string;
  /** 平均自评（1–5，保留 1 位小数）。 */
  averageSelfRating: number;
  /** 平均实际得分率（0–1，保留 2 位小数）。 */
  averageAccuracy: number;
  /** 自评 − 实际（-1–1，保留 2 位小数）；正 = 高估。 */
  gap: number;
  kind: "over" | "under";
}

export interface ConfidenceCalibrationSignal {
  /** 参与统计的（自评练习 × 有判定题目）样本数。 */
  sampleSize: number;
  averageGap: number | null;
  summary: "overconfident" | "underconfident" | "balanced" | "insufficient-data";
  examples: CalibrationExampleSignal[];
}

export interface StudyRhythmSignal {
  windowDays: number;
  /** 窗口内有学习事件（练习提交或任务完成）的不同日期数。 */
  activeDays: number;
  practiceCount: number;
  completedTasks: number;
  /** 当前仍未补排的错过任务总数（存量事实，不按窗口过滤）。 */
  missedTasks: number;
  lastStudyDate: string | null;
  frequency: "daily" | "regular" | "sparse" | "inactive";
}

export interface ReviewBurdenSignal {
  today: string;
  /** due ≤ today 且练过的知识点数。 */
  overdueCount: number;
  /** today < due ≤ today + 3 的知识点数。 */
  dueSoonCount: number;
  windowDays: number;
}

export interface TrendEntrySignal {
  courseId: string;
  courseName: string;
  knowledgeKey: string;
  title: string;
  /** 新半段 − 旧半段的平均得分率差（-1–1，保留 2 位小数）。 */
  delta: number;
}

export interface TrendWindowsSignal {
  /** 实际纳入窗口的最近练习提交数（≤ 10）。 */
  windowAttempts: number;
  improving: TrendEntrySignal[];
  declining: TrendEntrySignal[];
  overall: "improving" | "declining" | "stable" | "insufficient-data";
}

export interface LearningSignals {
  today: string;
  knowledgeStrengths: KnowledgeStrengthSignal[];
  knowledgeWeaknesses: KnowledgeWeaknessSignal[];
  mistakePatterns: MistakePatternSignal[];
  confidenceCalibration: ConfidenceCalibrationSignal;
  studyRhythm: StudyRhythmSignal;
  reviewBurden: ReviewBurdenSignal;
  trendWindows: TrendWindowsSignal;
}

const STRENGTHS_MAX = 10;
const WEAKNESSES_MAX = 10;
const MISTAKES_MAX = 8;
const CALIBRATION_EXAMPLES_MAX = 6;
const CALIBRATION_MIN_SAMPLE = 3;
/** 总体自评偏差阈值（归一化 0–1 尺度）。 */
const CALIBRATION_GAP_THRESHOLD = 0.15;
/** 单知识点进 examples 的最小偏差。 */
const CALIBRATION_EXAMPLE_THRESHOLD = 0.25;
const RHYTHM_WINDOW_DAYS = 28;
const RHYTHM_DAILY_DAYS = 20;
const RHYTHM_REGULAR_DAYS = 8;
const REVIEW_SOON_DAYS = 3;
const TREND_WINDOW_ATTEMPTS = 10;
const TREND_LIST_MAX = 5;
/** 单知识点两半段平均得分率差的最小变化量。 */
const TREND_DELTA_THRESHOLD = 0.25;
/** 提交得分（0–100）两半段差的最小变化量。 */
const TREND_SCORE_THRESHOLD = 5;

const DATE_ONLY_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

function gradeValue(grade: PracticeGrade): number | null {
  if (grade === "correct") return 1;
  if (grade === "partial") return 0.5;
  if (grade === "wrong") return 0;
  return null;
}

function mean(values: number[]): number | null {
  if (!values.length) return null;
  return values.reduce((total, value) => total + value, 0) / values.length;
}

function isDateOnly(value: string | undefined): value is string {
  return typeof value === "string" && DATE_ONLY_PATTERN.test(value);
}

function attemptDate(attempt: { createdAt: string }): string | null {
  const date = attempt.createdAt.slice(0, 10);
  return isDateOnly(date) ? date : null;
}

function round(value: number, digits: number): number {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

interface CourseNames {
  byId(courseId: string): string | undefined;
}

function courseNames(state: WorkspaceState): CourseNames {
  const names = new Map(state.courses.map((course) => [course.id, course.name]));
  return { byId: (courseId) => names.get(courseId) };
}

// ── 信号 1/2：优势与薄弱点（knowledgeMastery）───────────────────────────

function deriveStrengthsAndWeaknesses(
  state: WorkspaceState,
): Pick<LearningSignals, "knowledgeStrengths" | "knowledgeWeaknesses"> {
  const names = courseNames(state);
  const strengths: KnowledgeStrengthSignal[] = [];
  const weaknesses: KnowledgeWeaknessSignal[] = [];
  for (const course of state.courses) {
    const bucket = state.knowledgeMastery[course.id] ?? {};
    for (const record of Object.values(bucket)) {
      // 真实数据防御：mastery 可能为 NaN/非数字，直接跳过而不是污染派生层。
      if (!Number.isFinite(record.mastery)) continue;
      const attempts = Number.isFinite(record.attempts) ? Math.max(0, record.attempts) : 0;
      const key = record.key || normalizeKnowledgeKey(record.title);
      if (!key) continue;
      const shared = {
        courseId: course.id,
        courseName: names.byId(course.id) ?? "",
        knowledgeKey: key,
        title: record.title,
        mastery: Math.round(record.mastery),
        attempts,
      };
      if (shared.mastery >= 70 && attempts >= 3) strengths.push(shared);
      if (shared.mastery < 40 && attempts >= 1) {
        weaknesses.push({ ...shared, ...(isDateOnly(record.due) ? { due: record.due } : {}) });
      }
    }
  }
  strengths.sort(
    (left, right) =>
      right.mastery - left.mastery ||
      right.attempts - left.attempts ||
      left.knowledgeKey.localeCompare(right.knowledgeKey),
  );
  weaknesses.sort(
    (left, right) =>
      left.mastery - right.mastery ||
      right.attempts - left.attempts ||
      left.knowledgeKey.localeCompare(right.knowledgeKey),
  );
  return {
    knowledgeStrengths: strengths.slice(0, STRENGTHS_MAX),
    knowledgeWeaknesses: weaknesses.slice(0, WEAKNESSES_MAX),
  };
}

// ── 信号 3：错题模式（assessmentAttempts.items）─────────────────────────

interface MistakeAccumulator {
  courseId: string;
  knowledgeKey: string;
  title: string;
  wrongCount: number;
  partialCount: number;
  lastSeenAt: string;
  latestFeedback?: string;
}

function deriveMistakePatterns(state: WorkspaceState): MistakePatternSignal[] {
  const names = courseNames(state);
  // assessmentAttempts 由 store 保证最新在前（unshift + 200 条上限），
  // 因此首次遇到的 key 即最近一次出错的快照。
  const byKey = new Map<string, MistakeAccumulator>();
  for (const attempt of state.assessmentAttempts) {
    if (!names.byId(attempt.courseId)) continue;
    for (const item of attempt.items) {
      if (item.grade !== "wrong" && item.grade !== "partial") continue;
      const key = item.knowledgeKey || normalizeKnowledgeKey(item.knowledge);
      if (!key) continue;
      const existing = byKey.get(key);
      if (existing) {
        if (item.grade === "wrong") existing.wrongCount += 1;
        else existing.partialCount += 1;
        if (!existing.latestFeedback && item.feedback?.trim()) {
          existing.latestFeedback = item.feedback.trim().slice(0, 150);
        }
        continue;
      }
      byKey.set(key, {
        courseId: attempt.courseId,
        knowledgeKey: key,
        title: item.knowledge.trim() || key,
        wrongCount: item.grade === "wrong" ? 1 : 0,
        partialCount: item.grade === "partial" ? 1 : 0,
        lastSeenAt: attempt.createdAt,
        ...(item.feedback?.trim() ? { latestFeedback: item.feedback.trim().slice(0, 150) } : {}),
      });
    }
  }
  return [...byKey.values()]
    .filter((entry) => entry.wrongCount + entry.partialCount > 0)
    .sort(
      (left, right) =>
        right.wrongCount - left.wrongCount ||
        right.partialCount - left.partialCount ||
        right.lastSeenAt.localeCompare(left.lastSeenAt) ||
        left.knowledgeKey.localeCompare(right.knowledgeKey),
    )
    .slice(0, MISTAKES_MAX)
    .map((entry) => ({
      courseId: entry.courseId,
      courseName: names.byId(entry.courseId) ?? "",
      knowledgeKey: entry.knowledgeKey,
      title: entry.title,
      wrongCount: entry.wrongCount,
      partialCount: entry.partialCount,
      lastSeenAt: entry.lastSeenAt,
      ...(entry.latestFeedback ? { latestFeedback: entry.latestFeedback } : {}),
    }));
}

// ── 信号 4：信心校准（selfRating vs 实际 grade）─────────────────────────

interface CalibrationAccumulator {
  courseId: string;
  title: string;
  confidences: number[];
  accuracies: number[];
}

/**
 * 自评是提交级（1–5 整数，代表整场练习的信心）；实际表现取逐题得分率
 * （correct=1 / partial=0.5 / wrong=0）。把提交级信心与该提交里每道有判定
 * 题目的实际得分配对——这是数据里能拿到的最诚实的配对方式。
 */
function deriveConfidenceCalibration(state: WorkspaceState): ConfidenceCalibrationSignal {
  const names = courseNames(state);
  const byKey = new Map<string, CalibrationAccumulator>();
  let totalGap = 0;
  let sampleSize = 0;
  for (const attempt of state.assessmentAttempts) {
    if (
      typeof attempt.selfRating !== "number" ||
      !Number.isInteger(attempt.selfRating) ||
      attempt.selfRating < 1 ||
      attempt.selfRating > 5
    ) {
      continue;
    }
    const confidence = (attempt.selfRating - 1) / 4;
    for (const item of attempt.items) {
      const accuracy = gradeValue(item.grade);
      if (accuracy === null) continue;
      const key = item.knowledgeKey || normalizeKnowledgeKey(item.knowledge);
      if (!key) continue;
      const existing = byKey.get(key);
      if (existing) {
        existing.confidences.push(confidence);
        existing.accuracies.push(accuracy);
      } else {
        byKey.set(key, {
          courseId: attempt.courseId,
          title: item.knowledge.trim() || key,
          confidences: [confidence],
          accuracies: [accuracy],
        });
      }
      totalGap += confidence - accuracy;
      sampleSize += 1;
    }
  }
  if (sampleSize < CALIBRATION_MIN_SAMPLE) {
    return {
      sampleSize,
      averageGap: null,
      summary: "insufficient-data",
      examples: [],
    };
  }
  const averageGap = round(totalGap / sampleSize, 2);
  const summary =
    averageGap >= CALIBRATION_GAP_THRESHOLD
      ? "overconfident"
      : averageGap <= -CALIBRATION_GAP_THRESHOLD
        ? "underconfident"
        : "balanced";
  const examples = [...byKey.entries()]
    .map(([knowledgeKey, entry]) => {
      const confidence = mean(entry.confidences) ?? 0;
      const accuracy = mean(entry.accuracies) ?? 0;
      return {
        courseId: entry.courseId,
        courseName: names.byId(entry.courseId) ?? "",
        knowledgeKey,
        title: entry.title,
        averageSelfRating: round(confidence * 4 + 1, 1),
        averageAccuracy: round(accuracy, 2),
        gap: round(confidence - accuracy, 2),
        kind: (confidence >= accuracy ? "over" : "under") as "over" | "under",
      };
    })
    .filter((entry) => Math.abs(entry.gap) >= CALIBRATION_EXAMPLE_THRESHOLD)
    .sort(
      (left, right) =>
        Math.abs(right.gap) - Math.abs(left.gap) ||
        left.knowledgeKey.localeCompare(right.knowledgeKey),
    )
    .slice(0, CALIBRATION_EXAMPLES_MAX);
  return { sampleSize, averageGap, summary, examples };
}

// ── 信号 5：学习节奏（auditLog + attempts）───────────────────────────────

function deriveStudyRhythm(state: WorkspaceState, today: string): StudyRhythmSignal {
  const windowStart = shiftDate(today, -(RHYTHM_WINDOW_DAYS - 1));
  const inWindow = (date: string) => date >= windowStart && date <= today;
  const activeDates = new Set<string>();
  let practiceCount = 0;
  let lastStudyDate: string | null = null;
  // attempts 是练习提交的权威记录（audit 可能被 500 条上限截断）。
  for (const attempt of state.assessmentAttempts) {
    const date = attemptDate(attempt);
    if (!date) continue;
    if (inWindow(date)) {
      activeDates.add(date);
      practiceCount += 1;
    }
    if (!lastStudyDate || date > lastStudyDate) lastStudyDate = date;
  }
  let completedTasks = 0;
  // 任务完成是排期重建会抹掉的状态，audit 是唯一持久痕迹。
  for (const event of state.auditLog) {
    if (event.action !== "task.completed") continue;
    const date = event.createdAt.slice(0, 10);
    if (!isDateOnly(date)) continue;
    if (inWindow(date)) {
      activeDates.add(date);
      completedTasks += 1;
    }
    if (!lastStudyDate || date > lastStudyDate) lastStudyDate = date;
  }
  const activeDays = activeDates.size;
  const frequency =
    activeDays >= RHYTHM_DAILY_DAYS
      ? "daily"
      : activeDays >= RHYTHM_REGULAR_DAYS
        ? "regular"
        : activeDays >= 1
          ? "sparse"
          : "inactive";
  return {
    windowDays: RHYTHM_WINDOW_DAYS,
    activeDays,
    practiceCount,
    completedTasks,
    missedTasks: state.missedTasks.length,
    lastStudyDate,
    frequency,
  };
}

function shiftDate(date: string, offsetDays: number): string {
  const value = new Date(`${date}T00:00:00.000Z`);
  value.setUTCDate(value.getUTCDate() + offsetDays);
  return value.toISOString().slice(0, 10);
}

// ── 信号 6：复习负担（due 记录，口径与 dueReviewTopics 一致）─────────────

function deriveReviewBurden(state: WorkspaceState, today: string): ReviewBurdenSignal {
  const soonEnd = shiftDate(today, REVIEW_SOON_DAYS);
  let overdueCount = 0;
  let dueSoonCount = 0;
  for (const course of state.courses) {
    for (const record of Object.values(state.knowledgeMastery[course.id] ?? {})) {
      if (!record.due || !isDateOnly(record.due) || (!record.attempts && !record.rescheduled))
        continue;
      if (record.due <= today) overdueCount += 1;
      else if (record.due <= soonEnd) dueSoonCount += 1;
    }
  }
  return { today, overdueCount, dueSoonCount, windowDays: REVIEW_SOON_DAYS };
}

// ── 信号 7：趋势窗口（最近 attempts 的两半段对比）────────────────────────

interface TrendAccumulator {
  courseId: string;
  title: string;
  values: number[];
}

function deriveTrendWindows(state: WorkspaceState): TrendWindowsSignal {
  const names = courseNames(state);
  // attempts 最新在前；按时间正序做两半段对比（旧半段 → 新半段）。
  const window = state.assessmentAttempts
    .slice(0, TREND_WINDOW_ATTEMPTS)
    .filter((attempt) => Boolean(names.byId(attempt.courseId)));
  const chronological = [...window].reverse();
  const byKey = new Map<string, TrendAccumulator>();
  for (const attempt of chronological) {
    for (const item of attempt.items) {
      const value = gradeValue(item.grade);
      if (value === null) continue;
      const key = item.knowledgeKey || normalizeKnowledgeKey(item.knowledge);
      if (!key) continue;
      const existing = byKey.get(key);
      if (existing) existing.values.push(value);
      else
        byKey.set(key, {
          courseId: attempt.courseId,
          title: item.knowledge.trim() || key,
          values: [value],
        });
    }
  }
  const entry = (knowledgeKey: string, delta: number): TrendEntrySignal => {
    const record = byKey.get(knowledgeKey)!;
    return {
      courseId: record.courseId,
      courseName: names.byId(record.courseId) ?? "",
      knowledgeKey,
      title: record.title,
      delta: round(delta, 2),
    };
  };
  const improving: TrendEntrySignal[] = [];
  const declining: TrendEntrySignal[] = [];
  for (const [knowledgeKey, record] of byKey) {
    if (record.values.length < 2) continue;
    const mid = Math.floor(record.values.length / 2);
    const older = mean(record.values.slice(0, mid));
    const newer = mean(record.values.slice(mid));
    if (older === null || newer === null) continue;
    const delta = newer - older;
    if (delta >= TREND_DELTA_THRESHOLD) improving.push(entry(knowledgeKey, delta));
    else if (delta <= -TREND_DELTA_THRESHOLD) declining.push(entry(knowledgeKey, delta));
  }
  const byDelta = (left: TrendEntrySignal, right: TrendEntrySignal) =>
    Math.abs(right.delta) - Math.abs(left.delta) ||
    left.knowledgeKey.localeCompare(right.knowledgeKey);
  improving.sort(byDelta);
  declining.sort(byDelta);

  let overall: TrendWindowsSignal["overall"] = "insufficient-data";
  if (chronological.length >= 2) {
    const mid = Math.floor(chronological.length / 2);
    const older = mean(
      chronological.slice(0, mid).flatMap((attempt) => (attempt.graded ? [attempt.score] : [])),
    );
    const newer = mean(
      chronological.slice(mid).flatMap((attempt) => (attempt.graded ? [attempt.score] : [])),
    );
    if (older !== null && newer !== null) {
      const delta = newer - older;
      overall =
        delta >= TREND_SCORE_THRESHOLD
          ? "improving"
          : delta <= -TREND_SCORE_THRESHOLD
            ? "declining"
            : "stable";
    }
  }
  return {
    windowAttempts: chronological.length,
    improving: improving.slice(0, TREND_LIST_MAX),
    declining: declining.slice(0, TREND_LIST_MAX),
    overall,
  };
}

// ── 汇总入口 ───────────────────────────────────────────────────────────

export function deriveLearningSignals(state: WorkspaceState, today: string): LearningSignals {
  return {
    today,
    ...deriveStrengthsAndWeaknesses(state),
    mistakePatterns: deriveMistakePatterns(state),
    confidenceCalibration: deriveConfidenceCalibration(state),
    studyRhythm: deriveStudyRhythm(state, today),
    reviewBurden: deriveReviewBurden(state, today),
    trendWindows: deriveTrendWindows(state),
  };
}

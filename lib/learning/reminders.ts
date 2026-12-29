import "server-only";
import { createMasteryReader, masteryLabel } from "./mastery";

import { computeStudyRisks } from "../agent/risk";
import type { RiskSeverity } from "../agent/risk";
import { dueReviewTopics } from "../store/review";
import type { ReminderDelivery } from "../workspace-types";
import type { WorkspaceState } from "../workspace-types";

/**
 * F6 · PART B：deterministic Reminder Engine（delivery 层，不是新的风险层）。
 *
 * 职责边界：是否提醒由规则决定；HIGH_RISK 直接消费 computeStudyRisks 的
 * 输出（绝不复制 S1–S5 公式）；LLM 在整个提醒链路里只可能做文案润色
 * （digest），永远不决定「有没有风险 / 该不该提醒」。
 *
 * 纯函数：无 IO、无 mutation、无 AI；同 (state, today) 同输出。
 * id 稳定：`{TYPE}:{courseId?}` —— 与 RiskReport 同一习惯，跨刷新可比对。
 */

export type ReminderType =
  "EXAM_SOON" | "HIGH_RISK" | "TASKS_TODAY" | "MISSED_TASKS" | "REVIEW_DUE";

export type ReminderAction = "plan" | "practice" | "risks";

export interface LearningReminder {
  id: string;
  type: ReminderType;
  severity: RiskSeverity;
  title: string;
  reasons: string[];
  courseId?: string;
  courseName?: string;
  actionTarget: ReminderAction;
  /** 变化指纹（去重用）：事实不变则指纹不变。 */
  fingerprint: string;
}

const SEVERITY_ORDER: Record<RiskSeverity, number> = { CRITICAL: 3, HIGH: 2, MEDIUM: 1, INFO: 0 };
const EXAM_SOON_DAYS = 7;
const MISSED_WINDOW_DAYS = 7;
const MISSED_MIN_COUNT = 2;
const REMINDERS_MAX = 8;

function daysBetween(from: string, to: string): number {
  return Math.round(
    (Date.parse(`${to}T00:00:00.000Z`) - Date.parse(`${from}T00:00:00.000Z`)) / 86_400_000,
  );
}

function shiftDate(date: string, offsetDays: number): string {
  const value = new Date(`${date}T00:00:00.000Z`);
  value.setUTCDate(value.getUTCDate() + offsetDays);
  return value.toISOString().slice(0, 10);
}

/** 派生当前应交付的提醒候选（有界、按严重度排序）。 */
export function deriveLearningReminders(state: WorkspaceState, today: string): LearningReminder[] {
  const reminders: LearningReminder[] = [];
  const mastery = createMasteryReader(state, today);
  const courseName = new Map(state.courses.map((course) => [course.id, course.name]));

  // 1. EXAM_SOON：考试临近（复用考试日期事实；与 Risk 引擎同一输入）。
  for (const course of state.courses) {
    const daysToExam = daysBetween(today, course.examDate);
    if (daysToExam < 0 || daysToExam > EXAM_SOON_DAYS) continue;
    reminders.push({
      id: `EXAM_SOON:${course.id}`,
      type: "EXAM_SOON",
      severity: daysToExam <= 3 ? "HIGH" : "MEDIUM",
      title: `${course.name} 考试还有 ${daysToExam} 天`,
      reasons: [
        `考试日期 ${course.examDate}，距今 ${daysToExam} 天`,
        masteryLabel(mastery(course.id)),
      ],
      courseId: course.id,
      courseName: course.name,
      actionTarget: "plan",
      fingerprint: `${daysToExam}:${course.mastery}`,
    });
  }

  // 2. HIGH_RISK：直接消费 Risk Engine 输出（delivery 层不重算公式）。
  for (const risk of computeStudyRisks(state, today).risks) {
    if (risk.severity !== "HIGH" && risk.severity !== "CRITICAL") continue;
    reminders.push({
      id: `HIGH_RISK:${risk.id}`,
      type: "HIGH_RISK",
      severity: risk.severity,
      title: `${risk.courseName} · ${risk.title}`,
      reasons: risk.reasons,
      courseId: risk.courseId,
      courseName: risk.courseName,
      actionTarget: "risks",
      fingerprint: `${risk.id}:${risk.score}`,
    });
  }

  // 3. TASKS_TODAY：今天还有未完成任务。
  const todayTasks = state.tasks.filter((task) => task.date === today && task.status === "待完成");
  if (todayTasks.length) {
    const minutes = todayTasks.reduce((total, task) => total + task.duration, 0);
    reminders.push({
      id: "TASKS_TODAY",
      type: "TASKS_TODAY",
      severity: todayTasks.length >= 5 ? "HIGH" : "MEDIUM",
      title: `今天还有 ${todayTasks.length} 个任务未完成`,
      reasons: [
        `今日待完成 ${todayTasks.length} 个，共 ${minutes} 分钟`,
        ...new Set(todayTasks.map((task) => courseName.get(task.courseId) ?? "课程")),
      ],
      actionTarget: "plan",
      fingerprint: `${today}:${todayTasks.length}`,
    });
  }

  // 4. MISSED_TASKS：最近 7 天有明显错过（按课程聚合）。
  const missedCutoff = shiftDate(today, -MISSED_WINDOW_DAYS);
  const missedByCourse = new Map<string, number>();
  for (const task of state.missedTasks) {
    if (task.date < missedCutoff || task.date > today) continue;
    missedByCourse.set(task.courseId, (missedByCourse.get(task.courseId) ?? 0) + 1);
  }
  for (const [courseId, missed] of missedByCourse) {
    if (missed < MISSED_MIN_COUNT) continue;
    reminders.push({
      id: `MISSED_TASKS:${courseId}`,
      type: "MISSED_TASKS",
      severity: "MEDIUM",
      title: `${courseName.get(courseId) ?? "课程"} 最近 ${MISSED_WINDOW_DAYS} 天错过了 ${missed} 个任务`,
      reasons: [`最近 ${MISSED_WINDOW_DAYS} 天已错过 ${missed} 个任务，可在计划页重新安排`],
      courseId,
      courseName: courseName.get(courseId),
      actionTarget: "plan",
      fingerprint: `${missed}`,
    });
  }

  // 5. REVIEW_DUE：有到期/过期复习（复用 review 派生层口径）。
  const due = dueReviewTopics(state, today);
  if (due.length) {
    reminders.push({
      id: "REVIEW_DUE",
      type: "REVIEW_DUE",
      severity: "MEDIUM",
      title: `有 ${due.length} 个知识点到了复习时间`,
      reasons: [
        `间隔复习到期 ${due.length} 个`,
        ...new Set(due.slice(0, 3).map((topic) => topic.topic)),
      ],
      actionTarget: "practice",
      fingerprint: `${today}:${due.length}`,
    });
  }

  return reminders
    .sort(
      (left, right) =>
        SEVERITY_ORDER[right.severity] - SEVERITY_ORDER[left.severity] ||
        left.id.localeCompare(right.id),
    )
    .slice(0, REMINDERS_MAX);
}

/**
 * 频率控制（纯函数）：根据已持久化的送达/忽略状态过滤候选。
 * - dismissedUntil 未过期 → 忽略；
 * - 每日类（EXAM_SOON / TASKS_TODAY / REVIEW_DUE）：当天已送达 → 当天不再交付；
 * - 指纹类（HIGH_RISK / MISSED_TASKS）：指纹相同且 24h 内已交付 → 不重复；
 *   指纹变化（事实变化）立即重新可交付。
 */
export function deliverableReminders(
  reminders: LearningReminder[],
  deliveryState: Record<string, ReminderDelivery> | undefined,
  now: string,
): LearningReminder[] {
  const nowMs = Date.parse(now);
  return reminders.filter((reminder) => {
    const delivery = deliveryState?.[reminder.id];
    if (!delivery) return true;
    if (delivery.dismissedUntil && Date.parse(delivery.dismissedUntil) > nowMs) return false;
    const deliveredMs = Date.parse(delivery.lastDeliveredAt);
    if (Number.isNaN(deliveredMs)) return true;
    const deliveredDate = delivery.lastDeliveredAt.slice(0, 10);
    switch (reminder.type) {
      case "EXAM_SOON":
      case "TASKS_TODAY":
      case "REVIEW_DUE":
        return deliveredDate !== now.slice(0, 10);
      case "HIGH_RISK":
      case "MISSED_TASKS":
        if (delivery.lastFingerprint !== reminder.fingerprint) return true;
        return nowMs - deliveredMs >= 24 * 3_600_000;
      default:
        return true;
    }
  });
}

import "server-only";

import { computeStudyRisks } from "../agent/risk";
import { deriveLearningSignals } from "./learning-signals";
import type { WorkspaceState } from "../workspace-types";

/**
 * F6 · PART B：学习简报事实层（deterministic）。
 *
 * Daily facts / Weekly facts 全部来自既有事实数据与派生层（Risk Engine、
 * Learning Signals、review 口径），不新增任何学习统计事实表。
 * AI（digest-summary）只做可选润色；邮件内容永远有 deterministic 模板，
 * 模型不可用不影响发送。
 */

export interface DailyDigestFacts {
  today: string;
  tasksToday: Array<{ courseName: string; title: string; start: string; duration: number }>;
  completedToday: number;
  unfinishedToday: number;
  highRisks: Array<{ severity: string; courseName: string; title: string }>;
  dueReviewCount: number;
  nearestExam: { courseName: string; examDate: string; daysToExam: number } | null;
  lastPractice: {
    date: string;
    courseName: string;
    score: number;
    correct: number;
    total: number;
  } | null;
}

export interface WeeklyDigestFacts {
  weekOf: string;
  practiceCount: number;
  completedTasks: number;
  missedTasks: number;
  strengths: string[];
  weaknesses: string[];
  trend: string;
  highRisks: Array<{ severity: string; courseName: string; title: string }>;
  reviewOverdue: number;
  reviewDueSoon: number;
}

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

/** ISO-8601 周（如 2026-W40）：weekly digest 的幂等锚点。 */
export function isoWeekOf(date: string): string {
  const value = new Date(`${date}T00:00:00.000Z`);
  const day = value.getUTCDay() || 7;
  value.setUTCDate(value.getUTCDate() + 4 - day);
  const yearStart = new Date(Date.UTC(value.getUTCFullYear(), 0, 1));
  const week = Math.ceil(((value.getTime() - yearStart.getTime()) / 86_400_000 + 1) / 7);
  return `${value.getUTCFullYear()}-W${String(week).padStart(2, "0")}`;
}

/** 当天待办 / 已完成 / 风险 / 复习 / 最近考试 / 最近一次练习。 */
export function buildDailyDigestFacts(state: WorkspaceState, today: string): DailyDigestFacts {
  const courseName = new Map(state.courses.map((course) => [course.id, course.name]));
  const tasksToday = state.tasks.filter((task) => task.date === today);
  const highRisks = computeStudyRisks(state, today)
    .risks.filter((risk) => risk.severity === "HIGH" || risk.severity === "CRITICAL")
    .slice(0, 3)
    .map((risk) => ({ severity: risk.severity, courseName: risk.courseName, title: risk.title }));
  let dueReviewCount = 0;
  for (const bucket of Object.values(state.knowledgeMastery)) {
    for (const record of Object.values(bucket)) {
      if (record.due && record.due <= today && record.attempts > 0) dueReviewCount += 1;
    }
  }
  const nearest = [...state.courses]
    .filter((course) => course.examDate >= today)
    .sort((left, right) => left.examDate.localeCompare(right.examDate))[0];
  const lastPractice = state.assessmentAttempts[0]
    ? {
        date: state.assessmentAttempts[0].createdAt.slice(0, 10),
        courseName: courseName.get(state.assessmentAttempts[0].courseId) ?? "课程",
        score: state.assessmentAttempts[0].score,
        correct: state.assessmentAttempts[0].correct,
        total: state.assessmentAttempts[0].total,
      }
    : null;
  return {
    today,
    tasksToday: tasksToday
      .filter((task) => task.status === "待完成")
      .slice(0, 8)
      .map((task) => ({
        courseName: courseName.get(task.courseId) ?? "课程",
        title: task.title,
        start: task.start,
        duration: task.duration,
      })),
    completedToday: tasksToday.filter((task) => task.status === "已完成").length,
    unfinishedToday: tasksToday.filter((task) => task.status === "待完成").length,
    highRisks,
    dueReviewCount,
    nearestExam: nearest
      ? {
          courseName: nearest.name,
          examDate: nearest.examDate,
          daysToExam: daysBetween(today, nearest.examDate),
        }
      : null,
    lastPractice,
  };
}

/** 过去 7 天：直接来自事实 + Learning Signals / Risk Engine 的派生块。 */
export function buildWeeklyDigestFacts(state: WorkspaceState, today: string): WeeklyDigestFacts {
  const cutoff = shiftDate(today, -6);
  const inWeek = (date: string) => date >= cutoff && date <= today;
  const practiceCount = state.assessmentAttempts.filter((attempt) =>
    inWeek(attempt.createdAt.slice(0, 10)),
  ).length;
  const completedTasks = state.auditLog.filter(
    (event) => event.action === "task.completed" && inWeek(event.createdAt.slice(0, 10)),
  ).length;
  const missedTasks = state.missedTasks.filter((task) => inWeek(task.date)).length;
  const signals = deriveLearningSignals(state, today);
  const highRisks = computeStudyRisks(state, today)
    .risks.filter((risk) => risk.severity === "HIGH" || risk.severity === "CRITICAL")
    .slice(0, 3)
    .map((risk) => ({ severity: risk.severity, courseName: risk.courseName, title: risk.title }));
  return {
    weekOf: isoWeekOf(today),
    practiceCount,
    completedTasks,
    missedTasks,
    strengths: signals.knowledgeStrengths
      .slice(0, 3)
      .map((entry) => `${entry.courseName} · ${entry.title}`),
    weaknesses: signals.knowledgeWeaknesses
      .slice(0, 3)
      .map((entry) => `${entry.courseName} · ${entry.title}`),
    trend: signals.trendWindows.overall,
    highRisks,
    reviewOverdue: signals.reviewBurden.overdueCount,
    reviewDueSoon: signals.reviewBurden.dueSoonCount,
  };
}

// ── deterministic 模板（AI 不可用时的完整文案）─────────────────────────

/** 退订/关闭入口：指向现有设置页；配置了公开地址时附直达链接。 */
function unsubscribeLines(): string[] {
  const base = process.env.FINALE_PUBLIC_BASE_URL?.trim().replace(/\/+$/, "");
  return base
    ? [`不想再收到学习提醒？打开 ${base} → 个人资料 → 主动学习通知 关闭。`]
    : ["不想再收到学习提醒？打开应用 → 个人资料 → 主动学习通知 关闭。"];
}

export function dailyDigestText(facts: DailyDigestFacts): string {
  const lines: string[] = [`期末星图 · 每日学习简报（${facts.today}）`, ""];
  if (facts.tasksToday.length) {
    lines.push(`今天还有 ${facts.unfinishedToday} 个待办：`);
    for (const task of facts.tasksToday) {
      lines.push(`- ${task.start} ${task.courseName} · ${task.title}（${task.duration} 分钟）`);
    }
  } else {
    lines.push("今天没有待完成任务。");
  }
  lines.push("", `今日已完成 ${facts.completedToday} 个任务。`);
  if (facts.highRisks.length) {
    lines.push("", "需要关注的风险：");
    for (const risk of facts.highRisks) {
      lines.push(`- [${risk.severity}] ${risk.courseName} · ${risk.title}`);
    }
  }
  if (facts.dueReviewCount) lines.push("", `有 ${facts.dueReviewCount} 个知识点到了复习时间。`);
  if (facts.nearestExam)
    lines.push(
      "",
      `最近的考试：${facts.nearestExam.courseName}（${facts.nearestExam.examDate}，还有 ${facts.nearestExam.daysToExam} 天）。`,
    );
  if (facts.lastPractice)
    lines.push(
      "",
      `最近一次练习：${facts.lastPractice.date} ${facts.lastPractice.courseName}，得分 ${facts.lastPractice.score}（${facts.lastPractice.correct}/${facts.lastPractice.total} 正确）。`,
    );
  lines.push("", "—— 本邮件由本地部署的期末星图生成。");
  lines.push(...unsubscribeLines());
  return lines.join("\n");
}

export function weeklyDigestText(facts: WeeklyDigestFacts): string {
  const trendLabel: Record<string, string> = {
    improving: "整体呈上升趋势",
    declining: "整体呈下降趋势",
    stable: "整体保持稳定",
    "insufficient-data": "练习量还不足以判断趋势",
  };
  const lines: string[] = [`期末星图 · 每周学习简报（${facts.weekOf}）`, ""];
  lines.push(
    `过去 7 天：练习 ${facts.practiceCount} 次，完成 ${facts.completedTasks} 个任务，错过 ${facts.missedTasks} 个任务。`,
  );
  lines.push(`趋势：${trendLabel[facts.trend] ?? facts.trend}。`);
  if (facts.strengths.length)
    lines.push("", "较扎实的知识点：", ...facts.strengths.map((item) => `- ${item}`));
  if (facts.weaknesses.length)
    lines.push("", "仍薄弱的知识点：", ...facts.weaknesses.map((item) => `- ${item}`));
  if (facts.highRisks.length) {
    lines.push("", "当前需要关注的风险：");
    for (const risk of facts.highRisks)
      lines.push(`- [${risk.severity}] ${risk.courseName} · ${risk.title}`);
  }
  lines.push(
    "",
    `复习负担：已过期 ${facts.reviewOverdue} 个、3 天内到期 ${facts.reviewDueSoon} 个。`,
  );
  lines.push("", "—— 本邮件由本地部署的期末星图生成。");
  lines.push(...unsubscribeLines());
  return lines.join("\n");
}

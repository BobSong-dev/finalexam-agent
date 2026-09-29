import "server-only";

import { buildAdaptivePlan, examPhaseLabel } from "../plan-engine";
import {
  DEFAULT_AVAILABILITY_MINUTES,
  DEFAULT_STUDY_DAY_START,
  PLAN_WINDOW_DAYS,
  addDaysToDateOnly,
  workspaceToday,
} from "./core";
import { dueReviewTopics, recentMissedTopics } from "./review";
import type { StudyTask } from "../types";
import type { WorkspaceState } from "../workspace-types";

/**
 * Batch 4（P2）：排期派生 seam（scheduling）。
 * 逐字搬家（自 workspace-store），无行为修改。
 *
 * invariant：无 IO、无 module singleton、无 persistence mutation——
 * 只对传入 workspace state 做确定性的排期/任务派生（不调用 mutateWorkspace，
 * 不读写文件）。rebuild 系列在调用方的同一 mutation callback 内执行。
 *
 * 依赖方向：scheduling → core / review / plan-engine / types；
 * 禁止依赖 workspace-store 或任何 domain 模块。
 * 消费方：当前经 workspace-store 过渡态；未来 plan.ts / practice.ts /
 * materials.ts 等单向 import 本层。
 */

/** 错过任务记录的保留上限（plan 域 rescheduleMissedTasks 共享）。 */
export const MISSED_TASKS_LIMIT = 60;

export function isValidClockTime(value: string): boolean {
  return /^([01]\d|2[0-3]):[0-5]\d$/.test(value);
}

export function clockTimeToMinutes(value: string): number {
  const [hours, minutes] = value.split(":").map(Number);
  return (hours ?? 0) * 60 + (minutes ?? 0);
}

function studyDayStartMinutes(state: WorkspaceState): number {
  const value = state.profile.studyDayStart ?? DEFAULT_STUDY_DAY_START;
  return isValidClockTime(value)
    ? clockTimeToMinutes(value)
    : clockTimeToMinutes(DEFAULT_STUDY_DAY_START);
}

export function rebuildTasksInState(
  state: WorkspaceState,
  trigger: "full" | "practice" = "full",
): void {
  if (!state.courses.length) {
    state.tasks = [];
    state.planSource = "schedule";
    return;
  }
  collectMissedTasksInState(state);
  rollAvailabilityForward(state);
  if (trigger === "practice" && state.planSource === "ai" && state.tasks.length) {
    injectMissedReviewTasks(state);
    return;
  }
  // Any automatic re-arrangement (analysis, availability change) is the
  // deterministic scheduler, never an AI call; record that honestly so the
  // UI never presents this plan as model output.
  state.planSource = "schedule";
  // A task id is a scheduling position, not a durable description of work.
  // Keep a completion only when the regenerated task still describes the
  // same course/date/time/focus; otherwise a changed plan must be actionable.
  const completedTaskIdentities = new Set(
    state.tasks.filter((task) => task.status === "已完成").map(taskCompletionIdentity),
  );
  const hiddenInsightIds = new Set(state.hiddenInsights ?? []);
  const visibleInsights = hiddenInsightIds.size
    ? state.insights.filter((insight) => !hiddenInsightIds.has(insight.id))
    : state.insights;
  state.tasks = buildAdaptivePlan({
    courses: state.courses,
    availability: state.availability,
    insights: visibleInsights,
    recentMisses: recentMissedTopics(state),
    dueTopics: dueReviewTopics(state),
    fromDate: workspaceToday(state),
    dayStartMinutes: studyDayStartMinutes(state),
  }).map((task) => ({
    ...task,
    status: completedTaskIdentities.has(taskCompletionIdentity(task)) ? "已完成" : "待完成",
  }));
}

function injectMissedReviewTasks(state: WorkspaceState): void {
  const today = workspaceToday(state);
  const dayStart = studyDayStartMinutes(state);
  const capacity = state.availability.find((item) => item.date === today)?.minutes ?? 0;
  const todayTasks = state.tasks.filter((task) => task.date === today);
  let used = todayTasks.reduce((total, task) => total + task.duration, 0);
  let slot = todayTasks.length;
  const existing = new Set(
    state.tasks
      .filter((task) => task.date >= today && task.type === "回顾")
      .map((task) => task.title),
  );
  for (const miss of recentMissedTopics(state)) {
    const course = state.courses.find((item) => item.id === miss.courseId);
    if (!course || course.examDate < today) continue;
    const marker = `重练错题「${miss.topic}」`;
    if ([...existing].some((title) => title.includes(marker))) continue;
    if (capacity - used < 15) break;
    const duration = Math.min(30, capacity - used);
    const phase = examPhaseLabel(
      Math.max(
        1,
        Math.ceil(
          (Date.parse(`${course.examDate}T00:00:00.000Z`) - Date.parse(`${today}T00:00:00.000Z`)) /
            86_400_000,
        ),
      ),
    );
    const task: StudyTask = {
      id: `${today}-${course.id}-miss-${slot}`,
      courseId: course.id,
      date: today,
      start: startClock(dayStart + used),
      duration,
      title: `${phase} · ${marker}并核对解题依据 · ${course.name}`,
      type: "回顾",
      status: "待完成",
      reason: `${miss.missedOn.slice(5).replace("-", "/")} 练习答错，安排重练巩固`,
      knowledge: miss.topic,
    };
    state.tasks.unshift(task);
    existing.add(task.title);
    used += duration;
    slot += 1;
  }
}

function startClock(totalMinutes: number): string {
  const wrapped = ((totalMinutes % 1_440) + 1_440) % 1_440;
  return `${String(Math.floor(wrapped / 60)).padStart(2, "0")}:${String(wrapped % 60).padStart(2, "0")}`;
}

export function collectMissedTasksInState(state: WorkspaceState): void {
  const today = workspaceToday(state);
  const missed = state.tasks.filter((task) => task.date < today && task.status !== "已完成");
  if (!missed.length) return;
  const existing = new Set(state.missedTasks.map(taskCompletionIdentity));
  const fresh = missed.map((task) => ({ ...task, status: "已错过" as const }));
  state.missedTasks = [
    ...fresh.filter((task) => !existing.has(taskCompletionIdentity(task))),
    ...state.missedTasks,
  ].slice(0, MISSED_TASKS_LIMIT);
  state.tasks = state.tasks.filter((task) => task.date >= today || task.status === "已完成");
}

function rollAvailabilityForward(state: WorkspaceState): void {
  const today = workspaceToday(state);
  const existingByDate = new Map(state.availability.map((item) => [item.date, item.minutes]));
  const templateMinutes = state.availability.map((item) => item.minutes);
  state.availability = Array.from({ length: PLAN_WINDOW_DAYS }, (_, index) => {
    const date = addDaysToDateOnly(today, index);
    return {
      date,
      minutes: existingByDate.get(date) ?? templateMinutes[index] ?? DEFAULT_AVAILABILITY_MINUTES,
    };
  });
}

export function taskCompletionIdentity(task: StudyTask): string {
  return [task.courseId, task.date, task.start, task.duration, task.type, task.title].join(
    "\u0001",
  );
}

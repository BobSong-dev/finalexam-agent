import "server-only";

import { readWorkspaceInternal, mutateWorkspaceConditionally } from "./core";
import { buildAdaptivePlan, examPhaseLabel } from "../plan-engine";
import {
  dateOnlyInTimeZone,
  DEFAULT_AVAILABILITY_MINUTES,
  DEFAULT_STUDY_DAY_START,
  PLAN_WINDOW_DAYS,
  addDaysToDateOnly,
  workspaceToday,
} from "./core";
import { dueReviewTopics, recentMissedTopics } from "./review";
import type { StudyTask } from "../types";
import type { WorkspaceState } from "../workspace-types";

/** 排期计算只操作传入状态。getCurrentWorkspace 负责在读到跨日窗口时持久化一次。 */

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
  collectMissedTasksInState(state);
  rollAvailabilityForward(state);
  if (!state.courses.length) {
    state.tasks = [];
    state.planSource = "schedule";
    return;
  }
  if (trigger === "practice" && state.planSource === "ai" && state.tasks.length) {
    injectMissedReviewTasks(state);
    state.tasks.sort(compareTaskTime);
    return;
  }
  // Any automatic re-arrangement (analysis, availability change) is the
  // deterministic scheduler, never an AI call; record that honestly so the
  // UI never presents this plan as model output.
  state.planSource = "schedule";
  const hiddenInsightIds = new Set(state.hiddenInsights ?? []);
  const visibleInsights = hiddenInsightIds.size
    ? state.insights.filter((insight) => !hiddenInsightIds.has(insight.id))
    : state.insights;
  const generated = buildAdaptivePlan({
    courses: state.courses,
    availability: state.availability,
    insights: visibleInsights,
    recentMisses: recentMissedTopics(state),
    dueTopics: dueReviewTopics(state),
    fromDate: workspaceToday(state),
    dayStartMinutes: studyDayStartMinutes(state),
  });
  state.tasks = fitSchedule(state, generated);
}

// Round up in the learner's timezone. 1440 means no slot remains today.
export function earliestToday(timeZone: string, now = new Date()): number {
  let minutes: number;
  try {
    minutes = clockTimeToMinutes(
      new Intl.DateTimeFormat("en-GB", {
        timeZone,
        hourCycle: "h23",
        hour: "2-digit",
        minute: "2-digit",
      }).format(now),
    );
  } catch {
    minutes = now.getHours() * 60 + now.getMinutes();
  }
  return Math.ceil((minutes + (now.getSeconds() || now.getMilliseconds() ? 1 : 0)) / 15) * 15;
}

function compareTaskTime(a: StudyTask, b: StudyTask) {
  return a.date.localeCompare(b.date) || a.start.localeCompare(b.start);
}

function rescheduledDetails(item: StudyTask, date: string, exam: string) {
  if (item.date === date) return item;
  const days = (Date.parse(exam) - Date.parse(date)) / 86_400_000;
  return {
    ...item,
    title: item.title.replace(
      /^(系统梳理|专项强化|冲刺模拟|考前冲刺)(?= · )/u,
      examPhaseLabel(days),
    ),
    reason: item.reason.replace(
      /(距(?:离)?考试(?:还剩|还有)?\s*)\d+(?=\s*天)|\d+(?=\s*天后考试)/gu,
      (_, prefix) => (prefix ?? "") + days,
    ),
  };
}

// Preserve completed work independently of the replacement plan. Only book
// pending work into free slots, within the horizon, exam date and daily budget.
export function fitSchedule(state: WorkspaceState, generated: StudyTask[], now = new Date()) {
  const today = dateOnlyInTimeZone(state.profile.timezone, now);
  const floor = earliestToday(state.profile.timezone, now);
  const startAt = studyDayStartMinutes(state);
  const exams = new Map(state.courses.map((c) => [c.id, c.examDate]));
  const days = state.availability
    .filter((d) => d.date >= today)
    .sort((a, b) => a.date.localeCompare(b.date));
  const fixed = state.tasks.filter(
    (t) => t.status === "已完成" && exams.has(t.courseId) && days.some((d) => d.date === t.date),
  );
  const tasks = [...fixed];
  const ids = new Set(fixed.map((t) => t.id));
  for (const item of generated) {
    if (
      fixed.some(
        (t) =>
          t.date === item.date &&
          t.courseId === item.courseId &&
          t.title === item.title &&
          t.type === item.type,
      )
    )
      continue;
    const exam = exams.get(item.courseId);
    if (!exam) continue;
    for (const day of days) {
      if (day.date < item.date || day.date > exam) continue;
      const booked = tasks.filter((t) => t.date === day.date);
      const earliest = Math.max(startAt, day.date === today ? floor : 0);
      const left = day.minutes - booked.reduce((sum, t) => sum + t.duration, 0);
      const duration = Math.min(item.duration, left, 1440 - earliest);
      if (duration < 15) continue;
      const start = freeStart(booked, duration, earliest);
      if (!start) continue;
      let id = item.id;
      while (ids.has(id)) id += "-next";
      ids.add(id);
      tasks.push({
        ...rescheduledDetails(item, day.date, exam),
        id,
        date: day.date,
        start,
        duration,
        status: "待完成",
      });
      break;
    }
  }
  return tasks.sort(compareTaskTime);
}

export function freeStart(tasks: StudyTask[], duration: number, earliest: number) {
  let cursor = earliest;
  for (const task of [...tasks].sort((a, b) => a.start.localeCompare(b.start))) {
    const start = clockTimeToMinutes(task.start);
    if (cursor + duration <= start) break;
    cursor = Math.max(cursor, start + task.duration);
  }
  return cursor + duration <= 1440 ? startClock(cursor) : undefined;
}

function injectMissedReviewTasks(state: WorkspaceState): void {
  const today = workspaceToday(state);
  const floor = earliestToday(state.profile.timezone);
  const dayStart = studyDayStartMinutes(state);
  let slot = state.tasks.length;
  for (const miss of recentMissedTopics(state)) {
    const course = state.courses.find((item) => item.id === miss.courseId);
    if (!course || course.examDate < today) continue;
    const marker = `重练错题「${miss.topic}」`;
    if (
      state.tasks.some(
        (task) =>
          task.courseId === course.id &&
          task.date >= today &&
          task.type === "回顾" &&
          task.title.includes(marker),
      )
    )
      continue;
    for (const day of state.availability) {
      if (day.date < today || day.date > course.examDate) continue;
      const booked = state.tasks.filter((t) => t.date === day.date);
      const earliest = day.date === today ? Math.max(dayStart, floor) : dayStart;
      const duration = Math.min(
        30,
        day.minutes - booked.reduce((sum, t) => sum + t.duration, 0),
        1440 - earliest,
      );
      if (duration < 15) continue;
      const start = freeStart(booked, duration, earliest);
      if (!start) continue;
      const phase = examPhaseLabel(
        Math.max(1, Math.ceil((Date.parse(course.examDate) - Date.parse(day.date)) / 86_400_000)),
      );
      while (state.tasks.some((t) => t.id === `${day.date}-${course.id}-miss-${slot}`)) slot++;
      const task: StudyTask = {
        id: `${day.date}-${course.id}-miss-${slot}`,
        courseId: course.id,
        date: day.date,
        start,
        reviewKind: "missed",
        intent: "review",
        duration,
        title: `${phase} · ${marker}并核对解题依据 · ${course.name}`,
        type: "回顾",
        status: "待完成",
        reason: `${miss.missedOn.slice(5).replace("-", "/")} 练习答错，安排重练巩固`,
        knowledge: miss.topic,
      };
      state.tasks.push(task);
      slot += 1;
      break;
    }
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

export function rollAvailabilityForward(state: WorkspaceState): void {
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

export function refreshWindowInState(state: WorkspaceState) {
  const today = workspaceToday(state);
  if (state.availability[0]?.date === today) return false;
  collectMissedTasksInState(state);
  rollAvailabilityForward(state);
  if (state.planSource !== "ai" || !state.tasks.some((t) => t.date >= today))
    rebuildTasksInState(state);
  else state.tasks = state.tasks.filter((t) => t.date >= today);
  return true;
}

/** Read-only snapshot for immediate server-side projection. */
export async function getCurrentWorkspace() {
  const state = await readWorkspaceInternal();
  if (state.availability[0]?.date === workspaceToday(state)) return state;
  return mutateWorkspaceConditionally((current) => ({
    changed: refreshWindowInState(current),
    result: current,
  }));
}

export function taskCompletionIdentity(task: StudyTask): string {
  return [task.courseId, task.date, task.start, task.duration, task.type, task.title].join(
    "\u0001",
  );
}

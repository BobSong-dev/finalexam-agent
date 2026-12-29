import { knowledgeKeysRelated, normalizeKnowledgeKey } from "../knowledge";
import type { StudyTask } from "../types";
import type { PublicWorkspaceState } from "../workspace-types";

type TodayData = Pick<
  PublicWorkspaceState,
  | "courses"
  | "questions"
  | "knowledgeMastery"
  | "missedTasks"
  | "assessmentAttempts"
  | "tasks"
  | "availability"
>;
export interface StudyAction {
  courseId: string;
  topic: string;
  task?: StudyTask;
  due?: string;
  mistake?: string;
  missed?: string;
  canPractice: boolean;
}

/** 只排序展示，额外建议不占用计划分钟，也不能完成原计划中的任务。 */
export function todayQueue(state: TodayData, today: string, riskOrder: string[]) {
  const courses = new Map(state.courses.filter((c) => c.examDate >= today).map((c) => [c.id, c]));
  const rows: StudyAction[] = [];
  const indexed = new Map<string, StudyAction>();
  const topicId = (courseId: string, topic: string) =>
    JSON.stringify([courseId, normalizeKnowledgeKey(topic)]);
  function add(courseId: string, topic: string, task?: StudyTask) {
    const id = topicId(courseId, topic);
    const existing = indexed.get(id);
    if (existing && !task) return existing;
    const row: StudyAction = { courseId, topic, task, canPractice: false };
    rows.push(row);
    if (!existing) indexed.set(id, row);
    return row;
  }
  const tasks = state.tasks.filter((t) => t.date === today);
  const pending = tasks.filter((t) => t.status === "待完成" && courses.has(t.courseId));
  for (const task of pending) add(task.courseId, task.knowledge ?? "", task);
  for (const courseId of courses.keys()) {
    for (const record of Object.values(state.knowledgeMastery[courseId] ?? {})) {
      if (record.due && record.due <= today && (record.attempts > 0 || record.rescheduled))
        add(courseId, record.title).due = record.due;
    }
  }
  const last = state.assessmentAttempts[0];
  if (last && courses.has(last.courseId)) {
    for (const item of last.items) {
      if (item.grade !== "wrong" && item.grade !== "partial") continue;
      const row = add(last.courseId, item.knowledge);
      row.mistake ??=
        item.feedback?.trim() ||
        item.prompt ||
        (item.grade === "partial" ? "部分正确" : "回答错误");
    }
  }
  for (const task of state.missedTasks) {
    if (!courses.has(task.courseId)) continue;
    const row = add(task.courseId, task.knowledge || task.title);
    if (!row.missed || row.missed < task.date) row.missed = task.date;
  }
  const priority = (row: StudyAction) => {
    const index = riskOrder.indexOf(row.courseId);
    return index < 0 ? riskOrder.length : index;
  };
  rows.sort(
    (a, b) =>
      Number(!!b.task) - Number(!!a.task) ||
      Number(!!b.due) - Number(!!a.due) ||
      priority(a) - priority(b) ||
      Number(!!b.mistake) - Number(!!a.mistake) ||
      (a.due ?? "").localeCompare(b.due ?? "") ||
      (a.task?.start ?? "").localeCompare(b.task?.start ?? "") ||
      (b.missed ?? "").localeCompare(a.missed ?? ""),
  );
  const capacity = state.availability.find((d) => d.date === today)?.minutes ?? 0;
  const completed = tasks.filter((t) => t.status === "已完成");
  const done = new Set(completed.map((t) => topicId(t.courseId, t.knowledge || t.title)));
  const planned = [...pending, ...completed].reduce((n, t) => n + t.duration, 0);
  const focus = rows
    .filter(
      (row) => row.task || (planned < capacity && !done.has(topicId(row.courseId, row.topic))),
    )
    .slice(0, 3);
  for (const row of focus) {
    const key = normalizeKnowledgeKey(row.topic);
    row.canPractice = state.questions.some(
      (q) =>
        q.courseId === row.courseId &&
        (!row.topic ||
          knowledgeKeysRelated(key, q.knowledgeKey || normalizeKnowledgeKey(q.knowledge))),
    );
  }
  return {
    focus,
    capacity,
    planned,
    completed,
    pendingCount: pending.length,
    due: rows.filter((r) => r.due),
    mistake: rows.find((r) => r.mistake),
    missedCount: rows.filter((r) => r.missed).length,
  };
}

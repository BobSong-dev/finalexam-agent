import "server-only";

import { createHash, randomUUID } from "node:crypto";
import {
  WorkspaceStoreError,
  clone,
  mutateWorkspace,
  mutateWorkspaceConditionally,
  now,
  workspaceToday,
  DEFAULT_STUDY_DAY_START,
} from "./core";
import { appendAudit } from "./audit";
import { hiddenKnowledgeKeys, recentMissedTopics } from "./review";
import {
  MISSED_TASKS_LIMIT,
  collectMissedTasksInState,
  freeStart,
  clockTimeToMinutes,
  refreshWindowInState,
  isValidClockTime,
  rebuildTasksInState,
  fitSchedule,
  earliestToday,
} from "./scheduling";
import { applyAiUsage } from "./usage";
import { insightImportance, planCourseCode } from "../plan-engine";
import { normalizeKnowledgeKey } from "../knowledge";
import type { AiPlanCourse, AiTokenUsage } from "../ai-types";
import type { KnowledgeMasteryRecord, StudyTask } from "../types";
import type { Availability, Course } from "../types";
import type { WorkspaceState } from "../workspace-types";

/**
 * AI 计划租约和写入约束：
 * - begin/abandon/replace 的 generation reservation（runId=randomUUID）、
 *   inputHash（有效输入快照的 sha256）、CAS 双校验（lease 匹配 + 当前
 *   inputHash 重算）、409 文案与清理方式逐字保持；
 * - replacePlanWithGeneratedPlan 全部步骤（CAS×2 → collectMissed →
 *   completion identity 保留 → 写入 → planSource → 清 lease → usage →
 *   audit）在同一次 mutateWorkspace callback 内按原顺序执行；
 * - 完成和撤销任务时都要追加审计记录。
 *
 * 依赖方向：plan → core / audit / scheduling / review / usage / plan-engine /
 * knowledge / types；禁止依赖 workspace-store 或其他 domain。
 */

export interface PlanGenerationContext {
  aiCourses: AiPlanCourse[];
  courses: Course[];
  availability: Availability[];
  studyDayStart: string;
}

export interface PlanGenerationReservation {
  runId: string;
  inputHash: string;
  context: PlanGenerationContext;
}

function createPlanGenerationContext(state: WorkspaceState): PlanGenerationContext {
  const insightsByCourse = new Map<string, AiPlanCourse["insights"]>();
  const hidden = new Set(state.hiddenInsights);
  const ranked = state.insights
    .filter((i) => !hidden.has(i.id))
    .sort(
      (left, right) =>
        right.frequency - left.frequency ||
        insightImportance(right) - insightImportance(left) ||
        left.mastery - right.mastery ||
        left.title.localeCompare(right.title),
    );
  for (const insight of ranked) {
    const list = insightsByCourse.get(insight.courseId) ?? [];
    if (list.length < 8) {
      list.push({
        title: insight.title.slice(0, 200),
        frequency: insight.frequency,
        importance: insightImportance(insight),
        trend: insight.trend,
      });
    }
    insightsByCourse.set(insight.courseId, list);
  }

  const missesByCourse = new Map<string, AiPlanCourse["recentMisses"]>();
  for (const miss of recentMissedTopics(state)) {
    const list = missesByCourse.get(miss.courseId) ?? [];
    if (list.length < 8) list.push({ topic: miss.topic.slice(0, 80), missedOn: miss.missedOn });
    missesByCourse.set(miss.courseId, list);
  }

  return {
    aiCourses: state.courses.map((course) => ({
      name: course.name,
      code: planCourseCode(course, state.courses),
      examDate: course.examDate,
      priority: course.priority,
      mastery: course.mastery,
      insights: insightsByCourse.get(course.id) ?? [],
      recentMisses: missesByCourse.get(course.id) ?? [],
    })),
    courses: clone(state.courses),
    availability: clone(state.availability),
    studyDayStart: isValidClockTime(state.profile.studyDayStart)
      ? state.profile.studyDayStart
      : DEFAULT_STUDY_DAY_START,
  };
}

function planGenerationInputHash(context: PlanGenerationContext): string {
  // materializeAiPlan uses only these course fields; hashing the same effective
  // inputs avoids rejecting harmless edits to teacher, term, color, and weight.
  const materializationCourses = context.courses.map((course) => ({
    id: course.id,
    name: course.name,
    code: course.code,
    examDate: course.examDate,
    mastery: course.mastery,
  }));
  return createHash("sha256")
    .update(
      JSON.stringify({
        aiCourses: context.aiCourses,
        materializationCourses,
        availability: context.availability,
        studyDayStart: context.studyDayStart,
      }),
    )
    .digest("hex");
}

/**
 * Claim ownership of the next AI plan result and freeze the exact provider and
 * materialization inputs used by that request. A newer claim supersedes an
 * older concurrent request, even when both use identical input data.
 */
export async function beginPlanGeneration(): Promise<PlanGenerationReservation> {
  return mutateWorkspace((state) => {
    refreshWindowInState(state);
    const context = createPlanGenerationContext(state);
    const runId = randomUUID();
    const inputHash = planGenerationInputHash(context);
    state.planGenerationLease = { runId, inputHash, startedAt: now() };
    return { runId, inputHash, context };
  });
}

/** Release only the caller's own unfinished reservation. */
export async function abandonPlanGeneration(runId: string): Promise<void> {
  await mutateWorkspaceConditionally((state) => {
    if (!runId || state.planGenerationLease?.runId !== runId) {
      return { changed: false, result: undefined };
    }
    delete state.planGenerationLease;
    return { changed: true, result: undefined };
  });
}

/**
 * 把错过的任务重新排进今天的计划。
 *
 * 错过的任务原本只被记录、不会自动补做；这里给用户一个显式的「补做」动作：
 * 选中若干条（默认全部）后，它们的知识点会作为到期复习参与重排，因此仍然受每日容量约束，
 * 不会被塞成一长串做不完的任务。
 */
export async function rescheduleMissedTasks(
  taskIds?: string[],
): Promise<{ workspace: WorkspaceState; rescheduled: number }> {
  return mutateWorkspace((state) => {
    const wanted = Array.isArray(taskIds) && taskIds.length ? new Set(taskIds) : undefined;
    const selected = state.missedTasks.filter((task) => (wanted ? wanted.has(task.id) : true));
    if (!selected.length) throw new WorkspaceStoreError("没有可重新安排的错过任务。", 400);

    // 把选中的错过任务转成「今天到期」的复习，交给排期器重新分配容量。
    const today = workspaceToday(state);
    for (const task of selected) {
      const courseId = task.courseId;
      if (!state.courses.some((course) => course.id === courseId)) continue;
      const title = (task.knowledge || task.title).slice(0, 120);
      const key = normalizeKnowledgeKey(title);
      if (!key) continue;
      const bucket = (state.knowledgeMastery[courseId] ??= {});
      const record: KnowledgeMasteryRecord = bucket[key] ?? {
        key,
        title,
        mastery: 0,
        attempts: 0,
        correct: 0,
      };
      record.due = today;
      // 补做只设置到期日，不生成虚假的判分记录。
      if (!record.attempts) record.rescheduled = true;
      bucket[key] = record;
    }
    const remaining = state.missedTasks.filter(
      (task) => !selected.some((item) => item.id === task.id),
    );
    state.missedTasks = remaining.slice(0, MISSED_TASKS_LIMIT);
    appendAudit(state, "plan.missed_rescheduled", "workspace", { tasks: selected.length });
    rebuildTasksInState(state);
    return { workspace: clone(state), rescheduled: selected.length };
  });
}

export async function rebuildPlan(): Promise<WorkspaceState> {
  return mutateWorkspace((state) => {
    // An explicit local rebuild is a newer plan decision than any in-flight AI
    // request, even when its source inputs otherwise remain unchanged.
    delete state.planGenerationLease;
    rebuildTasksInState(state);
    return clone(state);
  });
}

/**
 * Persist a freshly AI-generated plan. Completion states are carried over for
 * tasks whose scheduling identity still describes the same work, mirroring the
 * deterministic rebuild path.
 */
export async function replacePlanWithGeneratedPlan(
  tasks: StudyTask[],
  reservation: Pick<PlanGenerationReservation, "runId" | "inputHash">,
  usage?: AiTokenUsage,
): Promise<WorkspaceState> {
  return mutateWorkspace((state) => {
    const activeLease = state.planGenerationLease;
    if (
      !activeLease ||
      activeLease.runId !== reservation.runId ||
      activeLease.inputHash !== reservation.inputHash
    ) {
      throw new WorkspaceStoreError("已有更新的计划生成请求，本次旧结果未保存。", 409);
    }
    const currentInputHash = planGenerationInputHash(createPlanGenerationContext(state));
    if (currentInputHash !== reservation.inputHash) {
      throw new WorkspaceStoreError("计划生成期间学习数据发生变化，请重新生成。", 409);
    }
    collectMissedTasksInState(state);
    const hiddenByCourse = new Map(
      state.courses.map((c) => [c.id, hiddenKnowledgeKeys(state, c.id)]),
    );
    const visible = tasks.filter(
      (task) =>
        !task.knowledge ||
        !hiddenByCourse.get(task.courseId)?.has(normalizeKnowledgeKey(task.knowledge)),
    );
    if (tasks.length && !visible.length)
      throw new WorkspaceStoreError("生成的计划只包含已隐藏考点，请重新生成。", 502);
    state.tasks = fitSchedule(state, visible);
    state.planSource = "ai";
    delete state.planGenerationLease;
    applyAiUsage(state, usage);
    appendAudit(state, "plan.generated_ai", "workspace", { tasks: state.tasks.length });
    return state;
  });
}

export async function setTaskCompletion(id: string, completed: boolean): Promise<WorkspaceState> {
  return mutateWorkspace((state) => {
    const task = state.tasks.find((item) => item.id === id);
    if (!task) throw new WorkspaceStoreError("未找到学习任务。", 404);
    task.status = completed ? "已完成" : "待完成";
    appendAudit(state, completed ? "task.completed" : "task.reopened", id);
    return state;
  });
}

// ── F1 · R3：Risk Rescue（上下文组装 + 确定性变换 + CAS 应用）──────────

/** rescue 变更类型（AI proposal 的唯一合法操作集）。 */
export type RescueChangeType = "MOVE_TASK" | "DROP_LOW_PRIORITY" | "SPLIT_TASK";

export interface RescueProposalChange {
  type: RescueChangeType;
  taskId: string;
  reason: string;
}

export interface RescuePlanProposal {
  summary: string;
  changes: RescueProposalChange[];
  priorities: string[];
}

/** AI 的最小事实输入：只含 rescue 决策真正需要的字段。 */
export interface RescueContext {
  today: string;
  risks: Array<{
    id: string;
    type: string;
    severity: string;
    score: number;
    reasons: string[];
    metrics: Record<string, number | string>;
    courseName: string;
  }>;
  courses: Array<{
    courseId: string;
    name: string;
    examDate: string;
    priority: string;
    mastery: number;
  }>;
  missedSummary: {
    total: number;
    byCourse: Array<{ courseId: string; count: number }>;
    topics: string[];
  };
  dayStart?: string;
  todayStartMinutes?: number;
  existingTasks: Array<{
    start?: string;
    reason?: string;
    intent?: StudyTask["intent"];
    reviewKind?: StudyTask["reviewKind"];
    taskId: string;
    courseId: string;
    examDate?: string;
    date: string;
    duration: number;
    type: string;
    status: string;
    title: string;
    knowledge?: string;
  }>;
  availability: Array<{ date: string; minutes: number }>;
}

export function buildRescueContext(
  state: WorkspaceState,
  risks: RescueContext["risks"],
  today: string,
): RescueContext {
  const riskCourseIds = new Set(
    risks.flatMap((risk) => {
      const courseId = risk.id.split(":")[1] ?? "";
      return courseId ? [courseId] : [];
    }),
  );
  const missedByCourse = new Map<string, number>();
  for (const task of state.missedTasks) {
    missedByCourse.set(task.courseId, (missedByCourse.get(task.courseId) ?? 0) + 1);
  }
  return {
    today,
    risks,
    courses: state.courses
      .filter((course) => riskCourseIds.has(course.id))
      .map((course) => ({
        courseId: course.id,
        name: course.name,
        examDate: course.examDate,
        priority: course.priority,
        mastery: course.mastery,
      })),
    missedSummary: {
      total: state.missedTasks.length,
      byCourse: [...missedByCourse.entries()].map(([courseId, count]) => ({ courseId, count })),
      topics: state.missedTasks
        .map((task) => (task.knowledge || task.title).slice(0, 60))
        .slice(0, 10),
    },
    dayStart: state.profile.studyDayStart,
    todayStartMinutes: earliestToday(state.profile.timezone),
    existingTasks: state.tasks.map((task) => ({
      start: task.start,
      reason: task.reason,
      intent: task.intent,
      reviewKind: task.reviewKind,
      taskId: task.id,
      examDate: state.courses.find((c) => c.id === task.courseId)?.examDate,
      courseId: task.courseId,
      date: task.date,
      duration: task.duration,
      type: task.type,
      status: task.status,
      title: task.title,
      ...(task.knowledge ? { knowledge: task.knowledge } : {}),
    })),
    availability: state.availability.map((day) => ({ date: day.date, minutes: day.minutes })),
  };
}

export interface RescueTransformResult {
  tasks: StudyTask[];
  changedTaskIds: string[];
}

/**
 * 确定性地把 proposal 应用到现有任务（纯函数，不触 workspace）：
 * - MOVE_TASK：移动到 [today] 起第一个有剩余容量的日期（容量=该日 availability
 *   减去该日未变更任务的已排分钟，保证不超 availability）；
 * - DROP_LOW_PRIORITY：移除该任务（已完成任务拒绝删除，由 validate 保证）；
 * - SPLIT_TASK：拆为两个半时长任务（下限 15 分钟），原位顺序排布。
 * 保留未变更任务的原始字段，跳过已完成任务。
 */
export function transformTasksByRescueProposal(
  context: RescueContext,
  proposal: RescuePlanProposal,
): RescueTransformResult {
  const tasks = context.existingTasks.map((entry) => {
    return {
      id: entry.taskId,
      courseId: entry.courseId,
      date: entry.date,
      start: entry.start ?? "18:30",
      duration: entry.duration,
      title: entry.title,
      type: entry.type as StudyTask["type"],
      status: entry.status as StudyTask["status"],
      reason: entry.reason ?? "",
      ...(entry.intent ? { intent: entry.intent } : {}),
      ...(entry.reviewKind ? { reviewKind: entry.reviewKind } : {}),
      ...(entry.knowledge ? { knowledge: entry.knowledge } : {}),
    } satisfies StudyTask;
  });
  const byId = new Map(tasks.map((task) => [task.id, task]));
  const changed = new Set<string>();
  for (const change of proposal.changes) {
    const target = byId.get(change.taskId);
    if (!target) continue; // apply 侧已前置校验；此处置换为幂等忽略。
    if (target.status === "已完成") continue; // 完成任务永不被 rescue 触碰。
    if (change.type === "DROP_LOW_PRIORITY") {
      byId.delete(change.taskId);
      changed.add(change.taskId);
      continue;
    }
    if (change.type === "SPLIT_TASK") {
      if (target.duration < 30)
        throw new WorkspaceStoreError("不足 30 分钟的任务不能再拆分。", 409);
      const half = Math.floor(target.duration / 2);
      const rest = target.duration - half;
      if (clockTimeToMinutes(target.start) + half >= 1440)
        throw new WorkspaceStoreError("跨日任务请先移动再拆分。", 409);
      const base = target.start;
      const secondStart = shiftClock(base, half);
      target.duration = half;
      const split: StudyTask = {
        ...target,
        id: `${target.id}-split-${randomUUID().slice(0, 8)}`,
        start: secondStart,
        duration: rest,
      };
      byId.set(split.id, split);
      changed.add(change.taskId);
      continue;
    }
    // MOVE_TASK：第一个有剩余容量的日期。
    const plannedByDate = new Map<string, number>();
    for (const task of byId.values()) {
      plannedByDate.set(task.date, (plannedByDate.get(task.date) ?? 0) + task.duration);
    }
    const exam =
      context.existingTasks.find((t) => t.taskId === target.id)?.examDate ??
      context.courses.find((c) => c.courseId === target.courseId)?.examDate;
    for (const day of [...context.availability].sort((a, b) => a.date.localeCompare(b.date))) {
      if (day.date === target.date || day.date < context.today || (exam && day.date > exam))
        continue;
      if ((plannedByDate.get(day.date) ?? 0) + target.duration > day.minutes) continue;
      const start = freeStart(
        [...byId.values()].filter((t) => t.date === day.date),
        target.duration,
        Math.max(
          clockTimeToMinutes(context.dayStart ?? "18:30"),
          day.date === context.today ? (context.todayStartMinutes ?? 0) : 0,
        ),
      );
      if (!start) continue;
      target.date = day.date;
      target.start = start;
      changed.add(change.taskId);
      break;
    }
  }
  const result = [...byId.values()].sort(
    (left, right) => left.date.localeCompare(right.date) || left.start.localeCompare(right.start),
  );
  return { tasks: result, changedTaskIds: [...changed] };
}

function shiftClock(clock: string, minutes: number): string {
  const [hours, mins] = clock.split(":").map(Number);
  const total = ((hours ?? 0) * 60 + (mins ?? 0) + minutes) % 1_440;
  return `${String(Math.floor(total / 60)).padStart(2, "0")}:${String(total % 60).padStart(2, "0")}`;
}

export interface ApplyRescueResult {
  workspace: WorkspaceState;
  changedTaskIds: string[];
  beforeCount: number;
  afterCount: number;
}

/**
 * 应用时在同一个写锁内检查版本、重建上下文、变换任务并记审计。
 */
export async function applyRescueProposal(
  proposal: RescuePlanProposal,
  riskIds: string[],
  expectedRevision?: number,
): Promise<ApplyRescueResult> {
  return mutateWorkspace((state) => {
    if (expectedRevision !== undefined && expectedRevision !== (state.revision ?? 1) - 1)
      throw new WorkspaceStoreError("工作区已变化，请重新预览。", 409);
    const context = buildRescueContext(state, [], workspaceToday(state));
    const { tasks, changedTaskIds } = transformTasksByRescueProposal(context, proposal);
    if (changedTaskIds.length !== proposal.changes.length)
      throw new WorkspaceStoreError("没有合适的空闲时段或任务已变化，请重新预览。", 409);
    for (const day of state.availability) {
      const minutes = (list: StudyTask[]) =>
        list.filter((t) => t.date === day.date).reduce((n, t) => n + t.duration, 0);
      if (minutes(tasks) > Math.max(day.minutes, minutes(state.tasks)))
        throw new WorkspaceStoreError("抢救方案超过每日容量，请重新预览。", 409);
    }
    const beforeCount = state.tasks.length;
    delete state.planGenerationLease;
    state.tasks = tasks;
    state.planSource = "ai";
    appendAudit(state, "plan.rescue_applied", "workspace", {
      riskIds: riskIds.length,
      changedTaskIds: changedTaskIds.length,
      beforeCount,
      afterCount: tasks.length,
    });
    return { workspace: state, changedTaskIds, beforeCount, afterCount: tasks.length };
  });
}

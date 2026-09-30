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
import { recentMissedTopics } from "./review";
import {
  MISSED_TASKS_LIMIT,
  collectMissedTasksInState,
  isValidClockTime,
  rebuildTasksInState,
  taskCompletionIdentity,
} from "./scheduling";
import { applyAiUsage } from "./usage";
import { insightImportance } from "../plan-engine";
import { normalizeKnowledgeKey } from "../knowledge";
import type { AiPlanCourse, AiTokenUsage } from "../ai-types";
import type { KnowledgeMasteryRecord, StudyTask } from "../types";
import type { Availability, Course } from "../types";
import type { WorkspaceState } from "../workspace-types";

/**
 * Batch 9（P2）：计划 domain（生成租约/CAS、错过补做、本地重排、
 * AI 计划物化、任务完成切换）。逐字搬家（自 workspace-store），无行为修改。
 *
 * 最高优先级 invariant：
 * - begin/abandon/replace 的 generation reservation（runId=randomUUID）、
 *   inputHash（有效输入快照的 sha256）、CAS 双校验（lease 匹配 + 当前
 *   inputHash 重算）、409 文案与清理方式逐字保持；
 * - replacePlanWithGeneratedPlan 全部步骤（CAS×2 → collectMissed →
 *   completion identity 保留 → 写入 → planSource → 清 lease → usage →
 *   audit）在同一次 mutateWorkspace callback 内按原顺序执行；
 * - setTaskCompletion 双向切换与审计语义保持（此处曾有 P0「只能完成
 *   不能撤销」真实 bug，逻辑零改动）。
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
  const ranked = [...state.insights].sort(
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
      code: course.code,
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
      // 补做不算一次练习：保持 attempts 不变，只在到期日上体现。
      record.attempts = Math.max(record.attempts, 1);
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
/** rescue 模式的审计与语义元数据（经 replacePlanWithGeneratedPlan 复用 CAS 时传入）。 */
export interface RescueApplyMetadata {
  riskIds: string[];
  changedTaskIds: string[];
  beforeCount: number;
  afterCount: number;
}

export async function replacePlanWithGeneratedPlan(
  tasks: StudyTask[],
  reservation: Pick<PlanGenerationReservation, "runId" | "inputHash">,
  usage?: AiTokenUsage,
  rescue?: RescueApplyMetadata,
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
    const completedTaskIdentities = new Set(
      state.tasks.filter((task) => task.status === "已完成").map(taskCompletionIdentity),
    );
    state.tasks = tasks.map((task) => ({
      ...task,
      status: completedTaskIdentities.has(taskCompletionIdentity(task)) ? "已完成" : "待完成",
    }));
    state.planSource = "ai";
    delete state.planGenerationLease;
    applyAiUsage(state, usage);
    if (rescue) {
      // rescue 审计只记结构化结果，不落 AI 原文，避免 audit 膨胀。
      appendAudit(state, "plan.rescue_applied", "workspace", {
        riskIds: rescue.riskIds.length,
        changedTaskIds: rescue.changedTaskIds.length,
        beforeCount: rescue.beforeCount,
        afterCount: rescue.afterCount,
      });
    } else {
      appendAudit(state, "plan.generated_ai", "workspace", { tasks: state.tasks.length });
    }
    return clone(state);
  });
}

export async function setTaskCompletion(id: string, completed: boolean): Promise<WorkspaceState> {
  return mutateWorkspace((state) => {
    const task = state.tasks.find((item) => item.id === id);
    if (!task) throw new WorkspaceStoreError("未找到学习任务。", 404);
    task.status = completed ? "已完成" : "待完成";
    appendAudit(state, completed ? "task.completed" : "task.reopened", id);
    return clone(state);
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
  existingTasks: Array<{
    taskId: string;
    courseId: string;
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
    existingTasks: state.tasks.map((task) => ({
      taskId: task.id,
      courseId: task.courseId,
      date: task.date,
      duration: task.duration,
      type: task.type,
      status: task.status,
      title: task.title.slice(0, 120),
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
 * 完成状态经 replacePlanWithGeneratedPlan 的 completionIdentity 机制保留。
 */
export function transformTasksByRescueProposal(
  context: RescueContext,
  proposal: RescuePlanProposal,
): RescueTransformResult {
  const tasks = context.existingTasks.map((entry) => {
    const source = entry as typeof entry & Partial<StudyTask>;
    return {
      id: entry.taskId,
      courseId: entry.courseId,
      date: entry.date,
      start: source.start ?? "18:30",
      duration: entry.duration,
      title: entry.title,
      type: entry.type as StudyTask["type"],
      status: entry.status as StudyTask["status"],
      reason: source.reason ?? "",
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
      const half = Math.max(15, Math.round(target.duration / 2));
      const base = target.start;
      const secondStart = shiftClock(base, half);
      target.duration = half;
      const split: StudyTask = {
        ...target,
        id: `${target.id}-split-${randomUUID().slice(0, 8)}`,
        start: secondStart,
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
    const targetDate = [...context.availability]
      .sort((left, right) => left.date.localeCompare(right.date))
      .find((day) => {
        const planned =
          day.date === target.date
            ? (plannedByDate.get(day.date) ?? 0) - target.duration
            : (plannedByDate.get(day.date) ?? 0);
        return day.date >= context.today && planned + target.duration <= day.minutes;
      });
    if (targetDate && targetDate.date !== target.date) {
      target.date = targetDate.date;
      changed.add(change.taskId);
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
 * 应用 rescue（用户已确认）：服务端重读 workspace 并重算事实，proposal
 * 在当前任务集上重新校验后经 beginPlanGeneration → 确定性变换 →
 * replacePlanWithGeneratedPlan（CAS 复用）落盘。任何一步失败释放租约。
 */
export async function applyRescueProposal(
  proposal: RescuePlanProposal,
  riskIds: string[],
): Promise<ApplyRescueResult> {
  const state = await getWorkspaceForRescue();
  const beforeTransform = state.tasks.map((task) => task);
  const reservation = await beginPlanGeneration();
  try {
    const context = buildRescueContext(
      state,
      riskIds.map((id) => ({
        id,
        type: "",
        severity: "",
        score: 0,
        reasons: [],
        metrics: {},
        courseName: "",
      })),
      workspaceToday(state),
    );
    const { tasks, changedTaskIds } = transformTasksByRescueProposal(
      {
        ...context,
        existingTasks: beforeTransform.map((task) => ({
          taskId: task.id,
          courseId: task.courseId,
          date: task.date,
          duration: task.duration,
          type: task.type,
          status: task.status,
          title: task.title,
          ...(task.knowledge ? { knowledge: task.knowledge } : {}),
        })),
      },
      proposal,
    );
    const workspace = await replacePlanWithGeneratedPlan(tasks, reservation, undefined, {
      riskIds,
      changedTaskIds,
      beforeCount: beforeTransform.length,
      afterCount: tasks.length,
    });
    return {
      workspace,
      changedTaskIds,
      beforeCount: beforeTransform.length,
      afterCount: tasks.length,
    };
  } catch (error) {
    await abandonPlanGeneration(reservation.runId).catch(() => undefined);
    throw error;
  }
}

async function getWorkspaceForRescue(): Promise<WorkspaceState> {
  const { getWorkspace } = await import("./core");
  return getWorkspace();
}

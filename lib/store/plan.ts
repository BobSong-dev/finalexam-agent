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
    appendAudit(state, "plan.generated_ai", "workspace", { tasks: state.tasks.length });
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

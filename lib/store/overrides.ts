import "server-only";

import { WorkspaceStoreError, clone, mutateWorkspace, now } from "./core";
import { refreshCourseWeights } from "./content-lifecycle";
import { appendAudit } from "./audit";
import { rebuildTasksInState } from "./scheduling";
import type { WorkspaceState } from "../workspace-types";

/**
 * Batch 11（P2）：用户覆盖 domain（考点隐藏 / 答案修正）。
 * 逐字搬家（自 workspace-store），无行为修改。
 *
 * identity invariant：hiddenInsights / answerOverrides 全部以稳定 id
 * （insight.id / question.id，即 material-{id}-point-{index} 位置型 id 体系）
 * 为键——无数组索引、无宽松匹配。位置型 id 的清理规则归
 * content-lifecycle / courses / materials / synthesis 域，本域只做读写。
 *
 * 依赖方向：overrides → core / audit / scheduling / types；
 * 禁止依赖 workspace-store 或其他 domain。
 */

export async function setInsightHidden(
  insightId: string,
  hidden: boolean,
): Promise<WorkspaceState> {
  return mutateWorkspace((state) => {
    const exists = state.insights.some((item) => item.id === insightId);
    if (!exists) throw new WorkspaceStoreError("未找到该考点。", 404);
    const current = new Set(state.hiddenInsights ?? []);
    if (hidden) current.add(insightId);
    else current.delete(insightId);
    state.hiddenInsights = [...current];
    appendAudit(state, hidden ? "insight.hidden" : "insight.restored", insightId);
    // 忽略/恢复考点会改变排期依据，任务需要按新的考点集合重排。
    const courseId = state.insights.find((item) => item.id === insightId)?.courseId;
    if (courseId) {
      refreshCourseWeights(state, courseId);
      rebuildTasksInState(state);
    }
    return clone(state);
  });
}

/** 修正某道题的正确答案；练习判分与错题回顾都会使用修正后的答案。 */
export async function setQuestionAnswerOverride(
  questionId: string,
  answer: string,
): Promise<WorkspaceState> {
  if (typeof answer !== "string" || answer.length > 2_000) {
    throw new WorkspaceStoreError("答案必须是不超过 2000 字的字符串。", 400);
  }
  const trimmed = answer.trim();
  return mutateWorkspace((state) => {
    const question = state.questions.find((item) => item.id === questionId);
    if (!question) throw new WorkspaceStoreError("未找到该题目。", 404);
    if (!trimmed) {
      delete state.answerOverrides?.[questionId];
    } else {
      state.answerOverrides = {
        ...(state.answerOverrides ?? {}),
        [questionId]: { answer: trimmed, updatedAt: now() },
      };
    }
    appendAudit(state, "question.answer_overridden", questionId);
    return clone(state);
  });
}

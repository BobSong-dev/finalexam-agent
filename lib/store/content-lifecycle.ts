import "server-only";

import { insightImportance } from "../plan-engine";
import { clamp } from "./core";
import type { WorkspaceState } from "../workspace-types";

/**
 * Batch 6（P2）：内容生命周期 seam。
 * 逐字搬家（自 workspace-store），无行为修改。
 *
 * 职责：内容版本变化后，与内容身份/位置绑定的用户覆盖、综合结果及
 * 课程派生字段的失效或刷新。全部函数为纯 state-local（无 IO、
 * 无 mutateWorkspace、无 module singleton），在调用方的同一
 * mutation callback 内执行。
 *
 * 本层承载已实证修复的正确性不变式（位置型 ID 双 bug），受
 * material-deletion / synthesis-refresh 专门回归网保护——迁移时禁止
 * 任何"顺便简化"。
 *
 * 依赖方向：content-lifecycle → core / plan-engine / types；
 * 禁止依赖 workspace-store 或任何 domain 模块。
 */

/**
 * 综合考点/题目 id（synthesis-{courseId}-point/question-{index}）与物级同样
 * 是位置型：重新综合会按模型输出顺序重建同一批 id，但内容与顺序由模型重新给出。
 * 针对旧综合内容的用户决定不得绑定到同下标的新内容：
 * - 旧 hiddenInsights 键会把新综合考点从 UI、练习池与计划中静默移除，
 *   且死键无法通过 API 解除（setInsightHidden 要求考点存在）；
 * - 旧 answerOverrides 键会经 effectiveAnswer 成为新题的判分答案，
 *   回答新题的正确答案反而被判错。
 * 因此综合内容被销毁的每个位置都必须随之一并清除：
 * - invalidateCourseSynthesis：重分析/删资料使综合失效；
 * - saveCourseSynthesis：直接重新综合不经过失效路径，旧内容在同一个 mutation
 *   内被同 id 的新内容替换。
 * 只影响 synthesis-{courseId}- 作用域的用户决定；物级键、掌握度与练习历史
 * 均不触碰。
 */
export function purgeSynthesisScopedUserOverrides(state: WorkspaceState, courseId: string): void {
  if (state.hiddenInsights?.length) {
    state.hiddenInsights = state.hiddenInsights.filter(
      (insightId) => !insightId.startsWith(`synthesis-${courseId}-`),
    );
  }
  if (state.answerOverrides) {
    for (const questionId of Object.keys(state.answerOverrides)) {
      if (questionId.startsWith(`synthesis-${courseId}-`)) delete state.answerOverrides[questionId];
    }
  }
}

/**
 * 位置型 id（material-{id}-point/question-{index}）在重新分析时会按相同规则再生，
 * 但内容与顺序由模型重新给出：旧的用户决定（忽略考点/修正答案）属于旧内容，
 * 保留会错误作用于重新生成的不同内容（新考点被静默隐藏、新题按旧修正判分）。
 * 因此在 id 空间被重建（重新分析）或作废（删除资料）时，必须随之清除。
 */
export function purgeMaterialScopedUserOverrides(state: WorkspaceState, materialId: string): void {
  if (state.hiddenInsights?.length) {
    state.hiddenInsights = state.hiddenInsights.filter(
      (insightId) => !insightId.startsWith(`material-${materialId}-`),
    );
  }
  if (state.answerOverrides) {
    for (const questionId of Object.keys(state.answerOverrides)) {
      if (questionId.startsWith(`material-${materialId}-`))
        delete state.answerOverrides[questionId];
    }
  }
}

export function invalidateCourseSynthesis(state: WorkspaceState, courseId: string): void {
  delete state.courseSyntheses[courseId];
  state.insights = state.insights.filter((item) => !item.id.startsWith(`synthesis-${courseId}-`));
  state.questions = state.questions.filter((item) => !item.id.startsWith(`synthesis-${courseId}-`));
  // 综合内容在此销毁：其上的用户忽略与答案修正随内容一同失效。
  purgeSynthesisScopedUserOverrides(state, courseId);
}

export function refreshCourseWeights(state: WorkspaceState, courseId: string): void {
  const course = state.courses.find((item) => item.id === courseId);
  if (!course) return;
  const insights = state.insights.filter((item) => item.courseId === courseId);
  if (!insights.length) {
    course.highFrequencyWeight = 0.5;
    return;
  }
  course.highFrequencyWeight = clamp(
    insights.reduce((sum, item) => sum + insightImportance(item), 0) / (insights.length * 5),
    0.2,
    1,
  );
}

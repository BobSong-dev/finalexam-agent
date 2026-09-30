import "server-only";

import { createHash } from "node:crypto";
import { WorkspaceStoreError, clone, mutateWorkspace } from "./core";
import { applyAiUsage } from "./usage";
import { knowledgeMasteryFor, refreshCourseMastery, refreshInsightMastery } from "./review";
import { rebuildTasksInState } from "./scheduling";
import { purgeSynthesisScopedUserOverrides, refreshCourseWeights } from "./content-lifecycle";
import { normalizeKnowledgeKey } from "../knowledge";
import type { AiTokenUsage, CourseSynthesis } from "../ai-types";
import type { Insight, Question } from "../types";
import type { WorkspaceState } from "../workspace-types";

/**
 * Batch 8（P2）：课程综合 domain。逐字搬家（自 workspace-store），无行为修改。
 *
 * invariant（全部逐字保持）：source snapshot 创建/比对（materialId+updatedAt+
 * analysisHash 三元组）、CAS 409、位置型 id 重建（synthesis-{courseId}-point/
 * question-{index}）、purgeSynthesisScopedUserOverrides、AI priority 不写入
 * 掌握度（mastery 来自练习记录）、usage/refresh/rebuild 在同一 mutation 内
 * 按原顺序执行。
 *
 * 依赖方向：synthesis → core / audit / usage / review / scheduling /
 * content-lifecycle / knowledge / types；禁止依赖 workspace-store、materials
 * 或其他 domain。
 */

/**
 * Immutable evidence set used to guard an expensive course synthesis write.
 * The request captures it before calling an AI provider; saving the result
 * succeeds only when the same analyzed materials still back the course.
 */
export interface CourseSynthesisSourceSnapshot {
  sources: ReadonlyArray<{
    materialId: string;
    updatedAt: string;
    analysisHash: string;
  }>;
}

/**
 * Capture the exact analyzed inputs for a course-level AI request. This is
 * intentionally server-only metadata and must never be returned to clients.
 */
export function createCourseSynthesisSourceSnapshot(
  workspace: WorkspaceState,
  courseId: string,
): CourseSynthesisSourceSnapshot {
  return { sources: courseSynthesisSourceEntries(workspace, courseId) };
}

export async function saveCourseSynthesis(
  courseId: string,
  synthesis: CourseSynthesis,
  sourceSnapshot: CourseSynthesisSourceSnapshot,
  usage?: AiTokenUsage,
): Promise<WorkspaceState> {
  return mutateWorkspace((state) => {
    const course = state.courses.find((item) => item.id === courseId);
    if (!course) throw new WorkspaceStoreError("未找到课程。", 404);
    if (!courseSynthesisSnapshotMatches(state, courseId, sourceSnapshot)) {
      throw new WorkspaceStoreError("资料在课程综合期间发生变化，请重新生成。", 409);
    }
    state.courseSyntheses[courseId] = synthesis;
    state.insights = state.insights.filter((item) => item.courseId !== courseId);
    state.questions = state.questions.filter(
      (item) => !item.id.startsWith(`synthesis-${courseId}-`),
    );
    // 重新综合按位置型 id 重建综合考点/题目空间（本路径不经过 invalidateCourseSynthesis）：
    // 旧综合内容上的忽略与答案修正必须随旧内容一并清除，不得绑定同下标的新内容。
    purgeSynthesisScopedUserOverrides(state, courseId);
    const analyzedCount = Math.max(
      1,
      state.materials.filter(
        (item) => item.courseId === courseId && Boolean(state.documentAnalyses[item.id]),
      ).length,
    );
    const pointTitles = new Map(
      synthesis.highFrequencyPoints.map((point) => [point.id, point.title]),
    );
    state.insights.push(
      ...synthesis.highFrequencyPoints.map((point, index): Insight => ({
        id: `synthesis-${courseId}-point-${index}`,
        courseId,
        title: point.title,
        frequency: Math.max(
          1,
          Math.min(analyzedCount, point.frequency, point.sources.length || analyzedCount),
        ),
        importance: Math.max(
          1,
          Math.min(5, Math.round(point.frequency >= analyzedCount ? 5 : point.frequency + 1)),
        ),
        // AI 的 priority 只影响排序，不写入掌握度；掌握度来自练习记录。
        mastery: knowledgeMasteryFor(state, courseId, point.title),
        trend: point.trend === "已掌握" ? "需巩固" : point.trend,
        sources: point.sources,
        summary: point.summary,
      })),
    );
    state.questions.push(
      ...synthesis.generatedQuestions.map((question, index): Question => {
        const knowledge =
          (question.knowledgeId && pointTitles.get(question.knowledgeId)) || question.knowledge;
        return {
          id: `synthesis-${courseId}-question-${index}`,
          courseId,
          type: question.type,
          prompt: question.prompt,
          choices: question.choices.length ? question.choices : undefined,
          answer: question.answer,
          explanation: question.explanation,
          source: question.sourceLocation || "课程综合",
          knowledge,
          knowledgeKey: normalizeKnowledgeKey(knowledge),
          difficulty: question.difficulty,
          pitfalls: question.pitfalls,
        };
      }),
    );
    applyAiUsage(state, usage);
    refreshInsightMastery(state, courseId);
    refreshCourseWeights(state, courseId);
    refreshCourseMastery(state, courseId);
    rebuildTasksInState(state);
    return clone(state);
  });
}

function courseSynthesisSourceEntries(
  state: WorkspaceState,
  courseId: string,
): Array<{ materialId: string; updatedAt: string; analysisHash: string }> {
  return state.materials
    .filter(
      (material) => material.courseId === courseId && Boolean(state.documentAnalyses[material.id]),
    )
    .map((material) => ({
      materialId: material.id,
      updatedAt: material.updatedAt,
      analysisHash: createHash("sha256")
        .update(JSON.stringify(state.documentAnalyses[material.id]))
        .digest("hex"),
    }))
    .sort((left, right) => left.materialId.localeCompare(right.materialId));
}

function courseSynthesisSnapshotMatches(
  state: WorkspaceState,
  courseId: string,
  snapshot: CourseSynthesisSourceSnapshot,
): boolean {
  if (!snapshot || !Array.isArray(snapshot.sources)) return false;
  const current = courseSynthesisSourceEntries(state, courseId);
  if (current.length !== snapshot.sources.length) return false;
  return current.every((entry, index) => {
    const expected = snapshot.sources[index];
    return (
      expected &&
      entry.materialId === expected.materialId &&
      entry.updatedAt === expected.updatedAt &&
      entry.analysisHash === expected.analysisHash
    );
  });
}

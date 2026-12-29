import "server-only";

import { insightTrend, knowledgeMasteryFor } from "../learning/insights";
import { normalizeKnowledgeKey } from "../knowledge";
import { averageMastery } from "../learning/mastery";
import { addDaysToDateOnly, clamp, workspaceToday, dateOnlyInTimeZone } from "./core";
import type { RecentMissedTopic } from "../types";
import type { WorkspaceState } from "../workspace-types";

/**
 * Batch 3（P2）：跨域学习状态派生层（review seam）。
 * 逐字搬家（自 workspace-store），无行为修改。
 *
 * invariant（不是无副作用纯函数——两个 refresh 会改传入 state）：
 * - 不访问文件系统；
 * - 不调用 mutateWorkspace；
 * - 不读取/修改任何 module singleton；
 * - 无外部副作用；
 * - 只基于传入 state 做确定性计算/更新派生字段。
 *
 * 消费方（单向依赖本层）：practice（判分后刷新掌握度）、rebuild/plan
 * （到期与错题主题进排期）、materials/synthesis（重分析/综合后投影掌握度）。
 * 本层禁止依赖任何 domain 模块与 workspace-store。
 */

/** 忽略范围仅限当前课程，避免影响其他课程的同名考点。 */
export function hiddenKnowledgeKeys(state: WorkspaceState, courseId: string) {
  const hidden = new Set(state.hiddenInsights);
  return new Set(
    state.insights
      .filter((i) => i.courseId === courseId && hidden.has(i.id))
      .map((i) => normalizeKnowledgeKey(i.title)),
  );
}

/** 包括错过到期日且尚未重新排期的考点。 */
export function dueReviewTopics(
  state: WorkspaceState,
  today = workspaceToday(state),
): RecentMissedTopic[] {
  const topics: RecentMissedTopic[] = [];
  for (const [courseId, bucket] of Object.entries(state.knowledgeMastery ?? {})) {
    if (!state.courses.some((course) => course.id === courseId)) continue;
    const hidden = hiddenKnowledgeKeys(state, courseId);
    for (const record of Object.values(bucket)) {
      if (hidden.has(record.key)) continue;
      if (!record.due || record.due > today || (!record.attempts && !record.rescheduled)) continue;
      topics.push({ courseId, topic: record.title, missedOn: record.due, kind: "due" });
    }
  }
  return topics.sort((left, right) => left.missedOn.localeCompare(right.missedOn)).slice(0, 12);
}

/** 把 knowledgeMastery 投影回考点卡片（卡片是展示层，掌握度的真源在 knowledgeMastery）。 */
export function refreshInsightMastery(state: WorkspaceState, courseId: string): void {
  for (const insight of state.insights) {
    if (insight.courseId !== courseId) continue;
    insight.mastery = knowledgeMasteryFor(state, courseId, insight.title);
    insight.trend = insightTrend(insight);
  }
}

/**
 * 课程掌握度 = 已练习知识点的平均值。没有任何练习记录时保持 0，
 * UI 会据此显示「尚无练习数据」而不是一个凭空的百分比。
 */
export function refreshCourseMastery(state: WorkspaceState, courseId: string): void {
  const course = state.courses.find((item) => item.id === courseId);
  if (!course) return;
  const records = Object.values(state.knowledgeMastery[courseId] ?? {}).filter(
    (record) => record.attempts > 0,
  );
  course.mastery = records.length ? clamp(averageMastery(records), 0, 100) : 0;
}

/**
 * Knowledge topics the learner answered wrong in practice attempts over the
 * last seven days. The plan builder resurfaces them as explicit review tasks
 * (spaced-repetition style) so a real mistake comes back instead of being
 * absorbed into generic course-level work.
 */
export function recentMissedTopics(state: WorkspaceState): RecentMissedTopic[] {
  const today = workspaceToday(state);
  const cutoff = addDaysToDateOnly(today, -7);
  const latestByTopic = new Map<string, RecentMissedTopic>();
  const hidden = new Map(state.courses.map((c) => [c.id, hiddenKnowledgeKeys(state, c.id)]));
  for (const attempt of state.assessmentAttempts) {
    const missedOn = dateOnlyInTimeZone(state.profile.timezone, new Date(attempt.createdAt));
    if (missedOn < cutoff || missedOn > today) continue;
    for (const item of attempt.items) {
      if (item.grade !== "wrong" && item.grade !== "partial") continue;
      const topic = item.knowledge.trim().slice(0, 80) || item.prompt.trim().slice(0, 80);
      if (
        !topic ||
        hidden.get(attempt.courseId)?.has(item.knowledgeKey || normalizeKnowledgeKey(topic))
      )
        continue;
      const key = `${attempt.courseId}\u0001${topic}`;
      const existing = latestByTopic.get(key);
      if (!existing || missedOn > existing.missedOn)
        latestByTopic.set(key, { courseId: attempt.courseId, topic, missedOn });
    }
  }
  return [...latestByTopic.values()]
    .sort((left, right) => left.missedOn.localeCompare(right.missedOn))
    .slice(0, 12);
}

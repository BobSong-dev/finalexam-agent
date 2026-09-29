import "server-only";

import { insightImportance } from "../plan-engine";
import { knowledgeKeysRelated, normalizeKnowledgeKey } from "../knowledge";
import { addDaysToDateOnly, clamp, workspaceToday } from "./core";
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

/**
 * 今天（或更早）到期该复习的知识点。错过的到期日不会被静默跳过：
 * 只要 due <= today 就会出现，直到练习重新排期。
 */
export function dueReviewTopics(
  state: WorkspaceState,
  today = workspaceToday(state),
): RecentMissedTopic[] {
  const topics: RecentMissedTopic[] = [];
  for (const [courseId, bucket] of Object.entries(state.knowledgeMastery ?? {})) {
    if (!state.courses.some((course) => course.id === courseId)) continue;
    for (const record of Object.values(bucket)) {
      if (!record.due || record.due > today || record.attempts === 0) continue;
      topics.push({ courseId, topic: record.title, missedOn: record.due, kind: "due" });
    }
  }
  return topics.sort((left, right) => left.missedOn.localeCompare(right.missedOn)).slice(0, 12);
}

/** 读取某个知识点标题对应的练习掌握度；没有记录时为 0。 */
export function knowledgeMasteryFor(
  state: WorkspaceState,
  courseId: string,
  title: string,
): number {
  const bucket = state.knowledgeMastery[courseId];
  if (!bucket) return 0;
  const key = normalizeKnowledgeKey(title);
  const exact = bucket[key];
  if (exact) return exact.mastery;
  const related = Object.values(bucket).filter((record) => knowledgeKeysRelated(record.key, key));
  if (!related.length) return 0;
  return Math.round(related.reduce((sum, record) => sum + record.mastery, 0) / related.length);
}

/** 把 knowledgeMastery 投影回考点卡片（卡片是展示层，掌握度的真源在 knowledgeMastery）。 */
export function refreshInsightMastery(state: WorkspaceState, courseId: string): void {
  for (const insight of state.insights) {
    if (insight.courseId !== courseId) continue;
    insight.mastery = knowledgeMasteryFor(state, courseId, insight.title);
    insight.trend =
      insight.mastery >= 80
        ? "已掌握"
        : insightImportance(insight) >= 4 || insight.frequency >= 2
          ? "高频"
          : "需巩固";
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
  course.mastery = records.length
    ? clamp(
        Math.round(records.reduce((sum, record) => sum + record.mastery, 0) / records.length),
        0,
        100,
      )
    : 0;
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
  for (const attempt of state.assessmentAttempts) {
    const missedOn = attempt.createdAt.slice(0, 10);
    if (missedOn < cutoff || missedOn > today) continue;
    for (const item of attempt.items) {
      if (item.grade !== "wrong" && item.grade !== "partial") continue;
      const topic = item.knowledge.trim().slice(0, 80) || item.prompt.trim().slice(0, 80);
      if (!topic) continue;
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

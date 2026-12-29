import type { CourseSynthesisPoint } from "../ai-types";
import type { Insight } from "../types";
import type { WorkspaceState } from "../workspace-types";
import { insightImportance } from "../plan-engine";
import { normalizeKnowledgeKey } from "../knowledge";
import { averageMastery, matchingRecords } from "./mastery";

export function knowledgeMasteryFor(state: WorkspaceState, courseId: string, title: string) {
  const bucket = state.knowledgeMastery[courseId];
  return bucket ? averageMastery(matchingRecords(bucket, normalizeKnowledgeKey(title))) : 0;
}

export function insightTrend({
  mastery,
  frequency,
}: Pick<Insight, "mastery" | "frequency">): Insight["trend"] {
  return mastery >= 80 ? "已掌握" : frequency >= 2 ? "高频" : "需巩固";
}

// 综合替换了单份资料卡片。失效后只补齐缺失的 id，保留其他资料的用户设置。
export function restoreMaterialInsights(state: WorkspaceState, courseId?: string) {
  const existing = new Set(state.insights.map((i) => i.id));
  for (const material of state.materials) {
    if ((courseId && material.courseId !== courseId) || state.courseSyntheses[material.courseId])
      continue;
    const analysis = state.documentAnalyses[material.id];
    if (!Array.isArray(analysis?.keyPoints)) continue;
    for (const [index, point] of analysis.keyPoints.entries()) {
      const id = `material-${material.id}-point-${index}`;
      if (existing.has(id) || !point?.evidence || typeof point.title !== "string") continue;
      const mastery = knowledgeMasteryFor(state, material.courseId, point.title);
      const { label, location, quote } = point.evidence;
      state.insights.push({
        id,
        courseId: material.courseId,
        title: point.title,
        frequency: 1,
        importance: Math.max(1, Math.min(5, point.importance || 1)),
        mastery,
        trend: insightTrend({ mastery, frequency: 1 }),
        sources: [[label, location].filter(Boolean).join(" · ") || "上传资料"],
        summary: quote || "已从上传资料中识别，请结合来源位置复核。",
      });
      existing.add(id);
    }
  }
}

export function synthesisMetrics(
  state: WorkspaceState,
  courseId: string,
  point: CourseSynthesisPoint,
) {
  const documents = state.materials.filter(
    (m) => m.courseId === courseId && state.documentAnalyses[m.id],
  );
  // 同一份资料的多个页码只能算一次。无法对应到已分析资料的引用不提高频次。
  const cited = new Set<string>();
  for (const source of point.sources) {
    if (typeof source !== "string") continue;
    const matches = documents.filter((m) =>
      [m.name, state.documentAnalyses[m.id]?.documentTitle].some(
        (title) => title && source.includes(title),
      ),
    );
    if (matches.length === 1) cited.add(matches[0].id);
  }
  return {
    frequency: Math.max(1, Math.min(point.frequency, cited.size)),
    importance: Math.max(1, Math.min(5, Math.round(point.priority / 20))),
  };
}

export function refreshCourseWeights(state: WorkspaceState, courseId: string) {
  const course = state.courses.find((item) => item.id === courseId);
  if (!course) return;
  const hidden = new Set(state.hiddenInsights);
  const insights = state.insights.filter((i) => i.courseId === courseId && !hidden.has(i.id));
  course.highFrequencyWeight = insights.length
    ? insights.reduce((sum, item) => sum + insightImportance(item), 0) / (insights.length * 5)
    : 0.5;
}

export function repairInsightCards(state: WorkspaceState) {
  restoreMaterialInsights(state);
  const affected = new Set<string>();
  for (const insight of state.insights) {
    const prefix = `synthesis-${insight.courseId}-point-`;
    if (typeof insight.id !== "string") continue;
    if (insight.id.startsWith("material-") || insight.id.startsWith(prefix))
      affected.add(insight.courseId);
    if (insight.id.startsWith(prefix)) {
      const point =
        state.courseSyntheses[insight.courseId]?.highFrequencyPoints?.[
          Number(insight.id.slice(prefix.length))
        ];
      if (
        point &&
        Number.isFinite(point.priority) &&
        Number.isFinite(point.frequency) &&
        Array.isArray(point.sources)
      )
        Object.assign(insight, synthesisMetrics(state, insight.courseId, point));
    }
    insight.trend = insightTrend(insight);
  }
  for (const courseId of affected) refreshCourseWeights(state, courseId);
}

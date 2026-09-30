import "server-only";

import { createHash } from "node:crypto";
import { knowledgeKeysRelated, normalizeKnowledgeKey } from "../knowledge";
import type { WorkspaceState } from "../workspace-types";
import type { EvidenceReference } from "../ai-types";

/**
 * F5 · Part A：deterministic evidence selector。
 *
 * 职责：为某个考点提前组装「真正进入 Tutor 上下文的原始 evidence 片段」。
 * 选择依据是纯规则（deterministic first）：
 *   1. direct   —— 该 insight 自己的 keyPoint evidence（material-{id}-point-{n} 反解）；
 *   2. related  —— 同课程其他分析里，标题与该考点 knowledgeKeysRelated 匹配的
 *                  keyPoint / questionPattern evidence；
 *   3. synthesis—— 课程综合中直接支持该考点的要点摘要。
 * AI 永远不搜索 workspace、不决定打开哪份资料——合法 evidence 集合由本函数
 * 一次性算好并限界。
 *
 * sourceId 继续使用 tutorSourceId（来源串的确定性哈希），与 TutorContext.sources
 * 的 citation identity 完全一致；来源串沿用写入侧 formatEvidence 的
 * `[label, location].join(" · ")` 约定，保证与 insight.sources 天然对齐。
 *
 * 纯函数：无 IO、无 mutation；同输入同输出（稳定遍历顺序 + 显式 tiebreaker）。
 */

export type TutorEvidenceTier = "direct" | "related" | "synthesis";

export interface TutorEvidenceChunk {
  /** 与 TutorContext.sources 同一 citation identity。 */
  sourceId: string;
  materialId?: string;
  materialName: string;
  location?: string;
  /** 有界摘录正文（≤400 字）。 */
  text: string;
  tier: TutorEvidenceTier;
}

const DIRECT_MAX = 2;
const RELATED_MAX = 3;
const SYNTHESIS_MAX = 1;
const TEXT_MAX = 400;
const MATERIAL_NAME_MAX = 80;
const LOCATION_MAX = 60;
const CHUNKS_MAX = DIRECT_MAX + RELATED_MAX + SYNTHESIS_MAX;

/** source 字符串 → 稳定 citation id（同 source 永远同 id，跨请求可复现）。 */
export function tutorSourceId(source: string): string {
  return `src-${createHash("sha256").update(source).digest("hex").slice(0, 10)}`;
}

/** 与写入侧 formatEvidence 相同的来源串约定（materials.ts）。 */
function sourceString(evidence: { label: string; location: string }): string {
  return [evidence.label, evidence.location].filter(Boolean).join(" · ") || "上传资料";
}

function chunkFromEvidence(
  state: WorkspaceState,
  materialId: string,
  evidence: EvidenceReference,
  tier: TutorEvidenceTier,
): TutorEvidenceChunk | undefined {
  const text = evidence.quote?.trim();
  if (!text) return undefined;
  const material = state.materials.find((item) => item.id === materialId);
  return {
    sourceId: tutorSourceId(sourceString(evidence)),
    materialId,
    materialName: (material?.name || evidence.label || "上传资料").slice(0, MATERIAL_NAME_MAX),
    ...(evidence.location?.trim()
      ? { location: evidence.location.trim().slice(0, LOCATION_MAX) }
      : {}),
    text: text.slice(0, TEXT_MAX),
    tier,
  };
}

/**
 * 选择进入 Tutor 上下文的 evidence 片段（有界、确定性）。
 * 考点不存在返回 []。返回顺序固定：direct → related（资料名+location 稳定排序）
 * → synthesis。
 */
export function selectTutorEvidence(
  state: WorkspaceState,
  insightId: string,
): TutorEvidenceChunk[] {
  const insight = state.insights.find((item) => item.id === insightId);
  if (!insight) return [];
  const insightKey = normalizeKnowledgeKey(insight.title);
  if (!insightKey) return [];
  const relatedTitle = (title: string) =>
    knowledgeKeysRelated(normalizeKnowledgeKey(title), insightKey);

  const chunks: TutorEvidenceChunk[] = [];
  const seenTexts = new Set<string>();
  const push = (chunk: TutorEvidenceChunk | undefined) => {
    if (!chunk || seenTexts.has(chunk.text)) return;
    seenTexts.add(chunk.text);
    chunks.push(chunk);
  };

  // 1. direct：material insight id 的位置编码直接反解自己的 keyPoint evidence。
  const directMatch = /^material-(.+)-point-(\d+)$/.exec(insightId);
  if (directMatch) {
    const materialId = directMatch[1];
    const point = state.documentAnalyses[materialId]?.keyPoints[Number(directMatch[2])];
    if (point) push(chunkFromEvidence(state, materialId, point.evidence, "direct"));
  }

  // 2. related：同课程全部已分析资料中标题相关的 keyPoint / questionPattern。
  const related: TutorEvidenceChunk[] = [];
  for (const material of state.materials) {
    if (material.courseId !== insight.courseId) continue;
    const analysis = state.documentAnalyses[material.id];
    if (!analysis) continue;
    for (const point of analysis.keyPoints) {
      if (!relatedTitle(point.title)) continue;
      const chunk = chunkFromEvidence(state, material.id, point.evidence, "related");
      if (chunk) related.push(chunk);
    }
    for (const pattern of analysis.questionPatterns) {
      if (!relatedTitle(pattern.title)) continue;
      const chunk = chunkFromEvidence(state, material.id, pattern.evidence, "related");
      if (chunk) related.push(chunk);
    }
  }
  related.sort(
    (left, right) =>
      left.materialName.localeCompare(right.materialName) ||
      (left.location ?? "").localeCompare(right.location ?? "") ||
      left.sourceId.localeCompare(right.sourceId),
  );
  for (const chunk of related.slice(0, RELATED_MAX)) push(chunk);

  // 3. synthesis：课程综合中直接支持该考点的要点（摘要即证据文本）。
  const synthesis = state.courseSyntheses[insight.courseId];
  const synthesisPoint = synthesis?.highFrequencyPoints.find(
    (item) => relatedTitle(item.title) && item.summary.trim(),
  );
  if (synthesisPoint) {
    const label = synthesisPoint.sources.find((source) => source.trim()) ?? "课程综合";
    push({
      sourceId: tutorSourceId(label),
      materialName: "课程综合（跨资料）",
      text: synthesisPoint.summary.trim().slice(0, TEXT_MAX),
      tier: "synthesis",
    });
  }

  return chunks.slice(0, CHUNKS_MAX);
}

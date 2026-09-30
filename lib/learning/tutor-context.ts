import "server-only";

import { createHash } from "node:crypto";
import { computeStudyRisks } from "../agent/risk";
import type { RiskSeverity, RiskType } from "../agent/risk";
import { knowledgeKeysRelated, normalizeKnowledgeKey } from "../knowledge";
import type { PracticeGrade } from "../types";
import type { WorkspaceState } from "../workspace-types";

/**
 * F3 · Phase 3：Tutor Context 基础能力（上下文组装层，不是聊天）。
 *
 * 为未来的 /api/tutor/[insightId] 准备：围绕一个考点，把分散在事实数据里的
 * 相关上下文（掌握历史、最近错误、长期画像、课程风险）组装成一个**有大小
 * 预算**的小对象。刻意不返回整个 workspace——考点讲解只需要局部证据，
 * 全量下发既浪费 token 又扩大敏感面。
 *
 * 纯函数：无 IO、无 mutation、无 AI；"今天"由调用方显式传入。
 * 大小预算：序列化后 ≤ TUTOR_CONTEXT_MAX_BYTES（2KB），超限按确定性阶梯
 * 逐级丢弃增强块（masteryHistory / recentMistakes / learningProfile /
 * riskSummary），insight 锚点块最后才截短——保证"再难也有主体"。
 */

export const TUTOR_CONTEXT_MAX_BYTES = 2048;

const HISTORY_MAX = 10;
const MISTAKES_MAX = 3;
const RISKS_MAX = 3;
const SUMMARY_MAX = 200;
const PROMPT_SNIPPET_MAX = 60;
const FEEDBACK_SNIPPET_MAX = 80;
const PROFILE_LIST_MAX = 2;
const NARRATIVE_SNIPPET_MAX = 200;

export interface TutorInsightBlock {
  id: string;
  courseId: string;
  courseName: string;
  title: string;
  frequency: number;
  importance: number;
  /** 考点卡片上的投影掌握度（真源在 knowledgeMastery）。 */
  mastery: number;
  trend: string;
  summary: string;
  /** 资料分析识别的常见失分点（有界快照，可能缺省）。 */
  pitfalls?: string;
  examDate: string;
  daysToExam: number;
}

/**
 * F4：citation 来源引用。sourceId 是 source 字符串的确定性哈希——
 * 服务端构建、AI 只能原样引用，UI 用它渲染真实的「资料名 · 页码」。
 */
export interface TutorSourceRef {
  /** 稳定 id：`src-{sha256(source 字符串) 前 10 位}`。 */
  sourceId: string;
  /** 展示标签（资料名 · 页码/章节），截断到 80 字。 */
  label: string;
}

export interface TutorMasteryHistoryEntry {
  /** 练习提交日（YYYY-MM-DD）。 */
  date: string;
  grade: PracticeGrade;
}

export interface TutorMistakeEntry {
  date: string;
  /** 题干快照（≤60 字），足以让导师定位"错在哪道题"。 */
  prompt: string;
  grade: PracticeGrade;
  /** AI 判分反馈快照（≤80 字，可能缺省）。 */
  feedback?: string;
}

export interface TutorProfileBlock {
  narrative: string;
  strengths: string[];
  weaknesses: string[];
  commonMistakes: string[];
}

export interface TutorRiskEntry {
  type: RiskType;
  severity: RiskSeverity;
  title: string;
}

export interface TutorContext {
  insight: TutorInsightBlock;
  /** 本考点真实资料来源（≤4 条），citation 校验的唯一合法集合。 */
  sources: TutorSourceRef[];
  /** 时间正序（旧 → 新）的该考点练习判定。 */
  masteryHistory: TutorMasteryHistoryEntry[];
  recentMistakes: TutorMistakeEntry[];
  learningProfile: TutorProfileBlock | null;
  riskSummary: TutorRiskEntry[];
  budget: { bytes: number; maxBytes: number };
}

function daysBetween(from: string, to: string): number {
  return Math.round(
    (Date.parse(`${to}T00:00:00.000Z`) - Date.parse(`${from}T00:00:00.000Z`)) / 86_400_000,
  );
}

const SOURCES_MAX = 4;
const SOURCE_LABEL_MAX = 80;
const PITFALLS_MAX = 160;

/** source 字符串 → 稳定 citation id（同 source 永远同 id，跨请求可复现）。 */
export function tutorSourceId(source: string): string {
  return `src-${createHash("sha256").update(source).digest("hex").slice(0, 10)}`;
}

/** material insight id 的位置编码：material-{materialId}-point-{index}。 */
function materialInsightEvidence(
  state: WorkspaceState,
  insightId: string,
): { quote?: string; pitfalls?: string } {
  const match = /^material-(.+)-point-(\d+)$/.exec(insightId);
  if (!match) return {};
  const analysis = state.documentAnalyses[match[1]];
  const point = analysis?.keyPoints[Number(match[2])];
  if (!point) return {};
  return {
    ...(point.evidence.quote?.trim() ? { quote: point.evidence.quote.trim() } : {}),
    ...(point.pitfalls?.trim() ? { pitfalls: point.pitfalls.trim() } : {}),
  };
}

function bytesOf(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(value) ?? "", "utf8");
}

/**
 * 组装 Tutor 上下文。考点不存在（或已随课程删除）返回 undefined。
 * 与练习/风险引擎同一套知识点匹配器：规范化键 + 包含关系（knowledge.ts）。
 */
export function buildTutorContext(
  state: WorkspaceState,
  insightId: string,
  today: string,
): TutorContext | undefined {
  const insight = state.insights.find((item) => item.id === insightId);
  const course = insight ? state.courses.find((item) => item.id === insight.courseId) : undefined;
  if (!insight || !course) return undefined;
  const insightKey = normalizeKnowledgeKey(insight.title);
  const related = (knowledgeKey: string) =>
    Boolean(insightKey) && knowledgeKeysRelated(knowledgeKey, insightKey);

  const insightBlock: TutorInsightBlock = {
    id: insight.id,
    courseId: insight.courseId,
    courseName: course.name,
    title: insight.title,
    frequency: insight.frequency,
    importance: insight.importance,
    mastery: insight.mastery,
    trend: insight.trend,
    summary: insight.summary.trim().slice(0, SUMMARY_MAX),
    examDate: course.examDate,
    daysToExam: daysBetween(today, course.examDate),
  };
  const evidence = materialInsightEvidence(state, insight.id);
  if (evidence.pitfalls) insightBlock.pitfalls = evidence.pitfalls.slice(0, PITFALLS_MAX);
  if (evidence.quote && evidence.quote.length > insightBlock.summary.length) {
    // 结构化 evidence 摘录比 insight.summary 更完整时用作 grounding 正文。
    insightBlock.summary = evidence.quote.slice(0, SUMMARY_MAX);
  }
  const sources: TutorSourceRef[] = [
    ...new Set(
      insight.sources
        .map((source) => source.trim())
        .filter((source) => source.length > 0 && source.length <= 200),
    ),
  ]
    .slice(0, SOURCES_MAX)
    .map((source) => ({
      sourceId: tutorSourceId(source),
      label: source.slice(0, SOURCE_LABEL_MAX),
    }));

  // assessmentAttempts 最新在前；按时间正序收集匹配该考点的判定。
  const history: TutorMasteryHistoryEntry[] = [];
  const mistakes: TutorMistakeEntry[] = [];
  for (const attempt of state.assessmentAttempts) {
    if (attempt.courseId !== insight.courseId) continue;
    const date = attempt.createdAt.slice(0, 10);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) continue;
    for (const item of attempt.items) {
      if (!related(item.knowledgeKey)) continue;
      history.push({ date, grade: item.grade });
      if ((item.grade === "wrong" || item.grade === "partial") && mistakes.length < MISTAKES_MAX) {
        mistakes.push({
          date,
          prompt: item.prompt.trim().slice(0, PROMPT_SNIPPET_MAX),
          grade: item.grade,
          ...(item.feedback?.trim()
            ? { feedback: item.feedback.trim().slice(0, FEEDBACK_SNIPPET_MAX) }
            : {}),
        });
      }
    }
  }
  // attempts 最新在前：先取最近 HISTORY_MAX 条（数组前段），再反转为时间正序。
  const masteryHistory = history.slice(0, HISTORY_MAX).reverse();

  const profile = state.learningProfile
    ? {
        narrative: state.learningProfile.narrative.slice(0, NARRATIVE_SNIPPET_MAX),
        strengths: state.learningProfile.strengths
          .slice(0, PROFILE_LIST_MAX)
          .map((entry) => entry.title),
        weaknesses: state.learningProfile.weaknesses
          .slice(0, PROFILE_LIST_MAX)
          .map((entry) => entry.title),
        commonMistakes: state.learningProfile.commonMistakes
          .slice(0, PROFILE_LIST_MAX)
          .map((entry) => entry.title),
      }
    : null;

  const risks = computeStudyRisks(state, today)
    .risks.filter((risk) => risk.courseId === insight.courseId && risk.severity !== "INFO")
    .slice(0, RISKS_MAX)
    .map((risk) => ({
      type: risk.type,
      severity: risk.severity,
      title: risk.title.slice(0, 80),
    }));

  const context: TutorContext = {
    insight: insightBlock,
    sources,
    masteryHistory,
    // 最近错误取最新 3 条（history 时间正序，mistakes 收集时已按新 → 旧入列）。
    recentMistakes: mistakes,
    learningProfile: profile,
    riskSummary: risks,
    budget: { bytes: 0, maxBytes: TUTOR_CONTEXT_MAX_BYTES },
  };

  // 确定性预算阶梯：先丢增强块，再截锚点块；sources 是 grounding 与 citation
  // 的合法集合，尽量保留（丢到只剩 1 条也不清空，citation=[] 语义另行处理）。
  while (bytesOf(context) > TUTOR_CONTEXT_MAX_BYTES) {
    if (context.recentMistakes.length) context.recentMistakes = context.recentMistakes.slice(0, -1);
    else if (context.masteryHistory.length > 3)
      // 时间正序数组：从头丢最旧的，保留最近的判定。
      context.masteryHistory = context.masteryHistory.slice(3);
    else if (context.riskSummary.length) context.riskSummary = context.riskSummary.slice(0, -1);
    else if (context.learningProfile) {
      // 画像先瘦身再整个丢弃：narrative 保留到最后（导师最需要长期背景）。
      if (
        context.learningProfile.strengths.length ||
        context.learningProfile.weaknesses.length ||
        context.learningProfile.commonMistakes.length
      ) {
        context.learningProfile = {
          narrative: context.learningProfile.narrative,
          strengths: context.learningProfile.strengths.slice(0, -1),
          weaknesses: context.learningProfile.weaknesses.slice(0, -1),
          commonMistakes: context.learningProfile.commonMistakes.slice(0, -1),
        };
      } else {
        context.learningProfile = null;
      }
    } else if (context.sources.length > 1) {
      context.sources = context.sources.slice(0, -1);
    } else if (context.insight.pitfalls) {
      delete context.insight.pitfalls;
    } else if (context.insight.summary.length > 60) {
      context.insight = {
        ...context.insight,
        summary: context.insight.summary.slice(0, 60),
      };
    } else if (context.masteryHistory.length) {
      context.masteryHistory = context.masteryHistory.slice(0, -1);
    } else {
      // 理论上到不了这里（各块都有硬上限）；防御性截短标题后退出。
      context.insight = { ...context.insight, title: context.insight.title.slice(0, 40) };
      break;
    }
  }
  context.budget.bytes = bytesOf(context);
  return context;
}

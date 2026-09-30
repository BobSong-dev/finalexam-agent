import "server-only";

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
  examDate: string;
  daysToExam: number;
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
    masteryHistory,
    // 最近错误取最新 3 条（history 时间正序，mistakes 收集时已按新 → 旧入列）。
    recentMistakes: mistakes,
    learningProfile: profile,
    riskSummary: risks,
    budget: { bytes: 0, maxBytes: TUTOR_CONTEXT_MAX_BYTES },
  };

  // 确定性预算阶梯：先丢增强块，再截锚点块。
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

import "server-only";

import { createMasteryReader, type MasteryExplanation } from "./mastery";
import { computeStudyRisks } from "../agent/risk";
import type { RiskSeverity, RiskType } from "../agent/risk";
import { knowledgeKeysRelated, normalizeKnowledgeKey } from "../knowledge";
import { selectTutorEvidence, tutorSourceId } from "./tutor-evidence";
import type { TutorEvidenceChunk } from "./tutor-evidence";
import type { PracticeGrade } from "../types";
import type { WorkspaceState } from "../workspace-types";

/** citation identity 归属 tutor-evidence 后保持原导入路径稳定。 */
export { tutorSourceId } from "./tutor-evidence";

/**
 * F3 · Phase 3：Tutor Context 基础能力（上下文组装层，不是聊天）。
 *
 * 围绕一个考点，把分散在事实数据里的相关上下文（evidence 摘录、掌握历史、
 * 最近错误、长期画像、课程风险、可选的错题焦点）组装成一个**有大小预算**
 * 的小对象。刻意不返回整个 workspace——考点讲解只需要局部证据，
 * 全量下发既浪费 token 又扩大敏感面。
 *
 * 纯函数：无 IO、无 mutation、无 AI；"今天"由调用方显式传入。
 * 大小预算（F5 起 6KB）：序列化后 ≤ TUTOR_CONTEXT_MAX_BYTES，超限按确定性
 * 阶梯裁剪。保留优先级（高 → 低）：insight 锚点 + direct evidence →
 * recentMistakes + masteryHistory → learningProfile + riskSummary →
 * related/synthesis evidence（最先丢弃）。insight 锚点块最后才截短。
 */

export const TUTOR_CONTEXT_MAX_BYTES = 6144;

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
  mastery: number | null;
  practice: Pick<
    MasteryExplanation,
    | "status"
    | "attempts"
    | "correctRate"
    | "lastPracticedAt"
    | "dueAt"
    | "recentGrade"
    | "next"
    | "rounds"
    | "dueCount"
  >;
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

/** F5：错题焦点——练习页「问 Tutor」时由服务端从 attempt/question 重建。 */
export interface TutorFocusMistake {
  date: string;
  /** 题干快照（≤60 字）。 */
  prompt: string;
  /** 学生的原始作答（≤200 字，服务端事实，客户端不可伪造）。 */
  answer: string;
  grade: PracticeGrade;
  gradingSource?: string;
  feedback?: string;
}

export interface TutorContext {
  insight: TutorInsightBlock;
  /** 本考点真实资料来源（≤6 条），citation 校验的唯一合法集合。 */
  sources: TutorSourceRef[];
  /** 真正进入上下文的有界 evidence 摘录（deterministic selector 产出）。 */
  evidence: TutorEvidenceChunk[];
  /** 错题焦点（可选）：仅当服务端确认 attempt/question 与该考点相关时存在。 */
  focusMistake?: TutorFocusMistake;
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

const SOURCES_MAX = 6;
const SOURCE_LABEL_MAX = 80;
const PITFALLS_MAX = 160;
const FOCUS_ANSWER_MAX = 200;

function bytesOf(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(value) ?? "", "utf8");
}

/** 可选的错题焦点引用（练习页入口）：服务端据此从事实数据重建上下文。 */
export interface TutorFocusReference {
  attemptId: string;
  questionId: string;
}

/** material insight id 的位置编码：material-{materialId}-point-{index} → 失分点。 */
function materialInsightPitfalls(state: WorkspaceState, insightId: string): string | undefined {
  const match = /^material-(.+)-point-(\d+)$/.exec(insightId);
  if (!match) return undefined;
  const point = state.documentAnalyses[match[1]]?.keyPoints[Number(match[2])];
  return point?.pitfalls?.trim() ? point.pitfalls.trim().slice(0, PITFALLS_MAX) : undefined;
}

/**
 * 组装 Tutor 上下文。考点不存在（或已随课程删除）返回 undefined。
 * 与练习/风险引擎同一套知识点匹配器：规范化键 + 包含关系（knowledge.ts）。
 * focus（可选）：练习页「问 Tutor」的错题焦点——只有当 attempt 属于同课程、
 * 且该题 knowledgeKey 与考点相关时才进入上下文（服务端权威，客户端不可伪造）。
 */
export function buildTutorContext(
  state: WorkspaceState,
  insightId: string,
  today: string,
  focus?: TutorFocusReference,
): TutorContext | undefined {
  const insight = state.insights.find((item) => item.id === insightId);
  const course = insight ? state.courses.find((item) => item.id === insight.courseId) : undefined;
  if (!insight || !course) return undefined;
  const insightKey = normalizeKnowledgeKey(insight.title);
  const related = (knowledgeKey: string) =>
    Boolean(insightKey) && knowledgeKeysRelated(knowledgeKey, insightKey);

  const {
    mastery,
    status,
    attempts,
    correctRate,
    lastPracticedAt,
    dueAt,
    recentGrade,
    next,
    rounds,
    dueCount,
  } = createMasteryReader(state, today)(course.id, insight.title);
  const insightBlock: TutorInsightBlock = {
    id: insight.id,
    courseId: insight.courseId,
    courseName: course.name,
    title: insight.title,
    frequency: insight.frequency,
    importance: insight.importance,
    mastery,
    practice: {
      status,
      attempts,
      correctRate,
      lastPracticedAt,
      dueAt,
      recentGrade,
      next,
      rounds,
      dueCount,
    },
    trend: insight.trend === "已掌握" ? status : insight.trend,
    summary: insight.summary.trim().slice(0, SUMMARY_MAX),
    examDate: course.examDate,
    daysToExam: daysBetween(today, course.examDate),
  };
  const pitfalls = materialInsightPitfalls(state, insight.id);
  if (pitfalls) insightBlock.pitfalls = pitfalls;

  // F5：deterministic evidence selector——原始摘录真正进入上下文。
  const evidence = selectTutorEvidence(state, insightId);
  const direct = evidence.find((chunk) => chunk.tier === "direct");
  if (direct && direct.text.length > insightBlock.summary.length) {
    insightBlock.summary = direct.text.slice(0, SUMMARY_MAX);
  }

  // sources = insight 自身来源 ∪ evidence 来源（citation 合法集合，按 sourceId 去重）。
  const sourcesBy = new Map<string, TutorSourceRef>();
  for (const source of [
    ...new Set(
      insight.sources
        .map((source) => source.trim())
        .filter((source) => source.length > 0 && source.length <= 200),
    ),
  ]) {
    sourcesBy.set(tutorSourceId(source), {
      sourceId: tutorSourceId(source),
      label: source.slice(0, SOURCE_LABEL_MAX),
    });
  }
  for (const chunk of evidence) {
    if (sourcesBy.has(chunk.sourceId)) continue;
    sourcesBy.set(chunk.sourceId, {
      sourceId: chunk.sourceId,
      label: [chunk.materialName, chunk.location]
        .filter(Boolean)
        .join(" · ")
        .slice(0, SOURCE_LABEL_MAX),
    });
  }
  const sources = [...sourcesBy.values()].slice(0, SOURCES_MAX);

  // 错题焦点：服务端从 attempt/question 事实重建（不相关则静默缺省）。
  let focusMistake: TutorFocusMistake | undefined;
  if (focus) {
    const attempt = state.assessmentAttempts.find((item) => item.id === focus.attemptId);
    const item = attempt?.items.find((entry) => entry.questionId === focus.questionId);
    if (attempt && item && attempt.courseId === insight.courseId && related(item.knowledgeKey)) {
      const date = attempt.createdAt.slice(0, 10);
      if (/^\d{4}-\d{2}-\d{2}$/.test(date)) {
        focusMistake = {
          date,
          prompt: item.prompt.trim().slice(0, PROMPT_SNIPPET_MAX),
          answer: item.answer.trim().slice(0, FOCUS_ANSWER_MAX),
          grade: item.grade,
          ...(item.gradingSource ? { gradingSource: item.gradingSource } : {}),
          ...(item.feedback?.trim()
            ? { feedback: item.feedback.trim().slice(0, FEEDBACK_SNIPPET_MAX) }
            : {}),
        };
      }
    }
  }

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
    evidence,
    ...(focusMistake ? { focusMistake } : {}),
    masteryHistory,
    // 最近错误取最新 3 条（history 时间正序，mistakes 收集时已按新 → 旧入列）。
    recentMistakes: mistakes,
    learningProfile: profile,
    riskSummary: risks,
    budget: { bytes: TUTOR_CONTEXT_MAX_BYTES, maxBytes: TUTOR_CONTEXT_MAX_BYTES },
  };

  // 确定性预算阶梯（F5）。保留优先级：insight+direct evidence > mistakes/history
  // > profile/risk > related/synthesis evidence。丢弃顺序与保留优先级相反；
  // sources 是 citation 合法集合，尽量保留到 evidence 全部裁掉之后。
  while (bytesOf(context) > TUTOR_CONTEXT_MAX_BYTES) {
    if (context.evidence.some((chunk) => chunk.tier !== "direct")) {
      // 从尾部丢次级 evidence（selector 输出 direct → related → synthesis 有序）。
      for (let index = context.evidence.length - 1; index >= 0; index -= 1) {
        if (context.evidence[index].tier !== "direct") {
          context.evidence = context.evidence.filter((_, slot) => slot !== index);
          break;
        }
      }
    } else if (context.riskSummary.length) {
      context.riskSummary = context.riskSummary.slice(0, -1);
    } else if (context.learningProfile) {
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
    } else if (context.masteryHistory.length > 3) {
      // 时间正序数组：从头丢最旧的，保留最近的判定。
      context.masteryHistory = context.masteryHistory.slice(3);
    } else if (context.masteryHistory.length) {
      context.masteryHistory = context.masteryHistory.slice(0, -1);
    } else if (context.recentMistakes.length) {
      context.recentMistakes = context.recentMistakes.slice(0, -1);
    } else if (context.evidence.length) {
      // 最后才动 direct evidence：从尾部逐条丢。
      context.evidence = context.evidence.slice(0, -1);
    } else if (context.sources.length > 1) {
      context.sources = context.sources.slice(0, -1);
    } else if (context.insight.pitfalls) {
      delete context.insight.pitfalls;
    } else if (context.insight.summary.length > 60) {
      context.insight = {
        ...context.insight,
        summary: context.insight.summary.slice(0, 60),
      };
    } else {
      // 理论上到不了这里（各块都有硬上限）；防御性截短标题后退出。
      context.insight = { ...context.insight, title: context.insight.title.slice(0, 40) };
      break;
    }
  }
  context.budget.bytes = bytesOf(context);
  return context;
}

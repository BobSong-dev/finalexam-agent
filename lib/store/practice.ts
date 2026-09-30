import "server-only";

import { randomUUID } from "node:crypto";
import {
  WorkspaceStoreError,
  addDaysToDateOnly,
  clamp,
  clone,
  mutateWorkspace,
  now,
  workspaceToday,
} from "./core";
import { appendAudit } from "./audit";
import {
  dueReviewTopics,
  recentMissedTopics,
  refreshCourseMastery,
  refreshInsightMastery,
} from "./review";
import { rebuildTasksInState } from "./scheduling";
import { knowledgeKeysRelated, normalizeKnowledgeKey } from "../knowledge";
import type { KnowledgeMasteryRecord, PracticeGrade, Question } from "../types";
import type {
  AssessmentAttempt,
  AssessmentAttemptItem,
  PracticeReveal,
  PracticeSession,
  WorkspaceState,
} from "../workspace-types";

/**
 * Batch 5（P2）：练习 domain（会话抽题、判分、SRS、掌握度应用）。
 * 逐字搬家（自 workspace-store），无行为修改。
 *
 * 最高优先级 invariant——recordPractice 恰好一次 mutateWorkspace，
 * attempt/session 写入、applyPracticeToMastery、refreshInsightMastery、
 * refreshCourseMastery、appendAudit、rebuildTasksInState(state,"practice")
 * 全部在同一 callback 内按原顺序执行；review/scheduling 层均为 state-local，
 * 不产生嵌套 mutation。
 *
 * 依赖方向：practice → core / audit / review / scheduling / knowledge / types；
 * 禁止依赖 workspace-store 或其他 domain。
 */

const PRACTICE_SESSION_TTL_MS = 45 * 60_000;
const PRACTICE_SESSIONS_LIMIT = 30;
const DEFAULT_PRACTICE_SIZE = 10;
const MAX_PRACTICE_SIZE = 25;

/** 判分时使用修正后的答案（若有）。 */
function effectiveAnswer(state: WorkspaceState, question: Question): string {
  return state.answerOverrides?.[question.id]?.answer ?? question.answer;
}

/** 服务端抽题：错题与薄弱知识点优先，其余按难度/来源均匀补齐。 */
export interface PracticeSessionInput {
  courseId: string;
  knowledge?: string;
  size?: number;
}

export async function createPracticeSession(
  input: PracticeSessionInput,
): Promise<{ session: PracticeSession; questions: Question[] }> {
  const size =
    Number.isInteger(input.size) && (input.size as number) > 0
      ? Math.min(MAX_PRACTICE_SIZE, input.size as number)
      : DEFAULT_PRACTICE_SIZE;
  const requestedKey = input.knowledge?.trim() ? normalizeKnowledgeKey(input.knowledge) : "";
  return mutateWorkspace((state) => {
    const course = state.courses.find((item) => item.id === input.courseId);
    if (!course) throw new WorkspaceStoreError("未找到课程。", 404);
    const hiddenKeys = hiddenKnowledgeKeys(state);
    const pool = state.questions.filter(
      (question) => question.courseId === input.courseId && !hiddenKeys.has(questionKey(question)),
    );
    if (!pool.length)
      throw new WorkspaceStoreError("这门课程还没有可练习的题目，请先完成资料分析。", 400);

    const focused = requestedKey
      ? pool.filter((question) => knowledgeKeysRelated(questionKey(question), requestedKey))
      : [];
    const candidates = focused.length ? focused : pool;
    const mastery = state.knowledgeMastery[input.courseId] ?? {};
    // 错题与「间隔复习到期」都优先出题。
    const recentlyMissed = new Set(
      [...recentMissedTopics(state), ...dueReviewTopics(state)]
        .filter((miss) => miss.courseId === input.courseId)
        .map((miss) => normalizeKnowledgeKey(miss.topic)),
    );
    const lastAttempt = state.assessmentAttempts.find(
      (attempt) => attempt.courseId === input.courseId,
    );
    const lastSeen = new Set(lastAttempt?.questionIds ?? []);

    const scored = candidates
      .map((question, index) => {
        const key = questionKey(question);
        const record = mastery[key];
        let priority = 0;
        if (recentlyMissed.has(key)) priority += 3;
        if (record)
          priority += (100 - record.mastery) / 50; // 0–2
        else priority += 1.5; // 从未练过
        if (lastSeen.has(question.id)) priority -= 1; // 上次刚做过，换题
        priority += ((index * 7919) % 97) / 1000; // 稳定的微小扰动，避免总是同一顺序
        return { question, priority };
      })
      .sort((left, right) => right.priority - left.priority);

    // 同一知识点最多占 40%，让一套题覆盖更多考点。
    const perKeyLimit = Math.max(2, Math.ceil(size * 0.4));
    const perKeyCount = new Map<string, number>();
    const picked: Question[] = [];
    for (const { question } of scored) {
      const key = questionKey(question);
      const count = perKeyCount.get(key) ?? 0;
      if (count >= perKeyLimit && !requestedKey) continue;
      perKeyCount.set(key, count + 1);
      picked.push(question);
      if (picked.length >= size) break;
    }
    for (const { question } of scored) {
      if (picked.length >= size) break;
      if (!picked.includes(question)) picked.push(question);
    }

    const nowIso = now();
    const session: PracticeSession = {
      id: randomUUID(),
      courseId: input.courseId,
      questionIds: picked.map((question) => question.id),
      ...(requestedKey ? { knowledgeKey: requestedKey } : {}),
      createdAt: nowIso,
      expiresAt: new Date(Date.now() + PRACTICE_SESSION_TTL_MS).toISOString(),
    };
    state.practiceSessions = [
      session,
      ...state.practiceSessions.filter(
        (item) => Date.parse(item.expiresAt) > Date.now() && !item.consumedAt,
      ),
    ].slice(0, PRACTICE_SESSIONS_LIMIT);
    return { session: clone(session), questions: clone(picked) };
  });
}

/** 被用户忽略的考点对应的知识点键。 */
function hiddenKnowledgeKeys(state: WorkspaceState): Set<string> {
  const hidden = new Set(state.hiddenInsights ?? []);
  if (!hidden.size) return new Set();
  return new Set(
    state.insights
      .filter((insight) => hidden.has(insight.id))
      .map((insight) => normalizeKnowledgeKey(insight.title)),
  );
}

function questionKey(question: Question): string {
  return question.knowledgeKey || normalizeKnowledgeKey(question.knowledge);
}

export interface PracticeSubmission {
  courseId: string;
  answers: Record<string, string>;
  /** 会话 id；缺省时对 questionIds 判分；两者都缺省时退回整课（兼容旧客户端）。 */
  sessionId?: string;
  questionIds?: string[];
  /** 简答题自评：correct / partial / wrong。 */
  selfGrades?: Record<string, PracticeGrade>;
  /**
   * F2：AI 简答判级（route 层折算后的 PracticeGrade）。用户自评优先——
   * 只有该题没有 selfGrades 时才采用 AI 判级，人永远可以推翻 AI。
   */
  aiGrades?: Record<string, PracticeGrade>;
  /** F2：AI 判分反馈（仅随 item 持久化展示，不参与任何计算）。 */
  aiFeedback?: Record<string, string>;
  selfRating?: number;
}

export interface PracticeResult {
  workspace: WorkspaceState;
  correct: number;
  total: number;
  graded: number;
  score: number;
  revealed: PracticeReveal[];
}

export async function recordPractice(
  courseIdOrInput: string | PracticeSubmission,
  legacyAnswers?: Record<string, string>,
  legacySelfRating?: number,
): Promise<PracticeResult> {
  const input: PracticeSubmission =
    typeof courseIdOrInput === "string"
      ? { courseId: courseIdOrInput, answers: legacyAnswers ?? {}, selfRating: legacySelfRating }
      : courseIdOrInput;
  return mutateWorkspace((state) => {
    const course = state.courses.find((item) => item.id === input.courseId);
    if (!course) throw new WorkspaceStoreError("未找到课程。", 404);
    const courseQuestions = state.questions.filter(
      (question) => question.courseId === input.courseId,
    );
    if (!courseQuestions.length) throw new WorkspaceStoreError("请至少提交一道本课程练习题。", 400);

    let session: PracticeSession | undefined;
    let scope: Question[];
    if (input.sessionId) {
      session = state.practiceSessions.find(
        (item) => item.id === input.sessionId && item.courseId === input.courseId,
      );
      if (!session) throw new WorkspaceStoreError("练习会话不存在或已过期，请重新开始练习。", 410);
      if (session.consumedAt) throw new WorkspaceStoreError("这次练习已经提交过。", 409);
      if (Date.parse(session.expiresAt) <= Date.now())
        throw new WorkspaceStoreError("练习会话已过期，请重新开始练习。", 410);
      const byId = new Map(courseQuestions.map((question) => [question.id, question]));
      scope = session.questionIds
        .map((id) => byId.get(id))
        .filter((question): question is Question => Boolean(question));
    } else if (Array.isArray(input.questionIds) && input.questionIds.length) {
      const wanted = new Set(input.questionIds);
      scope = courseQuestions.filter((question) => wanted.has(question.id));
      if (scope.length !== wanted.size)
        throw new WorkspaceStoreError("提交的题目不属于当前课程或已被更新，请刷新后重试。", 409);
    } else {
      scope = courseQuestions;
    }
    if (!scope.length)
      throw new WorkspaceStoreError("这次练习的题目已被更新，请重新开始练习。", 410);
    const submitted = scope.filter((question) =>
      Object.prototype.hasOwnProperty.call(input.answers, question.id),
    );
    if (!submitted.length) throw new WorkspaceStoreError("请至少提交一道本课程练习题。", 400);

    const items: AssessmentAttemptItem[] = scope.map((question) => {
      const answer = String(input.answers[question.id] ?? "").slice(0, 5_000);
      // 判级优先级：用户自评 > AI 判级（F2）> 规则（单选/填空自动，简答 pending）。
      const selfGrade = input.selfGrades?.[question.id];
      const aiGrade = input.aiGrades?.[question.id];
      const feedback = input.aiFeedback?.[question.id];
      const grade =
        question.type === "简答"
          ? (selfGrade ?? aiGrade ?? (answer.trim() ? ("pending" as const) : ("wrong" as const)))
          : gradeAnswer({ ...question, answer: effectiveAnswer(state, question) }, answer);
      return {
        questionId: question.id,
        knowledgeKey: questionKey(question),
        knowledge: question.knowledge,
        prompt: question.prompt.slice(0, 500),
        answer,
        grade,
        ...(selfGrade
          ? { gradingSource: "self" as const }
          : aiGrade && question.type === "简答"
            ? { gradingSource: "ai" as const }
            : { gradingSource: "rule" as const }),
        ...(feedback && feedback.trim() ? { feedback: feedback.trim().slice(0, 150) } : {}),
      };
    });
    const revealed: PracticeReveal[] = scope.map((question, index) => ({
      questionId: question.id,
      correct: items[index]!.grade === "correct",
      grade: items[index]!.grade,
      answer: effectiveAnswer(state, question),
      explanation: question.explanation,
    }));
    const gradedItems = items.filter((item) => item.grade !== "pending");
    const points = gradedItems.reduce((sum, item) => sum + gradeValue(item.grade), 0);
    const correct = items.filter((item) => item.grade === "correct").length;
    const score = gradedItems.length ? Math.round((points / gradedItems.length) * 100) : 0;

    applyPracticeToMastery(state, input.courseId, items);
    refreshInsightMastery(state, input.courseId);
    refreshCourseMastery(state, input.courseId);

    const attempt: AssessmentAttempt = {
      id: randomUUID(),
      courseId: input.courseId,
      ...(session ? { sessionId: session.id } : {}),
      questionIds: scope.map((question) => question.id),
      answers: Object.fromEntries(items.map((item) => [item.questionId, item.answer])),
      items,
      correct,
      total: scope.length,
      graded: gradedItems.length,
      score,
      ...(typeof input.selfRating === "number" ? { selfRating: input.selfRating } : {}),
      createdAt: now(),
    };
    if (session) session.consumedAt = attempt.createdAt;
    state.assessmentAttempts.unshift(attempt);
    if (state.assessmentAttempts.length > 200) state.assessmentAttempts.length = 200;
    appendAudit(state, "assessment.submitted", input.courseId, {
      correct,
      total: scope.length,
      graded: gradedItems.length,
      score,
    });
    rebuildTasksInState(state, "practice");
    return {
      workspace: clone(state),
      correct,
      total: scope.length,
      graded: gradedItems.length,
      score,
      revealed,
    };
  });
}

function gradeValue(grade: PracticeGrade): number {
  return grade === "correct" ? 1 : grade === "partial" ? 0.5 : 0;
}

/**
 * 练习结果 → 知识点掌握度。首次练习直接取本次得分的 60%（避免一题定终身），
 * 之后以 0.35 的学习率做指数滑动平均。
 */
function applyPracticeToMastery(
  state: WorkspaceState,
  courseId: string,
  items: AssessmentAttemptItem[],
): void {
  const bucket = (state.knowledgeMastery[courseId] ??= {});
  const grouped = new Map<
    string,
    { title: string; points: number; count: number; correct: number }
  >();
  for (const item of items) {
    if (item.grade === "pending" || !item.knowledgeKey) continue;
    const entry = grouped.get(item.knowledgeKey) ?? {
      title: item.knowledge,
      points: 0,
      count: 0,
      correct: 0,
    };
    entry.points += gradeValue(item.grade);
    entry.count += 1;
    if (item.grade === "correct") entry.correct += 1;
    grouped.set(item.knowledgeKey, entry);
  }
  const at = now();
  const today = workspaceToday(state);
  for (const [key, entry] of grouped) {
    const observed = Math.round((entry.points / entry.count) * 100);
    const record: KnowledgeMasteryRecord = bucket[key] ?? {
      key,
      title: entry.title,
      mastery: 0,
      attempts: 0,
      correct: 0,
    };
    // 根因修复：legacy/imported 数据可能带非数字 mastery/ease/intervalDays
    // （NaN 一旦进入 EMA/SRS 会永久传播——clamp 对 NaN 不生效）。
    // 在写入点把非法值确定性收敛为保守值（未知 = 偏弱），旧数据可自愈。
    const priorMastery = Number.isFinite(record.mastery) ? record.mastery : 0;
    const next =
      record.attempts === 0
        ? Math.round(observed * 0.6)
        : Math.round(priorMastery * 0.65 + observed * 0.35);
    record.mastery = clamp(next, 0, 100);
    record.attempts += entry.count;
    record.correct += entry.correct;
    record.title = entry.title || record.title;
    record.lastPracticedAt = at;
    scheduleNextReview(record, observed, today);
    bucket[key] = record;
  }
}

const MIN_REVIEW_INTERVAL_DAYS = 1;
const MAX_REVIEW_INTERVAL_DAYS = 60;

/**
 * 间隔复习排程（SM-2 的简化版）：答得越差越快回来，答得越好间隔越长。
 * 只依赖本次正确率、既有间隔和日期，因此可预测、可测试，也不需要额外存储。
 */
function scheduleNextReview(record: KnowledgeMasteryRecord, observed: number, today: string): void {
  // 同一根因：非法 ease/intervalDays 收敛为保守默认，避免 NaN 进入 due。
  const priorEase =
    typeof record.ease === "number" && Number.isFinite(record.ease) ? record.ease : 0.8;
  const ease = clamp(priorEase + (observed - 70) / 400, 0.3, 1.2);
  record.ease = Math.round(ease * 100) / 100;
  const previous =
    typeof record.intervalDays === "number" && Number.isFinite(record.intervalDays)
      ? record.intervalDays
      : 0;
  let next: number;
  if (observed < 60) {
    next = MIN_REVIEW_INTERVAL_DAYS;
  } else if (observed < 85) {
    next = previous <= 0 ? 2 : Math.max(2, Math.round(previous * 1.2));
  } else {
    next = previous <= 0 ? 3 : Math.round(previous * (1.6 + ease * 0.8));
  }
  record.intervalDays = clamp(next, MIN_REVIEW_INTERVAL_DAYS, MAX_REVIEW_INTERVAL_DAYS);
  record.due = addDaysToDateOnly(today, record.intervalDays);
}

/**
 * 判分：
 * - 单选：字母 / 序号 / 选项全文都可以；
 * - 填空：参考答案可用「|」给出多个可接受答案；忽略标点、全角半角与空白；接受用户答案包含参考答案（长度不超过 2 倍）；
 * - 简答：无法机械判分，取自评；没有自评则 pending，不计入分数与掌握度。
 */
export function gradeAnswer(
  question: Question,
  actual: string,
  selfGrade?: PracticeGrade,
): PracticeGrade {
  if (question.type === "简答") {
    if (selfGrade === "correct" || selfGrade === "partial" || selfGrade === "wrong")
      return selfGrade;
    return actual.trim() ? "pending" : "wrong";
  }
  return answerMatches(question, actual) ? "correct" : "wrong";
}

export function answerMatches(question: Question, actual: string): boolean {
  const normalizedActual = normalizeAnswer(actual);
  if (!normalizedActual) return false;
  if (question.type === "单选") {
    const normalizedExpected = normalizeAnswer(question.answer);
    if (!normalizedExpected) return false;
    const expectedChoice =
      choiceToken(normalizedExpected) ?? choiceIndex(question.choices, normalizedExpected);
    const actualChoice =
      choiceToken(normalizedActual) ?? choiceIndex(question.choices, normalizedActual);
    if (expectedChoice && actualChoice) return expectedChoice === actualChoice;
    return normalizedActual === normalizedExpected;
  }
  const accepted = question.answer
    .split(/\s*[|｜]\s*/)
    .map(normalizeAnswer)
    .filter(Boolean);
  if (!accepted.length) return false;
  return accepted.some((expected) => {
    if (normalizedActual === expected) return true;
    // 填空允许多写一点上下文，但不允许用一大段话“覆盖”所有可能答案。
    return (
      expected.length >= 2 &&
      normalizedActual.includes(expected) &&
      normalizedActual.length <= Math.max(expected.length * 2, expected.length + 6)
    );
  });
}

function normalizeAnswer(value: string): string {
  return value
    .normalize("NFKC")
    .trim()
    .toLowerCase()
    .replace(/[\s　]+/g, "")
    .replace(/[，。、；：！？（）【】《》“”‘’,.;:!?()\[\]"'<>]+/g, "")
    .replace(/(\d),(?=\d{3})/g, "$1");
}

function choiceToken(value: string): string | undefined {
  const match = /^([a-z]|[一二三四五六七八九十])(?:[.、:：)）]|$)/i.exec(value);
  if (!match?.[1]) return undefined;
  const chinese: Record<string, string> = {
    一: "A",
    二: "B",
    三: "C",
    四: "D",
    五: "E",
    六: "F",
    七: "G",
    八: "H",
    九: "I",
    十: "J",
  };
  return chinese[match[1]] ?? match[1].toUpperCase();
}

function choiceIndex(choices: string[] | undefined, value: string): string | undefined {
  if (!choices?.length) return undefined;
  const index = choices.findIndex(
    (choice) =>
      normalizeAnswer(choice) === value ||
      normalizeAnswer(choice).replace(/^[a-j][.、:：)）]?/i, "") === value,
  );
  return index >= 0 ? String.fromCharCode(65 + index) : undefined;
}

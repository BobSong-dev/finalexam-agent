import "server-only";
import { normalizeAnswer, resolveChoice } from "../answers";

import { randomUUID, createHash } from "node:crypto";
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
  hiddenKnowledgeKeys,
  recentMissedTopics,
  refreshCourseMastery,
  refreshInsightMastery,
} from "./review";
import { rebuildTasksInState, taskCompletionIdentity } from "./scheduling";
import { standalonePrompt, questionSignature, sameExercise } from "../practice-quality";
import { knowledgeKeysRelated, normalizeKnowledgeKey } from "../knowledge";
import type { KnowledgeMasteryRecord, PracticeGrade, Question, StudyTaskIntent } from "../types";
import type {
  AssessmentAttempt,
  AssessmentAttemptItem,
  PracticeReveal,
  PracticeSession,
  WorkspaceState,
} from "../workspace-types";

/**
 * 会话抽题、判分、间隔复习和掌握度更新。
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
export function effectiveAnswer(state: WorkspaceState, question: Question): string {
  return state.answerOverrides?.[question.id]?.answer ?? question.answer;
}

/** 服务端抽题：错题与薄弱知识点优先，其余按难度/来源均匀补齐。 */
export interface PracticeSessionInput {
  courseId: string;
  knowledge?: string;
  size?: number;
  intent?: StudyTaskIntent;
  taskId?: string;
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
    if (input.knowledge?.trim() && !requestedKey)
      throw new WorkspaceStoreError("该知识点暂无匹配题目，请选择其他知识点。", 409);
    const hiddenKeys = hiddenKnowledgeKeys(state, input.courseId);
    const source = input.taskId
      ? state.tasks.find(
          (t) =>
            t.id === input.taskId &&
            t.courseId === input.courseId &&
            (t.type === "练习" || t.type === "回顾"),
        )
      : undefined;
    if (input.taskId && (!source || normalizeKnowledgeKey(source.knowledge ?? "") !== requestedKey))
      throw new WorkspaceStoreError("来源任务已变化，请刷新计划。", 409);
    const pool = state.questions.filter(
      (question) =>
        question.courseId === input.courseId &&
        standalonePrompt(question.prompt) &&
        !hiddenKeys.has(questionKey(question)),
    );
    if (!pool.length)
      throw new WorkspaceStoreError("这门课程还没有可练习的题目，请先完成资料分析。", 400);

    const focused = requestedKey
      ? pool.filter((question) => knowledgeKeysRelated(questionKey(question), requestedKey))
      : [];
    if (requestedKey && !focused.length)
      throw new WorkspaceStoreError("该知识点暂无匹配题目，请补充资料或改为全课程练习。", 409);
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
    const signatures: ReturnType<typeof questionSignature>[] = [];
    function pick(question: Question) {
      const signature = questionSignature(question, effectiveAnswer(state, question));
      if (signatures.some((other) => sameExercise(other, signature))) return false;
      signatures.push(signature);
      picked.push(question);
      return true;
    }
    for (const { question } of scored) {
      const key = questionKey(question);
      const count = perKeyCount.get(key) ?? 0;
      if (count >= perKeyLimit && !requestedKey) continue;
      if (pick(question)) perKeyCount.set(key, count + 1);
      if (picked.length >= size) break;
    }
    for (const { question } of scored) {
      if (picked.length >= size) break;
      if (!picked.includes(question)) pick(question);
    }

    const nowIso = now();
    const session: PracticeSession = {
      id: randomUUID(),
      courseId: input.courseId,
      questionIds: picked.map((question) => question.id),
      questionVersion: questionVersion(picked),
      ...(source
        ? { sourceTask: { id: source.id, identity: taskCompletionIdentity(source) } }
        : {}),
      ...(requestedKey ? { knowledgeKey: requestedKey } : {}),
      ...(input.intent ? { intent: input.intent } : {}),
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

function questionVersion(questions: Question[]) {
  return createHash("sha256").update(JSON.stringify(questions)).digest("hex");
}

function questionKey(question: Question): string {
  return question.knowledgeKey || normalizeKnowledgeKey(question.knowledge);
}

export interface PracticeSubmission {
  gradingVersion?: string;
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

export function gradingVersion(state: WorkspaceState, scope: Question[]) {
  return questionVersion(scope.map((q) => ({ ...q, answer: effectiveAnswer(state, q) })));
}
export function practiceScope(state: WorkspaceState, input: PracticeSubmission) {
  if (!Object.keys(input.answers).length)
    throw new WorkspaceStoreError("请至少提交一道本课程练习题。", 400);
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
  if (session && (!session.questionVersion || session.questionVersion !== questionVersion(scope)))
    throw new WorkspaceStoreError("题库已更新，请重新开始练习。", 410);
  if (!scope.length) throw new WorkspaceStoreError("这次练习的题目已被更新，请重新开始练习。", 410);
  const submitted = scope.filter((question) =>
    Object.prototype.hasOwnProperty.call(input.answers, question.id),
  );
  if (!submitted.length) throw new WorkspaceStoreError("请至少提交一道本课程练习题。", 400);

  return { scope, session };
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
    const { session, scope } = practiceScope(state, input);
    if (input.gradingVersion && input.gradingVersion !== gradingVersion(state, scope))
      throw new WorkspaceStoreError("判分期间题目或答案已变更，请重新提交。", 409);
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

    const masteryChanges = applyPracticeToMastery(state, input.courseId, items);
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
      masteryChanges,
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
    const source = session?.sourceTask;
    const task =
      source &&
      state.tasks.find((t) => t.id === source.id && taskCompletionIdentity(t) === source.identity);
    if (task && task.status === "待完成") {
      task.status = "已完成";
      appendAudit(state, "task.completed", task.id, { attemptId: attempt.id });
    }
    rebuildTasksInState(state, "practice");
    return {
      workspace: state,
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
) {
  const changes: NonNullable<AssessmentAttempt["masteryChanges"]> = [];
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
    changes.push({
      key,
      before: record.attempts ? priorMastery : null,
      after: record.mastery,
      score: observed,
    });
    record.attempts += entry.count;
    record.correct += entry.correct;
    record.title = entry.title || record.title;
    record.lastPracticedAt = at;
    delete record.rescheduled;
    scheduleNextReview(record, observed, today);
    bucket[key] = record;
  }
  return changes;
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
 * - 填空：按备选答案逐个匹配，数学符号和小数点有意义，文字答案可带简短前缀。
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
    const choices = question.choices ?? [];
    const expected = resolveChoice(choices, question.answer);
    return expected >= 0 && expected === resolveChoice(choices, actual);
  }
  const answer = question.answer.trim();
  const alternatives = /^[|｜]|[|｜]$/.test(answer) ? [answer] : answer.split(/[|｜]/);
  return alternatives.some((alternative) => {
    const expected = normalizeAnswer(alternative);
    if (normalizedActual === expected) return true;
    if (!/^[\p{Script=Han}a-zA-Z]{2,}$/u.test(expected)) return false;
    return (
      normalizedActual
        .replace(/^(?:答案(?:是|为)?|结果(?:是|为)|应为)[:：]?/, "")
        .replace(/\.$/, "")
        .toLowerCase() === expected.replace(/\.$/, "").toLowerCase()
    );
  });
}

import { NextResponse } from "next/server";
import { withRoute } from "@/lib/route-kit";
import { recordPractice, toPublicWorkspace, type PracticeSubmission } from "@/lib/workspace-store";
import { evaluateFreeTextAnswer, toPracticeGrade } from "@/lib/agent/practice-grading";
import {
  generatePracticeDiagnosis,
  type PracticeDiagnosisInput,
} from "@/lib/agent/practice-diagnosis";
import { refreshLearningProfile } from "@/lib/agent/profile-summary";
import type { Question, PracticeGrade } from "@/lib/types";
import { effectiveAnswer, practiceScope, gradingVersion } from "@/lib/store/practice";
import { readWorkspaceInternal, workspaceToday, WorkspaceStoreError } from "@/lib/store/core";
import type { WorkspaceState } from "@/lib/workspace-types";
import { enqueueAdvisory, type BackgroundAiRequest } from "@/lib/ai-jobs";
import { getServerAiStatus } from "@/lib/ai-analysis";
import { aiPool } from "@/lib/runtime-capacity";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const GRADES = new Set<PracticeGrade>(["correct", "partial", "wrong"]);

// Transient recommendations only. No answers, credentials or workspace snapshots
// are kept in this result cache. Losing it never invalidates a saved attempt.
type Advisory = { pending: boolean; diagnosis?: unknown; actions?: unknown };
const results = new Map<string, Advisory>();
const submitting = new Set<string>();
export const GET = withRoute(
  { origin: "none", fallback: "诊断暂不可用。", limit: { scope: "practice-feedback", max: 120 } },
  async (request) => {
    const id = new URL(request.url).searchParams.get("attemptId") ?? "";
    const found = results.get(id);
    if (!found || !(await readWorkspaceInternal()).assessmentAttempts.some((a) => a.id === id))
      return NextResponse.json({ pending: false }, { status: 404 });
    return NextResponse.json(found, { headers: { "Cache-Control": "private, no-store" } });
  },
);

export const POST = withRoute(
  {
    origin: "same",
    fallback: "测验结果保存失败，请稍后重试。",
    limit: { scope: "assessment-submit", max: 60 },
  },
  async (request) => {
    const body: unknown = await request.json().catch(() => undefined);
    const submission = parseSubmission(body);
    if (!submission) {
      return NextResponse.json({ error: "courseId 和 answers 为必填项。" }, { status: 400 });
    }
    const config = {
      model: request.headers.get("x-openai-model") ?? undefined,
      requestKey: request.headers.get("x-openai-api-key"),
      requestBaseUrl: request.headers.get("x-openai-base-url"),
    };
    const sessionId = submission.sessionId;
    if (sessionId && submitting.has(sessionId))
      throw new WorkspaceStoreError("练习正在提交，请勿重复提交。", 409);
    if (sessionId) submitting.add(sessionId);
    try {
      const state = await readWorkspaceInternal();
      const { scope } = practiceScope(state, submission);
      const ready = Boolean(config.requestKey?.trim() || getServerAiStatus().configured);
      const enriched = await enrichWithAiGrading(config, submission, state, ready ? scope : []);
      const result = await recordPractice({
        ...enriched.submission,
        gradingVersion: gradingVersion(state, scope),
      });
      const attempt = result.workspace.assessmentAttempts[0]!;
      if (ready) {
        const entry: Advisory = { pending: true };
        if (results.size >= 50) results.delete(results.keys().next().value!);
        results.set(attempt.id, entry);
        setTimeout(() => results.delete(attempt.id), 600_000).unref();
        const courseId = submission.courseId;
        const masteryBefore = Object.fromEntries(
          (attempt.masteryChanges ?? [])
            .filter((m) => m.before !== null)
            .map((m) => [m.key, m.before!]),
        );
        const snapshot = {
          correct: result.correct,
          total: result.total,
          workspace: {
            courses: result.workspace.courses,
            knowledgeMastery: { [courseId]: result.workspace.knowledgeMastery[courseId] ?? {} },
            assessmentAttempts: [attempt],
          },
        };
        const today = workspaceToday(result.workspace);
        enqueueAdvisory(
          async () => {
            if (
              !(await readWorkspaceInternal()).assessmentAttempts.some((a) => a.id === attempt.id)
            ) {
              entry.pending = false;
              return;
            }
            entry.diagnosis = await buildDiagnosis(
              config,
              courseId,
              snapshot,
              masteryBefore,
              enriched.aiFeedback,
            );
            entry.actions = await buildActions(config, courseId, snapshot, today);
            // Keep the completion signal behind the last workspace write.
            // Partial diagnosis and actions remain available while the profile refreshes.
            await refreshLearningProfile(config);
            entry.pending = false;
          },
          () => {
            entry.pending = false;
          },
        );
      }
      return NextResponse.json(
        {
          accepted: true,
          correct: result.correct,
          total: result.total,
          graded: result.graded,
          score: result.score,
          revealed: result.revealed,
          workspace: toPublicWorkspace(result.workspace),
          nextAction: "plan_rebuilt",
          aiGradedCount: enriched.aiGradedCount,
          aiFeedback: enriched.aiFeedback,
          ...(ready ? { feedbackAttemptId: attempt.id } : {}),
          notice:
            result.graded < result.total
              ? "已根据可判分题目更新掌握度；未自评且 AI 未判的简答题不计分。"
              : "已根据本次结果更新掌握度并重排后续任务。",
          // 旧客户端（不带 sessionId/questionIds）仍按整课判分，但提示升级。
          ...(submission.sessionId || submission.questionIds
            ? {}
            : { deprecated: "请使用 /api/practice/sessions 创建练习会话后提交。" }),
        },
        { headers: { "Cache-Control": "no-store" } },
      );
    } finally {
      if (sessionId) submitting.delete(sessionId);
    }
  },
);

function parseSubmission(value: unknown): PracticeSubmission | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const body = value as Record<string, unknown>;
  if (typeof body.courseId !== "string" || !body.courseId.trim()) return undefined;
  if (!body.answers || typeof body.answers !== "object" || Array.isArray(body.answers))
    return undefined;
  const entries = Object.entries(body.answers as Record<string, unknown>);
  if (
    entries.length > 200 ||
    entries.some(
      ([key, answer]) =>
        !key || key.length > 200 || typeof answer !== "string" || answer.length > 5_000,
    )
  )
    return undefined;
  if (
    body.selfRating !== undefined &&
    !(
      typeof body.selfRating === "number" &&
      Number.isInteger(body.selfRating) &&
      body.selfRating >= 1 &&
      body.selfRating <= 5
    )
  )
    return undefined;
  if (
    body.sessionId !== undefined &&
    (typeof body.sessionId !== "string" || body.sessionId.length > 80)
  )
    return undefined;
  if (
    body.questionIds !== undefined &&
    (!Array.isArray(body.questionIds) ||
      body.questionIds.length > 200 ||
      body.questionIds.some((id) => typeof id !== "string" || !id || id.length > 200))
  )
    return undefined;
  let selfGrades: Record<string, PracticeGrade> | undefined;
  if (body.selfGrades !== undefined) {
    if (!body.selfGrades || typeof body.selfGrades !== "object" || Array.isArray(body.selfGrades))
      return undefined;
    const gradeEntries = Object.entries(body.selfGrades as Record<string, unknown>);
    if (
      gradeEntries.length > 200 ||
      gradeEntries.some(
        ([key, grade]) =>
          !key ||
          key.length > 200 ||
          typeof grade !== "string" ||
          !GRADES.has(grade as PracticeGrade),
      )
    )
      return undefined;
    selfGrades = Object.fromEntries(gradeEntries) as Record<string, PracticeGrade>;
  }
  return {
    courseId: body.courseId.trim(),
    answers: body.answers as Record<string, string>,
    ...(typeof body.sessionId === "string" ? { sessionId: body.sessionId } : {}),
    ...(Array.isArray(body.questionIds) ? { questionIds: body.questionIds as string[] } : {}),
    ...(selfGrades ? { selfGrades } : {}),
    ...(typeof body.selfRating === "number" ? { selfRating: body.selfRating } : {}),
  };
}

interface AiEnrichment {
  submission: PracticeSubmission;
  aiGradedCount: number;
  aiFeedback: Record<
    string,
    { feedback: string; matchedPoints: string[]; missingPoints: string[]; nextSuggestion: string }
  >;
}

/** Spend at most one shared grading budget, including time waiting for a pool slot. */
async function enrichWithAiGrading(
  config: BackgroundAiRequest,
  submission: PracticeSubmission,
  state: WorkspaceState,
  scope: Question[],
): Promise<AiEnrichment> {
  const aiFeedback: AiEnrichment["aiFeedback"] = {};
  const questions = scope.filter(
    (q) => q.type === "简答" && submission.answers[q.id]?.trim() && !submission.selfGrades?.[q.id],
  );
  if (!questions.length) return { submission, aiGradedCount: 0, aiFeedback };
  const aiGrades: Record<string, PracticeGrade> = {};
  const aiFeedbackForItems: Record<string, string> = {};
  let graded = 0;
  const signal = AbortSignal.timeout(15_000);
  const deadline = Date.now() + 15_000;
  const worker = async () => {
    while (questions.length && !signal.aborted) {
      const question = questions.shift()!;
      const questionId = question.id;
      const answer = submission.answers[questionId]!;
      const previousMistake = state.assessmentAttempts
        .flatMap(
          (attempt: { items: Array<{ questionId: string; answer: string; grade: string }> }) =>
            attempt.items,
        )
        .find((item) => item.questionId === questionId && item.grade === "wrong")?.answer;
      const release = await aiPool()
        .acquire(Math.max(1, deadline - Date.now()))
        .catch(() => undefined);
      if (!release) return;
      const grading = await evaluateFreeTextAnswer(
        { ...config, signal },
        {
          question: question.prompt,
          expectedAnswer: effectiveAnswer(state, question),
          knowledgePoints: [question.knowledge],
          studentAnswer: answer,
          ...(previousMistake ? { previousMistake } : {}),
        },
      ).finally(release);
      if (!grading) continue; // AI 失败 → 保持 pending
      aiGrades[questionId] = toPracticeGrade(grading);
      aiFeedbackForItems[questionId] = grading.feedback;
      aiFeedback[questionId] = {
        feedback: grading.feedback,
        matchedPoints: grading.matchedPoints,
        missingPoints: grading.missingPoints,
        nextSuggestion: grading.nextSuggestion,
      };
      graded += 1;
    }
  };
  await Promise.all(Array.from({ length: Math.min(3, questions.length) }, worker));
  return {
    submission: {
      ...submission,
      ...(graded ? { aiGrades, aiFeedback: aiFeedbackForItems } : {}),
    },
    aiGradedCount: graded,
    aiFeedback,
  };
}

async function buildDiagnosis(
  config: BackgroundAiRequest,
  courseId: string,
  result: {
    workspace: {
      courses: Array<{ id: string; name: string }>;
      knowledgeMastery: Record<string, Record<string, { mastery: number }>>;
      assessmentAttempts: Array<{ items: Array<{ knowledgeKey: string; grade: string }> }>;
    };
    correct: number;
    total: number;
  },
  masteryBefore: Record<string, number>,
  aiFeedback: Record<string, { missingPoints: string[]; feedback: string }>,
): Promise<unknown> {
  try {
    const course = result.workspace.courses.find((item) => item.id === courseId);
    const attempt = result.workspace.assessmentAttempts[0];
    if (!attempt) return undefined;
    const byKey = new Map<string, { result: string; count: number }>();
    for (const item of attempt.items) {
      const entry = byKey.get(item.knowledgeKey) ?? { result: "correct", count: 0 };
      if (item.grade === "wrong" || entry.result === "wrong") entry.result = "wrong";
      else if (item.grade === "partial" && entry.result !== "wrong") entry.result = "partial";
      else if (item.grade === "pending" && entry.result === "correct") entry.result = "pending";
      entry.count += 1;
      byKey.set(item.knowledgeKey, entry);
    }
    const bucketAfter = result.workspace.knowledgeMastery[courseId] ?? {};
    const input: PracticeDiagnosisInput = {
      ...(course ? { courseName: course.name } : {}),
      totalQuestions: result.total,
      correctCount: result.correct,
      partialCount: attempt.items.filter((item) => item.grade === "partial").length,
      wrongCount: attempt.items.filter((item) => item.grade === "wrong").length,
      topics: [...byKey.entries()].map(([knowledgeKey, summary]) => ({
        knowledgeKey,
        ...(masteryBefore[knowledgeKey] !== undefined
          ? { masteryBefore: masteryBefore[knowledgeKey] }
          : {}),
        ...(bucketAfter[knowledgeKey] !== undefined
          ? { masteryAfter: bucketAfter[knowledgeKey]!.mastery }
          : {}),
        result: summary.result as "correct" | "partial" | "wrong" | "pending",
      })),
      aiFeedback: Object.entries(aiFeedback).map(([questionId, info]) => ({
        questionId,
        missingPoints: info.missingPoints,
        feedback: info.feedback,
      })),
    };
    return await generatePracticeDiagnosis(config, input);
  } catch {
    return undefined; // 诊断永不影响已成功的提交
  }
}

/** F2 · P3：从提交结果组装行动建议输入并调用 AI（失败缺省，不阻塞）。 */
async function buildActions(
  config: BackgroundAiRequest,
  courseId: string,
  result: {
    workspace: {
      knowledgeMastery: Record<string, Record<string, { mastery: number; due?: string }>>;
      assessmentAttempts: Array<{ items: Array<{ knowledgeKey: string; grade: string }> }>;
    };
    correct: number;
    total: number;
  },
  today: string,
): Promise<unknown> {
  try {
    const attempt = result.workspace.assessmentAttempts[0];
    if (!attempt) return undefined;
    // 从本次 attempt 的 items 聚合逐知识点结果（只看本次，不掺历史）。
    const stats = new Map<string, { wrong: number; partial: number }>();
    for (const item of attempt.items) {
      const entry = stats.get(item.knowledgeKey) ?? { wrong: 0, partial: 0 };
      if (item.grade === "wrong") entry.wrong += 1;
      if (item.grade === "partial") entry.partial += 1;
      stats.set(item.knowledgeKey, entry);
    }
    const bucket = result.workspace.knowledgeMastery[courseId] ?? {};
    const weakTopics = [...stats.entries()]
      .filter(([, counts]) => counts.wrong > 0 || counts.partial > 0)
      .map(([knowledgeKey, counts]) => ({
        knowledgeKey,
        mastery: bucket[knowledgeKey]?.mastery ?? 0,
        wrongCount: counts.wrong,
        partialCount: counts.partial,
      }));
    if (!weakTopics.length) {
      // 没有薄弱考点：返回确定性空建议（零模型调用）。
      const { emptyActionResult } = await import("@/lib/agent/practice-action");
      return emptyActionResult();
    }
    const dueTopics = Object.values(bucket)
      .filter((record) => record.due && record.due <= today && (record.mastery ?? 0) >= 0)
      .map((record) => (record as { key?: string }).key ?? "")
      .filter(Boolean);
    const { buildCandidateActions, generatePracticeActions } =
      await import("@/lib/agent/practice-action");
    const candidates = buildCandidateActions(weakTopics, dueTopics);
    return await generatePracticeActions(config, {
      practiceSummary: `本次练习 ${result.total} 题，答对 ${result.correct} 题。`,
      weakTopics,
      dueTopics,
      candidates,
    });
  } catch {
    return undefined; // 建议永不影响已成功的提交
  }
}

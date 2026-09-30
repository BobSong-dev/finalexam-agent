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

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const GRADES = new Set<PracticeGrade>(["correct", "partial", "wrong"]);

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
    // F2：简答题 AI 判级（mutation 之外）。用户已自评的题不调模型；
    // AI 失败的题保持 pending，提交永不阻塞。
    const enriched = await enrichWithAiGrading(request, submission);
    // 提交前读取掌握度快照（诊断的 masteryBefore 来源；读取不写）。
    const masteryBefore = await readMasterySnapshot(submission.courseId);
    const result = await recordPractice(enriched.submission);
    // F2 · P2：提交成功后生成 AI 学习诊断（不阻塞：失败仅缺字段）。
    const diagnosis = await buildDiagnosis(
      request,
      submission.courseId,
      result,
      masteryBefore,
      enriched.aiFeedback,
    );
    // F3：提交链后缀——刷新长期学习画像。指纹未变则零模型调用；
    // 任何失败（AI 未配置/超时/校验不过）只缺画像，绝不影响提交结果。
    await refreshLearningProfile({
      model: undefined,
      requestKey: request.headers.get("x-openai-api-key"),
      requestBaseUrl: request.headers.get("x-openai-base-url"),
    }).catch(() => undefined);
    // F2 · P3：诊断后生成自适应行动建议（确定性候选 + AI 排序；失败缺省）。
    const actions = await buildActions(request, submission.courseId, result);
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
        diagnosis,
        actions,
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

/**
 * F2：为未自评的简答题生成 AI 判级与反馈。
 * 逐题串行（≤10 题会话内可接受），失败静默降级 pending。
 */
async function enrichWithAiGrading(
  request: Request,
  submission: PracticeSubmission,
): Promise<AiEnrichment> {
  const aiFeedback: AiEnrichment["aiFeedback"] = {};
  const needGrading = Object.entries(submission.answers).filter(
    ([questionId]) =>
      submission.answers[questionId]?.trim() && !submission.selfGrades?.[questionId],
  );
  if (!needGrading.length) return { submission, aiGradedCount: 0, aiFeedback };
  const { getWorkspace } = await import("@/lib/workspace-store");
  const state = await getWorkspace();
  const questionById = new Map(
    state.questions
      .filter((question: Question) => question.courseId === submission.courseId)
      .map((question: Question) => [question.id, question]),
  );
  const aiGrades: Record<string, PracticeGrade> = {};
  const aiFeedbackForItems: Record<string, string> = {};
  let graded = 0;
  const requestKey = request.headers.get("x-openai-api-key");
  const requestBaseUrl = request.headers.get("x-openai-base-url");
  for (const [questionId, answer] of needGrading) {
    const question = questionById.get(questionId);
    if (!question || question.type !== "简答") continue;
    const previousMistake = state.assessmentAttempts
      .flatMap(
        (attempt: { items: Array<{ questionId: string; answer: string; grade: string }> }) =>
          attempt.items,
      )
      .find((item) => item.questionId === questionId && item.grade === "wrong")?.answer;
    const grading = await evaluateFreeTextAnswer(
      { requestKey, requestBaseUrl },
      {
        question: question.prompt,
        expectedAnswer: question.answer,
        knowledgePoints: [question.knowledge],
        studentAnswer: answer,
        ...(previousMistake ? { previousMistake } : {}),
      },
    );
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
  return {
    submission: {
      ...submission,
      ...(graded ? { aiGrades, aiFeedback: aiFeedbackForItems } : {}),
    },
    aiGradedCount: graded,
    aiFeedback,
  };
}

/** 提交前的知识点掌握度快照（只读；诊断的 masteryBefore）。 */
async function readMasterySnapshot(courseId: string): Promise<Record<string, number>> {
  const { getWorkspace } = await import("@/lib/workspace-store");
  const state = await getWorkspace();
  const bucket = state.knowledgeMastery[courseId] ?? {};
  return Object.fromEntries(Object.entries(bucket).map(([key, record]) => [key, record.mastery]));
}

/** 从提交结果组装诊断输入并调用 AI（失败返回 undefined，不阻塞）。 */
async function buildDiagnosis(
  request: Request,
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
    return await generatePracticeDiagnosis(
      {
        requestKey: request.headers.get("x-openai-api-key"),
        requestBaseUrl: request.headers.get("x-openai-base-url"),
      },
      input,
    );
  } catch {
    return undefined; // 诊断永不影响已成功的提交
  }
}

/** F2 · P3：从提交结果组装行动建议输入并调用 AI（失败缺省，不阻塞）。 */
async function buildActions(
  request: Request,
  courseId: string,
  result: {
    workspace: {
      knowledgeMastery: Record<string, Record<string, { mastery: number; due?: string }>>;
      assessmentAttempts: Array<{ items: Array<{ knowledgeKey: string; grade: string }> }>;
    };
    correct: number;
    total: number;
  },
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
    const today = new Date().toISOString().slice(0, 10);
    const dueTopics = Object.values(bucket)
      .filter((record) => record.due && record.due <= today && (record.mastery ?? 0) >= 0)
      .map((record) => (record as { key?: string }).key ?? "")
      .filter(Boolean);
    const { buildCandidateActions, generatePracticeActions } =
      await import("@/lib/agent/practice-action");
    const candidates = buildCandidateActions(weakTopics, dueTopics);
    return await generatePracticeActions(
      {
        requestKey: request.headers.get("x-openai-api-key"),
        requestBaseUrl: request.headers.get("x-openai-base-url"),
      },
      {
        practiceSummary: `本次练习 ${result.total} 题，答对 ${result.correct} 题。`,
        weakTopics,
        dueTopics,
        candidates,
      },
    );
  } catch {
    return undefined; // 建议永不影响已成功的提交
  }
}

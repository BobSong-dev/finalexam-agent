import { NextResponse } from "next/server";
import { withRoute } from "@/lib/route-kit";
import { recordPractice, toPublicWorkspace, type PracticeSubmission } from "@/lib/workspace-store";
import { evaluateFreeTextAnswer, toPracticeGrade } from "@/lib/agent/practice-grading";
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
    const result = await recordPractice(enriched.submission);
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

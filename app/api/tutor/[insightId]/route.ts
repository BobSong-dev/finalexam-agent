import { NextResponse } from "next/server";
import { withRoute } from "@/lib/route-kit";
import { AiAnalysisError } from "@/lib/ai-analysis";
import { getWorkspace } from "@/lib/workspace-store";
import { workspaceToday } from "@/lib/store/core";
import { appendTutorExchange, getTutorThread } from "@/lib/store/tutor";
import { buildTutorContext } from "@/lib/learning/tutor-context";
import { generateTutorReply } from "@/lib/agent/tutor";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const MESSAGE_MAX_CHARS = 2_000;
const PREVIEW_MAX = 80;

/**
 * F4 · Tutor 一轮问答；F5 起支持错题焦点。客户端只发 { message } 与可选的
 * { attemptId, questionId } 引用——mastery / risk / profile / sources / 反馈
 * 全部由服务端从事实数据自行组装（客户端提交的事实不可信；不相关的
 * attempt/question 引用会被静默忽略）。
 *
 * 顺序契约：AI 成功且 citation 校验通过后才 append exchange——
 * AI 失败不保存任何消息（user 消息也不保存，保证 exchange 原子性）。
 */
export const POST = withRoute<RouteContext<"/api/tutor/[insightId]">>(
  {
    origin: "same",
    fallback: "Tutor 回答生成失败，请稍后重试。",
    limit: { scope: "tutor-message", max: 30 },
  },
  async (request, context) => {
    const { insightId } = await context.params;
    const body: unknown = await request.json().catch(() => undefined);
    const record = (body && typeof body === "object" && !Array.isArray(body) ? body : {}) as Record<
      string,
      unknown
    >;
    const message = typeof record.message === "string" ? record.message.trim() : "";
    if (!message || message.length > MESSAGE_MAX_CHARS) {
      return NextResponse.json(
        { error: `message 为必填项，且不超过 ${MESSAGE_MAX_CHARS} 字符。` },
        { status: 400 },
      );
    }
    // 错题焦点引用：只接受字符串形态的服务端事实定位符。
    const attemptId =
      typeof record.attemptId === "string" ? record.attemptId.slice(0, 80) : undefined;
    const questionId =
      typeof record.questionId === "string" ? record.questionId.slice(0, 80) : undefined;
    const focus = attemptId && questionId ? { attemptId, questionId } : undefined;

    const state = await getWorkspace();
    const insight = state.insights.find((item) => item.id === insightId);
    if (!insight || !state.courses.some((course) => course.id === insight.courseId)) {
      return NextResponse.json({ error: "考点不存在。" }, { status: 404 });
    }
    const today = workspaceToday(state);
    const tutorContext = buildTutorContext(state, insightId, today, focus);
    if (!tutorContext) {
      return NextResponse.json({ error: "考点不存在。" }, { status: 404 });
    }
    const thread = await getTutorThread(insightId);

    try {
      const { reply } = await generateTutorReply(
        {
          model: request.headers.get("x-openai-model") ?? undefined,
          requestKey: request.headers.get("x-openai-api-key"),
          requestBaseUrl: request.headers.get("x-openai-base-url"),
        },
        {
          context: tutorContext,
          history: thread?.messages ?? [],
          message,
        },
      );
      await appendTutorExchange(insightId, tutorContext.insight.courseId, {
        userMessage: message,
        assistant: { answer: reply.answer, citations: reply.citations },
      });
      // citation 展示元数据：真实标签 + evidence 片段预览（F5 UI）。
      const evidenceBySource = new Map(
        tutorContext.evidence.map((chunk) => [chunk.sourceId, chunk]),
      );
      const labelBySource = new Map(
        tutorContext.sources.map((source) => [source.sourceId, source]),
      );
      return NextResponse.json(
        {
          answer: reply.answer,
          citations: reply.citations.map((sourceId) => {
            const chunk = evidenceBySource.get(sourceId);
            return {
              sourceId,
              label: labelBySource.get(sourceId)?.label ?? "来源已更新",
              ...(chunk
                ? {
                    preview: `${chunk.text.slice(0, PREVIEW_MAX)}…`,
                    materialId: chunk.materialId,
                    location: chunk.location,
                    quote: chunk.text.slice(0, 200),
                  }
                : {}),
            };
          }),
          followUps: reply.followUps,
          sources: tutorContext.sources,
          ...(tutorContext.focusMistake ? { focusApplied: true } : {}),
        },
        { headers: { "Cache-Control": "no-store" } },
      );
    } catch (error) {
      if (error instanceof AiAnalysisError && error.status === 401) {
        // 现有 AI unavailable 语义：明确 401，前端降级为「Tutor 暂不可用」。
        return NextResponse.json(
          { error: error.message, code: "AI_NOT_CONFIGURED" },
          { status: 401, headers: { "Cache-Control": "no-store" } },
        );
      }
      throw error;
    }
  },
);

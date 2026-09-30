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

/**
 * F4 · Tutor 一轮问答。客户端只发 { message }——mastery / risk / profile /
 * sources 全部由服务端从事实数据自行组装（客户端提交的事实不可信）。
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
    const message =
      body && typeof body === "object" && !Array.isArray(body)
        ? typeof (body as Record<string, unknown>).message === "string"
          ? ((body as Record<string, unknown>).message as string).trim()
          : ""
        : "";
    if (!message || message.length > MESSAGE_MAX_CHARS) {
      return NextResponse.json(
        { error: `message 为必填项，且不超过 ${MESSAGE_MAX_CHARS} 字符。` },
        { status: 400 },
      );
    }

    const state = await getWorkspace();
    const insight = state.insights.find((item) => item.id === insightId);
    if (!insight || !state.courses.some((course) => course.id === insight.courseId)) {
      return NextResponse.json({ error: "考点不存在。" }, { status: 404 });
    }
    const today = workspaceToday(state);
    const tutorContext = buildTutorContext(state, insightId, today);
    if (!tutorContext) {
      return NextResponse.json({ error: "考点不存在。" }, { status: 404 });
    }
    const thread = await getTutorThread(insightId);

    try {
      const { reply } = await generateTutorReply(
        {
          model: undefined,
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
      const labelById = new Map(
        tutorContext.sources.map((source) => [source.sourceId, source.label]),
      );
      return NextResponse.json(
        {
          answer: reply.answer,
          citations: reply.citations.map((sourceId) => ({
            sourceId,
            label: labelById.get(sourceId) ?? "来源已更新",
          })),
          followUps: reply.followUps,
          sources: tutorContext.sources,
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

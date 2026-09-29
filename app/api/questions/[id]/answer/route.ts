import { NextResponse } from "next/server";
import { withRoute } from "@/lib/route-kit";
import { setQuestionAnswerOverride, toPublicWorkspace } from "@/lib/workspace-store";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** 修正某道题的正确答案；之后的判分与错题回顾都以修正值为准。 */
export const PATCH = withRoute<RouteContext<"/api/questions/[id]/answer">>(
  {
    origin: "same",
    fallback: "答案修正失败，请稍后重试。",
    limit: { scope: "question-answer-update", max: 60 },
  },
  async (request, context) => {
    const { id } = await context.params;
    const body: unknown = await request.json().catch(() => undefined);
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      return NextResponse.json({ error: "请求必须是 JSON 对象。" }, { status: 400 });
    }
    const answer = (body as { answer?: unknown }).answer;
    if (typeof answer !== "string" || answer.length > 2_000) {
      return NextResponse.json({ error: "answer 必须是不超过 2000 字的字符串。" }, { status: 400 });
    }
    const workspace = await setQuestionAnswerOverride(id, answer);
    return NextResponse.json(toPublicWorkspace(workspace), {
      headers: { "Cache-Control": "no-store" },
    });
  },
);

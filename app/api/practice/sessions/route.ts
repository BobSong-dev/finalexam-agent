import { NextResponse } from "next/server";
import { withRoute } from "@/lib/route-kit";
import { createPracticeSession } from "@/lib/workspace-store";
import { toPublicQuestion } from "@/lib/store/projection";
import type { StudyTaskIntent } from "@/lib/types";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * 创建一次练习会话：服务端按错题/薄弱知识点抽题并记住题集，
 * 之后 /api/assessments/submit 只对这个题集判分，避免“只看到 3 题却按 40 题判错”。
 */
export const POST = withRoute(
  {
    origin: "same",
    fallback: "练习会话创建失败，请稍后重试。",
    limit: { scope: "practice-session", max: 60 },
  },
  async (request) => {
    const body: unknown = await request.json().catch(() => undefined);
    if (!body || typeof body !== "object" || Array.isArray(body))
      return NextResponse.json({ error: "请求必须是 JSON 对象。" }, { status: 400 });
    const payload = body as {
      courseId?: unknown;
      knowledge?: unknown;
      taskId?: unknown;
      size?: unknown;
      intent?: unknown;
    };
    if (typeof payload.courseId !== "string" || !payload.courseId.trim())
      return NextResponse.json({ error: "courseId 为必填项。" }, { status: 400 });
    if (
      payload.knowledge !== undefined &&
      (typeof payload.knowledge !== "string" || payload.knowledge.length > 200)
    )
      return NextResponse.json(
        { error: "knowledge 必须是不超过 200 字的字符串。" },
        { status: 400 },
      );
    if (
      payload.taskId !== undefined &&
      (typeof payload.taskId !== "string" || !payload.taskId || payload.taskId.length > 256)
    )
      return NextResponse.json({ error: "taskId 无效。" }, { status: 400 });
    const intents: StudyTaskIntent[] = ["learn", "review", "practice", "mock", "rescue"];
    if (payload.intent !== undefined && !intents.includes(payload.intent as StudyTaskIntent))
      return NextResponse.json({ error: "intent 无效。" }, { status: 400 });
    if (
      payload.size !== undefined &&
      (typeof payload.size !== "number" ||
        !Number.isInteger(payload.size) ||
        payload.size < 1 ||
        payload.size > 25)
    )
      return NextResponse.json({ error: "size 必须是 1–25 的整数。" }, { status: 400 });
    const { session, questions } = await createPracticeSession({
      courseId: payload.courseId.trim(),
      ...(typeof payload.taskId === "string" ? { taskId: payload.taskId } : {}),
      ...(typeof payload.knowledge === "string" ? { knowledge: payload.knowledge } : {}),
      ...(typeof payload.size === "number" ? { size: payload.size } : {}),
      ...(typeof payload.intent === "string" ? { intent: payload.intent as StudyTaskIntent } : {}),
    });
    return NextResponse.json(
      {
        sessionId: session.id,
        expiresAt: session.expiresAt,
        knowledgeKey: session.knowledgeKey ?? null,
        intent: session.intent ?? null,
        questions: questions.map(toPublicQuestion),
      },
      { status: 201, headers: { "Cache-Control": "no-store" } },
    );
  },
);

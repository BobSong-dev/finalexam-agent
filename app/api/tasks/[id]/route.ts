import { NextResponse } from "next/server";
import { withRoute } from "@/lib/route-kit";
import { setTaskCompletion, toPublicWorkspace } from "@/lib/workspace-store";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export const PATCH = withRoute<RouteContext<"/api/tasks/[id]">>(
  {
    origin: "same",
    fallback: "任务更新失败，请稍后重试。",
    limit: { scope: "task-update", max: 120 },
  },
  async (request, context) => {
    const { id } = await context.params;
    const body: unknown = await request.json().catch(() => undefined);
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      return NextResponse.json({ error: "任务更新必须是 JSON 对象。" }, { status: 400 });
    }
    const payload = body as { completed?: unknown };
    if (typeof payload.completed !== "boolean")
      return NextResponse.json({ error: "completed 必须为布尔值。" }, { status: 400 });
    return NextResponse.json(toPublicWorkspace(await setTaskCompletion(id, payload.completed)), {
      headers: { "Cache-Control": "no-store" },
    });
  },
);

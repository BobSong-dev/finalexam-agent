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
    const payload = body as { completed?: unknown; baseRevision?: unknown };
    if (typeof payload.completed !== "boolean")
      return NextResponse.json({ error: "completed 必须为布尔值。" }, { status: 400 });
    const state = await setTaskCompletion(id, payload.completed);
    // 只允许从前一个版本应用增量。旧客户端或期间有其他写入时返回完整快照。
    const canPatch =
      typeof payload.baseRevision === "number" && payload.baseRevision + 1 === state.revision;
    const result = canPatch
      ? {
          task: state.tasks.find((item) => item.id === id),
          revision: state.revision,
          updatedAt: state.updatedAt,
        }
      : toPublicWorkspace(state);
    return NextResponse.json(result, {
      headers: { "Cache-Control": "no-store" },
    });
  },
);

import { NextResponse } from "next/server";
import { withRoute } from "@/lib/route-kit";
import { getWorkspace } from "@/lib/workspace-store";
import { workspaceToday } from "@/lib/store/core";
import { clearTutorThread, getTutorThread } from "@/lib/store/tutor";
import { buildTutorContext } from "@/lib/learning/tutor-context";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const PREVIEW_MAX = 80;

/**
 * F4 · Tutor 会话线程读取：bounded 历史 + 当前 source 标签与 evidence 预览
 * 映射（旧消息里失效的 citation id 由 UI 渲染为「来源已更新」）。
 */
export const GET = withRoute<RouteContext<"/api/tutor/[insightId]/thread">>(
  {
    origin: "none",
    fallback: "Tutor 会话暂时无法读取，请稍后重试。",
    limit: { scope: "tutor-thread-read", max: 120 },
  },
  async (_request, context) => {
    const { insightId } = await context.params;
    const thread = await getTutorThread(insightId);
    const state = await getWorkspace();
    const tutorContext = buildTutorContext(state, insightId, workspaceToday(state));
    const evidenceBySource = new Map(
      (tutorContext?.evidence ?? []).map((chunk) => [chunk.sourceId, chunk]),
    );
    return NextResponse.json(
      {
        thread: thread
          ? {
              insightId,
              courseId: thread.courseId,
              updatedAt: thread.updatedAt,
              messages: thread.messages,
            }
          : null,
        sources: (tutorContext?.sources ?? []).map((source) => {
          const chunk = evidenceBySource.get(source.sourceId);
          return {
            ...source,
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
      },
      { headers: { "Cache-Control": "no-store" } },
    );
  },
);

/** F4 · 清除该考点的 Tutor 会话（只删短期会话记忆，不动任何学习事实）。 */
export const DELETE = withRoute<RouteContext<"/api/tutor/[insightId]/thread">>(
  {
    origin: "same",
    fallback: "Tutor 会话清除失败，请稍后重试。",
    limit: { scope: "tutor-thread-clear", max: 60 },
  },
  async (_request, context) => {
    const { insightId } = await context.params;
    const cleared = await clearTutorThread(insightId);
    return NextResponse.json({ cleared }, { headers: { "Cache-Control": "no-store" } });
  },
);

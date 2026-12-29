import { withRoute } from "@/lib/route-kit";
import { readWorkspaceInternal } from "@/lib/store/core";

export const dynamic = "force-dynamic";

export const GET = withRoute<RouteContext<"/api/assessments/[id]">>(
  { origin: "none", fallback: "练习记录暂不可用。", limit: { scope: "attempt-detail", max: 90 } },
  async (_request, context) => {
    const { id } = await context.params;
    const attempt = (await readWorkspaceInternal()).assessmentAttempts.find((a) => a.id === id);
    if (!attempt) return Response.json({ error: "练习记录已过期。" }, { status: 404 });
    return Response.json(
      {
        items: attempt.items.map(({ prompt, answer, grade, feedback }) => ({
          prompt,
          answer,
          grade,
          feedback,
        })),
      },
      { headers: { "Cache-Control": "private, no-store" } },
    );
  },
);

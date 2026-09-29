import { NextResponse } from "next/server";
import { withRoute } from "@/lib/route-kit";
import { confirmMaterialAnalysis, toPublicWorkspace } from "@/lib/workspace-store";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** 用户确认「需确认」的 AI 分析结果，资料转为已分析。 */
export const POST = withRoute<RouteContext<"/api/materials/[id]/confirm">>(
  {
    origin: "same",
    fallback: "确认失败，请稍后重试。",
    limit: { scope: "material-confirm", max: 30 },
  },
  async (_request, context) => {
    const { id } = await context.params;
    const workspace = await confirmMaterialAnalysis(id);
    return NextResponse.json(toPublicWorkspace(workspace), {
      headers: { "Cache-Control": "no-store" },
    });
  },
);

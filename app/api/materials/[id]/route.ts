import { NextResponse } from "next/server";
import { readWorkspaceInternal } from "@/lib/store/core";
import { withRoute } from "@/lib/route-kit";
import {
  deleteStoredMaterial,
  getStoredMaterial,
  toPublicMaterial,
  toPublicWorkspace,
} from "@/lib/workspace-store";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// 现状语义：GET 不做 origin 校验、不限流（读取公开投影，供页面与轮询使用）；
// DELETE 有 same-origin 与限流。两者在同一文件中如实并存，不为统一而补齐。
export const GET = withRoute<RouteContext<"/api/materials/[id]">>(
  { origin: "none", fallback: "资料操作失败，请稍后重试。" },
  async (_request, context) => {
    const { id } = await context.params;
    return NextResponse.json(
      {
        material: toPublicMaterial(await getStoredMaterial(id)),
        ...(_request.nextUrl.searchParams.get("detail") === "1"
          ? { analysis: publicAnalysis((await readWorkspaceInternal()).documentAnalyses[id]) }
          : {}),
      },
      { headers: { "Cache-Control": "no-store" } },
    );
  },
);

function publicAnalysis(value: import("@/lib/ai-types").DocumentAnalysis | undefined) {
  return value ? { ...value, generatedQuestions: [] } : undefined;
}

export const DELETE = withRoute<RouteContext<"/api/materials/[id]">>(
  {
    origin: "same",
    fallback: "资料操作失败，请稍后重试。",
    limit: { scope: "material-delete", max: 60 },
  },
  async (request, context) => {
    const { id } = await context.params;
    return NextResponse.json(toPublicWorkspace(await deleteStoredMaterial(id)), {
      headers: { "Cache-Control": "no-store" },
    });
  },
);

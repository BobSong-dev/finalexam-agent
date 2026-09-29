import { NextResponse } from "next/server";
import { withRoute } from "@/lib/route-kit";
import { unlockSharedMaterial, toPublicWorkspace } from "@/lib/workspace-store";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export const POST = withRoute(
  {
    origin: "same",
    fallback: "资料解锁失败，请稍后重试。",
    limit: { scope: "community-unlock", max: 30 },
  },
  async (request) => {
    const body: unknown = await request.json().catch(() => undefined);
    const materialId =
      body && typeof body === "object" && !Array.isArray(body)
        ? (body as { materialId?: unknown }).materialId
        : undefined;
    if (typeof materialId !== "string" || !materialId.trim())
      return NextResponse.json({ error: "materialId 为必填项。" }, { status: 400 });
    const result = await unlockSharedMaterial(materialId.trim());
    return NextResponse.json(
      { unlocked: true, material: result.material, workspace: toPublicWorkspace(result.workspace) },
      { headers: { "Cache-Control": "private, no-store" } },
    );
  },
);

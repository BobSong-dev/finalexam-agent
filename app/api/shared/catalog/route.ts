import { NextResponse } from "next/server";
import { withRoute } from "@/lib/route-kit";
import { listCommunityMaterials } from "@/lib/workspace-store";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// 现状语义：catalog 虽为 GET，但带 same-origin 校验（目录含学习行为数据），
// 与 materials/jobs 等无校验 GET 不同，不为统一而改。
export const GET = withRoute(
  {
    origin: "same",
    fallback: "校内资料目录暂时无法读取。",
    limit: { scope: "community-catalog", max: 120 },
  },
  async () => {
    return NextResponse.json(await listCommunityMaterials(), {
      headers: { "Cache-Control": "private, no-store" },
    });
  },
);

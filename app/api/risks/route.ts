import { NextResponse } from "next/server";
import { withRoute } from "@/lib/route-kit";
import { workspaceToday } from "@/lib/store/core";
import { getWorkspace } from "@/lib/workspace-store";
import { computeStudyRisks } from "@/lib/agent/risk";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * 确定性风险报告：纯本地计算，不调用 AI、不写工作区、不产审计。
 * generatedAt 由本层补充——保持 computeStudyRisks 对时间纯函数。
 */
export const GET = withRoute(
  {
    origin: "none",
    fallback: "风险状态暂时无法读取，请稍后重试。",
    limit: { scope: "risks-read", max: 120 },
  },
  async () => {
    const state = await getWorkspace();
    const today = workspaceToday(state);
    const report = computeStudyRisks(state, today);
    return NextResponse.json(
      { ...report, generatedAt: new Date().toISOString() },
      { headers: { "Cache-Control": "no-store" } },
    );
  },
);

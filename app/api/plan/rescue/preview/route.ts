import { NextResponse } from "next/server";
import { withRoute } from "@/lib/route-kit";
import { AiAnalysisError } from "@/lib/ai-analysis";
import { WorkspaceStoreError } from "@/lib/workspace-store";
import { getWorkspace } from "@/lib/workspace-store";
import { workspaceToday } from "@/lib/store/core";
import { computeStudyRisks } from "@/lib/agent/risk";
import { generateRescueProposal } from "@/lib/agent/rescue";
import { buildRescueContext, transformTasksByRescueProposal } from "@/lib/store/plan";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 120;

/**
 * 抢救方案预览：生成 AI proposal 并做确定性 diff——完全不修改 workspace。
 * 无 HIGH/CRITICAL 风险时 400（无可抢救对象）。
 */
export const POST = withRoute(
  {
    origin: "same",
    fallback: "抢救方案生成失败，请稍后重试。",
    limit: { scope: "plan-rescue-preview", max: 10 },
  },
  async (request) => {
    const state = await getWorkspace();
    const today = workspaceToday(state);
    const report = computeStudyRisks(state, today);
    const actionable = report.risks.filter(
      (risk) => risk.severity === "HIGH" || risk.severity === "CRITICAL",
    );
    if (!actionable.length) {
      return NextResponse.json(
        { error: "当前没有高或严重风险，无需生成抢救方案。" },
        { status: 400, headers: { "Cache-Control": "no-store" } },
      );
    }
    const context = buildRescueContext(
      state,
      actionable.map((risk) => ({
        id: risk.id,
        type: risk.type,
        severity: risk.severity,
        score: risk.score,
        reasons: risk.reasons,
        metrics: risk.metrics,
        courseName: risk.courseName,
      })),
      today,
    );
    try {
      const { proposal } = await generateRescueProposal(
        {
          model: request.headers.get("x-openai-model") ?? undefined,
          requestKey: request.headers.get("x-openai-api-key"),
          requestBaseUrl: request.headers.get("x-openai-base-url"),
        },
        context,
      );
      // 确定性 diff（与 apply 同一变换函数，保证所见即所得）。
      const preview = transformTasksByRescueProposal(context, proposal);
      if (preview.changedTaskIds.length !== proposal.changes.length)
        return NextResponse.json(
          { error: "计划没有足够的空闲时段，请调整可用时间后重试。" },
          { status: 409 },
        );
      return NextResponse.json(
        {
          revision: state.revision ?? 0,
          proposal,
          preview: {
            changedTaskIds: preview.changedTaskIds,
            beforeCount: context.existingTasks.length,
            afterCount: preview.tasks.length,
            movedCount: proposal.changes.filter((change) => change.type === "MOVE_TASK").length,
            droppedCount: proposal.changes.filter((change) => change.type === "DROP_LOW_PRIORITY")
              .length,
            splitCount: proposal.changes.filter((change) => change.type === "SPLIT_TASK").length,
            changes: proposal.changes,
          },
          riskIds: actionable.map((risk) => risk.id),
          today,
        },
        { headers: { "Cache-Control": "no-store" } },
      );
    } catch (error) {
      if (error instanceof AiAnalysisError && error.status === 401) {
        return NextResponse.json(
          { error: error.message, code: "AI_NOT_CONFIGURED" },
          { status: 401, headers: { "Cache-Control": "no-store" } },
        );
      }
      if (error instanceof AiAnalysisError) {
        return NextResponse.json(
          { error: error.message },
          { status: error.status, headers: { "Cache-Control": "no-store" } },
        );
      }
      throw error;
    }
  },
);

void WorkspaceStoreError;

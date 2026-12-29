import { NextResponse } from "next/server";
import { withRoute } from "@/lib/route-kit";
import { getWorkspace } from "@/lib/workspace-store";
import { workspaceToday } from "@/lib/store/core";
import { computeStudyRisks } from "@/lib/agent/risk";
import { validateRescueProposal } from "@/lib/agent/rescue";
import { applyRescueProposal, buildRescueContext } from "@/lib/store/plan";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * 应用抢救方案（用户已确认）。服务端重算风险 + 在当前任务集上重新校验
 * proposal（workspace 已变化 → 409 重新预览），提交时再在写锁内核对工作区版本。
 */
export const POST = withRoute(
  {
    origin: "same",
    fallback: "抢救方案应用失败，请重新生成预览。",
    limit: { scope: "plan-rescue-apply", max: 5 },
  },
  async (request) => {
    const body: unknown = await request.json().catch(() => undefined);
    const payload =
      body && typeof body === "object" && !Array.isArray(body)
        ? (body as { proposal?: unknown; riskIds?: unknown; revision?: unknown })
        : {};
    if (!Array.isArray(payload.riskIds) || !payload.riskIds.length) {
      return NextResponse.json(
        { error: "缺少风险上下文，请重新生成抢救方案。" },
        { status: 400, headers: { "Cache-Control": "no-store" } },
      );
    }

    const state = await getWorkspace();
    const today = workspaceToday(state);
    const report = computeStudyRisks(state, today);
    const actionableIds = new Set(
      report.risks
        .filter((risk) => risk.severity === "HIGH" || risk.severity === "CRITICAL")
        .map((risk) => risk.id),
    );
    const riskIds = payload.riskIds.filter(
      (id): id is string => typeof id === "string" && actionableIds.has(id),
    );
    if (
      !riskIds.length ||
      (payload.revision !== undefined && payload.revision !== (state.revision ?? 0))
    ) {
      // apply 前风险已消除或变化：拒绝陈旧方案。
      return NextResponse.json(
        { error: "风险状态已变化，请重新生成抢救方案。", code: "RESCUE_STALE" },
        { status: 409, headers: { "Cache-Control": "no-store" } },
      );
    }

    // 在当前任务集上重新校验 proposal（workspace 变化 → 幻觉/失效 taskId 409）。
    const context = buildRescueContext(
      state,
      report.risks.map((risk) => ({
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
    let proposal;
    try {
      proposal = validateRescueProposal(payload.proposal, context);
    } catch {
      return NextResponse.json(
        {
          error: "方案与当前任务不再匹配（任务可能已被修改），请重新生成预览。",
          code: "RESCUE_STALE",
        },
        { status: 409, headers: { "Cache-Control": "no-store" } },
      );
    }

    const result = await applyRescueProposal(proposal, riskIds, state.revision ?? 0);
    return NextResponse.json(
      {
        applied: true,
        workspace: undefined,
        changedTaskIds: result.changedTaskIds,
        beforeCount: result.beforeCount,
        afterCount: result.afterCount,
      },
      { headers: { "Cache-Control": "no-store" } },
    );
  },
);

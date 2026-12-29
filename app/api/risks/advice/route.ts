import { NextResponse } from "next/server";
import { withRoute } from "@/lib/route-kit";
import { AiAnalysisError } from "@/lib/ai-analysis";
import { getWorkspace } from "@/lib/workspace-store";
import { workspaceToday } from "@/lib/store/core";
import { computeStudyRisks } from "@/lib/agent/risk";
import { buildRiskAdviceInput, generateRiskAdvice, type RiskAdvice } from "@/lib/agent/risk-advice";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * AI 风险解读：服务端重算 RiskReport（客户端 POST 体不带权威数据，
 * score/severity/reason 无法被伪造）。无风险时不做无意义模型调用，
 * 直接返回确定性空建议。
 */
export const POST = withRoute(
  {
    origin: "same",
    fallback: "风险解读暂时无法完成，请稍后重试。",
    limit: { scope: "risk-advice", max: 10 },
  },
  async (request) => {
    const state = await getWorkspace();
    const today = workspaceToday(state);
    const report = computeStudyRisks(state, today);

    // 空风险：零模型调用，确定性响应（风险条本身也不会渲染）。
    if (!report.risks.length) {
      const empty: RiskAdvice = {
        summary: "当前没有需要关注的学习风险。",
        priorityRisks: [],
        suggestedActions: ["保持当前节奏，按计划完成每日任务。"],
      };
      return NextResponse.json(
        { advice: empty, cached: false, today },
        { headers: { "Cache-Control": "no-store" } },
      );
    }

    const input = buildRiskAdviceInput(state, report);
    try {
      const result = await generateRiskAdvice(
        {
          model: request.headers.get("x-openai-model") ?? undefined,
          requestKey: request.headers.get("x-openai-api-key"),
          requestBaseUrl: request.headers.get("x-openai-base-url"),
        },
        input,
      );
      return NextResponse.json(
        { advice: result.advice, cached: result.cached, today },
        { headers: { "Cache-Control": "no-store" } },
      );
    } catch (error) {
      if (error instanceof AiAnalysisError && error.status === 401) {
        // 现有 AI unavailable 语义：明确 401，前端降级为轻提示。
        return NextResponse.json(
          { error: error.message, code: "AI_NOT_CONFIGURED" },
          { status: 401, headers: { "Cache-Control": "no-store" } },
        );
      }
      throw error;
    }
  },
);

import { NextResponse } from "next/server";
import { withRoute } from "@/lib/route-kit";
import { AiAnalysisError } from "@/lib/ai-analysis";
import { getWorkspace } from "@/lib/workspace-store";
import { workspaceToday } from "@/lib/store/core";
import { deriveLearningSignals } from "@/lib/learning/learning-signals";
import { refreshLearningProfile } from "@/lib/agent/profile-summary";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** 派生展示层 DTO：确定性信号的前几条（AI 画像缺省时的展示兜底）。 */
function derivedView(signals: ReturnType<typeof deriveLearningSignals>) {
  return {
    strengths: signals.knowledgeStrengths.slice(0, 5).map((entry) => ({
      courseName: entry.courseName,
      title: entry.title,
      mastery: entry.mastery,
      attempts: entry.attempts,
    })),
    weaknesses: signals.knowledgeWeaknesses.slice(0, 5).map((entry) => ({
      courseName: entry.courseName,
      title: entry.title,
      mastery: entry.mastery,
      attempts: entry.attempts,
      due: entry.due ?? null,
    })),
    commonMistakes: signals.mistakePatterns.slice(0, 5).map((entry) => ({
      courseName: entry.courseName,
      title: entry.title,
      wrongCount: entry.wrongCount,
      partialCount: entry.partialCount,
    })),
  };
}

/**
 * 学习画像读取（F3）：确定性信号 + 已持久化的 AI 画像快照。
 * 纯本地计算，不调用 AI、不写工作区。
 */
export const GET = withRoute(
  {
    origin: "none",
    fallback: "学习画像暂时无法读取，请稍后重试。",
    limit: { scope: "learning-profile-read", max: 120 },
  },
  async () => {
    const state = await getWorkspace();
    const today = workspaceToday(state);
    const signals = deriveLearningSignals(state, today);
    return NextResponse.json(
      {
        today,
        profile: state.learningProfile ?? null,
        derived: derivedView(signals),
      },
      { headers: { "Cache-Control": "no-store" } },
    );
  },
);

/**
 * 学习画像生成（F3）：指纹命中已持久化快照时零模型调用；
 * 无练习记录时不做无意义模型调用。AI 未配置 → 401（前端降级提示）。
 */
export const POST = withRoute(
  {
    origin: "same",
    fallback: "学习画像生成失败，请稍后重试。",
    limit: { scope: "learning-profile-generate", max: 10 },
  },
  async (request) => {
    try {
      const result = await refreshLearningProfile({
        model: request.headers.get("x-openai-model") ?? undefined,
        requestKey: request.headers.get("x-openai-api-key"),
        requestBaseUrl: request.headers.get("x-openai-base-url"),
      });
      return NextResponse.json(
        { profile: result.profile, reused: result.reused, updated: result.updated },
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

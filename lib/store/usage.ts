import "server-only";

import type { AiTokenUsage } from "../ai-types";
import type { WorkspaceState } from "../workspace-types";

/**
 * Batch 8（P2）：AI 用量记账 seam。
 *
 * 归属判据（重新扫描确认）：applyAiUsage 只操作传入 state（无 IO、无
 * module singleton、不调用 mutateWorkspace），被 materials / synthesis /
 * plan 三域共同消费——明确的跨域 ownership，独立极薄模块，
 * 不并入语义不同的 audit（审计事件 vs 用量计量）。
 *
 * 依赖方向：usage → types only；禁止依赖任何 store 模块与 domain。
 */
export function applyAiUsage(state: WorkspaceState, usage?: AiTokenUsage): void {
  if (!usage || (usage.inputTokens <= 0 && usage.outputTokens <= 0 && usage.requests <= 0)) return;
  const current = state.profile.aiUsage ?? { inputTokens: 0, outputTokens: 0, requests: 0 };
  state.profile.aiUsage = {
    inputTokens: current.inputTokens + Math.max(0, usage.inputTokens),
    outputTokens: current.outputTokens + Math.max(0, usage.outputTokens),
    requests: current.requests + Math.max(0, usage.requests),
  };
}

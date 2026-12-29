import "server-only";
import type { AiTokenUsage } from "./ai-types";
import { mutateWorkspace } from "./store/core";
import { applyAiUsage } from "./store/usage";

// Charge a returned model response once, before output validation or domain commits.
// A failed accounting write must never trigger another paid provider request.
export async function recordUsage(usage: AiTokenUsage) {
  try {
    await mutateWorkspace((state) => {
      applyAiUsage(state, usage);
    });
  } catch {
    console.warn("AI 用量未能保存，请以服务商账单为准。");
  }
}

export async function recordResponseUsage(response: {
  usage?: { input_tokens?: number; output_tokens?: number } | null;
}) {
  const usage = {
    inputTokens: Number(response.usage?.input_tokens) || 0,
    outputTokens: Number(response.usage?.output_tokens) || 0,
    requests: 1,
  };
  await recordUsage(usage);
  return usage;
}

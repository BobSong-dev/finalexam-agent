/**
 * F5 · AI Evaluation Harness CLI。
 *
 * npm run eval:ai              → mock/contract 模式（零网络，CI 可用；失败退出 1）
 * FINALE_EVAL_LIVE=1 npm run eval:ai → live 模式（真实模型；报告退出码恒 0，
 *                                不作为硬 CI 门禁；需配置 OPENAI_API_KEY）
 */
import { resolveEvalMode, runEvalSuite } from "../evals/run";

async function main(): Promise<number> {
  const { mode, reason } = resolveEvalMode(process.env);
  console.log(`AI eval mode: ${mode}${reason ? `（${reason}）` : ""}`);
  if (mode === "live" && !process.env.OPENAI_API_KEY && !process.env.AI_API_KEY) {
    console.error("live 模式需要 OPENAI_API_KEY（或别名 AI_API_KEY）。");
    return 1;
  }
  const report = await runEvalSuite({ mode });
  for (const capability of report.capabilities) {
    const usage =
      capability.usage === "unavailable"
        ? "usage unavailable"
        : `tokens in/out = ${capability.usage.inputTokens}/${capability.usage.outputTokens} · requests = ${capability.usage.requests}`;
    console.log(
      `[${capability.capability}] promptVersion=${capability.promptVersion} model=${capability.model} ` +
        `cases=${capability.cases} passed=${capability.passed} failed=${capability.failed} ` +
        `schema=${(capability.schemaPassRate * 100).toFixed(0)}% ` +
        `grounding=${capability.groundingPassRate === null ? "n/a" : `${(capability.groundingPassRate * 100).toFixed(0)}%`} ` +
        `grading=${capability.gradingAccuracy === null ? "n/a" : `${(capability.gradingAccuracy * 100).toFixed(0)}%`} ` +
        `· ${usage}`,
    );
    for (const result of capability.results) {
      if (!result.passed) console.error(`  ✖ ${result.id}: ${result.reason ?? "未通过"}`);
    }
  }
  console.log(`report generatedAt: ${report.generatedAt}`);
  // live 失败不阻塞（报告驱动）；mock 失败是契约回归，必须红。
  if (mode === "mock" && report.capabilities.some((entry) => entry.failed > 0)) return 1;
  return 0;
}

main()
  .then((code) => process.exit(code))
  .catch((error: unknown) => {
    console.error(`AI eval 运行失败：${(error as Error).message}`);
    process.exit(1);
  });

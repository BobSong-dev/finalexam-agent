/**
 * F6 · PART D：AI eval CLI（mock 运行 / live baseline 保存 / baseline 对比）。
 *
 * npm run eval:ai                          mock/contract（默认）
 * FINALE_EVAL_LIVE=1 npm run eval:ai       live（真实模型，报告退出码 0）
 * npm run eval:ai:baseline                 live 模式运行并把结果写入 evals/baselines/
 *                                          （mock 模式会拒绝写 baseline，不算失败）
 * npm run eval:ai:compare [--baseline f]   新运行一次（live 优先，无 Key 退回 mock）
 *                                          并与最新（或指定）baseline 对比
 */
import { compareReports, latestBaselineFile, loadBaseline, saveBaseline } from "../evals/baseline";
import { resolveEvalMode, runEvalSuite } from "../evals/run";

function baselineArg(): string | undefined {
  const index = process.argv.indexOf("--baseline");
  return index >= 0 ? process.argv[index + 1] : undefined;
}

async function runMode(): Promise<"mock" | "live"> {
  const { mode } = resolveEvalMode(process.env);
  return mode;
}

async function main(): Promise<number> {
  const command = process.argv[2] ?? "run";
  if (command === "baseline") {
    const mode = await runMode();
    if (mode !== "live") {
      console.error(
        "baseline 只在 live 模式写入：使用 FINALE_EVAL_LIVE=1 npm run eval:ai:baseline。",
      );
      return 1;
    }
    if (!process.env.OPENAI_API_KEY && !process.env.AI_API_KEY) {
      console.error("live 模式需要 OPENAI_API_KEY（或别名 AI_API_KEY）。");
      return 1;
    }
    const report = await runEvalSuite({ mode: "live" });
    const file = await saveBaseline(report);
    console.log(`baseline 已保存：${file}`);
    return 0;
  }
  if (command === "compare") {
    const file = baselineArg() ?? (await latestBaselineFile());
    if (!file) {
      console.error("没有可对比的 baseline。先运行 FINALE_EVAL_LIVE=1 npm run eval:ai:baseline。");
      return 1;
    }
    const hasKey = Boolean(process.env.OPENAI_API_KEY || process.env.AI_API_KEY);
    const mode = hasKey ? "live" : "mock";
    console.log(
      `compare：当前运行使用 ${mode} 模式${hasKey ? "" : "（无 Key，退回 mock/contract）"}。`,
    );
    const { baseline } = await loadBaseline(file);
    const report = await runEvalSuite({ mode });
    console.log(compareReports(baseline, report));
    return 0;
  }
  console.error(`未知命令：${command}（可用：缺省=run / baseline / compare）`);
  return 1;
}

main()
  .then((code) => process.exit(code))
  .catch((error: unknown) => {
    console.error(`eval CLI 失败：${(error as Error).message}`);
    process.exit(1);
  });

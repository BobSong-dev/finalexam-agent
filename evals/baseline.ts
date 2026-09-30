import "server-only";

import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import type { EvalReport } from "./run";

/**
 * F6 · PART D：live eval baseline 保存与对比。
 *
 * - 只有 live 模式的报告才允许写入 baseline（mock/contract 是固定输出，
 *   存下来没有对比价值，还会制造虚假基线）；
 * - baseline 只含结构化指标（promptVersion / model / 通过率 / usage），
 *   不含 API key、workspace 数据或任何 prompt 输入；
 * - compare：latest run vs 指定（默认最新）baseline 的最小差异报告。
 */

export interface EvalBaseline {
  timestamp: string;
  mode: "live";
  model: string;
  promptVersions: Record<string, string>;
  capabilities: Array<{
    capability: string;
    cases: number;
    passed: number;
    failed: number;
    schemaPassRate: number;
    groundingPassRate: number | null;
    gradingAccuracy: number | null;
    usage: unknown;
  }>;
}

const BASELINE_DIR = path.join(process.cwd(), "evals", "baselines");

/** 把报告收敛为 baseline（去掉逐用例明细，只留指标）。 */
export function toBaseline(report: EvalReport): EvalBaseline {
  if (report.mode !== "live") {
    throw new Error("只有 live 模式的报告才能写入 baseline（mock/contract 拒绝）。");
  }
  return {
    timestamp: report.generatedAt,
    mode: "live",
    model: report.capabilities[0]?.model ?? "",
    promptVersions: Object.fromEntries(
      report.capabilities.map((entry) => [entry.capability, entry.promptVersion]),
    ),
    capabilities: report.capabilities.map((entry) => ({
      capability: entry.capability,
      cases: entry.cases,
      passed: entry.passed,
      failed: entry.failed,
      schemaPassRate: entry.schemaPassRate,
      groundingPassRate: entry.groundingPassRate,
      gradingAccuracy: entry.gradingAccuracy,
      usage: entry.usage,
    })),
  };
}

export async function saveBaseline(report: EvalReport): Promise<string> {
  const baseline = toBaseline(report);
  await mkdir(BASELINE_DIR, { recursive: true });
  const stamp = baseline.timestamp.replace(/[:.]/g, "-");
  const file = path.join(BASELINE_DIR, `baseline-${stamp}.json`);
  await writeFile(file, `${JSON.stringify(baseline, null, 2)}\n`, "utf8");
  return file;
}

export async function latestBaselineFile(): Promise<string | undefined> {
  try {
    const files = (await readdir(BASELINE_DIR)).filter((name) => name.endsWith(".json"));
    if (!files.length) return undefined;
    files.sort();
    return path.join(BASELINE_DIR, files[files.length - 1]!);
  } catch {
    return undefined;
  }
}

export async function loadBaseline(
  file?: string,
): Promise<{ baseline: EvalBaseline; file: string }> {
  const target = file ?? (await latestBaselineFile());
  if (!target) throw new Error("没有可用的 baseline（先在 live 模式运行 eval:ai:baseline）。");
  const raw = JSON.parse(await readFile(target, "utf8")) as EvalBaseline;
  if (raw.mode !== "live") throw new Error("baseline 文件无效：mode 必须是 live。");
  return { baseline: raw, file: target };
}

const percent = (value: number | null) => (value === null ? "n/a" : `${(value * 100).toFixed(0)}%`);

/** 最小对比报告（文本）：当前运行 vs baseline。 */
export function compareReports(baseline: EvalBaseline, current: EvalReport): string {
  const lines: string[] = [];
  lines.push(`baseline: ${baseline.timestamp} · model=${baseline.model}`);
  lines.push(`current:  ${current.generatedAt} · model=${current.capabilities[0]?.model ?? ""}`);
  const baseVersions = baseline.promptVersions;
  const currentVersions = Object.fromEntries(
    current.capabilities.map((entry) => [entry.capability, entry.promptVersion]),
  );
  const versionDrift = Object.keys({ ...baseVersions, ...currentVersions }).filter(
    (key) => (baseVersions[key] ?? "—") !== (currentVersions[key] ?? "—"),
  );
  lines.push(
    versionDrift.length
      ? `⚠ promptVersion 漂移：${versionDrift.map((key) => `${key} ${baseVersions[key] ?? "—"} → ${currentVersions[key] ?? "—"}`).join("；")}`
      : "promptVersion 无漂移。",
  );
  lines.push("");
  for (const current_ of current.capabilities) {
    const base = baseline.capabilities.find((entry) => entry.capability === current_.capability);
    if (!base) {
      lines.push(
        `[${current_.capability}] baseline 缺失（新增能力），current ${current_.passed}/${current_.cases}`,
      );
      continue;
    }
    const delta = (a: number | null, b: number | null) =>
      a === null || b === null ? "" : a === b ? "（持平）" : a > b ? "（↑）" : "（↓）";
    lines.push(
      `[${current_.capability}] pass ${base.passed}/${base.cases} → ${current_.passed}/${current_.cases}${delta(base.passed / base.cases, current_.passed / current_.cases)}` +
        ` · schema ${percent(base.schemaPassRate)} → ${percent(current_.schemaPassRate)}` +
        ` · grounding ${percent(base.groundingPassRate)} → ${percent(current_.groundingPassRate)}` +
        (current_.gradingAccuracy === null
          ? ""
          : ` · grading ${percent(base.gradingAccuracy)} → ${percent(current_.gradingAccuracy)}`),
    );
  }
  return lines.join("\n");
}

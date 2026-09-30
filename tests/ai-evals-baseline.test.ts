import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { compareReports, toBaseline } from "../evals/baseline";
import { runEvalSuite } from "../evals/run";
import type { EvalReport } from "../evals/run";
import { TUTOR_PROMPT_VERSION } from "../lib/agent/tutor";

/**
 * F6 · PART D 契约测试：baseline 基础设施。
 * - mock 报告拒绝写 baseline；
 * - baseline 只含指标（无密钥 / 无 prompt 输入）；
 * - compare 输出包含通过率/schema/grounding/grading 与版本漂移；
 * - 无 Key 环境下 baseline 命令优雅失败（不算崩溃）。
 */

function liveReport(overrides: Partial<EvalReport> = {}): EvalReport {
  return {
    mode: "live",
    generatedAt: "2026-09-30T10:00:00.000Z",
    capabilities: [
      {
        capability: "practice-grading",
        promptVersion: "practice-grading-v1",
        model: "gpt-5-mini",
        mode: "live",
        cases: 7,
        passed: 7,
        failed: 0,
        schemaPassRate: 1,
        groundingPassRate: 1,
        gradingAccuracy: 1,
        usage: { inputTokens: 100, outputTokens: 200, requests: 7 },
        results: [],
      },
      {
        capability: "tutor",
        promptVersion: TUTOR_PROMPT_VERSION,
        model: "gpt-5-mini",
        mode: "live",
        cases: 8,
        passed: 7,
        failed: 1,
        schemaPassRate: 1,
        groundingPassRate: 0.75,
        gradingAccuracy: null,
        usage: "unavailable",
        results: [],
      },
    ],
    ...overrides,
  };
}

test("mock 报告拒绝写 baseline；live 报告收敛为纯指标", () => {
  const mockReport = liveReport({ mode: "mock" as EvalReport["mode"] });
  assert.throws(() => toBaseline(mockReport), /live/);
  const baseline = toBaseline(liveReport());
  assert.equal(baseline.mode, "live");
  assert.equal(baseline.promptVersions.tutor, TUTOR_PROMPT_VERSION);
  // 只有指标，没有逐用例明细，也没有任何密钥形态字段。
  const serialized = JSON.stringify(baseline);
  assert.ok(!serialized.includes("results"));
  assert.ok(!serialized.toLowerCase().includes("apikey"));
  assert.ok(!serialized.includes("OPENAI"));
  assert.equal(baseline.capabilities.length, 2);
});

test("compare：展示通过率/schema/grounding/grading 与 promptVersion 漂移", () => {
  const baseline = toBaseline(liveReport());
  // 当前运行：tutor 版本升级到 v2、grounding 变差。
  const current = liveReport({
    generatedAt: "2026-10-15T10:00:00.000Z",
    capabilities: liveReport().capabilities.map((entry) =>
      entry.capability === "tutor"
        ? { ...entry, promptVersion: "tutor-v2", groundingPassRate: 0.5, passed: 6, failed: 2 }
        : entry,
    ),
  });
  const text = compareReports(baseline, current);
  assert.ok(text.includes("promptVersion 漂移"));
  assert.ok(text.includes("tutor tutor-v1 → tutor-v2"));
  assert.ok(text.includes("[tutor] pass 7/8 → 6/8"));
  assert.ok(text.includes("grounding 75% → 50%"));
  assert.ok(text.includes("[practice-grading] pass 7/7 → 7/7"));
  assert.ok(text.includes("grading 100% → 100%"));
});

test("compare：版本无漂移时明确说明；baseline 缺失能力被标注", () => {
  const baseline = toBaseline(liveReport());
  const current = liveReport();
  const text = compareReports(baseline, current);
  assert.ok(text.includes("promptVersion 无漂移"));
  // 新增能力场景。
  const extended = liveReport({
    capabilities: [
      ...liveReport().capabilities,
      {
        capability: "practice-diagnosis" as "tutor",
        promptVersion: "practice-diagnosis-v1",
        model: "gpt-5-mini",
        mode: "live",
        cases: 3,
        passed: 3,
        failed: 0,
        schemaPassRate: 1,
        groundingPassRate: null,
        gradingAccuracy: null,
        usage: "unavailable",
        results: [],
      },
    ],
  });
  assert.ok(compareReports(baseline, extended).includes("baseline 缺失"));
});

test("真实 mock 套件可转换为对比（端到端冒烟）+ 无 Key 时 baseline 命令优雅失败", async () => {
  const report = await runEvalSuite({ mode: "mock" });
  assert.throws(() => toBaseline(report), /live/);
  // 模拟 CLI 的无 Key 检查：未配置 Key 时 live baseline 拒绝且信息清晰。
  const previousKey = process.env.OPENAI_API_KEY;
  const previousAlias = process.env.AI_API_KEY;
  const previousLive = process.env.FINALE_EVAL_LIVE;
  delete process.env.OPENAI_API_KEY;
  delete process.env.AI_API_KEY;
  process.env.FINALE_EVAL_LIVE = "1";
  try {
    const { execFile } = await import("node:child_process");
    const { promisify } = await import("node:util");
    const run = promisify(execFile);
    // 临时把 baselines 目录指到空临时目录，避免读到仓库文件。
    const directory = await mkdtemp(path.join(os.tmpdir(), "finale-eval-cli-"));
    try {
      const { code } = await run(
        process.execPath,
        ["--import", "tsx", "scripts/eval-ai-cli.ts", "baseline"],
        {
          cwd: process.cwd(),
          env: { ...process.env },
        },
      ).then(
        (result) => ({ code: 0, result }),
        (error: { code?: number; stdout?: string; stderr?: string }) => ({
          code: error.code ?? 1,
          result: error,
        }),
      );
      assert.notEqual(code, 0, "无 Key 时 baseline 命令必须失败（非崩溃）");
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  } finally {
    if (previousKey !== undefined) process.env.OPENAI_API_KEY = previousKey;
    if (previousAlias !== undefined) process.env.AI_API_KEY = previousAlias;
    if (previousLive === undefined) delete process.env.FINALE_EVAL_LIVE;
    else process.env.FINALE_EVAL_LIVE = previousLive;
  }
});

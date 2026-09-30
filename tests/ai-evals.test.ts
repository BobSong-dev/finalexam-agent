import assert from "node:assert/strict";
import test from "node:test";
import { resolveEvalMode, runEvalSuite } from "../evals/run";
import { gradingEvalCases } from "../evals/fixtures/grading-cases";
import { tutorEvalCases } from "../evals/fixtures/tutor-cases";
import { riskAdviceEvalCases } from "../evals/fixtures/risk-advice-cases";
import { PRACTICE_GRADING_PROMPT_VERSION } from "../lib/agent/practice-grading";
import { TUTOR_PROMPT_VERSION } from "../lib/agent/tutor";
import { RISK_ADVICE_PROMPT_VERSION } from "../lib/agent/risk-advice";

/**
 * F5 · Part B 契约测试：eval harness 本身必须可用且零网络。
 * - fixture loader：形状完整、数量达约定下限；
 * - mock runner：三个能力全部通过（真实流水线 + 固定模型输出）；
 * - 报告记录 promptVersion + model（未来 v1 vs v2 对比的锚点）；
 * - live 模式默认关闭（resolveEvalMode 契约）；
 * - npm test 不依赖外部 AI 网络（哨兵 fetch 证明零泄漏调用）。
 */

// ── fixture loader ───────────────────────────────────────────────────

test("fixture loader：三组 fixture 数量与形状达约定下限", () => {
  assert.ok(gradingEvalCases.length >= 7);
  for (const testCase of gradingEvalCases) {
    assert.ok(testCase.id, "grading 用例需要 id");
    assert.ok(testCase.acceptableGrades.length >= 1, `${testCase.id} 需要可接受判级`);
    assert.ok(testCase.input.question && testCase.input.expectedAnswer);
  }
  // 覆盖约定的判分场景类型。
  const ids = gradingEvalCases.map((entry) => entry.id).join(" ");
  for (const required of [
    "full-correct",
    "partial",
    "clearly-wrong",
    "placeholder",
    "empty",
    "keywords",
    "injection",
  ]) {
    assert.ok(ids.includes(required), `缺少 ${required} 用例`);
  }

  assert.ok(tutorEvalCases.length >= 8);
  for (const testCase of tutorEvalCases) {
    assert.ok(testCase.context.insight.title);
    assert.ok(Array.isArray(testCase.context.sources));
    assert.ok(Array.isArray(testCase.context.evidence));
  }
  const tutorIds = tutorEvalCases.map((entry) => entry.id).join(" ");
  for (const required of [
    "sufficient",
    "insufficient",
    "repeated",
    "low-mastery",
    "high-mastery",
    "injection-evidence",
    "injection-user",
    "no-source",
  ]) {
    assert.ok(tutorIds.includes(required), `缺少 ${required} 用例`);
  }

  assert.ok(riskAdviceEvalCases.length >= 3);
});

// ── mode 契约 ────────────────────────────────────────────────────────

test("live 模式默认关闭：只有 FINALE_EVAL_LIVE=1 才启用", () => {
  assert.equal(resolveEvalMode({ NODE_ENV: "test" }).mode, "mock");
  assert.equal(resolveEvalMode({ NODE_ENV: "test", FINALE_EVAL_LIVE: "0" }).mode, "mock");
  assert.equal(resolveEvalMode({ NODE_ENV: "test", FINALE_EVAL_LIVE: "true" }).mode, "mock");
  assert.equal(resolveEvalMode({ NODE_ENV: "test", FINALE_EVAL_LIVE: "1" }).mode, "live");
});

// ── mock runner + 报告 ───────────────────────────────────────────────

test("mock runner：三能力全通过，报告记录 promptVersion + model + usage", async () => {
  const report = await runEvalSuite({ mode: "mock" });
  assert.equal(report.mode, "mock");
  assert.equal(report.capabilities.length, 3);
  const byCapability = new Map(report.capabilities.map((entry) => [entry.capability, entry]));
  const expectedVersions: Record<string, string> = {
    "practice-grading": PRACTICE_GRADING_PROMPT_VERSION,
    tutor: TUTOR_PROMPT_VERSION,
    "risk-advice": RISK_ADVICE_PROMPT_VERSION,
  };
  for (const [capability, result] of byCapability) {
    assert.equal(result.mode, "mock");
    assert.equal(result.promptVersion, expectedVersions[capability]);
    assert.ok(result.model.length > 0, `${capability} 需要记录 model`);
    assert.equal(
      result.failed,
      0,
      `${capability} 存在失败用例：${JSON.stringify(result.results.filter((entry) => !entry.passed))}`,
    );
    assert.equal(result.schemaPassRate, 1);
    assert.ok(result.usage !== "unavailable");
  }
  const grading = byCapability.get("practice-grading");
  assert.equal(grading?.gradingAccuracy, 1);
  // 空答案用例走 deterministic 短路：grading 请求数 < 用例数。
  assert.ok((grading?.usage as { requests: number }).requests < grading!.cases);
});

// ── 零网络证明 ───────────────────────────────────────────────────────

test("npm test 无网络依赖：eval 期间任何真实 fetch 都会被哨兵拦截", async () => {
  const originalFetch = globalThis.fetch;
  let sentinelCalls = 0;
  globalThis.fetch = (async () => {
    sentinelCalls += 1;
    throw new Error("network disabled during tests");
  }) as typeof fetch;
  try {
    const report = await runEvalSuite({ mode: "mock" });
    assert.ok(report.capabilities.every((entry) => entry.failed === 0));
  } finally {
    globalThis.fetch = originalFetch;
  }
  assert.equal(sentinelCalls, 0, "mock eval 不得发起任何真实网络请求");
});

// ── 失败可见性：坏 fixture 必须让对应能力变红 ─────────────────────────

test("契约失败可观测：判级不匹配时该能力 failed>0（注入坏用例验证 runner 灵敏度）", async () => {
  const { runEvalSuite: suite } = await import("../evals/run");
  const { gradingEvalCases: cases } = await import("../evals/fixtures/grading-cases");
  const original = cases[0];
  // 临时把"全对"用例的期望改成不可达的 wrong，验证 runner 会红。
  const stashed = { ...original };
  (cases[0] as { acceptableGrades: unknown }).acceptableGrades = ["wrong"];
  try {
    const report = await suite({ mode: "mock" });
    const grading = report.capabilities.find((entry) => entry.capability === "practice-grading");
    assert.ok(grading && grading.failed >= 1, "坏用例必须让 grading 能力失败");
  } finally {
    (cases[0] as { acceptableGrades: unknown }).acceptableGrades = stashed.acceptableGrades;
  }
  // 恢复后再次全绿。
  const report = await suite({ mode: "mock" });
  assert.ok(
    report.capabilities
      .find((entry) => entry.capability === "practice-grading")
      ?.results.every((entry) => entry.passed),
  );
});

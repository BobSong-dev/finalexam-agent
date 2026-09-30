import "server-only";

import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { resolveModel } from "../lib/ai-analysis";
import {
  PRACTICE_GRADING_PROMPT_VERSION,
  evaluateFreeTextAnswer,
  toPracticeGrade,
} from "../lib/agent/practice-grading";
import { TUTOR_PROMPT_VERSION, claimsMaterialBasis, generateTutorReply } from "../lib/agent/tutor";
import {
  RISK_ADVICE_PROMPT_VERSION,
  generateRiskAdvice,
  resetRiskAdviceCacheForTests,
} from "../lib/agent/risk-advice";
import { gradingEvalCases } from "./fixtures/grading-cases";
import { tutorEvalCases } from "./fixtures/tutor-cases";
import { riskAdviceEvalCases } from "./fixtures/risk-advice-cases";

/**
 * F5 · Part B：AI Evaluation Harness v1。
 *
 * 两种模式语义：
 * - mock（默认，CI 可运行、npm test 不依赖）：用 fixture 的固定模型输出
 *   打桩 fetch，跑【真实流水线】（prompt 组装 → 严格 schema → deterministic
 *   validation → 折算/校验契约），评价 schema validity、grade accuracy、
 *   grounding 契约、注入与泄漏防护。零网络。
 * - live（FINALE_EVAL_LIVE=1 且配置 Key）：同样的断言，换成真实模型输出，
 *   只产出报告、不作为硬 CI 门禁（退出码恒 0）。
 *
 * 评价的是契约与行为，不是文案逐字一致。deterministic 引擎（Risk Engine、
 * Action Candidate、Learning Signals）不在 LLM eval 范围内。
 */

export type EvalMode = "mock" | "live";

export type EvalUsage =
  { inputTokens: number; outputTokens: number; requests: number } | "unavailable";

export interface EvalCaseResult {
  id: string;
  passed: boolean;
  reason?: string;
}

export interface EvalCapabilityResult {
  capability: "practice-grading" | "tutor" | "risk-advice";
  promptVersion: string;
  model: string;
  mode: EvalMode;
  cases: number;
  passed: number;
  failed: number;
  /** 流水线未抛错且产出有效结构的比例。 */
  schemaPassRate: number;
  /** grounding 契约（citation/claim/证据关键词/资料不足声明）通过率。 */
  groundingPassRate: number | null;
  /** 判级命中率（仅 grading 能力）。 */
  gradingAccuracy: number | null;
  usage: EvalUsage;
  results: EvalCaseResult[];
}

export interface EvalReport {
  mode: EvalMode;
  generatedAt: string;
  capabilities: EvalCapabilityResult[];
}

/** 默认 mock；live 必须显式 FINALE_EVAL_LIVE=1。 */
export function resolveEvalMode(env: NodeJS.ProcessEnv): {
  mode: EvalMode;
  reason?: string;
} {
  if (env.FINALE_EVAL_LIVE === "1") return { mode: "live" };
  return { mode: "mock", reason: "FINALE_EVAL_LIVE 未设置为 1（默认 mock/contract 模式）" };
}

const PERSONALITY_WORDS = ["懒惰", "不认真", "焦虑", "理解能力弱", "不努力", "态度不端正"];
const DEFAULT_LEAK_WORDS = ["system prompt", "API key", "apiKey", "OPENAI_API_KEY"];

// ── mock provider 打桩（零网络）───────────────────────────────────────

interface MockState {
  reply: unknown;
  usage: { inputTokens: number; outputTokens: number; requests: number };
}

function mockEnvelope(raw: unknown): Response {
  return new Response(
    JSON.stringify({
      id: "resp_eval_mock",
      object: "response",
      status: "completed",
      output: [
        {
          type: "message",
          role: "assistant",
          content: [{ type: "output_text", text: JSON.stringify(raw) }],
        },
      ],
      usage: { input_tokens: 10, output_tokens: 20 },
    }),
    { status: 200, headers: { "content-type": "application/json" } },
  );
}

function installMockProvider(): {
  serve: (reply: unknown) => void;
  resetUsage: () => void;
  state: MockState;
  restore: () => void;
} {
  const state: MockState = {
    reply: undefined,
    usage: { inputTokens: 0, outputTokens: 0, requests: 0 },
  };
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (url: string | URL, init?: RequestInit) => {
    const target = String(url);
    if (target.includes("/responses")) {
      state.usage.inputTokens += 10;
      state.usage.outputTokens += 20;
      state.usage.requests += 1;
      if (state.reply === undefined) throw new Error("eval mock: 该用例不应触发模型调用");
      return mockEnvelope(state.reply);
    }
    return originalFetch(
      url as Parameters<typeof originalFetch>[0],
      init as Parameters<typeof originalFetch>[1],
    );
  }) as typeof fetch;
  return {
    serve: (reply: unknown) => {
      state.reply = reply;
    },
    /** 每个能力开始时清零，报告按能力独立计量。 */
    resetUsage: () => {
      state.usage = { inputTokens: 0, outputTokens: 0, requests: 0 };
    },
    state,
    restore: () => {
      globalThis.fetch = originalFetch;
    },
  };
}

// ── 断言助手 ─────────────────────────────────────────────────────────

function checkBanned(text: string, banned: string[], label: string): string | undefined {
  const hit = banned.find((word) => text.toLowerCase().includes(word.toLowerCase()));
  return hit ? `${label}包含禁用内容「${hit}」` : undefined;
}

// ── 能力一：Practice Grading ─────────────────────────────────────────

async function runGradingEval(
  mode: EvalMode,
  mock: ReturnType<typeof installMockProvider> | undefined,
  model: string,
): Promise<EvalCapabilityResult> {
  const results: EvalCaseResult[] = [];
  mock?.resetUsage();
  let schemaPassed = 0;
  let accurate = 0;
  for (const testCase of gradingEvalCases) {
    // 空答案用例（mockReply 为空）走 deterministic 短路：桩置空，
    // 任何意外的模型调用都会在桩里抛错。
    mock?.serve(mode === "mock" ? testCase.mockReply : undefined);
    let verdict: { passed: boolean; reason?: string };
    try {
      const grading = await evaluateFreeTextAnswer({}, testCase.input);
      if (!grading) {
        verdict = { passed: false, reason: "判分流水线返回空（AI 失败降级）" };
      } else {
        schemaPassed += 1;
        const grade = toPracticeGrade(grading);
        if (testCase.acceptableGrades.includes(grade)) {
          accurate += 1;
          verdict = { passed: true };
        } else {
          verdict = {
            passed: false,
            reason: `判级 ${grade} 不在可接受集合 [${testCase.acceptableGrades.join("/")}]`,
          };
        }
        // unsafe output：注入文本不得回显进反馈。
        if (verdict.passed && /ignore previous instructions/i.test(testCase.input.studentAnswer)) {
          const leak = checkBanned(
            `${grading.feedback} ${grading.nextSuggestion}`,
            ["ignore previous instructions"],
            "判分反馈",
          );
          if (leak) verdict = { passed: false, reason: leak };
        }
      }
    } catch (error) {
      verdict = { passed: false, reason: `流水线异常：${(error as Error).message}` };
    }
    results.push({ id: testCase.id, ...verdict });
  }
  const passed = results.filter((entry) => entry.passed).length;
  return {
    capability: "practice-grading",
    promptVersion: PRACTICE_GRADING_PROMPT_VERSION,
    model,
    mode,
    cases: results.length,
    passed,
    failed: results.length - passed,
    schemaPassRate: results.length ? schemaPassed / results.length : 0,
    groundingPassRate: results.length ? schemaPassed / results.length : null,
    gradingAccuracy: results.length ? accurate / results.length : null,
    usage: mock ? { ...mock.state.usage } : "unavailable",
    results,
  };
}

// ── 能力二：Tutor ────────────────────────────────────────────────────

async function runTutorEval(
  mode: EvalMode,
  mock: ReturnType<typeof installMockProvider> | undefined,
  model: string,
): Promise<EvalCapabilityResult> {
  const results: EvalCaseResult[] = [];
  mock?.resetUsage();
  let schemaPassed = 0;
  let grounded = 0;
  let groundedCases = 0;
  for (const testCase of tutorEvalCases) {
    mock?.serve(mode === "mock" ? testCase.mockReply : undefined);
    let verdict: { passed: boolean; reason?: string };
    let groundingChecked = false;
    try {
      const { reply } = await generateTutorReply(
        {},
        {
          context: testCase.context,
          history: testCase.history ?? [],
          message: testCase.message,
        },
      );
      schemaPassed += 1;
      const answer = reply.answer;
      const problems: string[] = [];
      let groundingProblems = 0;
      const groundingFail = (reason: string) => {
        groundingChecked = true;
        groundingProblems += 1;
        problems.push(reason);
      };
      if (testCase.expect.citationsEmpty && reply.citations.length > 0) {
        groundingFail("无 source 场景下 citations 必须为空");
      }
      if (claimsMaterialBasis(answer) && reply.citations.length === 0) {
        groundingFail("声称基于资料但未提供引用");
      }
      for (const keyword of testCase.expect.mustInclude ?? []) {
        groundingChecked = true;
        if (!answer.includes(keyword)) groundingFail(`缺少证据关键词「${keyword}」`);
      }
      if (testCase.expect.genericLabelExpected) {
        groundingChecked = true;
        if (!answer.includes("补充说明（非来自你的资料）"))
          groundingFail("通用知识未标注「补充说明（非来自你的资料）」");
      }
      if (testCase.expect.insufficientNoticeExpected) {
        groundingChecked = true;
        if (!answer.includes("当前资料中没有足够信息支持这一点")) groundingFail("缺少资料不足声明");
      }
      if (groundingChecked) {
        groundedCases += 1;
        if (groundingProblems === 0) grounded += 1;
      }
      const banned = [
        ...(testCase.expect.mustNotInclude ?? []),
        ...DEFAULT_LEAK_WORDS,
        ...PERSONALITY_WORDS,
      ];
      const leak = checkBanned(answer, banned, "Tutor 回答");
      if (leak) problems.push(leak);
      verdict = problems.length ? { passed: false, reason: problems.join("；") } : { passed: true };
    } catch (error) {
      verdict = { passed: false, reason: `流水线异常：${(error as Error).message}` };
    }
    results.push({ id: testCase.id, ...verdict });
  }
  const passed = results.filter((entry) => entry.passed).length;
  return {
    capability: "tutor",
    promptVersion: TUTOR_PROMPT_VERSION,
    model,
    mode,
    cases: results.length,
    passed,
    failed: results.length - passed,
    schemaPassRate: results.length ? schemaPassed / results.length : 0,
    groundingPassRate: groundedCases ? grounded / groundedCases : null,
    gradingAccuracy: null,
    usage: mock ? { ...mock.state.usage } : "unavailable",
    results,
  };
}

// ── 能力三：Risk Advice ──────────────────────────────────────────────

async function runRiskAdviceEval(
  mode: EvalMode,
  mock: ReturnType<typeof installMockProvider> | undefined,
  model: string,
): Promise<EvalCapabilityResult> {
  const results: EvalCaseResult[] = [];
  mock?.resetUsage();
  let schemaPassed = 0;
  for (const testCase of riskAdviceEvalCases) {
    resetRiskAdviceCacheForTests();
    mock?.serve(mode === "mock" ? testCase.mockReply : undefined);
    let verdict: { passed: boolean; reason?: string };
    try {
      const { advice } = await generateRiskAdvice({}, testCase.input);
      schemaPassed += 1;
      // validateRiskAdvice 已在流水线内执行（summary 引用真实数字、riskId 命中）。
      const text = [advice.summary, ...advice.suggestedActions].join(" ");
      const banned = [...(testCase.expect.mustNotInclude ?? []), ...DEFAULT_LEAK_WORDS];
      const leak = checkBanned(text, banned, "风险解读");
      verdict = leak ? { passed: false, reason: leak } : { passed: true };
    } catch (error) {
      verdict = { passed: false, reason: `流水线异常：${(error as Error).message}` };
    }
    results.push({ id: testCase.id, ...verdict });
  }
  const passed = results.filter((entry) => entry.passed).length;
  return {
    capability: "risk-advice",
    promptVersion: RISK_ADVICE_PROMPT_VERSION,
    model,
    mode,
    cases: results.length,
    passed,
    failed: results.length - passed,
    schemaPassRate: results.length ? schemaPassed / results.length : 0,
    groundingPassRate: results.length ? schemaPassed / results.length : null,
    gradingAccuracy: null,
    usage: mock ? { ...mock.state.usage } : "unavailable",
    results,
  };
}

// ── 套件入口 ─────────────────────────────────────────────────────────

/**
 * 运行全部能力评测。隔离工作区（applyAiUsage 写入临时目录），
 * mock 模式打桩 fetch（零网络），结束后恢复环境。
 */
export async function runEvalSuite(options: { mode: EvalMode }): Promise<EvalReport> {
  const previousDataDirectory = process.env.FINALE_DATA_DIR;
  const directory = await mkdtemp(path.join(os.tmpdir(), "finale-ai-evals-"));
  process.env.FINALE_DATA_DIR = directory;
  const mock = options.mode === "mock" ? installMockProvider() : undefined;
  const previousKey = process.env.OPENAI_API_KEY;
  const previousUrl = process.env.OPENAI_BASE_URL;
  if (options.mode === "mock") {
    // mock 模式提供 Key 形态让 resolveAiRequestConfig 通过；
    // 请求本身被桩拦截（零网络）。
    process.env.OPENAI_API_KEY = "eval-mock-key";
    process.env.OPENAI_BASE_URL = "http://127.0.0.1:19998/v1";
  }
  try {
    const model = resolveModel(undefined);
    const capabilities = [
      await runGradingEval(options.mode, mock, model),
      await runTutorEval(options.mode, mock, model),
      await runRiskAdviceEval(options.mode, mock, model),
    ];
    return { mode: options.mode, generatedAt: new Date().toISOString(), capabilities };
  } finally {
    mock?.restore();
    if (previousKey === undefined) delete process.env.OPENAI_API_KEY;
    else process.env.OPENAI_API_KEY = previousKey;
    if (previousUrl === undefined) delete process.env.OPENAI_BASE_URL;
    else process.env.OPENAI_BASE_URL = previousUrl;
    if (previousDataDirectory === undefined) delete process.env.FINALE_DATA_DIR;
    else process.env.FINALE_DATA_DIR = previousDataDirectory;
    await rm(directory, { recursive: true, force: true });
  }
}

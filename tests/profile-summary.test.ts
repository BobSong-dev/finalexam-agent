import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { NextRequest } from "next/server";
import {
  LEARNING_PROFILE_PROMPT_VERSION,
  buildLearningProfileInput,
  generateLearningProfile,
  learningProfileFingerprint,
  refreshLearningProfile,
  validateLearningProfileDraft,
} from "../lib/agent/profile-summary";
import type { LearningSignals } from "../lib/learning/learning-signals";
import { getWorkspace } from "../lib/workspace-store";
import { AiAnalysisError } from "../lib/ai-analysis";
import {
  GET as profileGetRoute,
  POST as profilePostRoute,
} from "../app/api/profile/learning/route";

/**
 * F3 · Phase 2 契约测试：AI 学习画像层只能总结、不能编造。
 * - knowledgeKey/title 幻觉 → 502 整体无效；
 * - 输入无 workspace 敏感字段泄漏；
 * - fingerprint 稳定（分桶：档内变化不触发重新调用）；
 * - AI 失败/未配置 → 降级：旧画像保留、事实数据不被触碰；
 * - 持久化快照 ≤4KB、单槽覆盖。
 */

const TODAY = "2026-09-30";
const MODEL = "gpt-5-mini";

function makeSignals(overrides: Partial<LearningSignals> = {}): LearningSignals {
  return {
    today: TODAY,
    knowledgeStrengths: [
      {
        courseId: "course-a",
        courseName: "高等数学",
        knowledgeKey: "链式法则",
        title: "链式法则",
        mastery: 85,
        attempts: 4,
      },
    ],
    knowledgeWeaknesses: [
      {
        courseId: "course-a",
        courseName: "高等数学",
        knowledgeKey: "极限计算",
        title: "极限计算",
        mastery: 25,
        attempts: 2,
        due: "2026-09-20",
      },
    ],
    mistakePatterns: [
      {
        courseId: "course-a",
        courseName: "高等数学",
        knowledgeKey: "极限计算",
        title: "极限计算",
        wrongCount: 2,
        partialCount: 1,
        lastSeenAt: "2026-09-29T10:00:00.000Z",
        latestFeedback: "未讨论左右极限。",
      },
    ],
    confidenceCalibration: {
      sampleSize: 3,
      averageGap: 0.83,
      summary: "overconfident",
      examples: [
        {
          courseId: "course-a",
          courseName: "高等数学",
          knowledgeKey: "极限计算",
          title: "极限计算",
          averageSelfRating: 5,
          averageAccuracy: 0,
          gap: 1,
          kind: "over",
        },
      ],
    },
    studyRhythm: {
      windowDays: 28,
      activeDays: 4,
      practiceCount: 3,
      completedTasks: 1,
      missedTasks: 1,
      lastStudyDate: "2026-09-29",
      frequency: "sparse",
    },
    reviewBurden: { today: TODAY, overdueCount: 1, dueSoonCount: 0, windowDays: 3 },
    trendWindows: {
      windowAttempts: 2,
      improving: [
        {
          courseId: "course-a",
          courseName: "高等数学",
          knowledgeKey: "极限计算",
          title: "极限计算",
          delta: 1,
        },
      ],
      declining: [],
      overall: "improving",
    },
    ...overrides,
  };
}

function validDraft() {
  return {
    narrative: "近 28 天练习 3 次：链式法则已较扎实，极限计算仍薄弱且已到复习期，整体在提升。",
    strengths: [
      { knowledgeKey: "链式法则", title: "链式法则", note: "掌握度 80 分档、练习 3 次以上。" },
    ],
    weaknesses: [
      { knowledgeKey: "极限计算", title: "极限计算", note: "掌握度 20 分档，且复习已过期。" },
    ],
    commonMistakes: [
      { knowledgeKey: "极限计算", title: "极限计算", note: "近期错 2 次：未讨论左右极限。" },
    ],
    learningStyleNotes: ["自评偏高：自评 5 分档但实际得分率 0。"],
  };
}

// ── A. 正常输出 ──────────────────────────────────────────────────────

test("A: 合法画像草稿通过校验", () => {
  const input = buildLearningProfileInput(makeSignals());
  const draft = validateLearningProfileDraft(validDraft(), input);
  assert.equal(draft.strengths.length, 1);
  assert.equal(draft.weaknesses[0].knowledgeKey, "极限计算");
});

// ── B/C/D. 幻觉拒绝 ──────────────────────────────────────────────────

test("B: 伪造 knowledgeKey → 502 整体无效（不静默删除）", () => {
  const input = buildLearningProfileInput(makeSignals());
  const bad = {
    ...validDraft(),
    strengths: [{ knowledgeKey: "不存在的知识点", title: "x", note: "编造的" }],
  };
  assert.throws(() => validateLearningProfileDraft(bad, input), /不存在的知识点/);
});

test("C: title 与输入不一致 → 502（标题必须逐字复制输入）", () => {
  const input = buildLearningProfileInput(makeSignals());
  const bad = {
    ...validDraft(),
    weaknesses: [{ knowledgeKey: "极限计算", title: "极限（改写过）", note: "x".repeat(10) }],
  };
  assert.throws(() => validateLearningProfileDraft(bad, input), /标题与输入不一致/);
});

test("D: 同一列表内重复知识点 → 502", () => {
  const input = buildLearningProfileInput(makeSignals());
  const dup = {
    ...validDraft(),
    weaknesses: [
      { knowledgeKey: "极限计算", title: "极限计算", note: "第一条" },
      { knowledgeKey: "极限计算", title: "极限计算", note: "第二条" },
    ],
  };
  assert.throws(() => validateLearningProfileDraft(dup, input), /重复/);
});

// ── E. 输出 schema 不含事实字段 ──────────────────────────────────────

test("E: 校验后的画像不含 mastery/due/risk/score 等事实字段", () => {
  const draft = validateLearningProfileDraft(
    validDraft(),
    buildLearningProfileInput(makeSignals()),
  );
  const serialized = JSON.stringify(draft);
  for (const banned of ['"mastery"', '"due"', '"risk"', '"score"', '"attempts"', '"wrongCount"']) {
    assert.ok(!serialized.includes(banned), `画像输出不应包含 ${banned}`);
  }
});

// ── F. fingerprint 稳定性与分桶语义 ──────────────────────────────────

test("F: 指纹稳定；档内变化不变指纹，跨档/成员/日期/模型变化才变", () => {
  const base = makeSignals();
  // 同输入重建 → 同指纹。
  assert.equal(
    learningProfileFingerprint(buildLearningProfileInput(base), MODEL),
    learningProfileFingerprint(buildLearningProfileInput(makeSignals()), MODEL),
  );
  // 分桶：85 与 87 都落到 90 分档 → 指纹不变（零模型调用）。
  const nearby = makeSignals();
  nearby.knowledgeStrengths[0].mastery = 87;
  assert.equal(
    learningProfileFingerprint(buildLearningProfileInput(base), MODEL),
    learningProfileFingerprint(buildLearningProfileInput(nearby), MODEL),
  );
  // 跨档：85（90 档）→ 84（80 档）→ 指纹变。
  const crossed = makeSignals();
  crossed.knowledgeStrengths[0].mastery = 84;
  assert.notEqual(
    learningProfileFingerprint(buildLearningProfileInput(base), MODEL),
    learningProfileFingerprint(buildLearningProfileInput(crossed), MODEL),
  );
  // 成员变化：薄弱点 25 → 45（不再 <40，退出名单）→ 指纹变。
  const left = makeSignals();
  left.knowledgeWeaknesses = [];
  assert.notEqual(
    learningProfileFingerprint(buildLearningProfileInput(base), MODEL),
    learningProfileFingerprint(buildLearningProfileInput(left), MODEL),
  );
  // today 变化 → 指纹变。
  const nextDay = makeSignals({ today: "2026-10-01" });
  assert.notEqual(
    learningProfileFingerprint(buildLearningProfileInput(base), MODEL),
    learningProfileFingerprint(buildLearningProfileInput(nextDay), MODEL),
  );
  // model 变化 → 指纹变。
  assert.notEqual(
    learningProfileFingerprint(buildLearningProfileInput(base), MODEL),
    learningProfileFingerprint(buildLearningProfileInput(base), "gpt-5-nano"),
  );
  assert.equal(LEARNING_PROFILE_PROMPT_VERSION, "learning-profile-v1");
});

// ── G. 输入无 workspace 泄漏 ────────────────────────────────────────

test("G: 压缩输入只含信号投影，无 workspace 敏感字段", () => {
  const serialized = JSON.stringify(buildLearningProfileInput(makeSignals()));
  for (const banned of ["email", "auditLog", "answers", "objectKey", "api", "credits"]) {
    assert.ok(!serialized.toLowerCase().includes(banned.toLowerCase()), `输入不应包含 ${banned}`);
  }
});

// ── 运行时：指纹门控 + 单槽持久化 + 事实只读 ──────────────────────────

function seededWorkspace(extra: Record<string, unknown> = {}) {
  return {
    version: 3,
    updatedAt: "2026-09-30T00:00:00.000Z",
    planSource: "schedule",
    profile: {
      id: "test",
      displayName: "",
      email: "secret@example.edu",
      school: "",
      verified: false,
      credits: 0,
      examGoal: "",
      timezone: "Asia/Shanghai",
      studyDayStart: "18:30",
    },
    courses: [
      {
        id: "course-a",
        name: "高等数学",
        code: "MATH101",
        teacher: "t",
        term: "2026 秋",
        examDate: "2026-12-30",
        priority: "中",
        mastery: 40,
        highFrequencyWeight: 0.5,
        color: "#000",
      },
    ],
    availability: [],
    materials: [],
    insights: [],
    questions: [],
    tasks: [],
    sharedMaterials: [],
    ledger: [],
    documentAnalyses: {},
    courseSyntheses: {},
    assessmentAttempts: [
      {
        id: "attempt-1",
        courseId: "course-a",
        questionIds: ["q0"],
        answers: { q0: "SECRET-ANSWER" },
        items: [
          {
            questionId: "q0",
            knowledgeKey: "极限计算",
            knowledge: "极限计算",
            prompt: "题干",
            answer: "作答",
            grade: "wrong",
            feedback: "未讨论左右极限。",
          },
        ],
        correct: 0,
        total: 1,
        graded: 1,
        score: 0,
        createdAt: "2026-09-29T10:00:00.000Z",
      },
    ],
    knowledgeMastery: {
      "course-a": {
        极限计算: { key: "极限计算", title: "极限计算", mastery: 25, attempts: 2, correct: 0 },
        链式法则: { key: "链式法则", title: "链式法则", mastery: 85, attempts: 4, correct: 3 },
      },
    },
    practiceSessions: [],
    auditLog: [],
    sharedMaterialRecords: [],
    sharedReports: [],
    unlockGrants: [],
    otpChallenges: [],
    missedTasks: [],
    ...extra,
  };
}

async function withTempWorkspace(
  state: Record<string, unknown>,
  run: () => Promise<void>,
): Promise<void> {
  const previousDataDirectory = process.env.FINALE_DATA_DIR;
  const directory = await mkdtemp(path.join(os.tmpdir(), "finale-profile-test-"));
  process.env.FINALE_DATA_DIR = directory;
  try {
    await mkdir(path.join(directory, "uploads"), { recursive: true });
    await writeFile(path.join(directory, "workspace.json"), JSON.stringify(state), "utf8");
    await run();
  } finally {
    if (previousDataDirectory === undefined) delete process.env.FINALE_DATA_DIR;
    else process.env.FINALE_DATA_DIR = previousDataDirectory;
    await rm(directory, { recursive: true, force: true });
  }
}

function mockProviderResponses(valid: unknown) {
  let calls = 0;
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (url: string | URL, init?: RequestInit) => {
    const target = String(url);
    if (target.includes("/responses")) {
      calls += 1;
      return new Response(
        JSON.stringify({
          id: "resp_mock",
          object: "response",
          status: "completed",
          output: [
            {
              type: "message",
              role: "assistant",
              content: [{ type: "output_text", text: JSON.stringify(valid) }],
            },
          ],
          usage: { input_tokens: 10, output_tokens: 10 },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    return originalFetch(
      url as Parameters<typeof originalFetch>[0],
      init as Parameters<typeof originalFetch>[1],
    );
  }) as typeof fetch;
  const previousKey = process.env.OPENAI_API_KEY;
  const previousUrl = process.env.OPENAI_BASE_URL;
  process.env.OPENAI_API_KEY = "test-key";
  process.env.OPENAI_BASE_URL = "http://127.0.0.1:19999/v1";
  const restore = () => {
    globalThis.fetch = originalFetch;
    if (previousKey === undefined) delete process.env.OPENAI_API_KEY;
    else process.env.OPENAI_API_KEY = previousKey;
    if (previousUrl === undefined) delete process.env.OPENAI_BASE_URL;
    else process.env.OPENAI_BASE_URL = previousUrl;
  };
  return { count: () => calls, restore };
}

test("H: 指纹门控——首次生成并单槽持久化，第二次零模型调用；事实数据不被修改", async () => {
  await withTempWorkspace(seededWorkspace(), async () => {
    const before = await getWorkspace();
    const provider = mockProviderResponses(validDraft());
    try {
      const first = await refreshLearningProfile({});
      assert.equal(first.updated, true);
      assert.equal(first.reused, false);
      assert.ok(first.profile);
      assert.equal(first.profile.promptVersion, LEARNING_PROFILE_PROMPT_VERSION);
      // 快照 ≤4KB。
      assert.ok(Buffer.byteLength(JSON.stringify(first.profile), "utf8") <= 4096);

      const second = await refreshLearningProfile({});
      assert.equal(second.reused, true);
      assert.equal(second.updated, false);
      assert.equal(provider.count(), 1);

      const after = await getWorkspace();
      // 单槽覆盖：只有一个 learningProfile 字段，且有审计。
      assert.ok(after.learningProfile);
      assert.equal(after.learningProfile.inputFingerprint, first.profile.inputFingerprint);
      assert.ok(after.auditLog.some((event) => event.action === "learning.profile_updated"));
      // 事实数据只读：attempts / mastery 不被画像层触碰。
      assert.deepEqual(after.assessmentAttempts, before.assessmentAttempts);
      assert.deepEqual(after.knowledgeMastery, before.knowledgeMastery);
    } finally {
      provider.restore();
    }
  });
});

test("I: AI 失败降级——未配置 Key 抛 401，旧画像保留且无新审计", async () => {
  const existing = {
    updatedAt: "2026-09-01T00:00:00.000Z",
    promptVersion: LEARNING_PROFILE_PROMPT_VERSION,
    inputFingerprint: "old-fingerprint",
    narrative: "旧画像。",
    strengths: [],
    weaknesses: [],
    commonMistakes: [],
    learningStyleNotes: [],
  };
  await withTempWorkspace(seededWorkspace({ learningProfile: existing }), async () => {
    const previousKey = process.env.OPENAI_API_KEY;
    const previousAlias = process.env.AI_API_KEY;
    delete process.env.OPENAI_API_KEY;
    delete process.env.AI_API_KEY;
    try {
      await assert.rejects(
        () => refreshLearningProfile({}),
        (error: unknown) => error instanceof AiAnalysisError && error.status === 401,
      );
      const after = await getWorkspace();
      assert.ok(after.learningProfile, "旧画像必须原样保留");
      assert.equal(after.learningProfile.inputFingerprint, "old-fingerprint");
      assert.equal(after.learningProfile.narrative, "旧画像。");
      assert.ok(!after.auditLog.some((event) => event.action === "learning.profile_updated"));
    } finally {
      if (previousKey !== undefined) process.env.OPENAI_API_KEY = previousKey;
      if (previousAlias !== undefined) process.env.AI_API_KEY = previousAlias;
    }
  });
});

test("J: 无练习记录 → 不做无意义模型调用，直接保留现状", async () => {
  const empty = seededWorkspace({ assessmentAttempts: [] });
  await withTempWorkspace(empty, async () => {
    const provider = mockProviderResponses(validDraft());
    try {
      const result = await refreshLearningProfile({});
      assert.equal(result.updated, false);
      assert.equal(result.profile, null);
      assert.equal(provider.count(), 0);
    } finally {
      provider.restore();
    }
  });
});

// ── 路由层 ───────────────────────────────────────────────────────────

test("K: GET → 200（profile=null，derived 为空）；POST 未配置 AI → 401 AI_NOT_CONFIGURED", async () => {
  const previousDataDirectory = process.env.FINALE_DATA_DIR;
  const directory = await mkdtemp(path.join(os.tmpdir(), "finale-profile-route-"));
  process.env.FINALE_DATA_DIR = directory;
  const previousKey = process.env.OPENAI_API_KEY;
  const previousAlias = process.env.AI_API_KEY;
  delete process.env.OPENAI_API_KEY;
  delete process.env.AI_API_KEY;
  try {
    // 有练习记录但未配置 AI：GET 正常，POST 在模型调用前被 401 拦截。
    await writeFile(
      path.join(directory, "workspace.json"),
      JSON.stringify(seededWorkspace()),
      "utf8",
    );
    const getResponse = await profileGetRoute(
      new NextRequest("http://localhost/api/profile/learning"),
    );
    assert.equal(getResponse.status, 200);
    const body = (await getResponse.json()) as {
      profile: unknown;
      derived: {
        strengths: Array<{ title: string }>;
        weaknesses: unknown[];
        commonMistakes: unknown[];
      };
    };
    assert.equal(body.profile, null);
    // 确定性兜底视图来自真实记录：链式法则（85% / 4 次）应为优势。
    assert.equal(body.derived.strengths.length, 1);
    assert.equal(body.derived.strengths[0].title, "链式法则");

    const postResponse = await profilePostRoute(
      new NextRequest("http://localhost/api/profile/learning", { method: "POST" }),
    );
    assert.equal(postResponse.status, 401);
    const payload = (await postResponse.json()) as { code?: string };
    assert.equal(payload.code, "AI_NOT_CONFIGURED");
  } finally {
    if (previousDataDirectory === undefined) delete process.env.FINALE_DATA_DIR;
    else process.env.FINALE_DATA_DIR = previousDataDirectory;
    if (previousKey !== undefined) process.env.OPENAI_API_KEY = previousKey;
    if (previousAlias !== undefined) process.env.AI_API_KEY = previousAlias;
    await rm(directory, { recursive: true, force: true });
  }
});

// 直接生成层也做一次 mock 校验（不经持久化），覆盖 generateLearningProfile。
test("L: generateLearningProfile 返回带指纹的完整快照（mock provider）", async () => {
  const input = buildLearningProfileInput(makeSignals());
  const provider = mockProviderResponses(validDraft());
  try {
    const snapshot = await generateLearningProfile({}, input);
    assert.equal(snapshot.promptVersion, LEARNING_PROFILE_PROMPT_VERSION);
    assert.equal(
      snapshot.inputFingerprint,
      learningProfileFingerprint(input, await resolveDefaultModel()),
    );
    assert.equal(snapshot.weaknesses.length, 1);
  } finally {
    provider.restore();
  }
});

async function resolveDefaultModel(): Promise<string> {
  const { resolveModel } = await import("../lib/ai-analysis");
  return resolveModel(undefined);
}

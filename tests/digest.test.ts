import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { NextRequest } from "next/server";
import {
  buildDailyDigestFacts,
  buildWeeklyDigestFacts,
  dailyDigestText,
  isoWeekOf,
  weeklyDigestText,
} from "../lib/learning/digest";
import { runLearningDigestSweep } from "../lib/learning/digest-sweep";
import { generateDigestSummary } from "../lib/agent/digest-summary";
import { getWorkspace } from "../lib/workspace-store";
import { POST as cronRoute } from "../app/api/cron/digest/route";
import { WORKSPACE_SCHEMA_VERSION } from "../lib/workspace-types";

/**
 * F6 · PART B 契约测试：digest。
 * - daily/weekly facts 全部 deterministic；
 * - AI 成功 → 导语并入；AI 未配置 → deterministic 模板照发；
 * - 邮件失败不记为已发送；发送成功后同天/同周幂等；
 * - 偏好默认关闭不发；cron 端点无凭据拒绝。
 */

const NOW = new Date("2026-09-30T04:00:00.000Z"); // Asia/Shanghai = 2026-09-30 12:00

function seeded(extra: Record<string, unknown> = {}) {
  return {
    version: WORKSPACE_SCHEMA_VERSION,
    updatedAt: "2026-09-30T00:00:00.000Z",
    planSource: "schedule",
    profile: {
      id: "test",
      displayName: "",
      email: "student@example.edu",
      school: "",
      verified: false,
      credits: 0,
      examGoal: "",
      timezone: "Asia/Shanghai",
      studyDayStart: "18:30",
      ...(extra.profile ?? {}),
    },
    courses: [
      {
        id: "course-a",
        name: "高等数学",
        code: "MATH101",
        teacher: "t",
        term: "2026 秋",
        examDate: "2026-10-04",
        priority: "高",
        mastery: 30,
        highFrequencyWeight: 0.6,
        color: "#000",
      },
    ],
    availability: [],
    materials: [],
    insights: [],
    questions: [],
    tasks: [
      {
        id: "t1",
        courseId: "course-a",
        date: "2026-09-30",
        start: "18:30",
        duration: 45,
        title: "复习极限",
        type: "复习",
        status: "待完成",
        reason: "",
      },
      {
        id: "t2",
        courseId: "course-a",
        date: "2026-09-30",
        start: "20:00",
        duration: 30,
        title: "练习",
        type: "练习",
        status: "已完成",
        reason: "",
      },
    ],
    sharedMaterials: [],
    ledger: [],
    documentAnalyses: {},
    courseSyntheses: {},
    assessmentAttempts: [
      {
        id: "a1",
        courseId: "course-a",
        questionIds: ["q0"],
        answers: {},
        items: [],
        correct: 1,
        total: 2,
        graded: 2,
        score: 50,
        createdAt: "2026-09-29T10:00:00.000Z",
      },
    ],
    knowledgeMastery: {
      "course-a": {
        极限计算: {
          key: "极限计算",
          title: "极限计算",
          mastery: 30,
          attempts: 2,
          correct: 0,
          due: "2026-09-29",
        },
      },
    },
    practiceSessions: [],
    auditLog: [
      {
        id: "audit-1",
        action: "task.completed",
        resource: "workspace",
        createdAt: "2026-09-28T12:00:00.000Z",
      },
    ],
    sharedMaterialRecords: [],
    sharedReports: [],
    unlockGrants: [],
    otpChallenges: [],
    missedTasks: [],
    ...extra,
  };
}

async function withTempWorkspace(state: Record<string, unknown>, run: () => Promise<void>) {
  const previousDataDirectory = process.env.FINALE_DATA_DIR;
  const directory = await mkdtemp(path.join(os.tmpdir(), "finale-digest-"));
  process.env.FINALE_DATA_DIR = directory;
  try {
    await writeFile(path.join(directory, "workspace.json"), JSON.stringify(state), "utf8");
    await run();
  } finally {
    if (previousDataDirectory === undefined) delete process.env.FINALE_DATA_DIR;
    else process.env.FINALE_DATA_DIR = previousDataDirectory;
    await rm(directory, { recursive: true, force: true });
  }
}

/** 邮件 provider 打桩：记录发出的邮件；可切换成功/失败。 */
function mockMailProvider(ok: boolean) {
  const sent: Array<{ to: string; subject: string; text: string }> = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (url: string | URL, init?: RequestInit) => {
    const target = String(url);
    if (target.startsWith("http://127.0.0.1:19997")) {
      if (!ok) return new Response("boom", { status: 500 });
      const body = JSON.parse(String(init?.body ?? "{}")) as {
        to: string;
        subject: string;
        text: string;
      };
      sent.push(body);
      return new Response("{}", { status: 200 });
    }
    return originalFetch(
      url as Parameters<typeof originalFetch>[0],
      init as Parameters<typeof originalFetch>[1],
    );
  }) as typeof fetch;
  const previousUrl = process.env.EMAIL_PROVIDER_URL;
  process.env.EMAIL_PROVIDER_URL = "http://127.0.0.1:19997/v1/mail";
  const restore = () => {
    globalThis.fetch = originalFetch;
    if (previousUrl === undefined) delete process.env.EMAIL_PROVIDER_URL;
    else process.env.EMAIL_PROVIDER_URL = previousUrl;
  };
  return { sent, restore };
}

// ── facts 与模板 ─────────────────────────────────────────────────────

test("daily facts：任务/完成/风险/复习/最近考试/最近练习全部来自事实", () => {
  const facts = buildDailyDigestFacts(
    seeded() as Parameters<typeof buildDailyDigestFacts>[0],
    "2026-09-30",
  );
  assert.equal(facts.unfinishedToday, 1);
  assert.equal(facts.completedToday, 1);
  assert.equal(facts.tasksToday[0].title, "复习极限");
  assert.ok(facts.highRisks.length >= 1);
  assert.equal(facts.dueReviewCount, 1);
  assert.equal(facts.nearestExam?.daysToExam, 4);
  assert.equal(facts.lastPractice?.score, 50);
  // deterministic 模板完整可读。
  const text = dailyDigestText(facts);
  assert.ok(text.includes("复习极限"));
  assert.ok(text.includes("每日学习简报"));
});

test("weekly facts + isoWeek 幂等锚点", () => {
  assert.equal(isoWeekOf("2026-09-30"), "2026-W40");
  const facts = buildWeeklyDigestFacts(
    seeded() as Parameters<typeof buildWeeklyDigestFacts>[0],
    "2026-09-30",
  );
  assert.equal(facts.practiceCount, 1);
  assert.equal(facts.completedTasks, 1);
  assert.ok(facts.weaknesses.some((item) => item.includes("极限计算")));
  assert.ok(weeklyDigestText(facts).includes("每周学习简报"));
});

// ── AI 导语：成功并入 / 未配置降级 ────────────────────────────────────

test("AI 导语：mock 成功返回导语；未配置 Key 返回 undefined（不抛）", async () => {
  assert.equal(await generateDigestSummary({}, "daily", { today: "2026-09-30" }), undefined);
  const originalFetch = globalThis.fetch;
  const previousKey = process.env.OPENAI_API_KEY;
  const previousUrl = process.env.OPENAI_BASE_URL;
  process.env.OPENAI_API_KEY = "test-key";
  process.env.OPENAI_BASE_URL = "http://127.0.0.1:19996/v1";
  globalThis.fetch = (async () =>
    new Response(
      JSON.stringify({
        id: "r",
        object: "response",
        status: "completed",
        output: [
          {
            type: "message",
            role: "assistant",
            content: [
              { type: "output_text", text: '{"summary":"今天有 1 个待办，考试还有 4 天。"}' },
            ],
          },
        ],
        usage: { input_tokens: 5, output_tokens: 5 },
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    )) as typeof fetch;
  try {
    const lead = await generateDigestSummary({}, "daily", { today: "2026-09-30" });
    assert.equal(lead, "今天有 1 个待办，考试还有 4 天。");
  } finally {
    globalThis.fetch = originalFetch;
    if (previousKey === undefined) delete process.env.OPENAI_API_KEY;
    else process.env.OPENAI_API_KEY = previousKey;
    if (previousUrl === undefined) delete process.env.OPENAI_BASE_URL;
    else process.env.OPENAI_BASE_URL = previousUrl;
  }
});

test("并发调度只预约一次，每日和每周简报各投递一次", async () => {
  await withTempWorkspace(
    seeded({
      profile: {
        ...seeded().profile,
        learningNotifications: { dailyDigest: true, weeklyDigest: true, riskAlerts: false },
      },
    }),
    async () => {
      const mail = mockMailProvider(true);
      try {
        const runs = await Promise.all([runLearningDigestSweep(NOW), runLearningDigestSweep(NOW)]);
        assert.equal(runs.filter((r) => r.daily.sent).length, 1);
        assert.equal(runs.filter((r) => r.weekly.sent).length, 1);
        assert.equal(mail.sent.length, 2);
      } finally {
        mail.restore();
      }
    },
  );
});

// ── sweep：偏好 / 幂等 / 失败语义 ────────────────────────────────────

test("偏好默认关闭 → 不发送；开启后 daily+weekly 各发一封；同天/同周幂等", async () => {
  await withTempWorkspace(seeded(), async () => {
    const mail = mockMailProvider(true);
    try {
      // 默认关闭。
      const off = await runLearningDigestSweep(NOW);
      assert.equal(off.daily.skipped, true);
      assert.equal(off.daily.reason, "disabled");
      assert.equal(mail.sent.length, 0);
      // 开启（PATCH 语义直接写 workspace）。
      const { updateWorkspacePatch } = await import("../lib/workspace-store");
      await updateWorkspacePatch({
        learningNotifications: { dailyDigest: true, weeklyDigest: true, riskAlerts: true },
      });
      const first = await runLearningDigestSweep(NOW);
      assert.equal(first.daily.sent, true);
      assert.equal(first.weekly.sent, true);
      assert.equal(mail.sent.length, 2);
      // 邮件含 deterministic 模板与事实，不含敏感字段。
      const daily = mail.sent.find((entry) => entry.subject.includes("每日"))!;
      assert.ok(daily.text.includes("复习极限"));
      assert.ok(daily.text.includes("风险"));
      assert.ok(!daily.text.includes("apiKey"));
      // 同天/同周再 sweep → 幂等跳过。
      const second = await runLearningDigestSweep(NOW);
      assert.equal(second.daily.reason, "already-sent");
      assert.equal(second.weekly.reason, "already-sent");
      assert.equal(mail.sent.length, 2);
      // 发送成功后状态已写入。
      const state = await getWorkspace();
      assert.equal(state.digestState?.lastDailyDigestDate, "2026-09-30");
      assert.equal(state.digestState?.lastWeeklyDigestWeek, "2026-W40");
    } finally {
      mail.restore();
    }
  });
});

test("邮件失败 → 不记为已发送（下次 sweep 重试）", async () => {
  await withTempWorkspace(
    seeded({
      profile: {
        ...seeded().profile,
        learningNotifications: { dailyDigest: true, weeklyDigest: false, riskAlerts: false },
      },
    }),
    async () => {
      const mail = mockMailProvider(false);
      try {
        const result = await runLearningDigestSweep(NOW);
        assert.equal(result.daily.sent, false);
        assert.equal(result.daily.reason, "delivery-failed");
        const state = await getWorkspace();
        assert.equal(state.digestState?.lastDailyDigestDate, undefined);
        // 修复后重试成功。
        mail.restore();
        const ok = mockMailProvider(true);
        try {
          const retried = await runLearningDigestSweep(NOW);
          assert.equal(retried.daily.sent, true);
        } finally {
          ok.restore();
        }
      } finally {
        mail.restore();
      }
    },
  );
});

test("riskAlerts 关闭时简报不含风险段", async () => {
  await withTempWorkspace(
    seeded({
      profile: {
        ...seeded().profile,
        learningNotifications: { dailyDigest: true, weeklyDigest: false, riskAlerts: false },
      },
    }),
    async () => {
      const mail = mockMailProvider(true);
      try {
        const result = await runLearningDigestSweep(NOW);
        assert.equal(result.daily.sent, true);
        const daily = mail.sent[0]!;
        assert.ok(!daily.text.includes("需要关注的风险"));
      } finally {
        mail.restore();
      }
    },
  );
});

// ── cron 端点安全 ────────────────────────────────────────────────────

test("cron 端点：未配置 secret → 503；错误凭据 → 401；正确凭据 → 200", async () => {
  const previous = process.env.FINALE_CRON_SECRET;
  try {
    delete process.env.FINALE_CRON_SECRET;
    assert.equal(
      (await cronRoute(new NextRequest("http://localhost/api/cron/digest", { method: "POST" })))
        .status,
      503,
    );
    process.env.FINALE_CRON_SECRET = "short";
    assert.equal(
      (await cronRoute(new NextRequest("http://localhost/api/cron/digest", { method: "POST" })))
        .status,
      503,
    );
    process.env.FINALE_CRON_SECRET = "x".repeat(24);
    assert.equal(
      (await cronRoute(new NextRequest("http://localhost/api/cron/digest", { method: "POST" })))
        .status,
      401,
    );
    const ok = await cronRoute(
      new NextRequest("http://localhost/api/cron/digest", {
        method: "POST",
        headers: { "x-cron-secret": "x".repeat(24) },
      }),
    );
    assert.equal(ok.status, 200);
  } finally {
    if (previous === undefined) delete process.env.FINALE_CRON_SECRET;
    else process.env.FINALE_CRON_SECRET = previous;
  }
});

// ── F7 · PART F：digest facts 隐私契约（AI payload 最小化）────────────

test("daily/weekly facts 不含邮箱/审计/token/Tutor 历史（AI 导语输入最小化）", () => {
  const seededState = seeded({
    tutorThreads: {
      "insight-x": {
        insightId: "insight-x",
        courseId: "course-a",
        updatedAt: "2026-09-01T00:00:00.000Z",
        messages: [
          { role: "user", content: "TUTOR-PRIVATE-CONTENT", createdAt: "2026-09-01T00:00:00.000Z" },
        ],
      },
    },
    calendarToken: { tokenHash: "f".repeat(64), createdAt: "2026-09-01T00:00:00.000Z" },
  });
  const daily = JSON.stringify(
    buildDailyDigestFacts(seededState as Parameters<typeof buildDailyDigestFacts>[0], "2026-09-30"),
  );
  const weekly = JSON.stringify(
    buildWeeklyDigestFacts(
      seededState as Parameters<typeof buildWeeklyDigestFacts>[0],
      "2026-09-30",
    ),
  );
  for (const payload of [daily, weekly]) {
    assert.ok(!payload.includes("student@example.edu"), "不得包含邮箱");
    assert.ok(!payload.includes("auditLog"), "不得包含审计日志");
    assert.ok(!payload.includes("tokenHash"), "不得包含日历 token");
    assert.ok(!payload.includes("TUTOR-PRIVATE-CONTENT"), "不得包含 Tutor 会话");
    assert.ok(!payload.toLowerCase().includes("apikey"), "不得包含密钥形态字段");
  }
});

test("digest 邮件正文含「关闭学习提醒」退订入口", async () => {
  await withTempWorkspace(
    seeded({
      profile: {
        ...seeded().profile,
        learningNotifications: { dailyDigest: true, weeklyDigest: false, riskAlerts: false },
      },
    }),
    async () => {
      const mail = mockMailProvider(true);
      try {
        await runLearningDigestSweep(NOW);
        assert.ok(mail.sent[0]!.text.includes("关闭"));
        assert.ok(mail.sent[0]!.text.includes("主动学习通知"));
      } finally {
        mail.restore();
      }
    },
  );
});

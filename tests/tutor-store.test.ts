import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { appendTutorExchange, clearTutorThread, getTutorThread } from "../lib/store/tutor";
import { getWorkspace } from "../lib/workspace-store";
import { WORKSPACE_SCHEMA_VERSION } from "../lib/workspace-types";

/**
 * F4 · Tutor 存储契约测试：bounded memory（消息/线程/字节三层上限）、
 * 成对原子追加、清除、旧 schema 迁移、以及「Tutor 不修改学习事实」。
 */

function baseState(extra: Record<string, unknown> = {}) {
  return {
    version: WORKSPACE_SCHEMA_VERSION,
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
    insights: [
      {
        id: "insight-limits",
        courseId: "course-a",
        title: "极限计算",
        frequency: 2,
        importance: 5,
        mastery: 25,
        trend: "高频",
        sources: ["期末试卷A.pdf · 第3页"],
        summary: "左右极限与夹逼准则。",
      },
    ],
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
        answers: { q0: "作答" },
        items: [
          {
            questionId: "q0",
            knowledgeKey: "极限计算",
            knowledge: "极限计算",
            prompt: "题干",
            answer: "作答",
            grade: "wrong",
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
        极限计算: {
          key: "极限计算",
          title: "极限计算",
          mastery: 25,
          attempts: 1,
          correct: 0,
          intervalDays: 1,
          ease: 2.5,
          due: "2026-10-01",
        },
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

async function withTempWorkspace(state: Record<string, unknown>, run: () => Promise<void>) {
  const previousDataDirectory = process.env.FINALE_DATA_DIR;
  const directory = await mkdtemp(path.join(os.tmpdir(), "finale-tutor-store-"));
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

function exchange(index: number) {
  return {
    userMessage: `第 ${index} 个问题`,
    assistant: {
      answer: `第 ${index} 个回答`,
      citations: index % 2 === 0 ? ["src-0123456789"] : [],
    },
  };
}

// ── 基础：成对追加 + 审计 + 不改事实 ──────────────────────────────────

test("append 成对写入 user+assistant 消息并写审计；mastery/SRS/plan/risk 事实不变", async () => {
  await withTempWorkspace(baseState(), async () => {
    const before = await getWorkspace();
    const thread = await appendTutorExchange("insight-limits", "course-a", exchange(0));
    assert.equal(thread.messages.length, 2);
    assert.equal(thread.messages[0].role, "user");
    assert.equal(thread.messages[1].role, "assistant");
    assert.deepEqual(thread.messages[1].citations, ["src-0123456789"]);

    const after = await getWorkspace();
    assert.ok(after.auditLog.some((event) => event.action === "tutor.exchange_appended"));
    // Q/R/S：Tutor 只写 tutorThreads，绝不触碰学习事实。
    assert.deepEqual(after.knowledgeMastery, before.knowledgeMastery);
    assert.deepEqual(after.assessmentAttempts, before.assessmentAttempts);
    assert.deepEqual(after.tasks, before.tasks);
    assert.deepEqual(after.missedTasks, before.missedTasks);
    assert.deepEqual(after.insights, before.insights);
  });
});

// ── K. 消息上限 ──────────────────────────────────────────────────────

test("K: 线程消息 > 16 → 确定性删除最旧（成对边界对齐到 16）", async () => {
  await withTempWorkspace(baseState(), async () => {
    for (let index = 0; index < 10; index += 1) {
      await appendTutorExchange("insight-limits", "course-a", exchange(index));
    }
    const thread = await getTutorThread("insight-limits");
    assert.ok(thread);
    assert.equal(thread.messages.length, 16);
    // 20 条里保留最后 16 条：从第 2 轮的 user 消息开始（m4 = exchange(2).user）。
    assert.equal(thread.messages[0].content, "第 2 个问题");
    assert.equal(thread.messages[15].content, "第 9 个回答");
  });
});

// ── L. 线程数量上限 ──────────────────────────────────────────────────

test("L: 线程 > 20 → 淘汰最久未更新；当前线程永不淘汰", async () => {
  const insights: Array<Record<string, unknown>> = [];
  const threads: Record<string, unknown> = {};
  for (let index = 0; index < 20; index += 1) {
    const id = `insight-${index}`;
    insights.push({
      id,
      courseId: "course-a",
      title: `考点${index}`,
      frequency: 1,
      importance: 3,
      mastery: 0,
      trend: "需巩固",
      sources: [],
      summary: "",
    });
    threads[id] = {
      insightId: id,
      courseId: "course-a",
      updatedAt: `2026-09-${String(1 + index).padStart(2, "0")}T00:00:00.000Z`,
      messages: [
        { role: "user", content: `旧问题${index}`, createdAt: "2026-09-01T00:00:00.000Z" },
      ],
    };
  }
  await withTempWorkspace(
    baseState({ insights: [...insights, ...baseState().insights], tutorThreads: threads }),
    async () => {
      await appendTutorExchange("insight-limits", "course-a", exchange(0));
      const state = await getWorkspace();
      const keys = Object.keys(state.tutorThreads ?? {});
      assert.equal(keys.length, 20);
      // 最久未更新（insight-0，09-01）被淘汰；当前线程保留。
      assert.equal("insight-0" in (state.tutorThreads ?? {}), false);
      assert.ok(state.tutorThreads?.["insight-limits"]);
      assert.ok(state.tutorThreads?.["insight-19"]);
    },
  );
});

// ── 总字节硬顶（读取路径 normalize 兜底）───────────────────────────────

test("总序列化 > 64KB → normalize 读取时确定性丢弃最旧线程直到达标", async () => {
  // 单线程 16×1000 字 ≈ 48KB：3 个线程超 64KB，保留 1 个即达标。
  const big = "长".repeat(1000);
  const threads: Record<string, unknown> = {};
  for (let index = 0; index < 3; index += 1) {
    threads[`insight-${index}`] = {
      insightId: `insight-${index}`,
      courseId: "course-a",
      updatedAt: `2026-09-${String(1 + index).padStart(2, "0")}T00:00:00.000Z`,
      messages: Array.from({ length: 16 }, (_, slot) => ({
        role: slot % 2 === 0 ? "user" : "assistant",
        content: big,
        createdAt: "2026-09-01T00:00:00.000Z",
      })),
    };
  }
  await withTempWorkspace(baseState({ tutorThreads: threads }), async () => {
    const state = await getWorkspace();
    const remaining = state.tutorThreads ?? {};
    const bytes = Buffer.byteLength(JSON.stringify(remaining), "utf8");
    assert.ok(bytes <= 65_536, `实际 ${bytes} 字节`);
    // 3 个 ~190KB 线程只剩 1 个。
    assert.equal(Object.keys(remaining).length, 1);
    assert.ok("insight-2" in remaining, "保留最近更新的线程");
  });
});

// ── O. 清除会话 ──────────────────────────────────────────────────────

test("O: clear 只删该考点线程（幂等），不动学习事实", async () => {
  await withTempWorkspace(baseState(), async () => {
    await appendTutorExchange("insight-limits", "course-a", exchange(0));
    const before = await getWorkspace();
    assert.equal(await clearTutorThread("insight-limits"), true);
    assert.equal(await clearTutorThread("insight-limits"), false);
    const after = await getWorkspace();
    assert.equal(after.tutorThreads?.["insight-limits"], undefined);
    assert.deepEqual(after.knowledgeMastery, before.knowledgeMastery);
    assert.ok(after.auditLog.some((event) => event.action === "tutor.thread_cleared"));
  });
});

// ── 孤儿线程清理 ─────────────────────────────────────────────────────

test("考点已删除的孤儿线程在下一次 Tutor 写入时被清理", async () => {
  await withTempWorkspace(
    baseState({
      tutorThreads: {
        "insight-gone": {
          insightId: "insight-gone",
          courseId: "course-a",
          updatedAt: "2026-09-01T00:00:00.000Z",
          messages: [{ role: "user", content: "旧", createdAt: "2026-09-01T00:00:00.000Z" }],
        },
      },
    }),
    async () => {
      await appendTutorExchange("insight-limits", "course-a", exchange(0));
      const state = await getWorkspace();
      assert.equal("insight-gone" in (state.tutorThreads ?? {}), false);
      assert.ok(state.tutorThreads?.["insight-limits"]);
    },
  );
});

// ── P. 旧 schema 迁移 ────────────────────────────────────────────────

test("P: v3 workspace（无 tutorThreads）→ 迁移到 v4 并保留备份", async () => {
  const previousDataDirectory = process.env.FINALE_DATA_DIR;
  const directory = await mkdtemp(path.join(os.tmpdir(), "finale-tutor-migrate-"));
  process.env.FINALE_DATA_DIR = directory;
  try {
    const v3 = { ...baseState(), version: 3 };
    delete (v3 as Record<string, unknown>).tutorThreads;
    await writeFile(path.join(directory, "workspace.json"), JSON.stringify(v3), "utf8");
    const state = await getWorkspace();
    assert.equal(state.version, WORKSPACE_SCHEMA_VERSION);
    assert.equal(state.version, 4);
    assert.deepEqual(state.tutorThreads, {});
    const backup = JSON.parse(
      await readFile(path.join(directory, "workspace.v3.bak.json"), "utf8"),
    ) as { version: number };
    assert.equal(backup.version, 3);
    const persisted = JSON.parse(
      await readFile(path.join(directory, "workspace.json"), "utf8"),
    ) as {
      version: number;
    };
    assert.equal(persisted.version, 4);
  } finally {
    if (previousDataDirectory === undefined) delete process.env.FINALE_DATA_DIR;
    else process.env.FINALE_DATA_DIR = previousDataDirectory;
    await rm(directory, { recursive: true, force: true });
  }
});

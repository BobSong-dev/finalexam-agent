import assert from "node:assert/strict";
import test from "node:test";
import { deliverableReminders, deriveLearningReminders } from "../lib/learning/reminders";
import { dismissReminder, recordRemindersDelivered } from "../lib/store/reminders";
import { getWorkspace } from "../lib/workspace-store";
import { WORKSPACE_SCHEMA_VERSION } from "../lib/workspace-types";
import type { WorkspaceState } from "../lib/workspace-types";

/**
 * F6 · PART B 契约测试：Reminder Engine。
 * - 五类提醒的确定性派生 + 稳定 id；
 * - HIGH_RISK 直接消费 Risk Engine（不复制公式：分数与 RiskReport 一致）；
 * - 频率控制（每日类 / 指纹类 / dismissedUntil）；
 * - reminderState bounded（≤100）且只存元数据。
 */

const TODAY = "2026-09-30";

function makeState(overrides: Partial<WorkspaceState> = {}): WorkspaceState {
  return {
    version: WORKSPACE_SCHEMA_VERSION,
    updatedAt: "2026-09-30T00:00:00.000Z",
    planSource: "schedule",
    profile: {
      id: "test",
      displayName: "",
      email: "",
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
        date: TODAY,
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
        date: TODAY,
        start: "20:00",
        duration: 30,
        title: "练习",
        type: "练习",
        status: "待完成",
        reason: "",
      },
    ],
    sharedMaterials: [],
    ledger: [],
    documentAnalyses: {},
    courseSyntheses: {},
    assessmentAttempts: [],
    knowledgeMastery: {
      "course-a": {
        极限计算: {
          key: "极限计算",
          title: "极限计算",
          mastery: 40,
          attempts: 2,
          correct: 0,
          due: TODAY,
        },
      },
    },
    practiceSessions: [],
    auditLog: [],
    sharedMaterialRecords: [],
    sharedReports: [],
    unlockGrants: [],
    otpChallenges: [],
    missedTasks: [
      {
        id: "m1",
        courseId: "course-a",
        date: "2026-09-28",
        start: "18:30",
        duration: 30,
        title: "复习",
        type: "复习",
        status: "已错过",
        reason: "",
      },
      {
        id: "m2",
        courseId: "course-a",
        date: "2026-09-27",
        start: "19:00",
        duration: 30,
        title: "练习",
        type: "练习",
        status: "已错过",
        reason: "",
      },
    ],
    ...overrides,
  };
}

// ── 派生 ─────────────────────────────────────────────────────────────

test("五类提醒全部派生，id 稳定，severity 排序", () => {
  const state = makeState();
  const reminders = deriveLearningReminders(state, TODAY);
  const ids = reminders.map((reminder) => reminder.id);
  // 考试 4 天后（HIGH 段位）+ 该配置下必然 HIGH/CRITICAL 风险 + 今日任务
  // + 最近错过 + 复习到期。
  assert.ok(ids.includes("EXAM_SOON:course-a"));
  assert.ok(ids.some((id) => id.startsWith("HIGH_RISK:")));
  assert.ok(ids.includes("TASKS_TODAY"));
  assert.ok(ids.includes("MISSED_TASKS:course-a"));
  assert.ok(ids.includes("REVIEW_DUE"));
  // 稳定：同输入两次派生 deepEqual。
  assert.deepEqual(reminders, deriveLearningReminders(makeState(), TODAY));
  // 排序：CRITICAL/HIGH 在 MEDIUM 前。
  const firstMedium = reminders.findIndex((reminder) => reminder.severity === "MEDIUM");
  if (firstMedium > 0) {
    assert.ok(
      reminders.slice(0, firstMedium).every((reminder) => reminder.severity !== "INFO"),
      "非 INFO 的高段位排在前",
    );
  }
});

test("HIGH_RISK 直接消费 Risk Engine：score/severity 与 RiskReport 一致（不复制公式）", async () => {
  const { computeStudyRisks } = await import("../lib/agent/risk");
  const state = makeState();
  const report = computeStudyRisks(state, TODAY);
  const highRisk = deriveLearningReminders(state, TODAY).find(
    (reminder) => reminder.type === "HIGH_RISK",
  );
  const source = report.risks.find((risk) => risk.severity !== "INFO");
  assert.ok(highRisk && source);
  // id 由 risk.id 派生，fingerprint 由 score 派生——来源就是引擎输出。
  assert.equal(highRisk.id, `HIGH_RISK:${source.id}`);
  assert.equal(highRisk.fingerprint, `${source.id}:${source.score}`);
  assert.deepEqual(highRisk.reasons, source.reasons);
});

test("边界：错过 <2 个不提醒；无到期复习不提醒；任务完成后不提醒", () => {
  const quiet = makeState({
    missedTasks: [makeState().missedTasks[0]],
    knowledgeMastery: {},
    tasks: [
      {
        id: "t1",
        courseId: "course-a",
        date: TODAY,
        start: "18:30",
        duration: 45,
        title: "复习",
        type: "复习",
        status: "已完成",
        reason: "",
      },
    ],
  });
  const ids = deriveLearningReminders(quiet, TODAY).map((reminder) => reminder.id);
  assert.ok(!ids.includes("TASKS_TODAY"));
  assert.ok(!ids.includes("REVIEW_DUE"));
  assert.ok(!ids.includes("MISSED_TASKS:course-a"));
});

// ── 频率控制（纯函数）────────────────────────────────────────────────

test("每日类：当天已送达 → 不再交付；隔天恢复", () => {
  const reminders = deriveLearningReminders(makeState(), TODAY);
  const today = reminders.find((reminder) => reminder.id === "TASKS_TODAY")!;
  const now = `${TODAY}T12:00:00.000Z`;
  const filtered = deliverableReminders(
    [today],
    { TASKS_TODAY: { lastDeliveredAt: `${TODAY}T08:00:00.000Z` } },
    now,
  );
  assert.equal(filtered.length, 0);
  const nextDay = deliverableReminders(
    [today],
    { TASKS_TODAY: { lastDeliveredAt: `${TODAY}T08:00:00.000Z` } },
    "2026-10-01T08:00:00.000Z",
  );
  assert.equal(nextDay.length, 1);
});

test("指纹类：同指纹 24h 内不重复；指纹变化（事实变化）立即恢复", () => {
  const reminders = deriveLearningReminders(makeState(), TODAY);
  const highRisk = reminders.find((reminder) => reminder.type === "HIGH_RISK")!;
  const state = {
    [highRisk.id]: {
      lastDeliveredAt: "2026-09-30T08:00:00.000Z",
      lastFingerprint: highRisk.fingerprint,
    },
  };
  // 同指纹 12h 后 → 仍不交付。
  assert.equal(deliverableReminders([highRisk], state, "2026-09-30T20:00:00.000Z").length, 0);
  // 指纹变化（分数变了）→ 立即可交付。
  const changed = { ...highRisk, fingerprint: `${highRisk.id}:81` };
  assert.equal(deliverableReminders([changed], state, "2026-09-30T20:00:00.000Z").length, 1);
  // 同指纹但已过 24h → 恢复交付。
  assert.equal(deliverableReminders([highRisk], state, "2026-10-01T09:00:00.000Z").length, 1);
});

test("dismissedUntil 未过期 → 一律忽略", () => {
  const reminders = deriveLearningReminders(makeState(), TODAY);
  const dismissed = Object.fromEntries(
    reminders.map((reminder) => [
      reminder.id,
      { lastDeliveredAt: "2026-09-30T00:00:00.000Z", dismissedUntil: "2026-10-01T00:00:00.000Z" },
    ]),
  );
  assert.equal(deliverableReminders(reminders, dismissed, "2026-09-30T12:00:00.000Z").length, 0);
  assert.equal(
    deliverableReminders(reminders, dismissed, "2026-10-01T01:00:00.000Z").length,
    reminders.length,
  );
});

// ── 存储：bounded + 只存元数据 ───────────────────────────────────────

test("reminderState：记录/忽略只写元数据；>100 条确定性淘汰最旧", async () => {
  const previousDataDirectory = process.env.FINALE_DATA_DIR;
  const { mkdtemp, rm, writeFile } = await import("node:fs/promises");
  const os = await import("node:os");
  const pathModule = await import("node:path");
  const directory = await mkdtemp(pathModule.join(os.tmpdir(), "finale-reminder-state-"));
  process.env.FINALE_DATA_DIR = directory;
  try {
    await writeFile(
      pathModule.join(directory, "workspace.json"),
      JSON.stringify(makeState()),
      "utf8",
    );
    // 送达 120 条 → 只留最近 100 条。
    await recordRemindersDelivered(
      Array.from({ length: 120 }, (_, index) => ({ id: `R${index}` })),
    );
    let state = await getWorkspace();
    const keys = Object.keys(state.reminderState ?? {});
    assert.equal(keys.length, 100);
    assert.ok("R119" in (state.reminderState ?? {}));
    assert.ok(!("R0" in (state.reminderState ?? {})));
    // 忽略写入 dismissedUntil，内容字段不存在。
    await dismissReminder("R119", "2026-10-01T00:00:00.000Z");
    state = await getWorkspace();
    assert.equal(state.reminderState?.R119?.dismissedUntil, "2026-10-01T00:00:00.000Z");
    assert.ok(!("title" in (state.reminderState?.R119 ?? {})));
  } finally {
    if (previousDataDirectory === undefined) delete process.env.FINALE_DATA_DIR;
    else process.env.FINALE_DATA_DIR = previousDataDirectory;
    await rm(directory, { recursive: true, force: true });
  }
});

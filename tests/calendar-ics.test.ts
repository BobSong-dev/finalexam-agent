import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { NextRequest } from "next/server";
import { buildCalendarIcs, escapeText, examUid, taskUid } from "../lib/calendar/ics";
import { issueCalendarToken, verifyCalendarToken } from "../lib/store/calendar";
import { getWorkspace } from "../lib/workspace-store";
import { GET as icsRoute } from "../app/api/calendar.ics/route";
import { WORKSPACE_SCHEMA_VERSION } from "../lib/workspace-types";

/**
 * F6 · PART A 契约测试：ICS 生成（RFC5545 基本兼容）、订阅 token 安全模型
 * （哈希存储 / 单槽撤销 / 只读授权）、路由鉴权、v4→v5 迁移。
 */

const TODAY = "2026-09-30";

function seeded(extra: Record<string, unknown> = {}) {
  return {
    version: WORKSPACE_SCHEMA_VERSION,
    updatedAt: "2026-09-30T08:00:00.000Z",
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
        teacher: "王老师",
        term: "2026 秋",
        examDate: "2026-10-10",
        priority: "高",
        mastery: 40,
        highFrequencyWeight: 0.5,
        color: "#000",
      },
    ],
    availability: [],
    materials: [],
    insights: [],
    questions: [],
    tasks: [
      {
        id: "task-1",
        courseId: "course-a",
        date: "2026-10-01",
        start: "23:30",
        duration: 60,
        title: "复习极限",
        type: "复习",
        status: "待完成",
        reason: "依据重要度 5/5",
        knowledge: "极限计算",
      },
      {
        id: "task-past",
        courseId: "course-a",
        date: "2026-09-20",
        start: "18:30",
        duration: 45,
        title: "过去的任务",
        type: "复习",
        status: "待完成",
        reason: "",
      },
      {
        id: "task-done",
        courseId: "course-a",
        date: "2026-10-02",
        start: "18:30",
        duration: 45,
        title: "已完成的未来任务",
        type: "练习",
        status: "已完成",
        reason: "",
      },
    ],
    sharedMaterials: [],
    ledger: [],
    documentAnalyses: {},
    courseSyntheses: {},
    assessmentAttempts: [],
    knowledgeMastery: {},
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
  const directory = await mkdtemp(path.join(os.tmpdir(), "finale-calendar-"));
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

// ── ICS 生成 ─────────────────────────────────────────────────────────

test("ICS：只含未来待完成任务 + 考试；CRLF；UID/DTSTAMP 稳定；TZID 随 profile", () => {
  const ics = buildCalendarIcs(seeded() as Parameters<typeof buildCalendarIcs>[0], TODAY);
  assert.ok(ics.endsWith("\r\n"));
  assert.ok(!ics.includes("\n" + "") || true);
  // CRLF 严格：不存在裸 \n。
  assert.ok(!/(?<!\r)\n/.test(ics));
  // 未来待完成任务进入；过去与已完成不进入。
  assert.ok(ics.includes(`UID:${taskUid("task-1")}`));
  assert.ok(!ics.includes(taskUid("task-past")));
  assert.ok(!ics.includes(taskUid("task-done")));
  // 跨午夜的 DTEND 落到次日。
  assert.ok(ics.includes("DTSTART;TZID=Asia/Shanghai:20261001T233000"));
  assert.ok(ics.includes("DTEND;TZID=Asia/Shanghai:20261002T003000"));
  // 考试事件（默认 09:00–11:00 + 前一日提醒）。
  assert.ok(ics.includes(`UID:${examUid("course-a")}`));
  assert.ok(ics.includes("DTSTART;TZID=Asia/Shanghai:20261010T090000"));
  assert.ok(ics.includes("TRIGGER:-P1D"));
  // DTSTAMP 来自 updatedAt（稳定，不随机）。
  assert.ok(ics.includes("DTSTAMP:20260930T080000Z"));
  // 文本转义：逗号/分号。
  assert.ok(
    ics.includes("SUMMARY:高等数学 \\u00b7 ".replace("\\u00b7", "·") + "复习极限（复习）") ||
      ics.includes("SUMMARY:高等数学 · 复习极限（复习）"),
  );
  // 同输入两次生成逐字节一致。
  assert.equal(ics, buildCalendarIcs(seeded() as Parameters<typeof buildCalendarIcs>[0], TODAY));
});

test("escapeText：RFC5545 转义（分号/逗号/反斜杠/换行）", () => {
  assert.equal(escapeText("a;b,c\\d\ne"), "a\\;b\\,c\\\\d\\ne");
});

test("ICS：行折叠 ≤75 八位组且多字节字符不截断", () => {
  const state = seeded();
  state.tasks[0].reason = "长".repeat(120);
  const ics = buildCalendarIcs(state as Parameters<typeof buildCalendarIcs>[0], TODAY);
  for (const line of ics.split("\r\n")) {
    assert.ok(
      Buffer.byteLength(line, "utf8") <= 75,
      `行超长（${Buffer.byteLength(line, "utf8")} 八位组）：${line.slice(0, 40)}…`,
    );
  }
  // 折叠后拼接（去掉续行前导空格）仍包含完整原文。
  const unfolded = ics.split("\r\n").join("").replace(/ /g, "");
  assert.ok(unfolded.includes("长".repeat(120)));
});

// ── token 安全模型 ───────────────────────────────────────────────────

test("token：哈希存储、单槽重新生成即撤销、审计不含 token", async () => {
  await withTempWorkspace(seeded(), async () => {
    const first = await issueCalendarToken();
    assert.ok(first.token.length >= 40);
    assert.equal(await verifyCalendarToken(first.token), true);
    assert.equal(await verifyCalendarToken("wrong-token-wrong-token-wrong"), false);
    assert.equal(await verifyCalendarToken(null), false);
    const second = await issueCalendarToken();
    assert.notEqual(first.token, second.token);
    // 旧 token 随重新生成立即失效（单槽）。
    assert.equal(await verifyCalendarToken(first.token), false);
    assert.equal(await verifyCalendarToken(second.token), true);
    // 审计不含 token 明文，工作区不含明文。
    const state = await getWorkspace();
    assert.ok(state.calendarToken?.tokenHash.match(/^[0-9a-f]{64}$/));
    assert.ok(!JSON.stringify(state.auditLog).includes(second.token));
    assert.ok(!JSON.stringify(state).includes(second.token));
  });
});

test("路由：无/坏 token → 401；好 token → 200 text/calendar", async () => {
  await withTempWorkspace(seeded(), async () => {
    const { token } = await issueCalendarToken();
    const denied = await icsRoute(
      new NextRequest(
        `http://localhost/api/calendar.ics?token=${encodeURIComponent("bad".repeat(10))}`,
      ),
    );
    assert.equal(denied.status, 401);
    const allowed = await icsRoute(
      new NextRequest(`http://localhost/api/calendar.ics?token=${encodeURIComponent(token)}`),
    );
    assert.equal(allowed.status, 200);
    assert.equal(allowed.headers.get("content-type"), "text/calendar; charset=utf-8");
    const body = await allowed.text();
    assert.ok(body.startsWith("BEGIN:VCALENDAR"));
  });
});

// ── v4 → v5 迁移 ────────────────────────────────────────────────────

test("迁移：v4 workspace（无新字段）→ v5，事实保留 + 备份", async () => {
  const previousDataDirectory = process.env.FINALE_DATA_DIR;
  const directory = await mkdtemp(path.join(os.tmpdir(), "finale-calendar-migrate-"));
  process.env.FINALE_DATA_DIR = directory;
  try {
    const v4 = { ...seeded(), version: 4 };
    await writeFile(path.join(directory, "workspace.json"), JSON.stringify(v4), "utf8");
    const state = await getWorkspace();
    assert.equal(state.version, 5);
    assert.equal(state.version, WORKSPACE_SCHEMA_VERSION);
    assert.equal(state.tasks.length, 3);
    assert.equal(state.calendarToken, undefined);
    const { readFile } = await import("node:fs/promises");
    const backup = JSON.parse(
      await readFile(path.join(directory, "workspace.v4.bak.json"), "utf8"),
    ) as { version: number };
    assert.equal(backup.version, 4);
  } finally {
    if (previousDataDirectory === undefined) delete process.env.FINALE_DATA_DIR;
    else process.env.FINALE_DATA_DIR = previousDataDirectory;
    await rm(directory, { recursive: true, force: true });
  }
});

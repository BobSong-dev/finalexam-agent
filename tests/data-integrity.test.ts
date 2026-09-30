import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { validateWorkspaceInvariants } from "../lib/store/invariants";
import { getWorkspace } from "../lib/workspace-store";
import { exportWorkspaceData, importWorkspaceData } from "../lib/workspace-store";
import { WORKSPACE_SCHEMA_VERSION } from "../lib/workspace-types";

/**
 * F7 · PART C/D：数据完整性。
 * - invariant 审计器：干净数据零 error；NaN mastery 在读取路径被确定性
 *   自愈（根因修复，不只派生层掩盖）；悬挂引用/重复 id 被检出；
 * - backup → corrupt → restore：迁移备份可恢复、export/import 往返、
 *   损坏文件诚实失败不丢数据。
 */

const TODAY = "2026-09-30";

function cleanWorkspace() {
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
        examDate: "2026-12-30",
        priority: "中",
        mastery: 40,
        highFrequencyWeight: 0.5,
        color: "#000",
      },
    ],
    availability: [{ date: TODAY, minutes: 120 }],
    materials: [],
    insights: [],
    questions: [],
    tasks: [],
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
  };
}

async function withTempDir(run: (directory: string) => Promise<void>) {
  const previousDataDirectory = process.env.FINALE_DATA_DIR;
  const directory = await mkdtemp(path.join(os.tmpdir(), "finale-integrity-"));
  process.env.FINALE_DATA_DIR = directory;
  try {
    await run(directory);
  } finally {
    if (previousDataDirectory === undefined) delete process.env.FINALE_DATA_DIR;
    else process.env.FINALE_DATA_DIR = previousDataDirectory;
    await rm(directory, { recursive: true, force: true });
  }
}

// ── invariant 审计器 ─────────────────────────────────────────────────

test("干净 workspace：审计器零 error", () => {
  const issues = validateWorkspaceInvariants(cleanWorkspace() as never);
  assert.deepEqual(
    issues.filter((issue) => issue.severity === "error"),
    [],
  );
});

test("悬挂引用 / 重复 id / 非法日期 / 孤儿线程被检出", () => {
  const state = cleanWorkspace() as never as Record<string, unknown>;
  state.tasks = [
    {
      id: "t1",
      courseId: "course-missing",
      date: "2026-13-99",
      start: "18:30",
      duration: 30,
      title: "x",
      type: "复习",
      status: "待完成",
      reason: "",
    },
    {
      id: "t1",
      courseId: "course-a",
      date: TODAY,
      start: "18:30",
      duration: 30,
      title: "x",
      type: "复习",
      status: "待完成",
      reason: "",
    },
  ];
  state.tutorThreads = {
    "insight-gone": {
      insightId: "insight-gone",
      courseId: "course-a",
      updatedAt: "2026-09-01T00:00:00.000Z",
      messages: [{ role: "user", content: "旧", createdAt: "2026-09-01T00:00:00.000Z" }],
    },
  };
  const issues = validateWorkspaceInvariants(state as never);
  const messages = issues.map((issue) => issue.message).join("\n");
  assert.ok(messages.includes("引用不存在的课程"));
  assert.ok(messages.includes("重复稳定 id t1"));
  assert.ok(messages.includes("日期无效"));
  assert.ok(messages.includes("孤儿线程 insight-gone"));
});

test("NaN mastery：读取路径确定性自愈（mastery→0，保留 attempts），审计器零 error", async () => {
  await withTempDir(async (directory) => {
    const raw = cleanWorkspace();
    raw.knowledgeMastery = {
      "course-a": {
        极限计算: {
          key: "极限计算",
          title: "极限计算",
          mastery: Number.NaN,
          attempts: 3,
          correct: 1,
        },
        导数: {
          key: "导数",
          title: "导数",
          mastery: Number.POSITIVE_INFINITY,
          attempts: 1,
          correct: 0,
          intervalDays: Number.NaN,
          due: "not-a-date",
        },
      },
    };
    await writeFile(path.join(directory, "workspace.json"), JSON.stringify(raw), "utf8");
    const state = await getWorkspace();
    const repaired = state.knowledgeMastery["course-a"];
    // mastery 收敛为 0（未知=偏弱），attempts/correct 事实保留。
    assert.equal(repaired.极限计算.mastery, 0);
    assert.equal(repaired.极限计算.attempts, 3);
    assert.equal(repaired.极限计算.correct, 1);
    // 非法 SRS 字段被丢弃，due 无效丢弃。
    assert.equal(repaired.导数.intervalDays, undefined);
    assert.equal(repaired.导数.due, undefined);
    // 修复后的状态通过审计。
    const issues = validateWorkspaceInvariants(state);
    assert.deepEqual(
      issues.filter((issue) => issue.severity === "error"),
      [],
    );
  });
});

// ── backup → corrupt → restore ───────────────────────────────────────

test("迁移备份可恢复：v1 → 当前（含备份）→ 用备份回滚 → 再次迁移成功", async () => {
  await withTempDir(async (directory) => {
    const v1 = cleanWorkspace();
    v1.version = 1;
    // v1 结构：无 knowledgeMastery / practiceSessions（迁移器负责补）。
    delete (v1 as Record<string, unknown>).knowledgeMastery;
    delete (v1 as Record<string, unknown>).practiceSessions;
    await writeFile(path.join(directory, "workspace.json"), JSON.stringify(v1), "utf8");
    const migrated = await getWorkspace();
    assert.equal(migrated.version, WORKSPACE_SCHEMA_VERSION);
    const backupRaw = await readFile(path.join(directory, "workspace.v1.bak.json"), "utf8");
    assert.equal(JSON.parse(backupRaw).version, 1);
    // 用备份「回滚」：把 v1 内容写回主文件 → 再次读取会重新迁移成功。
    await writeFile(path.join(directory, "workspace.json"), backupRaw, "utf8");
    const restored = await getWorkspace();
    assert.equal(restored.version, WORKSPACE_SCHEMA_VERSION);
    assert.equal(restored.courses.length, 1);
    assert.equal(restored.courses[0].name, "高等数学");
  });
});

test("export → import 往返：数据等价；import 失败不覆盖现有 workspace", async () => {
  await withTempDir(async (directory) => {
    const seeded = cleanWorkspace() as Record<string, unknown>;
    seeded.tasks = [
      {
        id: "t1",
        courseId: "course-a",
        date: TODAY,
        start: "18:30",
        duration: 45,
        title: "复习",
        type: "复习",
        status: "待完成",
        reason: "",
      },
    ];
    await writeFile(path.join(directory, "workspace.json"), JSON.stringify(seeded), "utf8");
    const exported = await exportWorkspaceData();
    // 往返：导入到另一个空目录。
    await withTempDir(async (other) => {
      const imported = await importWorkspaceData(JSON.parse(JSON.stringify(exported)));
      assert.equal(imported.workspace.courses.length, 1);
      assert.equal(imported.workspace.tasks.length, 1);
      assert.equal((await readFile(path.join(other, "workspace.json"), "utf8")).length > 10, true);
    });
    // 失败导入（结构非法）不覆盖现有数据。
    await assert.rejects(() => importWorkspaceData({ version: 2, courses: "not-an-array" }));
    const after = await getWorkspace();
    assert.equal(after.courses.length, 1);
    assert.equal(after.tasks.length, 1);
  });
});

test("损坏文件：getWorkspace 诚实失败（不静默清空），文件原样保留可手工恢复", async () => {
  await withTempDir(async (directory) => {
    const good = JSON.stringify(cleanWorkspace());
    await writeFile(path.join(directory, "workspace.json"), good, "utf8");
    await writeFile(path.join(directory, "workspace.json"), "{corrupted!!", "utf8");
    await assert.rejects(() => getWorkspace(), /格式无效|JSON/);
    // 文件未被改动（失败不写半成品）。
    const raw = await readFile(path.join(directory, "workspace.json"), "utf8");
    assert.equal(raw, "{corrupted!!");
    // 手工恢复后可正常读取。
    await writeFile(path.join(directory, "workspace.json"), good, "utf8");
    const state = await getWorkspace();
    assert.equal(state.courses.length, 1);
  });
});

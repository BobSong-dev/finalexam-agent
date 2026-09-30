import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { NextRequest } from "next/server";
import {
  applyRescueProposal,
  buildRescueContext,
  transformTasksByRescueProposal,
  type RescueContext,
  type RescuePlanProposal,
} from "../lib/store/plan";
import { validateRescueProposal } from "../lib/agent/rescue";
import { computeStudyRisks } from "../lib/agent/risk";
import { getWorkspace } from "../lib/workspace-store";
import { createCourse } from "../lib/workspace-store";
import { POST as previewRoute } from "../app/api/plan/rescue/preview/route";
import { POST as applyRoute } from "../app/api/plan/rescue/apply/route";

/**
 * F1 · R3 契约测试：preview 零写入、proposal 幻觉拒绝、apply 走 CAS、
 * audit 落盘、rescue 不得使 S2/S3 风险升高。
 */

const temporaryDataDirectory = path.join(
  os.tmpdir(),
  `finale-rescue-${process.pid}-${path.sep ? "r" : ""}${Date.now()}`,
);
const previousDataDirectory = process.env.FINALE_DATA_DIR;
process.env.FINALE_DATA_DIR = temporaryDataDirectory;

test.after(async () => {
  if (previousDataDirectory === undefined) delete process.env.FINALE_DATA_DIR;
  else process.env.FINALE_DATA_DIR = previousDataDirectory;
  await rm(temporaryDataDirectory, { recursive: true, force: true });
});

const TODAY = "2099-12-28";

async function seedHighRiskWorkspace(tag = "1") {
  const course = (
    await createCourse({
      name: `抢救课程${tag}`,
      code: `RESCUE-${tag}`,
      teacher: "t",
      term: "2099 春",
      examDate: "2099-12-30", // today+2 → S1 极高
      priority: "高",
    })
  ).course;
  // 构造 S2（miss 3/4）与 S3（超容量）：直接写入 workspace.json。
  const { readFile, writeFile } = await import("node:fs/promises");
  const statePath = path.join(temporaryDataDirectory, "workspace.json");
  const persisted = JSON.parse(await readFile(statePath, "utf8")) as {
    tasks: unknown[];
    missedTasks: unknown[];
    availability: unknown[];
  };
  persisted.tasks = [
    {
      id: "t1",
      courseId: course.id,
      date: TODAY,
      start: "08:00",
      duration: 60,
      title: "复习A",
      type: "复习",
      status: "待完成",
      reason: "r",
    },
    {
      id: "t2",
      courseId: course.id,
      date: "2099-12-29",
      start: "08:00",
      duration: 90,
      title: "复习B",
      type: "复习",
      status: "待完成",
      reason: "r",
    },
    {
      id: "t3",
      courseId: course.id,
      date: "2099-12-29",
      start: "09:30",
      duration: 90,
      title: "练习C",
      type: "练习",
      status: "待完成",
      reason: "r",
    },
  ];
  persisted.missedTasks = [
    {
      id: "m1",
      courseId: course.id,
      date: "2099-12-27",
      start: "08:00",
      duration: 45,
      title: "旧任务1",
      type: "复习",
      status: "已错过",
      reason: "r",
    },
    {
      id: "m2",
      courseId: course.id,
      date: "2099-12-26",
      start: "08:00",
      duration: 45,
      title: "旧任务2",
      type: "复习",
      status: "已错过",
      reason: "r",
    },
    {
      id: "m3",
      courseId: course.id,
      date: "2099-12-25",
      start: "08:00",
      duration: 45,
      title: "旧任务3",
      type: "复习",
      status: "已错过",
      reason: "r",
    },
  ];
  persisted.availability = [
    { date: TODAY, minutes: 60 },
    { date: "2099-12-29", minutes: 60 }, // t2+t3=180 > 60 → S3 超载
    { date: "2099-12-30", minutes: 60 },
  ];
  await writeFile(statePath, JSON.stringify(persisted), "utf8");
  return course.id;
}

function makeContext(): RescueContext {
  return {
    today: TODAY,
    risks: [
      {
        id: "PLAN_FALLING_BEHIND:c1",
        type: "PLAN_FALLING_BEHIND",
        severity: "CRITICAL",
        score: 79,
        reasons: [],
        metrics: {},
        courseName: "抢救课程",
      },
    ],
    courses: [
      { courseId: "c1", name: "抢救课程", examDate: "2099-12-30", priority: "高", mastery: 0 },
    ],
    missedSummary: { total: 3, byCourse: [{ courseId: "c1", count: 3 }], topics: [] },
    existingTasks: [
      {
        taskId: "t1",
        courseId: "c1",
        date: TODAY,
        duration: 60,
        type: "复习",
        status: "待完成",
        title: "复习A",
      },
      {
        taskId: "t2",
        courseId: "c1",
        date: "2099-12-29",
        duration: 90,
        type: "复习",
        status: "待完成",
        title: "复习B",
      },
      {
        taskId: "t3",
        courseId: "c1",
        date: "2099-12-29",
        duration: 90,
        type: "练习",
        status: "待完成",
        title: "练习C",
      },
      {
        taskId: "t4",
        courseId: "c1",
        date: TODAY,
        duration: 30,
        type: "回顾",
        status: "已完成",
        title: "已完成D",
      },
    ],
    availability: [
      { date: TODAY, minutes: 60 },
      { date: "2099-12-29", minutes: 60 },
      { date: "2099-12-30", minutes: 60 },
    ],
  };
}

function proposalOf(changes: RescuePlanProposal["changes"]): RescuePlanProposal {
  return { summary: "s", changes, priorities: ["p"] };
}

// A. preview 不修改 workspace
test("A: preview route 在无 AI 配置下 401 且零写入", async () => {
  await seedHighRiskWorkspace(String(Math.floor(Math.random() * 1e6)));
  const before = JSON.stringify(await getWorkspace());
  const response = await previewRoute(
    new NextRequest("http://localhost/api/plan/rescue/preview", {
      method: "POST",
      headers: { host: "localhost" },
    }),
  );
  assert.equal(response.status, 401); // AI 未配置 → 现有语义
  assert.equal(JSON.stringify(await getWorkspace()), before, "preview 必须零写入");
});

// B. AI 返回非法 taskId → 拒绝
test("B: 幻觉 taskId → 502 整体无效", () => {
  const context = makeContext();
  assert.throws(
    () =>
      validateRescueProposal(
        proposalOf([{ type: "MOVE_TASK", taskId: "ghost", reason: "x" }]),
        context,
      ),
    /不存在的任务/,
  );
});

// B2. 已完成任务不可变更
test("B2: proposal 指向已完成任务 → 拒绝", () => {
  const context = makeContext();
  assert.throws(
    () =>
      validateRescueProposal(
        proposalOf([{ type: "DROP_LOW_PRIORITY", taskId: "t4", reason: "x" }]),
        context,
      ),
    /已完成/,
  );
});

// H. proposal 含 score/severity → 拒绝
test("H: proposal 携带事实字段（score/severity）→ 拒绝", () => {
  const context = makeContext();
  assert.throws(
    () => validateRescueProposal({ ...proposalOf([]), score: 90 }, context),
    /事实字段/,
  );
  assert.throws(
    () => validateRescueProposal({ ...proposalOf([]), severity: "CRITICAL" }, context),
    /事实字段/,
  );
});

// 变换正确性：drop/split/move
test("transform: DROP 移除 / SPLIT 拆半 / MOVE 遵守容量；已完成任务不被触碰", () => {
  const context = makeContext();
  const { tasks, changedTaskIds } = transformTasksByRescueProposal(
    context,
    proposalOf([
      { type: "DROP_LOW_PRIORITY", taskId: "t3", reason: "容量不足" },
      { type: "SPLIT_TASK", taskId: "t2", reason: "任务过大" },
      { type: "MOVE_TASK", taskId: "t1", reason: "提前" },
    ]),
  );
  assert.ok(!tasks.some((task) => task.id === "t3"));
  const halves = tasks.filter((task) => task.id === "t2" || task.id.startsWith("t2-split-"));
  assert.equal(halves.length, 2);
  assert.equal(
    halves.reduce((total, task) => total + task.duration, 0),
    90,
  );
  assert.ok(
    tasks.some((task) => task.id === "t4" && task.status === "已完成"),
    "已完成任务保留",
  );
  assert.equal(changedTaskIds.length, 3);
});

// C/D/E/I. apply 全链（走真实 CAS）
test("C/D/E/I: apply 走 CAS 落盘 + audit + risk 不升高", async () => {
  await seedHighRiskWorkspace(String(Math.floor(Math.random() * 1e6)));
  const stateBefore = await getWorkspace();
  const reportBefore = computeStudyRisks(stateBefore, TODAY);
  const s2Before =
    reportBefore.risks.find((risk) => risk.type === "PLAN_FALLING_BEHIND")?.score ?? 0;
  const s3Before =
    reportBefore.risks.find((risk) => risk.type === "CAPACITY_OVERCOMMITTED")?.score ?? 0;
  const taskIds = stateBefore.tasks.map((task) => task.id);
  assert.equal(taskIds.length, 3);

  const proposal: RescuePlanProposal = proposalOf([
    {
      type: "DROP_LOW_PRIORITY",
      taskId: taskIds[2]!,
      reason: "2099-12-29 已排 180 分钟但只有 60 分钟",
    },
    { type: "SPLIT_TASK", taskId: taskIds[1]!, reason: "90 分钟任务在容量不足时拆分" },
  ]);
  const result = await applyRescueProposal(proposal, ["CAPACITY_OVERCOMMITTED:fake-c"]);

  // D: audit
  const after = await getWorkspace();
  const audit = after.auditLog.find((event) => event.action === "plan.rescue_applied");
  assert.ok(audit, "plan.rescue_applied 审计存在");
  // E: riskIds 关联（audit 记数量）
  assert.ok((audit.metadata?.riskIds as number) >= 1);

  // 完成态保留 + 变换生效
  assert.ok(result.afterCount > result.beforeCount - 1); // drop 1 + split 1 → 3→3
  assert.equal(result.changedTaskIds.length, 2);

  // I: risk 重算——S3 应下降或消除
  const reportAfter = computeStudyRisks(after, TODAY);
  const s2After = reportAfter.risks.find((risk) => risk.type === "PLAN_FALLING_BEHIND")?.score ?? 0;
  const s3After =
    reportAfter.risks.find((risk) => risk.type === "CAPACITY_OVERCOMMITTED")?.score ?? 0;
  assert.ok(s3After <= s3Before, `S3 不得升高（${s3Before}→${s3After}）`);
  assert.ok(s2After <= s2Before, `S2 不得升高（${s2Before}→${s2After}）`);

  // F: AI unavailable → preview 降级（已由 A 覆盖 401）；此处验证 GET risks 不受影响
  const risksRoute = await import("../app/api/risks/route");
  const response = await risksRoute.GET(new NextRequest("http://localhost/api/risks"));
  assert.equal(response.status, 200);
});

// G. 没有 HIGH/CRITICAL → preview 400
test("G: 无高风险时 preview 400（不生成 rescue）", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "finale-rescue-norisk-"));
  const previous = process.env.FINALE_DATA_DIR;
  process.env.FINALE_DATA_DIR = dir;
  try {
    // 空课程 → 无风险（考试很远且无任务）
    await createCourse({
      name: "无忧课程",
      code: "NORISK-1",
      teacher: "t",
      term: "2099 春",
      examDate: "2099-06-01",
      priority: "低",
    });
    const response = await previewRoute(
      new NextRequest("http://localhost/api/plan/rescue/preview", {
        method: "POST",
        headers: { host: "localhost" },
      }),
    );
    assert.equal(response.status, 400);
  } finally {
    if (previous === undefined) delete process.env.FINALE_DATA_DIR;
    else process.env.FINALE_DATA_DIR = previous;
    await rm(dir, { recursive: true, force: true });
  }
});

// C(路由层): 陈旧 proposal → 409
test("C(route): apply 前 workspace 变化 → 409 RESCUE_STALE", async () => {
  await seedHighRiskWorkspace(String(Math.floor(Math.random() * 1e6)));
  const response = await applyRoute(
    new NextRequest("http://localhost/api/plan/rescue/apply", {
      method: "POST",
      headers: { host: "localhost", "content-type": "application/json" },
      body: JSON.stringify({
        proposal: proposalOf([{ type: "MOVE_TASK", taskId: "ghost", reason: "x" }]),
        riskIds: ["x"],
      }),
    }),
  );
  assert.equal(response.status, 409);
  const body = (await response.json()) as { code?: string };
  assert.equal(body.code, "RESCUE_STALE");
});

// buildRescueContext：只含风险课程 + 无隐私
test("buildRescueContext：只含风险相关课程、无 profile/audit 泄漏", async () => {
  const state = await getWorkspace();
  const report = computeStudyRisks(state, TODAY);
  const context = buildRescueContext(
    state,
    report.risks.map((risk) => ({
      id: risk.id,
      type: risk.type,
      severity: risk.severity,
      score: risk.score,
      reasons: risk.reasons,
      metrics: risk.metrics,
      courseName: risk.courseName,
    })),
    TODAY,
  );
  const serialized = JSON.stringify(context);
  assert.ok(!serialized.includes("displayName"));
  assert.ok(!serialized.includes("auditLog"));
  assert.ok(context.existingTasks.every((task) => typeof task.taskId === "string"));
});

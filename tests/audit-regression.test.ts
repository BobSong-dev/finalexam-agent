import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, readFile, utimes } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { NextRequest } from "next/server";
import { PATCH } from "../app/api/workspace/route";
import { POST as submit } from "../app/api/assessments/submit/route";
import {
  addDaysToDateOnly,
  emptyWorkspace,
  getStatePath,
  getUploadsDirectory,
  mutateWorkspace,
  workspaceToday,
} from "../lib/store/core";
import { getCurrentWorkspace } from "../lib/store/scheduling";
import { applyRescueProposal } from "../lib/store/plan";
import {
  getProcessingSnapshot,
  createCourse,
  createPracticeSession,
  getWorkspace,
  recordPractice,
  beginPlanGeneration,
  replacePlanWithGeneratedPlan,
  setInsightHidden,
  importWorkspaceData,
  storeUploadedMaterial,
  sweepOrphanUploads,
  getStoredMaterialFileReference,
  toPublicWorkspace,
  setQuestionAnswerOverride,
} from "../lib/workspace-store";
import { buildAdaptivePlan, materializeAiPlan, isCapacityRespected } from "../lib/plan-engine";
import { aiPool } from "../lib/runtime-capacity";

const today = workspaceToday(emptyWorkspace());
const day = (n: number) => addDaysToDateOnly(today, n);
const previous = process.env.FINALE_DATA_DIR;
let dir: string;
test.beforeEach(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), "finale-regression-"));
  process.env.FINALE_DATA_DIR = dir;
});
test.afterEach(async () => {
  if (previous === undefined) delete process.env.FINALE_DATA_DIR;
  else process.env.FINALE_DATA_DIR = previous;
  await rm(dir, { recursive: true, force: true });
});

async function seed(term = "春") {
  const { course } = await createCourse({
    name: "数学" + term,
    teacher: "老师",
    code: "M101",
    term,
    priority: "中",
    examDate: day(30),
  });
  await mutateWorkspace((s) => {
    s.insights.push({
      id: term,
      courseId: course.id,
      title: "极限",
      frequency: 1,
      importance: 4,
      trend: "高频",
      mastery: 0,
      summary: "",
      sources: [],
    });
    s.questions.push({
      id: term,
      courseId: course.id,
      type: "填空",
      prompt: "极限",
      answer: "1",
      explanation: "",
      knowledge: "极限",
      source: "test",
    });
  });
  return course;
}

test("导入前备份保护旧文件，清扫后可恢复，缺失附件和损坏快照均不覆盖原文件", async () => {
  const course = await seed();
  const { material } = await storeUploadedMaterial(
    course.id,
    new File(["%PDF-1.4\n"], "paper.pdf"),
  );
  const file = path.join(getUploadsDirectory(), material.objectKey);
  const old = new Date(Date.now() - 600_000);
  await utimes(file, old, old);
  const original = JSON.parse(await readFile(getStatePath(), "utf8"));
  await rm(getStatePath());
  assert.equal(await sweepOrphanUploads(), 0);
  await importWorkspaceData(original);
  const result = await importWorkspaceData(emptyWorkspace());
  await sweepOrphanUploads();
  const backup = JSON.parse(await readFile(result.backupPath, "utf8"));
  await importWorkspaceData(backup);
  assert.equal((await getStoredMaterialFileReference(material.id)).filePath, file);
  const before = await readFile(getStatePath(), "utf8");
  for (const patch of [
    { questions: [null] },
    { courses: [null] },
    { tasks: [{}] },
    { assessmentAttempts: [{}] },
    { insights: [...backup.insights, ...backup.insights] },
    { materials: [{ ...material, sha256: "0".repeat(64) }] },
  ]) {
    await assert.rejects(importWorkspaceData({ ...backup, ...patch }));
    assert.equal(await readFile(getStatePath(), "utf8"), before);
  }
  await rm(file);
  await assert.rejects(importWorkspaceData(backup), /缺失/);
  assert.equal(await readFile(getStatePath(), "utf8"), before);
});

test("200 轮长答案历史不会进入进度轮询或首屏数据", async () => {
  const course = await seed();
  const answer = "积分".repeat(600);
  await mutateWorkspace((s) => {
    s.assessmentAttempts = Array.from({ length: 200 }, (_, i) => ({
      id: String(i),
      courseId: course.id,
      questionIds: ["春"],
      answers: { 春: answer },
      items: [
        {
          questionId: "春",
          knowledgeKey: "极限",
          knowledge: "极限",
          prompt: "极限",
          answer,
          grade: "wrong",
        },
      ],
      correct: 0,
      total: 1,
      graded: 1,
      score: 0,
      createdAt: new Date().toISOString(),
    }));
  });
  const s = await getWorkspace();
  const bytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value));
  assert.ok(bytes(s) > 1024 * 1024);
  const view = toPublicWorkspace(s);
  assert.ok(bytes(view) < bytes(s) / 10);
  assert.equal(view.assessmentAttempts[0]?.items[0]?.answered, true);
  assert.ok(bytes(await getProcessingSnapshot()) < 1024);
});

test("重分析复用题号时旧会话失效，不能污染掌握度", async () => {
  const course = await seed();
  const { session } = await createPracticeSession({ courseId: course.id });
  await mutateWorkspace((s) => {
    s.questions[0]!.prompt = "积分";
  });
  await assert.rejects(
    recordPractice({ courseId: course.id, sessionId: session.id, answers: { 春: "1" } }),
    /题库已更新/,
  );
  assert.deepEqual((await getWorkspace()).knowledgeMastery, {});
});

test("错题重排时保留来源完成状态，新增错题任务独立待完成", async () => {
  const c = await seed();
  const task = await mutateWorkspace((s) => {
    const t = s.tasks[0]!;
    Object.assign(t, { type: "回顾", title: "间隔复习", knowledge: "极限" });
    return t;
  });
  const { session } = await createPracticeSession({
    courseId: c.id,
    knowledge: "极限",
    taskId: task.id,
  });
  const { workspace: s } = await recordPractice({
    sessionId: session.id,
    courseId: c.id,
    answers: { 春: "错" },
  });
  assert.equal(s.tasks.find((t) => t.id === task.id)?.status, "已完成");
  const retry = s.tasks.find((t) => t.title.includes("重练错题"));
  assert.equal(retry?.status, "待完成");
  assert.notEqual(retry?.id, task.id);
  assert.ok(isCapacityRespected(s.tasks, s.availability));
});

test("同名考点及同代码不同学期课程独立，排期与抽题使用一致的可见性", async () => {
  const a = await seed(),
    b = await seed("秋");
  await setInsightHidden("春", true);
  assert.equal((await createPracticeSession({ courseId: b.id })).questions.length, 1);
  await assert.rejects(createPracticeSession({ courseId: a.id }));
  const reservation = await beginPlanGeneration();
  const { context } = reservation;
  assert.equal(context.aiCourses[0]?.insights.length, 0);
  assert.equal(context.aiCourses[1]?.insights.length, 1);
  const tasks = materializeAiPlan(
    context.aiCourses.map((c) => ({
      courseCode: c.code,
      date: today,
      focus: "极限",
      reason: "",
      type: "练习",
      durationMinutes: 30,
    })),
    context.courses,
    context.availability,
  );
  assert.deepEqual(
    tasks.map((t) => t.courseId),
    [a.id, b.id],
  );
  const saved = await replacePlanWithGeneratedPlan(tasks, reservation);
  assert.deepEqual(
    saved.tasks.map((t) => t.courseId),
    [b.id],
  );
});

test("AI 计划中同名错题按课程分别补排", async () => {
  const a = await seed(),
    b = await seed("秋");
  await mutateWorkspace((s) => {
    s.planSource = "ai";
    s.tasks = [{ ...s.tasks[0]!, duration: 30 }];
  });
  for (const [course, key] of [
    [a, "春"],
    [b, "秋"],
  ] as const) {
    const { session } = await createPracticeSession({ courseId: course.id });
    await recordPractice({ courseId: course.id, sessionId: session.id, answers: { [key]: "错" } });
  }
  const s = await getWorkspace();
  const times = s.tasks.map((t) => t.date + " " + t.start);
  assert.deepEqual(times, [...times].sort());
  assert.deepEqual(
    new Set(s.tasks.filter((t) => t.reviewKind === "missed").map((t) => t.courseId)),
    new Set([a.id, b.id]),
  );
  assert.ok(isCapacityRespected(s.tasks, s.availability));
});

test("滚动过期排期，跨午夜任务位于次日，AI 及本地排期都尊重容量", async () => {
  await seed();
  await seed("秋");
  await mutateWorkspace((s) => {
    s.availability.forEach((a, i) => (a.date = day(i - 8)));
    s.tasks[0]!.date = day(-8);
  });
  const s = await getCurrentWorkspace();
  assert.equal(s.availability[0]?.date, today);
  assert.ok(s.missedTasks.length);
  const { context } = await beginPlanGeneration();
  const local = buildAdaptivePlan({
    courses: s.courses,
    availability: s.availability,
    fromDate: today,
    dayStartMinutes: 1410,
  });
  const ai = materializeAiPlan(
    context.aiCourses.map((c) => ({
      courseCode: c.code,
      date: today,
      focus: "极限",
      type: "练习",
      durationMinutes: 60,
      reason: "",
    })),
    s.courses,
    s.availability,
    1410,
  );
  for (const tasks of [local, ai]) {
    assert.equal(tasks[1]?.start, "00:30");
    assert.equal(tasks[1]?.date, day(1));
    assert.ok(isCapacityRespected(tasks, s.availability));
  }
});

test("抢救只变更指定任务，保留已完成任务的时间、理由和状态，拒绝过期预览", async () => {
  await seed();
  const first = await mutateWorkspace((s) => {
    Object.assign(s.tasks[0]!, {
      start: "20:00",
      status: "已完成",
      reason: "保留",
      intent: "practice",
    });
    return s.tasks[0]!;
  });
  const before = await getWorkspace();
  const proposal = {
    summary: "减负",
    priorities: ["A"],
    changes: [{ type: "DROP_LOW_PRIORITY" as const, taskId: before.tasks[1]!.id, reason: "减负" }],
  };
  await applyRescueProposal(proposal, [], before.revision);
  assert.deepEqual((await getWorkspace()).tasks[0], first);
  await assert.rejects(applyRescueProposal(proposal, [], before.revision), /已变化/);
});

test("通知 PATCH 真正持久化，公开工作区不含会话、日历哈希及未知字段", async () => {
  const prefs = { dailyDigest: true, weeklyDigest: true, riskAlerts: false };
  const response = await PATCH(
    new NextRequest("http://localhost/api/workspace", {
      method: "PATCH",
      headers: { origin: "http://localhost", "content-type": "application/json" },
      body: JSON.stringify({ learningNotifications: prefs }),
    }),
  );
  assert.equal(response.status, 200);
  const s = await getWorkspace();
  assert.deepEqual(s.profile.learningNotifications, prefs);
  Object.assign(s, { calendarToken: { tokenHash: "f".repeat(64) }, unexpected: "private" });
  const view = toPublicWorkspace(s);
  for (const key of [
    "calendarToken",
    "practiceSessions",
    "unexpected",
    "otpChallenges",
    "auditLog",
    "tutorThreads",
  ])
    assert.ok(!(key in view));
});

test("简答判分采用订正值，重复提交不会再次调用模型，增强任务不阻塞提交", async () => {
  const c = await seed();
  await mutateWorkspace((s) => {
    s.questions[0]!.type = "简答";
  });
  await setQuestionAnswerOverride("春", "订正答案");
  const { session } = await createPracticeSession({ courseId: c.id });
  const grading: string[] = [];
  const original = global.fetch;
  let resume!: () => void;
  const gate = new Promise<void>((resolve) => {
    resume = resolve;
  });
  global.fetch = async (_url, options) => {
    const body = String(options?.body);
    if (body.includes("finale_free_text_grading")) grading.push(body);
    else await gate;
    return Response.json({ error: { message: "mock" } }, { status: 400 });
  };
  const send = () =>
    submit(
      new NextRequest("http://localhost/api/assessments/submit", {
        method: "POST",
        headers: {
          origin: "http://localhost",
          "content-type": "application/json",
          "x-openai-api-key": "mock",
          "x-openai-model": "gpt-5-mini",
        },
        body: JSON.stringify({ courseId: c.id, sessionId: session.id, answers: { 春: "提交" } }),
      }),
    );
  try {
    const first = await send();
    assert.equal(first.status, 200);
    assert.ok((await first.json()).feedbackAttemptId);
    assert.equal((await send()).status, 409);
    assert.equal(grading.length, 1);
    assert.ok(grading[0]!.includes("订正答案"));
  } finally {
    resume();
    for (let n = 0; n < 100 && aiPool().activeCount; n++)
      await new Promise((r) => setTimeout(r, 10));
    global.fetch = original;
  }
});

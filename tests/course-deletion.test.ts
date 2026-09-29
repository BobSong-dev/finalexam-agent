import assert from "node:assert/strict";
import { execFile as execFileCallback } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFile, readdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import test from "node:test";
import type { CourseSynthesis, DocumentAnalysis } from "../lib/ai-types";
import {
  WorkspaceStoreError,
  beginMaterialAnalysis,
  createCourse,
  createCourseSynthesisSourceSnapshot,
  createPracticeSession,
  dateOnlyInTimeZone,
  deleteCourse,
  getWorkspace,
  rebuildPlan,
  recordPractice,
  recordProcessingFailure,
  saveCourseSynthesis,
  saveDocumentAnalysis,
  setInsightHidden,
  setQuestionAnswerOverride,
  storeUploadedMaterial,
  updateCourse,
} from "../lib/workspace-store";
import type { WorkspaceState } from "../lib/workspace-types";

const execFile = promisify(execFileCallback);
const temporaryDataDirectory = path.join(
  os.tmpdir(),
  `finale-course-deletion-${process.pid}-${randomUUID()}`,
);
const previousDataDirectory = process.env.FINALE_DATA_DIR;
const uploadsDirectory = path.join(temporaryDataDirectory, "uploads");

process.env.FINALE_DATA_DIR = temporaryDataDirectory;

test.after(async () => {
  if (previousDataDirectory === undefined) delete process.env.FINALE_DATA_DIR;
  else process.env.FINALE_DATA_DIR = previousDataDirectory;
  await rm(temporaryDataDirectory, { recursive: true, force: true });
});

function dayOffset(from: string, offset: number): string {
  const date = new Date(`${from}T00:00:00.000Z`);
  date.setUTCDate(date.getUTCDate() + offset);
  return date.toISOString().slice(0, 10);
}

async function readWorkspaceAfterRestart(): Promise<WorkspaceState> {
  const program = [
    'import { getWorkspace } from "./lib/workspace-store.ts";',
    "const workspace = await getWorkspace();",
    "process.stdout.write(JSON.stringify(workspace));",
  ].join("\n");
  const { stdout, stderr } = await execFile(
    process.execPath,
    ["--conditions=react-server", "--import", "tsx", "--input-type=module", "--eval", program],
    { cwd: process.cwd(), env: { ...process.env, FINALE_DATA_DIR: temporaryDataDirectory } },
  );
  assert.equal(stderr, "");
  return JSON.parse(stdout) as WorkspaceState;
}

function makeStudyFile(name: string): File {
  // 内容唯一：storeUploadedMaterial 会对同课程内相同 SHA-256 的上传返回 409。
  return new File([Buffer.from(`%PDF-1.4\n ${name} fixture ${randomUUID()}\n`, "utf8")], name, {
    type: "application/pdf",
  });
}

function analysisFixture(title: string, knowledge: string): DocumentAnalysis {
  return {
    documentTitle: title,
    materialKind: "试卷",
    pageCount: 2,
    summary: `${knowledge}是本卷核心考点。`,
    confidence: "high",
    keyPoints: [
      {
        id: "point-1",
        title: knowledge,
        importance: 5,
        evidence: { label: title, location: "第 1 页", quote: knowledge },
      },
    ],
    questionPatterns: [
      {
        title: `${knowledge}计算题`,
        type: "计算题",
        description: "按步骤求解。",
        evidence: { label: title, location: "第 1 页", quote: knowledge },
      },
    ],
    studyActions: ["完成三道变式题。"],
    generatedQuestions: [
      {
        id: "doc-q1",
        type: "单选",
        prompt: `关于「${knowledge}」下列说法正确的是？`,
        choices: ["A. 正确项", "B. 干扰一", "C. 干扰二", "D. 干扰三"],
        answer: "A",
        explanation: knowledge,
        knowledge,
        sourceLocation: "第 1 页",
      },
    ],
    warnings: [],
  };
}

const synthesisA: CourseSynthesis = {
  summary: "课程 A 综合结论。",
  highFrequencyPoints: [
    {
      id: "synthesis-point-1",
      title: "线性微分方程的求解步骤",
      frequency: 1,
      priority: 30,
      trend: "高频",
      sources: ["综合来源"],
      summary: "先解齐次再取特解。",
    },
  ],
  recommendedStudyActions: ["先做齐次方程练习。"],
  generatedQuestions: [
    {
      id: "course-q1",
      type: "填空",
      prompt: "一阶线性微分方程的通解等于齐次通解与____之和。",
      choices: [],
      answer: "特解",
      explanation: "标准结构。",
      knowledge: "线性微分方程的求解步骤",
      sourceLocation: "课程综合",
    },
  ],
  warnings: [],
};

interface Seed {
  courseAId: string;
  courseBId: string;
  courseCId: string;
  materialA1Id: string;
  materialA2Id: string;
  materialB1Id: string;
  questionA1Id: string;
  insightA1Id: string;
  practiceSessionAId: string;
  attemptId: string;
}

async function buildSeed(): Promise<Seed> {
  const suffix = randomUUID().slice(0, 8);
  const courseA = (
    await createCourse({
      name: "删除测试课程 A",
      code: `CA-${suffix}`,
      teacher: "张老师",
      term: "2026 秋",
      examDate: "2099-12-30",
      priority: "高",
    })
  ).course;
  const courseB = (
    await createCourse({
      name: "保留课程 B",
      // 与 C 同课码：updateCourse 的 409 重复守护需要同课码才可能撞车。
      code: "DUP-CODE",
      teacher: "王老师",
      term: "2026 秋",
      examDate: "2099-12-30",
      priority: "中",
    })
  ).course;
  const courseC = (
    await createCourse({
      name: "空课程 C",
      code: "DUP-CODE",
      teacher: "李老师",
      term: "2027 春",
      examDate: "2099-12-30",
      priority: "低",
    })
  ).course;

  const materialA1 = (await storeUploadedMaterial(courseA.id, makeStudyFile("a1.pdf"))).material;
  const runA1 = await beginMaterialAnalysis(materialA1.id);
  await saveDocumentAnalysis(
    materialA1.id,
    analysisFixture("课程A试卷.pdf", "线性微分方程的求解步骤"),
    runA1.runId,
  );
  const materialA2 = (await storeUploadedMaterial(courseA.id, makeStudyFile("a2.pdf"))).material;
  const materialB1 = (await storeUploadedMaterial(courseB.id, makeStudyFile("b1.pdf"))).material;
  const runB1 = await beginMaterialAnalysis(materialB1.id);
  await saveDocumentAnalysis(
    materialB1.id,
    analysisFixture("课程B试卷.pdf", "哈希表的冲突处理"),
    runB1.runId,
  );

  const snapshot = createCourseSynthesisSourceSnapshot(await getWorkspace(), courseA.id);
  await saveCourseSynthesis(courseA.id, synthesisA, snapshot);

  const state = await getWorkspace();
  const questionA1 = state.questions.find((item) => item.courseId === courseA.id);
  assert.ok(questionA1);
  const attempt = await recordPractice(courseA.id, { [questionA1.id]: "A" });
  // 先建练习会话（池子还可见），再隐藏考点：隐藏考点会把对应题目从练习池过滤。
  const session = await createPracticeSession({ courseId: courseA.id });
  const insightA1 = state.insights.find((item) => item.courseId === courseA.id);
  assert.ok(insightA1);
  await setInsightHidden(insightA1.id, true);
  await setQuestionAnswerOverride(questionA1.id, "B");
  await recordProcessingFailure({
    id: `analyze:${materialA1.id}`,
    type: "analyze",
    targetId: materialA1.id,
    message: "兼容网关不支持 Files 接口。",
  });
  await recordProcessingFailure({
    id: `synthesize:${courseA.id}`,
    type: "synthesize",
    targetId: courseA.id,
    message: "综合请求超时。",
  });

  // 构造真实的 missedTasks：复用现有测试（workspace-store.test.ts「past-day tasks」）的
  // 做法——直接向 workspace.json 注入过去日期的未完成任务，再触发重排，
  // 由 collectMissedTasksInState 把它们转为「已错过」。
  // （updateAvailability 的过去日期行不通：rebuildTasksInState 会把窗口滚动回今天起 7 天。）
  const today = dateOnlyInTimeZone("Asia/Shanghai");
  const yesterday = dayOffset(today, -1);
  const statePath = path.join(temporaryDataDirectory, "workspace.json");
  const persisted = JSON.parse(await readFile(statePath, "utf8")) as {
    tasks: Array<{
      id: string;
      courseId: string;
      date: string;
      start: string;
      duration: number;
      title: string;
      type: string;
      status: string;
      reason: string;
    }>;
  };
  persisted.tasks.push(
    {
      id: `missed-a-${randomUUID()}`,
      courseId: courseA.id,
      date: yesterday,
      start: "18:30",
      duration: 45,
      title: "A 的错过任务",
      type: "复习",
      status: "待完成",
      reason: "测试注入的旧任务",
    },
    {
      id: `missed-b-${randomUUID()}`,
      courseId: courseB.id,
      date: yesterday,
      start: "19:30",
      duration: 45,
      title: "B 的错过任务",
      type: "复习",
      status: "待完成",
      reason: "测试注入的旧任务",
    },
  );
  await writeFile(statePath, `${JSON.stringify(persisted)}\n`, "utf8");
  await rebuildPlan();
  const missed = (await getWorkspace()).missedTasks;
  assert.ok(
    missed.some((task) => task.courseId === courseA.id) &&
      missed.some((task) => task.courseId === courseB.id),
    "fixture 需要为 A/B 各生成至少一条错过任务",
  );

  return {
    courseAId: courseA.id,
    courseBId: courseB.id,
    courseCId: courseC.id,
    materialA1Id: materialA1.id,
    materialA2Id: materialA2.id,
    materialB1Id: materialB1.id,
    questionA1Id: questionA1.id,
    insightA1Id: insightA1.id,
    practiceSessionAId: session.session.id,
    attemptId: attempt.workspace.assessmentAttempts[0]?.id ?? "",
  };
}

let seed: Seed;

test("fixture：两课程工作区（A 带分析/综合/练习/错过任务/失败记录，B 带分析）", async () => {
  seed = await buildSeed();
  const state = await getWorkspace();
  assert.equal(state.courses.length, 3);
  assert.equal(state.materials.length, 3);
  assert.ok(state.documentAnalyses[seed.materialA1Id]);
  assert.ok(state.courseSyntheses[seed.courseAId]);
  assert.equal(state.assessmentAttempts.length, 1);
  assert.ok(Object.keys(state.knowledgeMastery[seed.courseAId] ?? {}).length > 0);
  assert.ok(
    (state.processingErrors ?? []).some((item) => item.id === `analyze:${seed.materialA1Id}`),
  );
  assert.ok(
    (state.processingErrors ?? []).some((item) => item.id === `synthesize:${seed.courseAId}`),
  );
});

test("updateCourse 正常更新：字段生效、计划重排、练习数据不受影响", async () => {
  // 防止的数据事故：更新课程时误改/清空其他实体，或更新后计划仍按旧考试日期排期。
  const before = await getWorkspace();
  const masteryBefore = JSON.stringify(before.knowledgeMastery[seed.courseAId]);
  const updated = await updateCourse(seed.courseAId, {
    name: "改名后的课程 A",
    priority: "低",
    examDate: dayOffset(dateOnlyInTimeZone("Asia/Shanghai"), 2),
  });
  const course = updated.courses.find((item) => item.id === seed.courseAId);
  assert.ok(course);
  assert.equal(course.name, "改名后的课程 A");
  assert.equal(course.priority, "低");
  assert.equal(course.code, before.courses.find((item) => item.id === seed.courseAId)?.code);
  // 考试临近 → 任务重排为考前冲刺阶段；自动重排必须诚实标记为本地排期。
  assert.ok(updated.tasks.length > 0);
  assert.ok(updated.tasks.some((task) => task.title.includes("考前冲刺")));
  assert.equal(updated.planSource, "schedule");
  // 更新课程绝不能触碰练习数据与分析数据。
  assert.equal(JSON.stringify(updated.knowledgeMastery[seed.courseAId]), masteryBefore);
  assert.equal(updated.assessmentAttempts.length, before.assessmentAttempts.length);
  assert.ok(updated.documentAnalyses[seed.materialA1Id]);
  // 其他课程完全不受影响。
  const courseB = updated.courses.find((item) => item.id === seed.courseBId);
  assert.equal(courseB?.name, "保留课程 B");
  // 审计留下 course.updated。
  assert.ok(
    updated.auditLog.some(
      (item) => item.action === "course.updated" && item.resource === seed.courseAId,
    ),
  );
});

test("updateCourse 校验失败与未知课程：不落盘、不改字段、不推进 updatedAt", async () => {
  // 防止的数据事故：失败的更新把半成品字段写进 workspace.json（更新是先改内存再校验，可能污染缓存）。
  const before = await getWorkspace();
  for (const patch of [
    { name: "   " },
    { examDate: "2026-02-30" },
    { examDate: "not-a-date" },
    { priority: "最重要" as unknown as "高" | "中" | "低" },
    { teacher: "" },
  ]) {
    await assert.rejects(
      updateCourse(seed.courseAId, patch),
      (error: unknown) => error instanceof WorkspaceStoreError && error.status === 400,
    );
  }
  await assert.rejects(
    updateCourse(`missing-${randomUUID()}`, { name: "任意" }),
    (error: unknown) => error instanceof WorkspaceStoreError && error.status === 404,
  );
  const after = await getWorkspace();
  assert.equal(after.updatedAt, before.updatedAt);
  const course = after.courses.find((item) => item.id === seed.courseAId);
  assert.equal(course?.name, "改名后的课程 A");
  assert.equal(course?.priority, "低");
});

test("updateCourse 同课码冲突返回 409 且整个更新被丢弃", async () => {
  // 防止的数据事故：重复守护失败时，前面的字段已经被改、只有守护在尾部生效，导致脏写。
  const before = await getWorkspace();
  const courseB = before.courses.find((item) => item.id === seed.courseBId);
  assert.ok(courseB);
  await assert.rejects(
    updateCourse(seed.courseCId, { teacher: courseB.teacher, term: courseB.term }),
    (error: unknown) => error instanceof WorkspaceStoreError && error.status === 409,
  );
  const after = await getWorkspace();
  assert.equal(after.updatedAt, before.updatedAt);
  const courseC = after.courses.find((item) => item.id === seed.courseCId);
  assert.equal(courseC?.teacher, "李老师");
  assert.equal(courseC?.term, "2027 春");
});

test("deleteCourse 级联清理：课程、资料、分析、综合、考点、题目、任务、练习历史", async () => {
  // 防止的数据事故：删除课程后残留孤儿分析/考点/题目，被下一门课的综合或练习意外引用。
  const before = await getWorkspace();
  const objectKeys = before.materials
    .filter((material) => material.courseId === seed.courseAId)
    .map((material) => material.objectKey);
  assert.equal(objectKeys.length, 2);

  const after = await deleteCourse(seed.courseAId);

  assert.ok(after.courses.some((item) => item.id === seed.courseBId));
  assert.ok(after.courses.some((item) => item.id === seed.courseCId));
  assert.ok(!after.courses.some((item) => item.id === seed.courseAId));
  // 资料：A 的两份全部移除，B 的保留。
  assert.deepEqual(
    after.materials.map((material) => material.id),
    [seed.materialB1Id],
  );
  // 上传文件从磁盘移除；B 的文件仍在。
  const remainingFiles = new Set(await readdir(uploadsDirectory));
  for (const key of objectKeys) assert.ok(!remainingFiles.has(key), `${key} 应已删除`);
  const b1 = before.materials.find((material) => material.id === seed.materialB1Id);
  assert.ok(b1 && remainingFiles.has(b1.objectKey));
  // 分析与综合：A 的 documentAnalyses/courseSyntheses 清空，B1 的保留。
  assert.ok(after.documentAnalyses[seed.materialB1Id]);
  assert.equal(after.documentAnalyses[seed.materialA1Id], undefined);
  assert.equal(after.documentAnalyses[seed.materialA2Id], undefined);
  assert.equal(after.courseSyntheses[seed.courseAId], undefined);
  // 考点与题目：不存在任何 courseId=A 的残留；B 的保留。
  assert.equal(after.insights.filter((item) => item.courseId === seed.courseAId).length, 0);
  assert.equal(after.questions.filter((item) => item.courseId === seed.courseAId).length, 0);
  assert.ok(after.insights.some((item) => item.courseId === seed.courseBId));
  assert.ok(after.questions.some((item) => item.courseId === seed.courseBId));
  // 任务：A 的任务全部消失，B 的保留；练习历史按当前契约随课程级联删除。
  assert.equal(after.tasks.filter((task) => task.courseId === seed.courseAId).length, 0);
  assert.ok(after.tasks.some((task) => task.courseId === seed.courseBId));
  assert.ok(!after.assessmentAttempts.some((attempt) => attempt.id === seed.attemptId));
  assert.ok(!after.assessmentAttempts.some((attempt) => attempt.courseId === seed.courseAId));
  // 审计记录删除事件与资料数量。
  const audit = after.auditLog.find(
    (item) => item.action === "course.deleted" && item.resource === seed.courseAId,
  );
  assert.ok(audit);
  assert.equal(audit.metadata?.materials, 2);
});

test("deleteCourse 孤儿状态清理：B 完好；A 的掌握度/会话/错过任务/覆盖键/失败记录全部移除", async () => {
  // 防止的数据事故：删除课程后留下永远无法被引用的孤儿状态——
  // 错过任务计数误导用户、失败记录污染分析页、掌握度桶与覆盖键变成死数据。
  const after = await getWorkspace();
  // B 的完整学习数据不受牵连。
  assert.ok(after.documentAnalyses[seed.materialB1Id]);
  assert.ok(after.insights.some((item) => item.courseId === seed.courseBId));
  assert.ok(after.tasks.some((task) => task.courseId === seed.courseBId));
  assert.ok(after.missedTasks.some((task) => task.courseId === seed.courseBId));
  // A 的孤儿状态全部随课程清理：
  // 1) 掌握度桶（attempts 已级联，桶再无引用者；新课程是新 UUID，永不复挂）。
  assert.equal(after.knowledgeMastery[seed.courseAId], undefined);
  // 2) 错过任务（rescheduleMissedTasks 对已删课程永远跳过，留着只会虚增总览计数）。
  assert.ok(!after.missedTasks.some((task) => task.courseId === seed.courseAId));
  // 3) 未消费的练习会话（提交第一步就会 404）。
  assert.ok(!after.practiceSessions.some((item) => item.id === seed.practiceSessionAId));
  // 4) 该课资料与综合的后台失败记录（不再有资料卡/综合入口可以消化它们）。
  assert.ok(
    !(after.processingErrors ?? []).some((item) => item.id === `analyze:${seed.materialA1Id}`),
  );
  assert.ok(
    !(after.processingErrors ?? []).some((item) => item.id === `synthesize:${seed.courseAId}`),
  );
  // 5) 用户级覆盖键（课程 id 永不复用，死键；资料删除路径则保留以延续同 id 再生语义）。
  assert.ok(!(after.hiddenInsights ?? []).includes(seed.insightA1Id));
  assert.equal(after.answerOverrides?.[seed.questionA1Id], undefined);
  // 清理无副作用：剩余课程的练习与排期照常工作。
  const questionB = after.questions.find((item) => item.courseId === seed.courseBId);
  assert.ok(questionB);
  const practice = await recordPractice(seed.courseBId, { [questionB.id]: "A" });
  assert.equal(practice.correct, 1);
});

test("deleteCourse 后重启重载：删除与保留都持久化，无实体复活", async () => {
  // 防止的数据事故：删除只改了进程内缓存，重启后旧状态（含已删课程与其文件引用）复活。
  const reloaded = await readWorkspaceAfterRestart();
  assert.ok(!reloaded.courses.some((item) => item.id === seed.courseAId));
  assert.deepEqual(
    reloaded.materials.map((material) => material.id),
    [seed.materialB1Id],
  );
  assert.equal(reloaded.documentAnalyses[seed.materialA1Id], undefined);
  assert.equal(reloaded.courseSyntheses[seed.courseAId], undefined);
  // A 的练习历史已级联删除；「孤儿状态清理」用例给 B 补的练习记录仍在。
  assert.ok(!reloaded.assessmentAttempts.some((attempt) => attempt.courseId === seed.courseAId));
  assert.ok(reloaded.tasks.some((task) => task.courseId === seed.courseBId));
  // 孤儿清理同样持久：重启后 A 的掌握度桶/会话/错过任务/失败记录/覆盖键不会复活。
  assert.equal(reloaded.knowledgeMastery[seed.courseAId], undefined);
  assert.ok(!reloaded.missedTasks.some((task) => task.courseId === seed.courseAId));
  assert.ok(!reloaded.practiceSessions.some((item) => item.id === seed.practiceSessionAId));
  assert.ok(
    !(reloaded.processingErrors ?? []).some((item) => item.id === `analyze:${seed.materialA1Id}`),
  );
  assert.ok(
    !(reloaded.processingErrors ?? []).some((item) => item.id === `synthesize:${seed.courseAId}`),
  );
  assert.ok(!(reloaded.hiddenInsights ?? []).includes(seed.insightA1Id));
  assert.equal(reloaded.answerOverrides?.[seed.questionA1Id], undefined);
  // 保留侧同样持久：B 的分析、考点与掌握度在重启后仍在。
  assert.ok(reloaded.documentAnalyses[seed.materialB1Id]);
  assert.ok(Object.keys(reloaded.knowledgeMastery[seed.courseBId] ?? {}).length > 0);
});

test("deleteCourse 并发双删与未知课程：恰好一次成功，其余 404 且不落盘", async () => {
  // 防止的数据事故：并发/重复删除把同一课程删两次造成状态错乱，或未知 id 意外推进 updatedAt。
  const before = await getWorkspace();
  const results = await Promise.allSettled([
    deleteCourse(seed.courseCId),
    deleteCourse(seed.courseCId),
  ]);
  const fulfilled = results.filter((item) => item.status === "fulfilled");
  const rejected = results.filter((item) => item.status === "rejected");
  assert.equal(fulfilled.length, 1);
  assert.equal(rejected.length, 1);
  const failure = (rejected[0] as PromiseRejectedResult).reason;
  assert.ok(failure instanceof WorkspaceStoreError);
  assert.equal(failure.status, 404);
  const after = await getWorkspace();
  assert.ok(!after.courses.some((item) => item.id === seed.courseCId));
  // 空课程删除不应触碰任何上传文件。
  const files = await readdir(uploadsDirectory);
  const b1 = before.materials.find((material) => material.id === seed.materialB1Id);
  assert.ok(b1 && files.includes(b1.objectKey));

  await assert.rejects(
    deleteCourse(`missing-${randomUUID()}`),
    (error: unknown) => error instanceof WorkspaceStoreError && error.status === 404,
  );
});

test("deleteCourse 未知课程 404 不推进 updatedAt", async () => {
  const before = await getWorkspace();
  await assert.rejects(
    deleteCourse(`missing-${randomUUID()}`),
    (error: unknown) => error instanceof WorkspaceStoreError && error.status === 404,
  );
  assert.equal((await getWorkspace()).updatedAt, before.updatedAt);
});

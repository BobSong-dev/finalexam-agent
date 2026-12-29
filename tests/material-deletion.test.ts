import assert from "node:assert/strict";
import { execFile as execFileCallback } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readdir, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import test from "node:test";
import type { CourseSynthesis, DocumentAnalysis } from "../lib/ai-types";
import { enqueueCourseSynthesis, enqueueMaterialAnalysis } from "../lib/ai-jobs";
import {
  WorkspaceStoreError,
  beginMaterialAnalysis,
  createCourse,
  createCourseSynthesisSourceSnapshot,
  createPracticeSession,
  deleteStoredMaterial,
  failMaterialAnalysis,
  getWorkspace,
  recordPractice,
  recordProcessingFailure,
  saveCourseSynthesis,
  saveDocumentAnalysis,
  setInsightHidden,
  setQuestionAnswerOverride,
  storeUploadedMaterial,
} from "../lib/workspace-store";
import type { WorkspaceState } from "../lib/workspace-types";

const execFile = promisify(execFileCallback);
const temporaryDataDirectory = path.join(
  os.tmpdir(),
  `finale-material-deletion-${process.pid}-${randomUUID()}`,
);
const previousDataDirectory = process.env.FINALE_DATA_DIR;
const uploadsDirectory = path.join(temporaryDataDirectory, "uploads");

process.env.FINALE_DATA_DIR = temporaryDataDirectory;

test.after(async () => {
  if (previousDataDirectory === undefined) delete process.env.FINALE_DATA_DIR;
  else process.env.FINALE_DATA_DIR = previousDataDirectory;
  await rm(temporaryDataDirectory, { recursive: true, force: true });
});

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
  courseIdA: string;
  courseIdB: string;
  materialA1Id: string;
  materialA2Id: string;
  materialA3Id: string;
  materialB1Id: string;
  materialB2Id: string;
  questionA1Id: string;
  insightA1Id: string;
  questionA3Id: string;
  insightA3Id: string;
  practiceSessionAId: string;
  attemptId: string;
}

async function buildSeed(): Promise<Seed> {
  const suffix = randomUUID().slice(0, 8);
  const courseA = (
    await createCourse({
      name: "资料删除课程 A",
      code: `MA-${suffix}`,
      teacher: "张老师",
      term: "2026 秋",
      examDate: "2099-12-30",
      priority: "高",
    })
  ).course;
  const courseB = (
    await createCourse({
      name: "旁证课程 B",
      code: `MB-${suffix}`,
      teacher: "王老师",
      term: "2026 秋",
      examDate: "2099-12-30",
      priority: "中",
    })
  ).course;

  const materialA1 = (await storeUploadedMaterial(courseA.id, makeStudyFile("a1.pdf"))).material;
  const runA1 = await beginMaterialAnalysis(materialA1.id);
  await saveDocumentAnalysis(
    materialA1.id,
    analysisFixture("课程A试卷.pdf", "线性微分方程的求解步骤"),
    runA1.runId,
  );
  // A3：另一份已分析资料，携带自己的用户级覆盖键——用作「清理只作用于被删资料」的作用域对照。
  const materialA3 = (await storeUploadedMaterial(courseA.id, makeStudyFile("a3.pdf"))).material;
  const runA3 = await beginMaterialAnalysis(materialA3.id);
  await saveDocumentAnalysis(
    materialA3.id,
    analysisFixture("课程A补充卷.pdf", "图的遍历"),
    runA3.runId,
  );

  // 用户针对物级考点/题目的决定在课程综合之前做出：saveCourseSynthesis 会清空该课程
  // 的物级考点卡片（hiddenInsights 里的物级 id 保留为死键），物级题目不受综合影响，
  // 覆盖键持续生效到资料删除时才被清理。
  const preSynthesis = await getWorkspace();
  const insightA1 = preSynthesis.insights.find((item) =>
    item.id.startsWith(`material-${materialA1.id}-`),
  );
  const insightA3 = preSynthesis.insights.find((item) =>
    item.id.startsWith(`material-${materialA3.id}-`),
  );
  assert.ok(insightA1 && insightA3);
  await setInsightHidden(insightA1.id, true);
  await setInsightHidden(insightA3.id, true);
  const postHidden = await getWorkspace();
  const questionA1 = postHidden.questions.find((item) =>
    item.id.startsWith(`material-${materialA1.id}-`),
  );
  const questionA3 = postHidden.questions.find((item) =>
    item.id.startsWith(`material-${materialA3.id}-`),
  );
  assert.ok(questionA1 && questionA3);
  await setQuestionAnswerOverride(questionA1.id, "B");
  await setQuestionAnswerOverride(questionA3.id, "C");

  const materialA2 = (await storeUploadedMaterial(courseA.id, makeStudyFile("a2.pdf"))).material;
  const materialB1 = (await storeUploadedMaterial(courseB.id, makeStudyFile("b1.pdf"))).material;
  const runB1 = await beginMaterialAnalysis(materialB1.id);
  await saveDocumentAnalysis(
    materialB1.id,
    analysisFixture("课程B试卷.pdf", "哈希表的冲突处理"),
    runB1.runId,
  );
  const materialB2 = (await storeUploadedMaterial(courseB.id, makeStudyFile("b2.pdf"))).material;

  const snapshot = createCourseSynthesisSourceSnapshot(await getWorkspace(), courseA.id);
  await saveCourseSynthesis(courseA.id, synthesisA, snapshot);

  // 物级题目在综合后仍然存活（综合只清除 synthesis-{courseId}- 前缀的题目）。
  const attempt = await recordPractice(courseA.id, { [questionA1.id]: "A" });
  const session = await createPracticeSession({ courseId: courseA.id });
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

  return {
    courseIdA: courseA.id,
    courseIdB: courseB.id,
    materialA1Id: materialA1.id,
    materialA2Id: materialA2.id,
    materialA3Id: materialA3.id,
    materialB1Id: materialB1.id,
    materialB2Id: materialB2.id,
    questionA1Id: questionA1.id,
    insightA1Id: insightA1.id,
    questionA3Id: questionA3.id,
    insightA3Id: insightA3.id,
    practiceSessionAId: session.session.id,
    attemptId: attempt.workspace.assessmentAttempts[0]?.id ?? "",
  };
}

let seed: Seed;

test("fixture：A 有三份资料（两份已分析+一份待分析）+综合+练习，B 有两份资料", async () => {
  seed = await buildSeed();
  const state = await getWorkspace();
  assert.equal(state.materials.length, 5);
  assert.ok(state.documentAnalyses[seed.materialA1Id]);
  assert.ok(state.courseSyntheses[seed.courseIdA]);
  assert.equal(state.assessmentAttempts.length, 1);
  assert.ok(Object.keys(state.knowledgeMastery[seed.courseIdA] ?? {}).length > 0);
});

test("deleteStoredMaterial 级联清理：资料、分析、物级考点/题目、整份课程综合", async () => {
  // 防止的数据事故：删除单份资料后残留它的考点/题目被练习抽中、
  // 或旧课程综合仍基于已删除资料的数据给排期建议。
  const before = await getWorkspace();
  const materialA1 = before.materials.find((item) => item.id === seed.materialA1Id);
  assert.ok(materialA1);

  const after = await deleteStoredMaterial(seed.materialA1Id);

  assert.ok(!after.materials.some((item) => item.id === seed.materialA1Id));
  assert.equal(after.documentAnalyses[seed.materialA1Id], undefined);
  // 物级衍生物全部消失。
  assert.ok(!after.insights.some((item) => item.id.startsWith(`material-${seed.materialA1Id}-`)));
  assert.ok(!after.questions.some((item) => item.id.startsWith(`material-${seed.materialA1Id}-`)));
  // 课程综合按当前契约一并失效：综合结果与综合衍生的考点/题目全部清除，
  // 下一次综合只基于仍然存在的资料。
  assert.equal(after.courseSyntheses[seed.courseIdA], undefined);
  assert.ok(!after.insights.some((item) => item.id.startsWith(`synthesis-${seed.courseIdA}-`)));
  assert.ok(!after.questions.some((item) => item.id.startsWith(`synthesis-${seed.courseIdA}-`)));
  // 任务按剩余证据重排，A 仍有 A2 与既有任务轨道，不会出现悬空任务。
  assert.ok(
    after.tasks.every((task) => after.courses.some((course) => course.id === task.courseId)),
  );
  // 审计与权重：material.deleted 留痕；A2 未分析，A3 恢复后仍被隐藏，权重回中性值。
  assert.ok(after.insights.some((i) => i.id === seed.insightA3Id));
  assert.ok(
    after.auditLog.some(
      (item) => item.action === "material.deleted" && item.resource === seed.materialA1Id,
    ),
  );
  const courseA = after.courses.find((item) => item.id === seed.courseIdA);
  assert.ok(courseA);
  assert.equal(courseA.highFrequencyWeight, 0.5);
  // 上传文件从磁盘移除。
  const files = new Set(await readdir(uploadsDirectory));
  assert.ok(!files.has(materialA1.objectKey));
  // 该资料的后台失败记录一并清理：资料卡已不存在，留着只会在分析页污染 UI。
  assert.ok(
    !(after.processingErrors ?? []).some((item) => item.id === `analyze:${seed.materialA1Id}`),
  );
  // 课程综合已随删除失效，其针对旧输入快照的失败记录一并清除；
  // 下一次综合失败会由新任务写入最新错误（recordProcessingFailure 按 id 覆盖）。
  assert.ok(
    !(after.processingErrors ?? []).some((item) => item.id === `synthesize:${seed.courseIdA}`),
  );
  // 位置型 id 空间随资料作废：A1 的忽略/修正键清除。
  assert.ok(
    !(after.hiddenInsights ?? []).some((insightId) =>
      insightId.startsWith(`material-${seed.materialA1Id}-`),
    ),
  );
  assert.equal(after.answerOverrides?.[seed.questionA1Id], undefined);
  // 清理只作用于被删资料：A3 的用户级覆盖键必须原样保留。
  assert.ok((after.hiddenInsights ?? []).includes(seed.insightA3Id));
  assert.ok(after.answerOverrides?.[seed.questionA3Id]);
});

test("deleteStoredMaterial 保留清单：掌握度、练习历史快照、旁证资料与其他课程", async () => {
  // 防止的数据事故：重新分析/删除资料把用户练出来的掌握度与错题历史一起清掉
  // （这正是 schema v2 迁移修掉的核心回归，必须有回归测试钉住）。
  const after = await getWorkspace();
  // 掌握度独立持久化：不随资料删除。
  assert.ok(Object.keys(after.knowledgeMastery[seed.courseIdA] ?? {}).length > 0);
  // 练习历史与逐题快照完整保留（错题回顾依赖它，而不是存活题目）。
  // 注：fixture 课程同时有物级题与综合衍生题，legacy 提交对整课判分 → items 为 2 条。
  const attempt = after.assessmentAttempts.find((item) => item.id === seed.attemptId);
  assert.ok(attempt);
  assert.equal(attempt.courseId, seed.courseIdA);
  const attemptItem = attempt.items.find((item) => item.questionId === seed.questionA1Id);
  assert.ok(attemptItem, "被删资料的题目快照必须留在练习历史里");
  assert.ok(attemptItem.knowledgeKey);
  assert.ok(attemptItem.prompt);
  assert.equal(attempt.answers[seed.questionA1Id], "A");
  // A3 的用户级覆盖键保留（清理作用域断言在级联清理用例中）；
  // A1 的键已随资料删除，不再在此断言。
  assert.ok(after.answerOverrides?.[seed.questionA3Id]);
  assert.ok((after.hiddenInsights ?? []).includes(seed.insightA3Id));
  // 同课程其他资料与另一门课程完全不受影响。
  assert.ok(after.materials.some((item) => item.id === seed.materialA2Id));
  assert.ok(after.materials.some((item) => item.id === seed.materialB1Id));
  assert.ok(after.documentAnalyses[seed.materialB1Id]);
  assert.ok(after.insights.some((item) => item.courseId === seed.courseIdB));
  // 引用已删题目的练习会话保留。当前契约：会话指向的题目全部消失且课程再无其他题目时，
  // 提交命中课程级守卫 400（「请至少提交一道本课程练习题」）；只有课程仍有其他题目时
  // 才会走 410 的会话过期语义。两种路径都不会误判分或污染掌握度。
  assert.ok(after.practiceSessions.some((item) => item.id === seed.practiceSessionAId));
  await assert.rejects(
    recordPractice({
      courseId: seed.courseIdA,
      sessionId: seed.practiceSessionAId,
      answers: {},
    }),
    (error: unknown) =>
      error instanceof WorkspaceStoreError &&
      error.status === 400 &&
      error.message.includes("请至少提交一道"),
  );
});

test("deleteStoredMaterial 删除未分析的资料：不触碰综合与他人数据", async () => {
  // 防止的数据事故：对「待分析/失败」资料执行删除时误触发综合失效或误删同课其他资料。
  const before = await getWorkspace();
  const materialA2 = before.materials.find((item) => item.id === seed.materialA2Id);
  assert.ok(materialA2);

  const after = await deleteStoredMaterial(seed.materialA2Id);

  assert.ok(!after.materials.some((item) => item.id === seed.materialA2Id));
  assert.equal(after.documentAnalyses[seed.materialA2Id], undefined);
  const files = new Set(await readdir(uploadsDirectory));
  assert.ok(!files.has(materialA2.objectKey));
  // B 的两份资料与其分析毫发无损。
  assert.ok(after.materials.some((item) => item.id === seed.materialB1Id));
  assert.ok(after.materials.some((item) => item.id === seed.materialB2Id));
  assert.ok(after.documentAnalyses[seed.materialB1Id]);
});

test("deleteStoredMaterial 未知资料 404：不落盘、不推进 updatedAt", async () => {
  const before = await getWorkspace();
  await assert.rejects(
    deleteStoredMaterial(`missing-${randomUUID()}`),
    (error: unknown) => error instanceof WorkspaceStoreError && error.status === 404,
  );
  assert.equal((await getWorkspace()).updatedAt, before.updatedAt);
});

test("并发双删同一资料：恰好一次成功，其余 404", async () => {
  // 防止的数据事故：并发/重复删除同一资料导致重复 unlink、重复审计或状态错乱。
  const results = await Promise.allSettled([
    deleteStoredMaterial(seed.materialB2Id),
    deleteStoredMaterial(seed.materialB2Id),
  ]);
  assert.equal(results.filter((item) => item.status === "fulfilled").length, 1);
  const rejected = results.filter((item) => item.status === "rejected");
  assert.equal(rejected.length, 1);
  const failure = (rejected[0] as PromiseRejectedResult).reason;
  assert.ok(failure instanceof WorkspaceStoreError);
  assert.equal(failure.status, 404);
  const after = await getWorkspace();
  assert.ok(!after.materials.some((item) => item.id === seed.materialB2Id));
});

test("分析进行中删除资料：删除成功，旧租约的保存与失败回写都被 404 拒绝（自愈路径）", async () => {
  // 防止的数据事故：分析后台任务在资料被删后仍把结果/失败状态写回，
  // 让已删除的资料以「已分析/失败」状态复活。
  // 当前契约：删除不检查「分析中」状态（后台任务靠租约断言自愈）。
  const run = await beginMaterialAnalysis(seed.materialB1Id);
  const afterDelete = await deleteStoredMaterial(seed.materialB1Id);
  assert.ok(!afterDelete.materials.some((item) => item.id === seed.materialB1Id));
  await assert.rejects(
    saveDocumentAnalysis(
      seed.materialB1Id,
      analysisFixture("复活卷.pdf", "不应存在的考点"),
      run.runId,
    ),
    (error: unknown) => error instanceof WorkspaceStoreError && error.status === 404,
  );
  await assert.rejects(
    failMaterialAnalysis(seed.materialB1Id, run.runId, "不应写回", "不应写回"),
    (error: unknown) => error instanceof WorkspaceStoreError && error.status === 404,
  );
  const final = await getWorkspace();
  assert.ok(!final.materials.some((item) => item.id === seed.materialB1Id));
  assert.equal(final.documentAnalyses[seed.materialB1Id], undefined);
});

test("deleteStoredMaterial 后重启重载：级联与保留都持久化", async () => {
  const reloaded = await readWorkspaceAfterRestart();
  // 已删除的不复活。
  for (const id of [seed.materialA1Id, seed.materialA2Id, seed.materialB1Id, seed.materialB2Id]) {
    assert.ok(!reloaded.materials.some((item) => item.id === id));
    assert.equal(reloaded.documentAnalyses[id], undefined);
  }
  assert.equal(reloaded.courseSyntheses[seed.courseIdA], undefined);
  // 失败记录与位置键的清理同样持久：重启后不复活。
  assert.ok(
    !(reloaded.processingErrors ?? []).some((item) => item.id === `analyze:${seed.materialA1Id}`),
  );
  assert.ok(
    !(reloaded.processingErrors ?? []).some((item) => item.id === `synthesize:${seed.courseIdA}`),
  );
  assert.equal(reloaded.answerOverrides?.[seed.questionA1Id], undefined);
  assert.ok(
    !(reloaded.hiddenInsights ?? []).some((insightId) =>
      insightId.startsWith(`material-${seed.materialA1Id}-`),
    ),
  );
  // 保留的仍保留：A3 的覆盖键与其他学习数据在重启后仍在。
  assert.ok(reloaded.assessmentAttempts.some((item) => item.id === seed.attemptId));
  assert.ok(Object.keys(reloaded.knowledgeMastery[seed.courseIdA] ?? {}).length > 0);
  assert.ok(reloaded.answerOverrides?.[seed.questionA3Id]);
  assert.ok((reloaded.hiddenInsights ?? []).includes(seed.insightA3Id));
  // 课程仍在。
  assert.ok(reloaded.courses.some((item) => item.id === seed.courseIdA));
  assert.ok(reloaded.courses.some((item) => item.id === seed.courseIdB));
});

test("已删除资料的分析任务失败：不写回失败记录，任务自身清理干净", async () => {
  // 防止的数据事故：删除资料后仍在执行的分析任务失败时，把陈旧失败记录
  // 重新写回 processingErrors，让分析页对已删资料显示失败原因。
  const temp = (await storeUploadedMaterial(seed.courseIdB, makeStudyFile("late-fail.pdf")))
    .material;
  await deleteStoredMaterial(temp.id);
  enqueueMaterialAnalysis(temp.id, {}, `stale-run-${randomUUID()}`);
  // 任务为 fire-and-forget：轮询直到其 finally 清掉 processingJobs 条目（任务已结束）。
  let jobs = (await getWorkspace()).processingJobs ?? [];
  for (
    let index = 0;
    index < 200 && jobs.some((job) => job.id === `analyze:${temp.id}`);
    index += 1
  ) {
    await new Promise((resolve) => setTimeout(resolve, 20));
    jobs = (await getWorkspace()).processingJobs ?? [];
  }
  assert.ok(!jobs.some((job) => job.id === `analyze:${temp.id}`), "任务应已结束并移除自身");
  const state = await getWorkspace();
  assert.ok(
    !(state.processingErrors ?? []).some((item) => item.id === `analyze:${temp.id}`),
    "已删除资料的任务失败不得写回 processingErrors",
  );
});

test("已删除课程的综合任务失败：不写回失败记录", async () => {
  // 防止的数据事故：课程删除后综合任务失败，为不存在的课程留下陈旧失败记录。
  const missingCourseId = `missing-${randomUUID()}`;
  const jobId = `synthesize:${missingCourseId}`;
  enqueueCourseSynthesis(missingCourseId, {});
  let jobs = (await getWorkspace()).processingJobs ?? [];
  for (let index = 0; index < 200 && jobs.some((job) => job.id === jobId); index += 1) {
    await new Promise((resolve) => setTimeout(resolve, 20));
    jobs = (await getWorkspace()).processingJobs ?? [];
  }
  assert.ok(!jobs.some((job) => job.id === jobId), "任务应已结束并移除自身");
  const state = await getWorkspace();
  assert.ok(!(state.processingErrors ?? []).some((item) => item.id === jobId));
});

const POSITIONAL_V1: DocumentAnalysis = {
  documentTitle: "位置型ID卷.pdf",
  materialKind: "试卷",
  pageCount: 1,
  summary: "第一次分析：index1 是考点乙。",
  confidence: "high",
  keyPoints: [
    {
      id: "k1",
      title: "考点甲",
      importance: 4,
      evidence: { label: "卷", location: "第 1 页", quote: "甲" },
    },
    {
      id: "k2",
      title: "考点乙",
      importance: 3,
      evidence: { label: "卷", location: "第 2 页", quote: "乙" },
    },
  ],
  questionPatterns: [],
  studyActions: [],
  generatedQuestions: [
    {
      id: "q1",
      type: "单选",
      prompt: "关于考点甲的正确叙述是？",
      choices: ["A. 甲对", "B. 甲错", "C. 乙对", "D. 乙错"],
      answer: "A",
      explanation: "",
      knowledge: "考点甲",
      knowledgeId: "k1",
      sourceLocation: "第 1 页",
    },
    {
      id: "q2",
      type: "单选",
      prompt: "关于考点乙的正确叙述是？",
      choices: ["A. 甲对", "B. 乙对", "C. 乙错", "D. 甲错"],
      answer: "B",
      explanation: "",
      knowledge: "考点乙",
      knowledgeId: "k2",
      sourceLocation: "第 2 页",
    },
  ],
  warnings: [],
};

/** 同一份资料的第二次分析：内容与顺序都由模型重新给出，index1 变成了不同考点与不同题。 */
const POSITIONAL_V2: DocumentAnalysis = {
  documentTitle: "位置型ID卷.pdf",
  materialKind: "试卷",
  pageCount: 1,
  summary: "第二次分析：index1 变为考点丁，正确答案也与上次不同。",
  confidence: "high",
  keyPoints: [
    {
      id: "k1",
      title: "考点丙",
      importance: 4,
      evidence: { label: "卷", location: "第 1 页", quote: "丙" },
    },
    {
      id: "k2",
      title: "考点丁",
      importance: 3,
      evidence: { label: "卷", location: "第 2 页", quote: "丁" },
    },
  ],
  questionPatterns: [],
  studyActions: [],
  generatedQuestions: [
    {
      id: "q1",
      type: "单选",
      prompt: "关于考点丙的正确叙述是？",
      choices: ["A. 丙对", "B. 丙错", "C. 丁对", "D. 丁错"],
      answer: "C",
      explanation: "",
      knowledge: "考点丙",
      knowledgeId: "k1",
      sourceLocation: "第 1 页",
    },
    {
      id: "q2",
      type: "单选",
      prompt: "关于考点丁的正确叙述是？",
      choices: ["A. 丁错", "B. 丙错", "C. 丙对", "D. 丁对"],
      answer: "D",
      explanation: "",
      knowledge: "考点丁",
      knowledgeId: "k2",
      sourceLocation: "第 2 页",
    },
  ],
  warnings: [],
};

test("重新分析同一资料：位置型 id 再生，旧的忽略/修正不得作用于新内容", async () => {
  // 防止的数据事故：insight/question id 是位置型（material-{id}-point/question-{index}），
  // 重新分析会按相同规则再生同一批 id，但内容与顺序由模型重新生成。
  // 若保留旧的 hiddenInsights/answerOverrides，用户针对旧内容的决定会错误作用于新内容：
  // 新考点被静默隐藏、新题目按旧修正答案判分。
  const suffix = randomUUID().slice(0, 8);
  const course = (
    await createCourse({
      name: "位置型ID课程",
      code: `POS-${suffix}`,
      teacher: "张老师",
      term: "2026 秋",
      examDate: "2099-12-30",
      priority: "中",
    })
  ).course;
  const material = (await storeUploadedMaterial(course.id, makeStudyFile("positional.pdf")))
    .material;

  const run1 = await beginMaterialAnalysis(material.id);
  await saveDocumentAnalysis(material.id, POSITIONAL_V1, run1.runId);
  const question1V1 = `material-${material.id}-question-1`;
  const insight1V1 = `material-${material.id}-point-1`;
  // 用户针对第一次分析内容的决定：忽略 index1 考点（考点乙）、修正 index1 题目答案为 A。
  await setInsightHidden(insight1V1, true);
  await setQuestionAnswerOverride(question1V1, "A");

  const run2 = await beginMaterialAnalysis(material.id);
  await saveDocumentAnalysis(material.id, POSITIONAL_V2, run2.runId);

  const state = await getWorkspace();
  // 旧忽略决定不得隐藏重新生成的不同考点。
  assert.ok(
    !(state.hiddenInsights ?? []).includes(insight1V1),
    "重新分析后，旧考点的忽略决定不得隐藏 index1 上的新考点",
  );
  // 旧修正不得作为新题的判分答案。
  assert.equal(
    state.answerOverrides?.[question1V1],
    undefined,
    "重新分析后，旧题目的答案修正不得作用于 index1 上的新题",
  );

  // 行为级验证：新题按新答案判分。若旧修正仍生效，回答 D 会被判错（旧修正答案是 A）。
  const practice = await recordPractice(course.id, {
    [`material-${material.id}-question-0`]: "C",
    [question1V1]: "D",
  });
  assert.equal(practice.correct, 2, "重新生成的新题必须按新分析给出的答案判分");
  assert.equal(practice.revealed.find((item) => item.questionId === question1V1)?.answer, "D");

  // 抽题池包含 index1 的新题。若旧忽略仍生效，它会被新标题（考点丁）的隐藏键过滤掉。
  const session = await createPracticeSession({ courseId: course.id, size: 10 });
  assert.ok(
    session.questions.some((question) => question.id === question1V1),
    "重新生成的 index1 题目不得被旧的忽略决定移出练习池",
  );
});

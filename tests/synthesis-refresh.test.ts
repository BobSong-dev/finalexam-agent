import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import type { CourseSynthesis, DocumentAnalysis } from "../lib/ai-types";
import {
  beginMaterialAnalysis,
  createCourse,
  createPracticeSession,
  getWorkspace,
  recordPractice,
  saveCourseSynthesis,
  saveDocumentAnalysis,
  setInsightHidden,
  setQuestionAnswerOverride,
  storeUploadedMaterial,
  createCourseSynthesisSourceSnapshot,
  toPublicWorkspace,
} from "../lib/workspace-store";

const temporaryDataDirectory = path.join(
  os.tmpdir(),
  `finale-synthesis-refresh-${process.pid}-${randomUUID()}`,
);
const previousDataDirectory = process.env.FINALE_DATA_DIR;
process.env.FINALE_DATA_DIR = temporaryDataDirectory;

test.after(async () => {
  if (previousDataDirectory === undefined) delete process.env.FINALE_DATA_DIR;
  else process.env.FINALE_DATA_DIR = previousDataDirectory;
  await rm(temporaryDataDirectory, { recursive: true, force: true });
});

const analysis: DocumentAnalysis = {
  documentTitle: "综合刷新卷.pdf",
  materialKind: "试卷",
  pageCount: 1,
  summary: "用于综合刷新测试。",
  confidence: "high",
  keyPoints: [
    {
      id: "k1",
      title: "底层考点",
      importance: 4,
      evidence: { label: "卷", location: "第 1 页", quote: "内容" },
    },
  ],
  questionPatterns: [],
  studyActions: [],
  generatedQuestions: [],
  warnings: [],
};

/** 第一次综合：index1 是「综合乙」。 */
const synthesisV1: CourseSynthesis = {
  summary: "第一次综合。",
  highFrequencyPoints: [
    {
      id: "p1",
      title: "综合甲",
      frequency: 1,
      priority: 30,
      trend: "高频",
      sources: ["综合刷新卷.pdf · 第 1 页"],
      summary: "甲的描述。",
    },
    {
      id: "p2",
      title: "综合乙",
      frequency: 1,
      priority: 20,
      trend: "需巩固",
      sources: ["综合刷新卷.pdf · 第 1 页"],
      summary: "乙的描述。",
    },
  ],
  recommendedStudyActions: [],
  generatedQuestions: [
    {
      id: "q1",
      type: "填空",
      prompt: "综合甲的核心是____。",
      choices: [],
      answer: "甲内容",
      explanation: "",
      knowledge: "综合甲",
      sourceLocation: "课程综合",
    },
    {
      id: "q2",
      type: "填空",
      prompt: "综合乙的核心是____。",
      choices: [],
      answer: "乙内容",
      explanation: "",
      knowledge: "综合乙",
      sourceLocation: "课程综合",
    },
  ],
  warnings: [],
};

/** 第二次综合：同样按位置给出，但 index1 变成了完全不同的考点与题目。 */
const synthesisV2: CourseSynthesis = {
  summary: "第二次综合。",
  highFrequencyPoints: [
    {
      id: "p1",
      title: "综合丙",
      frequency: 1,
      priority: 30,
      trend: "高频",
      sources: ["综合刷新卷.pdf · 第 1 页"],
      summary: "丙的描述。",
    },
    {
      id: "p2",
      title: "综合丁",
      frequency: 1,
      priority: 20,
      trend: "需巩固",
      sources: ["综合刷新卷.pdf · 第 1 页"],
      summary: "丁的描述。",
    },
  ],
  recommendedStudyActions: [],
  generatedQuestions: [
    {
      id: "q1",
      type: "填空",
      prompt: "综合丙的核心是____。",
      choices: [],
      answer: "丙内容",
      explanation: "",
      knowledge: "综合丙",
      sourceLocation: "课程综合",
    },
    {
      id: "q2",
      type: "填空",
      prompt: "综合丁的核心是____。",
      choices: [],
      answer: "丁内容",
      explanation: "",
      knowledge: "综合丁",
      sourceLocation: "课程综合",
    },
  ],
  warnings: [],
};

test("重新综合：位置型 id 再生，旧的忽略决定不得隐藏新综合考点", async () => {
  // 防止的数据事故：综合考点 id（synthesis-{courseId}-point-{index}）是位置型，
  // 重新综合会按相同规则再生同一批 id，但内容与顺序由模型重新给出。
  // 若保留旧的 hiddenInsights 键，用户针对旧综合内容的忽略会错误作用于新内容：
  // 新综合考点被从 UI、练习池与计划中静默移除；且该死键无法通过 API 解除
  //（setInsightHidden 要求考点存在）。
  const course = (
    await createCourse({
      name: "综合刷新课程",
      code: `SYN-${randomUUID().slice(0, 8)}`,
      teacher: "张老师",
      term: "2026 秋",
      examDate: "2099-12-30",
      priority: "中",
    })
  ).course;
  const material = (
    await storeUploadedMaterial(
      course.id,
      new File([Buffer.from("%PDF-1.4\n synthesis refresh\n", "utf8")], "syn.pdf", {
        type: "application/pdf",
      }),
    )
  ).material;
  const run = await beginMaterialAnalysis(material.id);
  await saveDocumentAnalysis(material.id, analysis, run.runId);

  await saveCourseSynthesis(
    course.id,
    synthesisV1,
    createCourseSynthesisSourceSnapshot(await getWorkspace(), course.id),
  );
  const stateV1 = await getWorkspace();
  const insight1V1 = `synthesis-${course.id}-point-1`;
  assert.ok(
    stateV1.insights.some((item) => item.id === insight1V1),
    "综合乙应存在",
  );
  await setInsightHidden(insight1V1, true);
  assert.ok((await getWorkspace()).hiddenInsights?.includes(insight1V1));

  // 直接重新综合（不经过任何失效路径）：saveCourseSynthesis 内联销毁旧内容并
  // 按相同位置型规则重建 id 空间，index1 现在是完全不同的「综合丁」。
  await saveCourseSynthesis(
    course.id,
    synthesisV2,
    createCourseSynthesisSourceSnapshot(await getWorkspace(), course.id),
  );

  const stateV2 = await getWorkspace();
  // 旧忽略决定不得绑定新综合考点。
  assert.ok(
    !(stateV2.hiddenInsights ?? []).includes(insight1V1),
    "重新综合后，旧综合考点的忽略决定不得隐藏 index1 上的新考点",
  );
  // 行为级验证 1：新综合考点对 UI 可见（公共投影不再把它当作被忽略项过滤）。
  const publicState = toPublicWorkspace(stateV2);
  assert.ok(
    publicState.insights.some((item) => item.id === insight1V1 && item.title === "综合丁"),
    "新综合考点「综合丁」必须出现在公共投影中",
  );
  // 行为级验证 2：新综合考点对应的题目不被移出练习池。
  // （若旧键仍生效，hiddenKnowledgeKeys 会用新标题「综合丁」过滤掉这道题。）
  const session = await createPracticeSession({ courseId: course.id, size: 10 });
  assert.ok(
    session.questions.some((question) => question.knowledge === "综合丁"),
    "新综合考点对应的题目不得被旧的忽略决定移出练习池",
  );
});

test("直接重新综合：位置型 id 再生，旧的答案修正不得改变新题判分", async () => {
  // 防止的数据事故：综合题目 id（synthesis-{courseId}-question-{index}）是位置型，
  // 重新综合会按相同规则再生同一批 id，但内容与正确答案由模型重新给出。
  // 若保留旧的 answerOverrides，用户针对旧题的修正会经 effectiveAnswer 成为
  // 新题的判分答案：回答新题的正确答案反而被判错。
  const course = (
    await createCourse({
      name: "综合修正课程",
      code: `SOV-${randomUUID().slice(0, 8)}`,
      teacher: "张老师",
      term: "2026 秋",
      examDate: "2099-12-30",
      priority: "中",
    })
  ).course;
  const material = (
    await storeUploadedMaterial(
      course.id,
      new File([Buffer.from("%PDF-1.4\n synthesis override\n", "utf8")], "sov.pdf", {
        type: "application/pdf",
      }),
    )
  ).material;
  const run = await beginMaterialAnalysis(material.id);
  await saveDocumentAnalysis(material.id, analysis, run.runId);

  await saveCourseSynthesis(
    course.id,
    synthesisV1,
    createCourseSynthesisSourceSnapshot(await getWorkspace(), course.id),
  );
  const question1 = `synthesis-${course.id}-question-1`;
  // 修正前：新题按模型答案判分。
  const beforeOverride = await recordPractice(course.id, {
    [`synthesis-${course.id}-question-0`]: "甲内容",
    [question1]: "乙内容",
  });
  assert.equal(beforeOverride.correct, 2);
  // 用户修正 index1 题目（综合乙）的答案，修正后的作答判为正确。
  await setQuestionAnswerOverride(question1, "用户修正");
  const withOverride = await recordPractice(course.id, { [question1]: "用户修正" });
  assert.equal(withOverride.correct, 1, "修正应实际参与判分");

  // 直接重新综合（不经过失效路径）：index1 变成关于「综合丁」的另一道题，正确答案不同。
  await saveCourseSynthesis(
    course.id,
    synthesisV2,
    createCourseSynthesisSourceSnapshot(await getWorkspace(), course.id),
  );

  // 行为级验证（核心）：新题必须按新答案判分。
  // 若旧修正仍生效，effectiveAnswer 会用「用户修正」判分——回答正确答案「丁内容」反而被判错。
  const after = await recordPractice(course.id, {
    [`synthesis-${course.id}-question-0`]: "丙内容",
    [question1]: "丁内容",
  });
  assert.equal(after.correct, 2, "重新生成的新题必须按新综合给出的答案判分");
  assert.equal(
    after.revealed.find((item) => item.questionId === question1)?.answer,
    "丁内容",
    "判分回显的必须是新题的答案，而不是旧修正值",
  );
  // 键级断言：修正值不得残留在 answerOverrides 中。
  const stateV2 = await getWorkspace();
  assert.equal(
    stateV2.answerOverrides?.[question1],
    undefined,
    "旧综合题目的答案修正不得保留到重新生成的新题上",
  );
});

test("invalidate 路径：综合失效时清除综合答案修正，再综合后新题按新答案判分", async () => {
  // 与 hiddenInsights 的生命周期语义保持一致：综合内容销毁（重分析使其失效）时，
  // 其上的答案修正随内容一同清除；死键不会留存到下一次综合。
  const course = (
    await createCourse({
      name: "综合失效课程",
      code: `SIV-${randomUUID().slice(0, 8)}`,
      teacher: "张老师",
      term: "2026 秋",
      examDate: "2099-12-30",
      priority: "中",
    })
  ).course;
  const material = (
    await storeUploadedMaterial(
      course.id,
      new File([Buffer.from("%PDF-1.4\n synthesis invalidate\n", "utf8")], "siv.pdf", {
        type: "application/pdf",
      }),
    )
  ).material;
  const run1 = await beginMaterialAnalysis(material.id);
  await saveDocumentAnalysis(material.id, analysis, run1.runId);
  await saveCourseSynthesis(
    course.id,
    synthesisV1,
    createCourseSynthesisSourceSnapshot(await getWorkspace(), course.id),
  );
  const question1 = `synthesis-${course.id}-question-1`;
  await setQuestionAnswerOverride(question1, "用户修正");

  // 重分析同一份资料 → saveDocumentAnalysis 使综合失效 → 综合答案修正应随内容清除。
  const run2 = await beginMaterialAnalysis(material.id);
  await saveDocumentAnalysis(material.id, analysis, run2.runId);
  assert.equal(
    (await getWorkspace()).answerOverrides?.[question1],
    undefined,
    "综合失效时，综合题目的答案修正必须随综合内容一并清除",
  );

  // 再综合后新题按新答案判分（行为级验证）。
  await saveCourseSynthesis(
    course.id,
    synthesisV2,
    createCourseSynthesisSourceSnapshot(await getWorkspace(), course.id),
  );
  const after = await recordPractice(course.id, {
    [`synthesis-${course.id}-question-0`]: "丙内容",
    [question1]: "丁内容",
  });
  assert.equal(after.correct, 2);
  assert.equal(after.revealed.find((item) => item.questionId === question1)?.answer, "丁内容");
});

import "server-only";

import { randomUUID } from "node:crypto";
import { unlink } from "node:fs/promises";
import path from "node:path";
import {
  WorkspaceStoreError,
  clone,
  getUploadsDirectory,
  getWorkspace,
  isValidDateOnly,
  mutateWorkspace,
} from "./core";
import { appendAudit } from "./audit";
import { rebuildTasksInState } from "./scheduling";
import type { Course } from "../types";
import type { CourseInput, WorkspaceState } from "../workspace-types";

/**
 * Batch 11（P2）：课程 domain。逐字搬家（自 workspace-store），无行为修改。
 *
 * deleteCourse 生命周期 invariant（P0/P1 修复语义，逐字保持）：
 * 课程删除 → material 级联（记录+分析）→ insight/question/task/attempt 清理
 * → synthesis invalidation（courseSyntheses）→ 孤儿状态清理（knowledgeMastery/
 * missedTasks/practiceSessions）→ positional 覆盖键清理（hiddenInsights 按
 * 移除前捕获的稳定 id 集合、answerOverrides 同理）→ 陈旧 processingError
 * 清理 → audit → rebuild；mutation 后 unlink 上传文件（失败吞掉）。
 * 全程基于稳定 ID（randomUUID / material-{id}- 前缀），无数组索引。
 *
 * 依赖方向：courses → core / audit / scheduling / types；
 * 禁止依赖 workspace-store 或其他 domain。
 */

const COURSE_COLORS = ["#6d5dfc", "#10a98b", "#ed8b4a", "#3278c7", "#b863c8", "#d55d78"];

function normalizeInputText(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

export async function createCourse(
  input: CourseInput,
): Promise<{ course: Course; workspace: WorkspaceState }> {
  const candidate = input && typeof input === "object" ? (input as Partial<CourseInput>) : {};
  const name = normalizeInputText(candidate.name);
  const code = normalizeInputText(candidate.code).toUpperCase();
  const teacher = normalizeInputText(candidate.teacher);
  const term = normalizeInputText(candidate.term);
  const examDate = normalizeInputText(candidate.examDate);
  const priority = candidate.priority;
  if (!name || !code || !teacher || !term || !isValidDateOnly(examDate)) {
    throw new WorkspaceStoreError("请完整填写课程名称、课程代码、教师、学期和考试日期。", 400);
  }
  if (priority !== "高" && priority !== "中" && priority !== "低")
    throw new WorkspaceStoreError("课程优先级无效。", 400);

  return mutateWorkspace((state) => {
    if (
      state.courses.some(
        (course) => course.code === code && course.term === term && course.teacher === teacher,
      )
    ) {
      throw new WorkspaceStoreError("这门课程已存在，请直接上传资料。", 409);
    }
    const course: Course = {
      id: randomUUID(),
      name: name.slice(0, 120),
      code: code.slice(0, 40),
      teacher: teacher.slice(0, 80),
      term: term.slice(0, 80),
      examDate,
      priority,
      mastery: 0,
      highFrequencyWeight: 0.5,
      color: COURSE_COLORS[state.courses.length % COURSE_COLORS.length] ?? "#6d5dfc",
    };
    state.courses.push(course);
    appendAudit(state, "course.created", course.id, { code: course.code });
    rebuildTasksInState(state);
    return { course: clone(course), workspace: clone(state) };
  });
}

export async function updateCourse(
  id: string,
  patch: Partial<Pick<Course, "name" | "teacher" | "term" | "examDate" | "priority">>,
): Promise<WorkspaceState> {
  return mutateWorkspace((state) => {
    const course = state.courses.find((item) => item.id === id);
    if (!course) throw new WorkspaceStoreError("未找到课程。", 404);
    if (typeof patch.name === "string") {
      if (!patch.name.trim()) throw new WorkspaceStoreError("课程名称不能为空。", 400);
      course.name = patch.name.trim().slice(0, 120);
    }
    if (typeof patch.teacher === "string") {
      if (!patch.teacher.trim()) throw new WorkspaceStoreError("任课教师不能为空。", 400);
      course.teacher = patch.teacher.trim().slice(0, 80);
    }
    if (typeof patch.term === "string") {
      if (!patch.term.trim()) throw new WorkspaceStoreError("学期不能为空。", 400);
      course.term = patch.term.trim().slice(0, 80);
    }
    if (typeof patch.examDate === "string") {
      if (!isValidDateOnly(patch.examDate)) throw new WorkspaceStoreError("考试日期无效。", 400);
      course.examDate = patch.examDate;
    }
    if (patch.priority !== undefined) {
      if (!["高", "中", "低"].includes(patch.priority))
        throw new WorkspaceStoreError("课程优先级无效。", 400);
      course.priority = patch.priority;
    }
    if (
      state.courses.some(
        (item) =>
          item.id !== id &&
          item.code === course.code &&
          item.term === course.term &&
          item.teacher === course.teacher,
      )
    ) {
      throw new WorkspaceStoreError("这门课程已存在。", 409);
    }
    appendAudit(state, "course.updated", id);
    rebuildTasksInState(state);
    return clone(state);
  });
}

export async function deleteCourse(id: string): Promise<WorkspaceState> {
  const before = await getWorkspace();
  const owned = before.materials.filter((material) => material.courseId === id);
  if (!before.courses.some((course) => course.id === id))
    throw new WorkspaceStoreError("未找到课程。", 404);
  const workspace = await mutateWorkspace((state) => {
    const index = state.courses.findIndex((course) => course.id === id);
    if (index < 0) throw new WorkspaceStoreError("未找到课程。", 404);
    // 捕获将被删除的考点/题目 id：它们携带的用户级覆盖键需要一并清理。
    const removedInsightIds = state.insights
      .filter((item) => item.courseId === id)
      .map((item) => item.id);
    const removedQuestionIds = state.questions
      .filter((item) => item.courseId === id)
      .map((item) => item.id);
    state.courses.splice(index, 1);
    state.materials = state.materials.filter((material) => material.courseId !== id);
    state.insights = state.insights.filter((item) => item.courseId !== id);
    state.questions = state.questions.filter((item) => item.courseId !== id);
    state.tasks = state.tasks.filter((task) => task.courseId !== id);
    state.assessmentAttempts = state.assessmentAttempts.filter(
      (attempt) => attempt.courseId !== id,
    );
    delete state.courseSyntheses[id];
    // 课程 id（randomUUID）永不复用，下面这些按课程/其资料索引的状态删除后
    // 再无引用者：留着只会撑大 workspace.json 或在界面上显示已删课程的内容。
    // 掌握度只由练习驱动，attempts 已随课程级联，孤儿桶没有任何语义。
    delete state.knowledgeMastery[id];
    state.missedTasks = state.missedTasks.filter((task) => task.courseId !== id);
    state.practiceSessions = state.practiceSessions.filter((item) => item.courseId !== id);
    if (removedInsightIds.length) {
      const hidden = new Set(state.hiddenInsights ?? []);
      for (const insightId of removedInsightIds) hidden.delete(insightId);
      state.hiddenInsights = [...hidden];
    }
    if (removedQuestionIds.length && state.answerOverrides) {
      for (const questionId of removedQuestionIds) delete state.answerOverrides[questionId];
    }
    const deadJobIds = new Set<string>([
      ...owned.map((material) => `analyze:${material.id}`),
      `synthesize:${id}`,
    ]);
    state.processingErrors = (state.processingErrors ?? []).filter(
      (item) => !deadJobIds.has(item.id),
    );
    for (const material of owned) delete state.documentAnalyses[material.id];
    appendAudit(state, "course.deleted", id, { materials: owned.length });
    rebuildTasksInState(state);
    return clone(state);
  });
  await Promise.all(
    owned.map((material) =>
      unlink(path.join(getUploadsDirectory(), path.basename(material.objectKey))).catch(
        () => undefined,
      ),
    ),
  );
  return workspace;
}

import "server-only";

import { isValidDateOnly } from "./core";
import {
  TUTOR_THREADS_MAX,
  TUTOR_THREAD_MESSAGES_MAX,
  WORKSPACE_SCHEMA_VERSION,
} from "../workspace-types";
import type { WorkspaceState } from "../workspace-types";

/**
 * F7 · PART C：workspace v5 invariant 审计（轻量、只读）。
 *
 * 用途：发布前/导入后/疑障时的数据体检。它是**审计器不是修复器**——
 * 可安全修复的问题已由 normalizeWorkspaceState 在读取路径确定性处理
 * （NaN mastery、bounded 集合等）；这里只报告「修复器无法安全判断」的
 * 结构问题（悬挂引用、重复稳定 id、不可能的 SRS 关系、越界集合），
 * 绝不删除数据。
 *
 * 纯函数：无 IO、无 mutation。severity 语义：
 * - error：结构损坏，可能影响功能正确性；
 * - warning：可疑但已有兜底（读取侧会被裁剪/忽略）。
 */

export interface WorkspaceInvariantIssue {
  severity: "error" | "warning";
  field: string;
  message: string;
}

const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/;

/** 真实日历日校验（复用 core 的 isValidDateOnly：YYYY-MM-DD 且真实存在）。 */
function isDateOnly(value: string | undefined): value is string {
  return typeof value === "string" && DATE_ONLY.test(value) && isValidDateOnly(value);
}

function isoWeekOk(value: string | undefined): boolean {
  return typeof value === "string" && /^\d{4}-W\d{2}$/.test(value);
}

export function validateWorkspaceInvariants(state: WorkspaceState): WorkspaceInvariantIssue[] {
  const issues: WorkspaceInvariantIssue[] = [];
  const courseIds = new Set(state.courses.map((course) => course.id));
  const materialIds = new Set(state.materials.map((material) => material.id));
  const questionIds = new Set(state.questions.map((question) => question.id));
  const insightIds = new Set(state.insights.map((insight) => insight.id));

  // ── 悬挂引用 ─────────────────────────────────────────────────────
  const danglingCourse = (id: string, field: string) => {
    if (!courseIds.has(id))
      issues.push({ severity: "error", field, message: `引用不存在的课程 ${id}` });
  };
  state.materials.forEach((material) => danglingCourse(material.courseId, "materials"));
  state.insights.forEach((insight) => danglingCourse(insight.courseId, "insights"));
  state.questions.forEach((question) => danglingCourse(question.courseId, "questions"));
  state.tasks.forEach((task) => danglingCourse(task.courseId, "tasks"));
  state.missedTasks.forEach((task) => danglingCourse(task.courseId, "missedTasks"));
  state.assessmentAttempts.forEach((attempt) =>
    danglingCourse(attempt.courseId, "assessmentAttempts"),
  );
  for (const courseId of Object.keys(state.knowledgeMastery)) {
    if (!courseIds.has(courseId))
      issues.push({
        severity: "warning",
        field: "knowledgeMastery",
        message: `存在已删除课程的掌握度桶 ${courseId}（派生层已忽略）`,
      });
  }
  for (const materialId of Object.keys(state.documentAnalyses)) {
    if (!materialIds.has(materialId))
      issues.push({
        severity: "error",
        field: "documentAnalyses",
        message: `分析结果引用不存在的资料 ${materialId}`,
      });
  }
  state.insights.forEach((insight) => {
    if (insight.id.startsWith("material-")) {
      const materialId = insight.id.slice("material-".length).replace(/-point-\d+$/, "");
      if (!materialIds.has(materialId))
        issues.push({
          severity: "warning",
          field: "insights",
          message: `考点 ${insight.id} 的来源资料已不存在`,
        });
    }
  });
  state.assessmentAttempts.forEach((attempt) => {
    for (const questionId of attempt.questionIds) {
      if (!questionIds.has(questionId))
        issues.push({
          severity: "warning",
          field: "assessmentAttempts",
          message: `练习 ${attempt.id} 引用已再生的题目 ${questionId}（有逐题快照兜底）`,
        });
    }
  });

  // ── 重复稳定 id ──────────────────────────────────────────────────
  const duplicates = (ids: string[], field: string) => {
    const seen = new Set<string>();
    for (const id of ids) {
      if (seen.has(id)) issues.push({ severity: "error", field, message: `重复稳定 id ${id}` });
      seen.add(id);
    }
  };
  duplicates(
    state.courses.map((c) => c.id),
    "courses",
  );
  duplicates(
    state.materials.map((m) => m.id),
    "materials",
  );
  duplicates(
    state.insights.map((i) => i.id),
    "insights",
  );
  duplicates(
    state.questions.map((q) => q.id),
    "questions",
  );
  duplicates(
    state.tasks.map((t) => t.id),
    "tasks",
  );

  // ── 日期与数值 ───────────────────────────────────────────────────
  const checkDate = (value: string | undefined, field: string, id: string) => {
    if (!isDateOnly(value))
      issues.push({ severity: "error", field, message: `${id} 的日期无效：${String(value)}` });
  };
  state.courses.forEach((course) => checkDate(course.examDate, "courses", course.id));
  state.tasks.forEach((task) => checkDate(task.date, "tasks", task.id));
  state.missedTasks.forEach((task) => checkDate(task.date, "missedTasks", task.id));
  state.availability.forEach((day) => checkDate(day.date, "availability", day.date));

  // knowledgeMastery 数值（normalize 已修复；仍在 = normalize 未生效的路径）。
  for (const [courseId, bucket] of Object.entries(state.knowledgeMastery)) {
    for (const [key, record] of Object.entries(bucket)) {
      if (!Number.isFinite(record.mastery) || record.mastery < 0 || record.mastery > 100)
        issues.push({
          severity: "error",
          field: "knowledgeMastery",
          message: `${courseId}/${key} mastery 非法：${String(record.mastery)}`,
        });
      if (!Number.isInteger(record.attempts) || record.attempts < 0)
        issues.push({
          severity: "error",
          field: "knowledgeMastery",
          message: `${courseId}/${key} attempts 非法`,
        });
      // 不可能 SRS：due 早于最后练习日且间隔为正。
      if (
        isDateOnly(record.due) &&
        isDateOnly(record.lastPracticedAt) &&
        record.due < record.lastPracticedAt
      )
        issues.push({
          severity: "warning",
          field: "knowledgeMastery",
          message: `${courseId}/${key} due 早于最后练习日`,
        });
    }
  }

  // ── bounded 集合越界 ─────────────────────────────────────────────
  const threads = Object.values(state.tutorThreads ?? {});
  if (threads.length > TUTOR_THREADS_MAX)
    issues.push({
      severity: "warning",
      field: "tutorThreads",
      message: `线程数 ${threads.length} 超过 ${TUTOR_THREADS_MAX}（下次写入会裁剪）`,
    });
  for (const thread of threads) {
    if (thread.messages.length > TUTOR_THREAD_MESSAGES_MAX)
      issues.push({
        severity: "warning",
        field: "tutorThreads",
        message: `线程 ${thread.insightId} 消息数超限（下次写入会裁剪）`,
      });
    if (!insightIds.has(thread.insightId))
      issues.push({
        severity: "warning",
        field: "tutorThreads",
        message: `孤儿线程 ${thread.insightId}（下次写入会清理）`,
      });
  }
  if (Object.keys(state.reminderState ?? {}).length > 100)
    issues.push({
      severity: "warning",
      field: "reminderState",
      message: "送达记录超过 100 条（下次写入会裁剪）",
    });
  const digest = state.digestState;
  if (digest) {
    if (digest.lastDailyDigestDate !== undefined && !isDateOnly(digest.lastDailyDigestDate))
      issues.push({
        severity: "warning",
        field: "digestState",
        message: "lastDailyDigestDate 非法（已忽略）",
      });
    if (digest.lastWeeklyDigestWeek !== undefined && !isoWeekOk(digest.lastWeeklyDigestWeek))
      issues.push({
        severity: "warning",
        field: "digestState",
        message: "lastWeeklyDigestWeek 非法（已忽略）",
      });
  }
  if (state.calendarToken && !/^[0-9a-f]{64}$/.test(state.calendarToken.tokenHash))
    issues.push({
      severity: "warning",
      field: "calendarToken",
      message: "tokenHash 非法（订阅已禁用）",
    });

  // ── 版本 ─────────────────────────────────────────────────────────
  if (state.version !== WORKSPACE_SCHEMA_VERSION)
    issues.push({
      severity: "error",
      field: "version",
      message: `schema 版本 ${state.version} ≠ ${WORKSPACE_SCHEMA_VERSION}`,
    });

  return issues;
}

import "server-only";
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { lstat } from "node:fs/promises";
import path from "node:path";
import type { WorkspaceState } from "../workspace-types";
import { WORKSPACE_SCHEMA_VERSION } from "../workspace-types";
import { migrateWorkspaceRaw } from "../workspace-migrations";
import {
  emptyWorkspace,
  getSharedDirectory,
  getUploadsDirectory,
  isWorkspaceState,
  normalizeWorkspaceState,
  UPLOAD_OBJECT_PATTERN,
  WorkspaceStoreError,
} from "./core";
import { validateWorkspaceInvariants } from "./invariants";
import { isValidTimeZone } from "./profile";
import { isValidClockTime } from "./scheduling";
import { toPublicWorkspace } from "./projection";

function check(condition: unknown, field: string): asserts condition {
  if (!condition)
    throw new WorkspaceStoreError(`备份字段 ${field} 无效，请检查原始导出文件。`, 400);
}
function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}
function strings(item: unknown, fields: string) {
  return record(item) && fields.split(" ").every((k) => typeof item[k] === "string");
}
function list(value: unknown) {
  return Array.isArray(value) && value.every((s) => typeof s === "string");
}
function validate(s: WorkspaceState) {
  const p = s.profile;
  check(
    strings(p, "id displayName school email examGoal timezone studyDayStart") &&
      isValidTimeZone(p.timezone) &&
      isValidClockTime(p.studyDayStart) &&
      typeof p.verified === "boolean" &&
      Number.isFinite(p.credits),
    "profile",
  );
  if (p.learningNotifications)
    check(
      ["dailyDigest", "weeklyDigest", "riskAlerts"].every(
        (k) => typeof Reflect.get(p.learningNotifications!, k) === "boolean",
      ),
      "learningNotifications",
    );
  for (const c of s.courses)
    check(
      strings(c, "name code teacher term color") &&
        ["高", "中", "低"].includes(c.priority) &&
        Number.isFinite(c.mastery) &&
        c.mastery >= 0 &&
        c.mastery <= 100 &&
        Number.isFinite(c.highFrequencyWeight),
      "courses",
    );
  check(
    s.availability.length <= 7 &&
      new Set(s.availability.map((d) => d.date)).size === s.availability.length &&
      s.availability.every(
        (d) => Number.isInteger(d.minutes) && d.minutes >= 0 && d.minutes <= 720,
      ),
    "availability",
  );
  for (const t of [...s.tasks, ...s.missedTasks])
    check(
      strings(t, "courseId title reason start") &&
        isValidClockTime(t.start) &&
        Number.isInteger(t.duration) &&
        t.duration > 0 &&
        t.duration <= 1440 &&
        ["复习", "练习", "回顾", "模拟"].includes(t.type) &&
        ["待完成", "已完成", "已错过"].includes(t.status) &&
        (t.knowledge === undefined || typeof t.knowledge === "string"),
      "tasks",
    );
  for (const m of s.materials)
    check(
      strings(m, "name courseId kind status source createdAt uploadedAt updatedAt") &&
        Number.isFinite(m.pages),
      "materials",
    );
  for (const i of s.insights)
    check(strings(i, "courseId title summary trend") && list(i.sources), "insights");
  for (const q of s.questions)
    check(
      strings(q, "courseId prompt answer explanation source knowledge") &&
        ["单选", "填空", "简答"].includes(q.type) &&
        (!q.choices || list(q.choices)) &&
        (!q.knowledgeKey || typeof q.knowledgeKey === "string"),
      "questions",
    );
  for (const a of s.assessmentAttempts) {
    check(
      list(a.questionIds) &&
        record(a.answers) &&
        Number.isFinite(Date.parse(a.createdAt)) &&
        [a.score, a.total, a.correct, a.graded].every(Number.isFinite),
      "assessmentAttempts",
    );
    for (const i of a.items)
      check(
        strings(i, "knowledgeKey knowledge questionId prompt answer") &&
          ["correct", "wrong", "partial", "pending"].includes(i.grade) &&
          (!i.feedback || typeof i.feedback === "string"),
        "assessmentAttempts.items",
      );
    if (a.masteryChanges)
      check(
        Array.isArray(a.masteryChanges) &&
          a.masteryChanges.every((m) => strings(m, "key") && Number.isFinite(m.after)),
        "masteryChanges",
      );
  }
  for (const a of Object.values(s.answerOverrides ?? {}))
    check(strings(a, "answer updatedAt"), "answerOverrides");
  for (const a of Object.values(s.documentAnalyses))
    check(
      record(a) &&
        Array.isArray(a.keyPoints) &&
        strings(a, "documentTitle materialKind confidence"),
      "documentAnalyses",
    );
  for (const a of Object.values(s.courseSyntheses))
    check(record(a) && Array.isArray(a.highFrequencyPoints), "courseSyntheses");
  for (const a of [...Object.values(s.documentAnalyses), ...Object.values(s.courseSyntheses)]) {
    check(
      strings(a, "summary") &&
        list(a.warnings) &&
        Array.isArray(a.generatedQuestions) &&
        a.generatedQuestions.every(
          (q) =>
            strings(q, "id type prompt answer explanation knowledge sourceLocation") &&
            list(q.choices),
        ),
      "generatedQuestions",
    );
    if ("keyPoints" in a) {
      check(
        Array.isArray(a.keyPoints) && Array.isArray(a.questionPatterns) && list(a.studyActions),
        "documentAnalyses",
      );
      for (const point of [...a.keyPoints, ...a.questionPatterns])
        check(
          strings(point, "title") && strings(point.evidence, "label location quote"),
          "evidence",
        );
    } else
      check(
        Array.isArray(a.highFrequencyPoints) &&
          a.highFrequencyPoints.every((i) => strings(i, "title summary") && list(i.sources)) &&
          list(a.recommendedStudyActions),
        "courseSyntheses",
      );
  }
  for (const m of [...s.sharedMaterialRecords, ...s.sharedMaterials])
    check(
      strings(m, "school courseName courseCode teacher term title contributor status") &&
        list(m.tags),
      "sharedMaterials",
    );
  const issues = validateWorkspaceInvariants(s);
  const error = issues.find((i) => i.severity === "error");
  if (error) throw new WorkspaceStoreError(`备份数据不一致：${error.message}`, 400);
  // Exercise the same projection that will be returned after commit.
  toPublicWorkspace(s);
}

export function prepareImport(raw: Record<string, unknown>) {
  try {
    const version = raw.version ?? 1;
    check(
      typeof version === "number" &&
        Number.isInteger(version) &&
        version >= 1 &&
        version <= WORKSPACE_SCHEMA_VERSION,
      "version",
    );
    const data = migrateWorkspaceRaw(raw, WORKSPACE_SCHEMA_VERSION).state;
    check(isWorkspaceState(data), "workspace");
    if (version === WORKSPACE_SCHEMA_VERSION) {
      for (const key of [
        "availability",
        "tasks",
        "insights",
        "questions",
        "assessmentAttempts",
        "knowledgeMastery",
        "documentAnalyses",
        "courseSyntheses",
      ])
        check(Object.hasOwn(data, key), key);
    }
    for (const bucket of Object.values(data.knowledgeMastery ?? {})) {
      check(record(bucket), "knowledgeMastery");
      for (const item of Object.values(bucket))
        check(
          record(item) &&
            Number.isFinite(item.mastery) &&
            Number.isFinite(item.attempts) &&
            Number.isFinite(item.correct),
          "knowledgeMastery",
        );
    }
    for (const [key, example] of Object.entries(emptyWorkspace())) {
      const value = data[key];
      if (value === undefined) continue;
      if (Array.isArray(example)) {
        check(Array.isArray(value), key);
        if (key !== "hiddenInsights")
          for (const item of value) {
            check(
              record(item) &&
                (key === "availability" || (typeof item.id === "string" && item.id.trim())),
              key,
            );
          }
      } else if (record(example)) check(record(value), key);
    }
    for (const a of data.assessmentAttempts ?? [])
      check(Array.isArray(a.items), "assessmentAttempts.items");
    for (const key of ["__proto__", "constructor", "prototype"])
      check(!Object.hasOwn(data, key), "workspace");
    const state = normalizeWorkspaceState(data);
    // Sessions, leases and jobs belong to the process that created the export.
    if (state.digestState) delete state.digestState.reservation;
    state.practiceSessions = [];
    state.processingJobs = [];
    delete state.planGenerationLease;
    for (const m of state.materials) {
      if (m.status === "分析中") {
        m.status = "失败";
        m.error = "备份中的分析未完成，请重试。";
      }
      delete m.analysisLease;
    }
    validate(state);
    return { state, version };
  } catch (error) {
    if (error instanceof WorkspaceStoreError) throw error;
    throw new WorkspaceStoreError("备份内容不完整或结构错误。", 400);
  }
}

// JSON exports contain references, not the binary files. Verify them before
// replacing the active snapshot, including on a fresh machine.
export async function verifyImportFiles(state: WorkspaceState) {
  for (const [root, items] of [
    [getUploadsDirectory(), state.materials],
    [getSharedDirectory(), state.sharedMaterialRecords.filter((m) => m.status !== "已归档")],
  ] as const) {
    const keys = new Set<string>();
    for (const m of items) {
      check(
        typeof m.objectKey === "string" &&
          UPLOAD_OBJECT_PATTERN.test(m.objectKey) &&
          !keys.has(m.objectKey),
        "objectKey",
      );
      keys.add(m.objectKey);
      const filename = path.join(/* turbopackIgnore: true */ root, m.objectKey);
      const info = await lstat(filename).catch(() => undefined);
      if (!info?.isFile() || (m.byteSize !== undefined && m.byteSize !== info.size))
        throw new WorkspaceStoreError("原始资料缺失或大小不符，请先恢复配套 uploads 目录。", 409);
      const hash = createHash("sha256");
      for await (const chunk of createReadStream(filename)) hash.update(chunk);
      check(hash.digest("hex") === m.sha256, "sha256");
    }
  }
}

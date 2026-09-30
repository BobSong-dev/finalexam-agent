export { createCourse, deleteCourse, updateCourse } from "./store/courses";
export { setInsightHidden, setQuestionAnswerOverride } from "./store/overrides";
import "server-only";

import {
  WorkspaceStoreError,
  clone,
  emptyWorkspace,
  ensureDirectories,
  getWorkspace,
  getWorkspaceDataDirectory,
  isWorkspaceState,
  mutateWorkspace,
  mutateWorkspaceConditionally,
  normalizeWorkspaceState,
  getStatePath,
  now,
} from "./store/core";
import { appendAudit } from "./store/audit";
import { configuredUploadQuota, sanitizeDownloadFilename } from "./store/materials";

export {
  beginMaterialAnalysis,
  confirmMaterialAnalysis,
  deleteStoredMaterial,
  failMaterialAnalysis,
  findReusableAnalysis,
  getStoredMaterial,
  getStoredMaterialFileReference,
  materialKindFromFilename,
  readStoredMaterialFile,
  sanitizeDownloadFilename,
  saveDocumentAnalysis,
  saveReusedAnalysis,
  setMaterialStatus,
  storeUploadedMaterial,
} from "./store/materials";

export {
  answerMatches,
  createPracticeSession,
  gradeAnswer,
  recordPractice,
} from "./store/practice";
export type { PracticeResult, PracticeSessionInput, PracticeSubmission } from "./store/practice";

export { isValidClockTime, clockTimeToMinutes } from "./store/scheduling";

export { createCourseSynthesisSourceSnapshot, saveCourseSynthesis } from "./store/synthesis";
export type { CourseSynthesisSourceSnapshot } from "./store/synthesis";

export {
  abandonPlanGeneration,
  beginPlanGeneration,
  rebuildPlan,
  replacePlanWithGeneratedPlan,
  rescheduleMissedTasks,
  setTaskCompletion,
} from "./store/plan";
export type { PlanGenerationContext, PlanGenerationReservation } from "./store/plan";

export {
  UPLOAD_ORPHAN_GRACE_MS,
  WorkspaceStoreError,
  checkWorkspaceStorage,
  dateOnlyInTimeZone,
  getWorkspace,
  getWorkspaceDataDirectory,
  mutateWorkspace,
  mutateWorkspaceConditionally,
  sweepOrphanUploads,
} from "./store/core";

import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { Readable } from "node:stream";
import type {
  CourseSynthesis,
  DocumentAnalysis,
  ProcessingFailure,
  ProcessingJob,
} from "./ai-types";
import { migrateWorkspaceRaw } from "./workspace-migrations";
import type { Question } from "./types";
import {
  WORKSPACE_SCHEMA_VERSION,
  type PublicMaterial,
  type PublicQuestion,
  type PublicWorkspaceState,
  type StoredMaterial,
  type WorkspaceState,
} from "./workspace-types";

export async function upsertProcessingJob(
  input: Omit<ProcessingJob, "startedAt" | "updatedAt" | "bootId"> & {
    startedAt?: string;
    bootId?: string;
  },
): Promise<void> {
  await mutateWorkspace((state) => {
    const nowIso = now();
    const existing = (state.processingJobs ??= []).find((job) => job.id === input.id);
    if (existing) {
      existing.stage = input.stage;
      existing.updatedAt = nowIso;
      existing.bootId = input.bootId;
      return clone(state);
    }
    state.processingJobs.unshift({
      id: input.id,
      type: input.type,
      targetId: input.targetId,
      stage: input.stage,
      startedAt: input.startedAt ?? nowIso,
      updatedAt: nowIso,
      ...(input.bootId ? { bootId: input.bootId } : {}),
    });
    if (state.processingJobs.length > 20) state.processingJobs.length = 20;
    return clone(state);
  });
}

/** 记录一次后台任务失败；同一任务只保留最新一条。 */
/**
 * 记录一次后台任务失败；同一任务只保留最新一条。
 *
 * `onlyIfTargetExists`：目标实体（分析中的资料 / 被综合的课程）可能已在此任务
 * 执行期间被删除。存在性检查与写入在同一个串行化 mutation 内完成，杜绝
 * 「先检查后写入」与并发删除交错时为已删实体重新产生陈旧失败记录。
 */
export async function recordProcessingFailure(
  input: Omit<ProcessingFailure, "at">,
  options: { onlyIfTargetExists?: boolean } = {},
): Promise<void> {
  await mutateWorkspaceConditionally((state) => {
    if (options.onlyIfTargetExists) {
      const targetExists =
        input.type === "analyze"
          ? state.materials.some((material) => material.id === input.targetId)
          : input.type === "synthesize"
            ? state.courses.some((course) => course.id === input.targetId)
            : true; // plan 以整个工作区为目标，不存在“目标被删”。
      if (!targetExists) return { changed: false, result: undefined };
    }
    const message = input.message.trim().slice(0, 500) || "任务失败";
    const at = now();
    const existing = (state.processingErrors ??= []).find((item) => item.id === input.id);
    if (existing && existing.message === message) return { changed: false, result: undefined };
    state.processingErrors = [
      { id: input.id, type: input.type, targetId: input.targetId, message, at },
      ...(state.processingErrors ?? []).filter((item) => item.id !== input.id),
    ].slice(0, 20);
    return { changed: true, result: undefined };
  });
}

export async function clearProcessingFailure(id: string): Promise<void> {
  await mutateWorkspaceConditionally((state) => {
    const list = state.processingErrors ?? [];
    const next = list.filter((item) => item.id !== id);
    if (next.length === list.length) return { changed: false, result: undefined };
    state.processingErrors = next;
    return { changed: true, result: undefined };
  });
}

/**
 * 进程启动时清理上一次运行留下的中间状态：
 * - 任何仍在 processingJobs 里的任务都属于已死进程；
 * - 停在「分析中」的资料永远不会完成，标记为可重试的失败；
 * - 未提交的计划生成租约同样失效。
 */
export async function recoverInterruptedWork(): Promise<{
  interruptedMaterials: number;
  interruptedJobs: number;
}> {
  return mutateWorkspaceConditionally((state) => {
    const jobs = state.processingJobs ?? [];
    const interrupted = state.materials.filter((material) => material.status === "分析中");
    const hadLease = Boolean(state.planGenerationLease);
    if (!jobs.length && !interrupted.length && !hadLease) {
      return { changed: false, result: { interruptedMaterials: 0, interruptedJobs: 0 } };
    }
    const at = now();
    for (const material of interrupted) {
      material.status = "失败";
      material.source = "上次运行时中断，可重新分析。";
      material.error = "服务在分析完成前重启，原始资料仍然保留。";
      material.updatedAt = at;
      delete material.analysisLease;
    }
    if (interrupted.length || hadLease) {
      state.processingErrors = [
        ...interrupted.map((material) => ({
          id: `analyze:${material.id}`,
          type: "analyze" as const,
          targetId: material.id,
          message: "服务在分析完成前重启，可重试分析。",
          at,
        })),
        ...(hadLease
          ? [
              {
                id: "plan:generate",
                type: "plan" as const,
                targetId: "workspace",
                message: "计划生成在服务重启时中断，请重新生成。",
                at,
              },
            ]
          : []),
        ...(state.processingErrors ?? []).filter(
          (item) =>
            !interrupted.some((material) => `analyze:${material.id}` === item.id) &&
            item.id !== "plan:generate",
        ),
      ].slice(0, 20);
    }
    state.processingJobs = [];
    delete state.planGenerationLease;
    return {
      changed: true,
      result: { interruptedMaterials: interrupted.length, interruptedJobs: jobs.length },
    };
  });
}

export async function setProcessingJobStage(
  id: string,
  stage: ProcessingJob["stage"],
): Promise<void> {
  await mutateWorkspaceConditionally((state) => {
    const job = state.processingJobs?.find((item) => item.id === id);
    if (!job) return { changed: false, result: undefined };
    job.stage = stage;
    job.updatedAt = now();
    return { changed: true, result: undefined };
  });
}

export async function removeProcessingJob(id: string): Promise<void> {
  await mutateWorkspaceConditionally((state) => {
    const list = state.processingJobs ?? [];
    const next = list.filter((job) => job.id !== id);
    if (next.length === list.length) return { changed: false, result: undefined };
    state.processingJobs = next;
    return { changed: true, result: undefined };
  });
}

/** 在租约保护下写入复用结果；租约失效时返回 false，让调用方走真实分析。 */

/** 忽略/恢复一个考点：只影响展示与排期，原始分析保持不变。 */

/** 供 /api/health 与个人资料页展示的存储用量（不暴露路径）。 */
export async function getStorageUsage(): Promise<{
  usedBytes: number;
  quotaBytes: number;
  materialCount: number;
  sharedCount: number;
}> {
  const state = await getWorkspace();
  const usedBytes =
    state.materials.reduce((total, material) => total + (material.byteSize ?? 0), 0) +
    state.sharedMaterialRecords.reduce((total, record) => total + (record.byteSize ?? 0), 0);
  return {
    usedBytes,
    quotaBytes: configuredUploadQuota(),
    materialCount: state.materials.length,
    sharedCount: state.sharedMaterialRecords.length,
  };
}

/**
 * 轻量进度探针：只要后台任务的阶段或资料状态有变化就换一个 signal，
 * 前端据此决定是否需要重新拉取整份工作区（避免每 2 秒下载全部分析与题目）。
 */
export async function getProcessingSnapshot(): Promise<{
  jobs: ProcessingJob[];
  errors: ProcessingFailure[];
  active: boolean;
  signal: string;
}> {
  const state = await getWorkspace();
  const jobs = state.processingJobs ?? [];
  const errors = (state.processingErrors ?? []).slice(0, 5);
  const active =
    jobs.length > 0 || state.materials.some((material) => material.status === "分析中");
  const signal = createHash("sha256")
    .update(
      JSON.stringify({
        jobs: jobs.map((job) => [job.id, job.stage, job.updatedAt]),
        materials: state.materials.map((material) => [
          material.id,
          material.status,
          material.updatedAt,
        ]),
        planSource: state.planSource ?? "schedule",
        updatedAt: state.updatedAt,
      }),
    )
    .digest("hex")
    .slice(0, 32);
  return { jobs, errors, active, signal };
}

export function toPublicMaterial(material: StoredMaterial): PublicMaterial {
  const {
    objectKey: _objectKey,
    sha256: _sha256,
    uploadedAt: _uploadedAt,
    updatedAt: _updatedAt,
    analysisLease: _analysisLease,
    ...publicMaterial
  } = material;
  return publicMaterial;
}

function toPublicQuestion(question: Question): PublicQuestion {
  const { answer: _answer, explanation: _explanation, ...publicQuestion } = question;
  return publicQuestion;
}

function redactDocumentAnalysis(analysis: DocumentAnalysis): DocumentAnalysis {
  return { ...analysis, generatedQuestions: [] };
}

function redactCourseSynthesis(synthesis: CourseSynthesis): CourseSynthesis {
  return { ...synthesis, generatedQuestions: [] };
}

export function toPublicWorkspace(workspace: WorkspaceState): PublicWorkspaceState {
  const cloned = clone(workspace);
  const {
    materials,
    questions,
    documentAnalyses,
    courseSyntheses,
    sharedMaterialRecords: _sharedMaterialRecords,
    sharedReports: _sharedReports,
    unlockGrants: _unlockGrants,
    auditLog: _auditLog,
    otpChallenges: _otpChallenges,
    planGenerationLease: _planGenerationLease,
    hiddenInsights,
    answerOverrides: _answerOverrides,
    ...publicFields
  } = cloned;
  // 被用户忽略的考点不再下发：界面、练习与排期都以“已忽略”为准。
  const hidden = new Set(hiddenInsights ?? []);
  return {
    ...publicFields,
    insights: publicFields.insights.filter((insight) => !hidden.has(insight.id)),
    materials: materials.map(toPublicMaterial),
    questions: questions.map(toPublicQuestion),
    documentAnalyses: Object.fromEntries(
      Object.entries(documentAnalyses).map(([id, analysis]) => [
        id,
        redactDocumentAnalysis(analysis),
      ]),
    ),
    courseSyntheses: Object.fromEntries(
      Object.entries(courseSyntheses).map(([id, synthesis]) => [
        id,
        redactCourseSynthesis(synthesis),
      ]),
    ),
  };
}

// Batch 1：appendAudit / saveOtpChallenge / consumeOtpChallenge 已迁至
// store/audit.ts 与 store/auth.ts；此处 re-export 保持公共 API 不变，
// 域内调用点统一经下方 import 使用。
export { saveOtpChallenge, consumeOtpChallenge } from "./store/auth";

export {
  CommunityStoreError,
  archiveExpiredSharedMaterials,
  contributeSharedMaterial,
  getSharedMaterialFileReference,
  listCommunityMaterials,
  listModerationQueue,
  moderateSharedMaterial,
  readSharedMaterialFile,
  reportSharedMaterial,
  resolveSharedReport,
  unlockSharedMaterial,
} from "./store/community";
export {
  isValidTimeZone,
  updateAvailability,
  updateWorkspacePatch,
  updateWorkspaceProfile,
} from "./store/profile";

/** Full raw workspace snapshot for the owner's own backup. Server-only. */
export async function exportWorkspaceData(): Promise<WorkspaceState> {
  return getWorkspace();
}

/**
 * 用导出的 JSON 覆盖当前工作区。
 *
 * 顺序很重要：先校验、再备份当前文件、最后原子替换，任何一步失败都不会破坏现有数据。
 * 导入是「整份替换」，因此调用方必须先让用户明确确认。
 */
export async function importWorkspaceData(
  input: unknown,
): Promise<{ workspace: WorkspaceState; backupPath: string; materials: number; courses: number }> {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new WorkspaceStoreError("导入文件必须是导出的工作区 JSON 对象。", 400);
  }
  const raw = input as Record<string, unknown>;
  const version = typeof raw.version === "number" ? raw.version : 1;
  let upgraded: unknown = raw;
  if (version < WORKSPACE_SCHEMA_VERSION) {
    upgraded = migrateWorkspaceRaw(raw, WORKSPACE_SCHEMA_VERSION).state;
  }
  if (!isWorkspaceState(upgraded)) {
    throw new WorkspaceStoreError("导入文件不是有效的期末星图工作区数据。", 400);
  }
  const imported = normalizeWorkspaceState(upgraded);
  await ensureDirectories();

  // 导入前把当前状态另存为带时间戳的备份，避免误操作后无法回退。
  const stamp = now().replace(/[:.]/g, "-");
  const backupPath = path.join(getWorkspaceDataDirectory(), `workspace.pre-import-${stamp}.json`);
  const current = await readFile(getStatePath(), "utf8").catch(() => undefined);
  if (current !== undefined) await writeFile(backupPath, current, "utf8");

  await mutateWorkspace((state) => {
    Object.assign(state, imported);
    appendAudit(state, "workspace.imported", "workspace", {
      courses: imported.courses.length,
      materials: imported.materials.length,
      fromVersion: version,
    });
    return clone(state);
  });
  return {
    workspace: await getWorkspace(),
    backupPath,
    materials: imported.materials.length,
    courses: imported.courses.length,
  };
}

export function createFileDownloadResponse(
  filePath: string,
  mimeType: string,
  filename: string,
  byteSize: number,
): Response {
  const body = Readable.toWeb(createReadStream(filePath)) as ReadableStream<Uint8Array>;
  return new Response(body, {
    headers: {
      "Content-Type": mimeType || "application/octet-stream",
      "Content-Length": String(byteSize),
      "Content-Disposition": `attachment; filename*=UTF-8''${encodeURIComponent(sanitizeDownloadFilename(filename))}`,
      "Cache-Control": "private, no-store",
      "X-Content-Type-Options": "nosniff",
    },
  });
}

/** Test-only utility; it intentionally acts only inside the configured data dir. */
export async function resetWorkspaceForTests(): Promise<void> {
  await mutateWorkspace((state) => {
    const fresh = emptyWorkspace();
    Object.assign(state, fresh);
  });
}

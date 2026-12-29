import "server-only";

import { createHash } from "node:crypto";
import {
  clone,
  readWorkspaceInternal,
  mutateWorkspace,
  mutateWorkspaceConditionally,
  now,
} from "./core";
import { configuredUploadQuota } from "./materials";
import type { ProcessingFailure, ProcessingJob } from "../ai-types";

/**
 * Batch 12（P2）：后台任务状态 domain。逐字搬家（自 workspace-store），
 * 无行为修改。
 *
 * invariant：任务注册表/失败记录的状态机（unshift 上限 20、id 覆盖、
 * conditional 只在真实变化时写盘）、onlyIfTargetExists 守卫（与写入同一
 * 串行化 mutation）、recoverInterruptedWork 的崩溃自愈语义（清 jobs、
 * 「分析中」→可重试失败、释放计划租约）全部逐字保持。
 *
 * 依赖方向：jobs → core / materials(configuredUploadQuota，配额展示) / types；
 * 禁止依赖 workspace-store 或其他 domain。
 */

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
      return;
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
    return;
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

/** 供 /api/health 与个人资料页展示的存储用量（不暴露路径）。 */
export async function getStorageUsage(): Promise<{
  usedBytes: number;
  quotaBytes: number;
  materialCount: number;
  sharedCount: number;
}> {
  const state = await readWorkspaceInternal();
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
  const state = await readWorkspaceInternal();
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
  return clone({ jobs, errors, active, signal });
}

import "server-only";

import { createHash, randomUUID } from "node:crypto";
import { open, readFile, rename, stat, unlink } from "node:fs/promises";
import path from "node:path";
import { inferMimeType, isSupportedFile } from "../ai-analysis";
import { uploadQuotaBytes } from "../config";
import { normalizeKnowledgeKey } from "../knowledge";
import {
  WorkspaceStoreError,
  clone,
  ensureDirectories,
  getUploadsDirectory,
  getWorkspace,
  isNodeError,
  mutateWorkspace,
  now,
  readWorkspaceInternal,
} from "./core";
import { appendAudit } from "./audit";
import { knowledgeMasteryFor, refreshCourseMastery, refreshInsightMastery } from "./review";
import { rebuildTasksInState } from "./scheduling";
import {
  invalidateCourseSynthesis,
  purgeMaterialScopedUserOverrides,
  refreshCourseWeights,
} from "./content-lifecycle";
import type { AiTokenUsage, DocumentAnalysis } from "../ai-types";
import type { Insight, MaterialKind, Question } from "../types";
import type { StoredMaterial, WorkspaceState } from "../workspace-types";

/**
 * Batch 7（P2）：资料 domain（上传/存取/分析租约/删除/复用/确认）。
 * 逐字搬家（自 workspace-store），无行为修改。
 *
 * filesystem ↔ state 顺序（逐字保持，禁止重排）：
 * - upload：校验 → incoming 流式写盘+hash/签名 → rename 落定 → mutation 入库
 *   → 失败路径 unlink 残留（fs 先于 state）；
 * - delete：mutation 删除/清理（含 lifecycle trio 与 stale error）→ mutation 后
 *   unlink 文件（state 先于 fs，失败吞掉——已知 observation）；
 * - analysis save/reuse：assertLease → 全部派生（lifecycle/review/weights/rebuild）
 *   在同一 mutation 内按原顺序执行。
 *
 * lease/runId invariant（六条，逐字保持）：lease 仅由 beginMaterialAnalysis 创建；
 * 30min stale 重入规则不变；save/fail/reuse 写回前均 assertMaterialAnalysisLease；
 * 不匹配 409；成功/失败均清 lease；reuse 不绕过租约。
 *
 * applyAiUsage 为 materials/synthesis/plan 三域共用的 state-local 记账函数，
 * 本轮临时随本文件存放并 store-internal export；workspace-store 中尚未迁出的
 * synthesis/plan 调用点暂时回 import。**Batch 8 must resolve** 最终中立归属。
 *
 * 依赖方向：materials → core / audit / review / scheduling / content-lifecycle /
 * config / ai-analysis / knowledge / types；禁止依赖 workspace-store 或其他 domain。
 */

const STALE_ANALYSIS_RESERVATION_MS = 30 * 60_000;

async function assertUploadQuota(incomingBytes: number): Promise<void> {
  const limit = configuredUploadQuota();
  const used = (await getWorkspace()).materials.reduce(
    (total, material) => total + (material.byteSize ?? 0),
    0,
  );
  if (used + incomingBytes > limit) {
    throw new WorkspaceStoreError("本地资料总容量已满，请删除不需要的资料后再上传。", 507);
  }
}

export function applyAiUsage(state: WorkspaceState, usage?: AiTokenUsage): void {
  if (!usage || (usage.inputTokens <= 0 && usage.outputTokens <= 0 && usage.requests <= 0)) return;
  const current = state.profile.aiUsage ?? { inputTokens: 0, outputTokens: 0, requests: 0 };
  state.profile.aiUsage = {
    inputTokens: current.inputTokens + Math.max(0, usage.inputTokens),
    outputTokens: current.outputTokens + Math.max(0, usage.outputTokens),
    requests: current.requests + Math.max(0, usage.requests),
  };
}

/**
 * 同一份文件（SHA-256 相同）已经分析过时，直接复用那份结果，不再调用模型。
 * 返回复用的来源文件名，便于界面说明“没有再次消耗额度”。
 */
export async function findReusableAnalysis(
  materialId: string,
): Promise<{ analysis: DocumentAnalysis; sourceName: string } | undefined> {
  const state = await readWorkspaceInternal();
  const material = state.materials.find((item) => item.id === materialId);
  if (!material) return undefined;
  const candidate = state.materials.find(
    (item) =>
      item.id !== material.id &&
      item.sha256 === material.sha256 &&
      Boolean(state.documentAnalyses[item.id]),
  );
  if (!candidate) return undefined;
  const analysis = state.documentAnalyses[candidate.id];
  if (!analysis) return undefined;
  return { analysis: clone(analysis), sourceName: candidate.name };
}

export async function saveReusedAnalysis(
  materialId: string,
  runId: string,
  analysis: DocumentAnalysis,
  sourceName: string,
): Promise<boolean> {
  try {
    await mutateWorkspace((state) => {
      const material = state.materials.find((item) => item.id === materialId);
      if (!material) throw new WorkspaceStoreError("未找到资料。", 404);
      assertMaterialAnalysisLease(material, runId);
      state.documentAnalyses[materialId] = analysis;
      material.status = analysis.confidence === "low" ? "需确认" : "已分析";
      material.pages = analysis.pageCount ?? 0;
      material.kind = analysis.materialKind === "未知" ? material.kind : analysis.materialKind;
      material.source = `复用了《${sourceName}》的分析结果（文件内容相同，未调用 AI）`;
      material.error = undefined;
      material.updatedAt = now();
      delete material.analysisLease;
      appendAudit(state, "material.analysis_reused", materialId, { source: sourceName });
      const keyPointTitles = new Map(analysis.keyPoints.map((point) => [point.id, point.title]));
      state.insights = state.insights.filter(
        (item) => !item.id.startsWith(`material-${materialId}-`),
      );
      state.questions = state.questions.filter(
        (item) => !item.id.startsWith(`material-${materialId}-`),
      );
      state.insights.push(
        ...analysis.keyPoints.map((point, index): Insight => ({
          id: `material-${materialId}-point-${index}`,
          courseId: material.courseId,
          title: point.title,
          frequency: 1,
          importance: Math.max(1, Math.min(5, point.importance)),
          mastery: knowledgeMasteryFor(state, material.courseId, point.title),
          trend: point.importance >= 4 ? "高频" : "需巩固",
          sources: [formatEvidence(point.evidence)],
          summary: point.evidence.quote || "已从上传资料中识别，请结合来源位置复核。",
        })),
      );
      state.questions.push(
        ...analysis.generatedQuestions.map((question, index): Question => {
          const knowledge =
            (question.knowledgeId && keyPointTitles.get(question.knowledgeId)) ||
            question.knowledge;
          return {
            id: `material-${materialId}-question-${index}`,
            courseId: material.courseId,
            type: question.type,
            prompt: question.prompt,
            choices: question.choices.length ? question.choices : undefined,
            answer: question.answer,
            explanation: question.explanation,
            source: question.sourceLocation || material.name,
            knowledge,
            knowledgeKey: normalizeKnowledgeKey(knowledge),
            difficulty: question.difficulty,
            pitfalls: question.pitfalls,
          };
        }),
      );
      refreshInsightMastery(state, material.courseId);
      refreshCourseWeights(state, material.courseId);
      refreshCourseMastery(state, material.courseId);
      rebuildTasksInState(state);
      return clone(state);
    });
    return true;
  } catch {
    // 租约已被新的分析请求接管：让调用方继续走真实分析。
    return false;
  }
}

/** 用户手动确认 AI 分析结果（需确认 → 已分析）。 */
export async function confirmMaterialAnalysis(id: string): Promise<WorkspaceState> {
  return mutateWorkspace((state) => {
    const material = state.materials.find((item) => item.id === id);
    if (!material) throw new WorkspaceStoreError("未找到资料。", 404);
    if (material.status !== "需确认")
      throw new WorkspaceStoreError("只有标记为「需确认」的资料需要确认。", 409);
    material.status = "已分析";
    material.source = "已由你确认分析结果";
    material.error = undefined;
    material.updatedAt = now();
    appendAudit(state, "material.confirmed", id);
    return clone(state);
  });
}

export function configuredUploadQuota(): number {
  return uploadQuotaBytes();
}

function extensionFromFilename(filename: string): string {
  const match = /\.([a-z0-9]{1,12})$/i.exec(filename);
  return match?.[1]?.toLowerCase() ?? "bin";
}

export function sanitizeDownloadFilename(filename: string): string {
  return filename.replace(/[\\/:*?"<>|\u0000-\u001f]+/g, "_").slice(0, 220) || "download";
}

export function materialKindFromFilename(filename: string): MaterialKind {
  switch (extensionFromFilename(filename)) {
    case "ppt":
    case "pptx":
      return "课件";
    case "doc":
    case "docx":
      return "题库";
    case "jpg":
    case "jpeg":
    case "png":
    case "webp":
      return "讲义";
    default:
      return "试卷";
  }
}

function hasExpectedFileSignature(extension: string, bytes: Uint8Array): boolean {
  const startsWith = (...values: number[]) =>
    values.every((value, index) => bytes[index] === value);
  if (extension === "pdf") return startsWith(0x25, 0x50, 0x44, 0x46);
  if (extension === "jpg" || extension === "jpeg") return startsWith(0xff, 0xd8, 0xff);
  if (extension === "png") return startsWith(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a);
  if (extension === "webp")
    return (
      startsWith(0x52, 0x49, 0x46, 0x46) &&
      bytes[8] === 0x57 &&
      bytes[9] === 0x45 &&
      bytes[10] === 0x42 &&
      bytes[11] === 0x50
    );
  if (["doc", "ppt"].includes(extension))
    return startsWith(0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1);
  if (["docx", "pptx"].includes(extension))
    return startsWith(0x50, 0x4b, 0x03, 0x04) || startsWith(0x50, 0x4b, 0x05, 0x06);
  return false;
}

export async function storeUploadedMaterial(
  courseId: string,
  file: File,
): Promise<{ material: StoredMaterial; workspace: WorkspaceState }> {
  if (!file.name || file.size <= 0) throw new WorkspaceStoreError("请选择一个非空资料文件。", 400);
  if (file.size > 50 * 1024 * 1024)
    throw new WorkspaceStoreError("单个资料文件不能超过 50 MB。", 413);
  await assertUploadQuota(file.size);
  if (!isSupportedFile(file.name)) {
    throw new WorkspaceStoreError(
      "不支持该资料格式。仅可上传 PDF、PPT/PPTX、DOC/DOCX、JPG、PNG 或 WEBP。",
      415,
    );
  }
  // Reject an unknown course before buffering or writing an untrusted upload.
  // A single-process mutation queue keeps later state writes ordered; this
  // early read prevents bogus course IDs from being used for disk exhaustion.
  if (!(await getWorkspace()).courses.some((course) => course.id === courseId)) {
    throw new WorkspaceStoreError("请先创建并选择一门课程。", 404);
  }
  const extension = extensionFromFilename(file.name);
  const id = randomUUID();
  const objectKey = `${id}.${extension}`;
  const targetPath = path.join(getUploadsDirectory(), objectKey);
  const incomingPath = `${targetPath}.incoming`;
  const hash = createHash("sha256");
  const signaturePrefix = Buffer.alloc(16);
  let signatureBytes = 0;
  let byteSize = 0;
  let targetCreated = false;

  await ensureDirectories();
  try {
    const handle = await open(incomingPath, "wx");
    targetCreated = true;
    try {
      const reader = file.stream().getReader();
      try {
        while (true) {
          const { done, value: chunk } = await reader.read();
          if (done) break;
          const bytes = Buffer.from(
            chunk.buffer as ArrayBuffer,
            chunk.byteOffset,
            chunk.byteLength,
          );
          byteSize += bytes.byteLength;
          if (byteSize > 50 * 1024 * 1024)
            throw new WorkspaceStoreError("单个资料文件不能超过 50 MB。", 413);
          hash.update(bytes);
          if (signatureBytes < signaturePrefix.byteLength) {
            const length = Math.min(bytes.byteLength, signaturePrefix.byteLength - signatureBytes);
            bytes.copy(signaturePrefix, signatureBytes, 0, length);
            signatureBytes += length;
          }
          let offset = 0;
          while (offset < bytes.byteLength) {
            const { bytesWritten } = await handle.write(
              bytes,
              offset,
              bytes.byteLength - offset,
              null,
            );
            if (bytesWritten <= 0)
              throw new WorkspaceStoreError("资料写入不完整，请检查数据目录空间后重试。", 507);
            offset += bytesWritten;
          }
        }
      } finally {
        reader.releaseLock();
      }
      await handle.sync();
    } finally {
      await handle.close();
    }

    if (byteSize !== file.size)
      throw new WorkspaceStoreError("上传资料大小不完整，请重新选择文件。", 400);
    if (!hasExpectedFileSignature(extension, signaturePrefix.subarray(0, signatureBytes))) {
      throw new WorkspaceStoreError(
        "文件内容与扩展名不匹配，已拒绝保存。请重新导出原始资料。",
        415,
      );
    }
    const sha256 = hash.digest("hex");
    await rename(incomingPath, targetPath);
    const uploadedAt = now();
    const material: StoredMaterial = {
      id,
      courseId,
      name: path.basename(file.name).slice(0, 220),
      kind: materialKindFromFilename(file.name),
      pages: 0,
      status: "待分析",
      source: "已安全保存，等待 AI 分析",
      shared: false,
      createdAt: uploadedAt,
      // Browser-provided MIME types are not trustworthy. For supported files the
      // extension is canonicalized server-side before it is used for downloads
      // or forwarded to the AI provider.
      mimeType: inferMimeType(file.name, file.type),
      byteSize,
      objectKey,
      sha256,
      uploadedAt,
      updatedAt: uploadedAt,
    };
    return await mutateWorkspace((state) => {
      if (!state.courses.some((course) => course.id === courseId))
        throw new WorkspaceStoreError("请先创建并选择一门课程。", 404);
      const duplicate = state.materials.find(
        (item) => item.courseId === courseId && item.sha256 === sha256,
      );
      if (duplicate)
        throw new WorkspaceStoreError(
          `这份资料已存在：${duplicate.name}。请直接在资料卡上重试分析。`,
          409,
        );
      state.materials.unshift(material);
      appendAudit(state, "material.created", material.id, { bytes: material.byteSize ?? 0 });
      return { material: clone(material), workspace: clone(state) };
    });
  } catch (error) {
    if (targetCreated) {
      await Promise.all([
        unlink(incomingPath).catch(() => undefined),
        unlink(targetPath).catch(() => undefined),
      ]);
    }
    throw error;
  }
}

export async function getStoredMaterial(id: string): Promise<StoredMaterial> {
  const state = await readWorkspaceInternal();
  const material = state.materials.find((item) => item.id === id);
  if (!material) throw new WorkspaceStoreError("未找到资料。", 404);
  return clone(material);
}

export async function readStoredMaterialFile(
  id: string,
): Promise<{ material: StoredMaterial; buffer: Buffer }> {
  const reference = await getStoredMaterialFileReference(id);
  return { material: reference.material, buffer: await readFile(reference.filePath) };
}

/** Server-only file reference used to stream a persisted document without buffering it. */
export async function getStoredMaterialFileReference(
  id: string,
): Promise<{ material: StoredMaterial; filePath: string; byteSize: number }> {
  const material = await getStoredMaterial(id);
  const safeKey = path.basename(material.objectKey);
  if (safeKey !== material.objectKey) throw new WorkspaceStoreError("资料存储键无效。", 500);
  const filePath = path.join(getUploadsDirectory(), safeKey);
  try {
    const fileInfo = await stat(filePath);
    if (!fileInfo.isFile())
      throw new WorkspaceStoreError("资料文件不存在，可能已被手动移除。", 410);
    return { material, filePath, byteSize: fileInfo.size };
  } catch (error) {
    if (isNodeError(error, "ENOENT"))
      throw new WorkspaceStoreError("资料文件不存在，可能已被手动移除。", 410);
    throw error;
  }
}

export async function setMaterialStatus(
  id: string,
  status: StoredMaterial["status"],
  source?: string,
  error?: string,
): Promise<WorkspaceState> {
  return mutateWorkspace((state) => {
    const material = state.materials.find((item) => item.id === id);
    if (!material) throw new WorkspaceStoreError("未找到资料。", 404);
    material.status = status;
    if (status !== "分析中") delete material.analysisLease;
    if (source) material.source = source.slice(0, 500);
    material.error = error?.slice(0, 500);
    material.updatedAt = now();
    return clone(state);
  });
}

/** Atomically acquire a material for an inline analysis request. */
export async function beginMaterialAnalysis(
  id: string,
): Promise<{ runId: string; workspace: WorkspaceState }> {
  return mutateWorkspace((state) => {
    const material = state.materials.find((item) => item.id === id);
    if (!material) throw new WorkspaceStoreError("未找到资料。", 404);
    if (material.status === "分析中") {
      // A process that died mid-analysis leaves the material stuck in
      // "分析中" forever, and the previous guard made it unretryable. Treat
      // a long-running reservation as stale so the user can recover.
      const reservedAt = Date.parse(material.analysisLease?.startedAt ?? material.updatedAt);
      const isStale =
        !Number.isFinite(reservedAt) || Date.now() - reservedAt >= STALE_ANALYSIS_RESERVATION_MS;
      if (!isStale) throw new WorkspaceStoreError("这份资料正在分析中，请等待当前请求完成。", 409);
    }
    const runId = randomUUID();
    const startedAt = now();
    material.status = "分析中";
    material.source = "已发送给 AI 分析，请勿关闭页面。";
    material.error = undefined;
    material.analysisLease = { runId, startedAt };
    material.updatedAt = startedAt;
    return { runId, workspace: clone(state) };
  });
}

function assertMaterialAnalysisLease(material: StoredMaterial, runId: string): void {
  if (!runId || material.status !== "分析中" || material.analysisLease?.runId !== runId) {
    throw new WorkspaceStoreError("该资料分析请求已失效，请使用最新一次分析结果。", 409);
  }
}

export async function failMaterialAnalysis(
  id: string,
  runId: string,
  source?: string,
  error?: string,
): Promise<WorkspaceState> {
  return mutateWorkspace((state) => {
    const material = state.materials.find((item) => item.id === id);
    if (!material) throw new WorkspaceStoreError("未找到资料。", 404);
    assertMaterialAnalysisLease(material, runId);
    material.status = "失败";
    material.source = source?.slice(0, 500) || "AI 分析失败，可检查配置后重试。";
    material.error = error?.slice(0, 500);
    material.updatedAt = now();
    delete material.analysisLease;
    return clone(state);
  });
}

export async function saveDocumentAnalysis(
  id: string,
  analysis: DocumentAnalysis,
  runId: string,
  usage?: AiTokenUsage,
): Promise<WorkspaceState> {
  return mutateWorkspace((state) => {
    const material = state.materials.find((item) => item.id === id);
    if (!material) throw new WorkspaceStoreError("未找到资料。", 404);
    assertMaterialAnalysisLease(material, runId);
    state.documentAnalyses[id] = analysis;
    material.status = analysis.confidence === "low" ? "需确认" : "已分析";
    material.pages = analysis.pageCount ?? 0;
    material.kind = analysis.materialKind === "未知" ? material.kind : analysis.materialKind;
    material.source = analysis.keyPoints[0]?.evidence.location
      ? `已识别 ${analysis.keyPoints.length} 个考点 · ${analysis.keyPoints[0].evidence.location}`
      : `已完成 AI 分析 · ${analysis.keyPoints.length} 个考点`;
    material.error = undefined;
    material.updatedAt = now();
    delete material.analysisLease;
    appendAudit(state, "material.analyzed", id, {
      keyPoints: analysis.keyPoints.length,
      questions: analysis.generatedQuestions.length,
    });

    // A new or re-run document analysis makes any previous course-level
    // aggregate stale. Remove both its summary and derived cards/questions so
    // the next synthesis is grounded only in the current source set.
    invalidateCourseSynthesis(state, material.courseId);

    state.insights = state.insights.filter((item) => !item.id.startsWith(`material-${id}-`));
    state.questions = state.questions.filter((item) => !item.id.startsWith(`material-${id}-`));
    // 本次分析按位置型 id 重建了考点/题目空间：旧内容上的用户决定必须一并清除，
    // 否则会错误作用于同下标的新内容。
    purgeMaterialScopedUserOverrides(state, id);
    const keyPointTitles = new Map(analysis.keyPoints.map((point) => [point.id, point.title]));
    state.insights.push(
      ...analysis.keyPoints.map((point, index): Insight => ({
        id: `material-${id}-point-${index}`,
        courseId: material.courseId,
        title: point.title,
        frequency: 1,
        importance: Math.max(1, Math.min(5, point.importance)),
        // 掌握度是练习数据，不是 AI 输出；从 knowledgeMastery 派生。
        mastery: knowledgeMasteryFor(state, material.courseId, point.title),
        trend: point.importance >= 4 ? "高频" : "需巩固",
        sources: [formatEvidence(point.evidence)],
        summary: point.evidence.quote || "已从上传资料中识别，请结合来源位置复核。",
      })),
    );
    state.questions.push(
      ...analysis.generatedQuestions.map((question, index): Question => {
        const knowledge =
          (question.knowledgeId && keyPointTitles.get(question.knowledgeId)) || question.knowledge;
        return {
          id: `material-${id}-question-${index}`,
          courseId: material.courseId,
          type: question.type,
          prompt: question.prompt,
          choices: question.choices.length ? question.choices : undefined,
          answer: question.answer,
          explanation: question.explanation,
          source: question.sourceLocation || material.name,
          knowledge,
          knowledgeKey: normalizeKnowledgeKey(knowledge),
          difficulty: question.difficulty,
          pitfalls: question.pitfalls,
        };
      }),
    );
    applyAiUsage(state, usage);
    refreshInsightMastery(state, material.courseId);
    refreshCourseWeights(state, material.courseId);
    refreshCourseMastery(state, material.courseId);
    rebuildTasksInState(state);
    return clone(state);
  });
}

export async function deleteStoredMaterial(id: string): Promise<WorkspaceState> {
  const material = await getStoredMaterial(id);
  const workspace = await mutateWorkspace((state) => {
    const index = state.materials.findIndex((item) => item.id === id);
    if (index < 0) throw new WorkspaceStoreError("未找到资料。", 404);
    const removed = state.materials[index];
    state.materials.splice(index, 1);
    delete state.documentAnalyses[id];
    invalidateCourseSynthesis(state, removed.courseId);
    state.insights = state.insights.filter((item) => !item.id.startsWith(`material-${id}-`));
    state.questions = state.questions.filter((item) => !item.id.startsWith(`material-${id}-`));
    // 资料删除后其位置型 id 空间全部作废（重新上传会生成新的 material id），
    // 用户级覆盖键随之清除，避免死键残留。
    purgeMaterialScopedUserOverrides(state, id);
    // 资料自身的后台失败记录只服务于这张资料卡，随删随清。
    // 课程级 synthesize:{courseId} 记录同样随删：本次删除已使课程综合失效
    // （invalidateCourseSynthesis），旧错误描述的是针对旧分析集合的那次已废弃尝试，
    // 且 recordProcessingFailure 按 id 覆盖写入——下一次综合失败会写入最新错误，
    // 成功则自动清除，这里不会丢失任何无法再生的信息。
    state.processingErrors = (state.processingErrors ?? []).filter(
      (item) => item.id !== `analyze:${id}` && item.id !== `synthesize:${removed.courseId}`,
    );
    appendAudit(state, "material.deleted", id);
    refreshCourseWeights(state, removed.courseId);
    rebuildTasksInState(state);
    return clone(state);
  });
  await unlink(path.join(getUploadsDirectory(), path.basename(material.objectKey))).catch(
    () => undefined,
  );
  return workspace;
}

function formatEvidence(evidence: { label: string; location: string }): string {
  return [evidence.label, evidence.location].filter(Boolean).join(" · ") || "上传资料";
}

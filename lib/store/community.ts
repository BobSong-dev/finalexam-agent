import "server-only";

import { randomUUID } from "node:crypto";
import { copyFile, readFile, stat, unlink } from "node:fs/promises";
import path from "node:path";
import {
  WorkspaceStoreError,
  clone,
  ensureDirectories,
  getSharedDirectory,
  getUploadsDirectory,
  getWorkspace,
  isNodeError,
  isValidDateOnly,
  mutateWorkspace,
  mutateWorkspaceConditionally,
  now,
  workspaceToday,
} from "./core";
import { appendAudit } from "./audit";
import type {
  ModerationQueue,
  PublicSharedMaterial,
  StoredSharedMaterial,
  WorkspaceState,
} from "../workspace-types";
import type { CreditTransaction, SharedMaterial } from "../types";

/**
 * Batch 2（P2）：校内互助 domain，逐字搬家（锚点 + 括号配平脚本生成）。
 *
 * 文件系统 ↔ 状态写入顺序（保持现状，禁止重排）：
 * - contribute：校验 → copyFile（先落盘）→ mutateWorkspace（含 CAS 重校验；
 *   mutation 抛错时 catch 中 unlink(targetPath) 补偿清理）；
 * - archive：mutateWorkspace（状态归档）→ unlink 共享文件（后置，失败吞掉）；
 * - moderate / unlock / report / resolve：纯状态，无文件操作。
 * 积分/账本等原子语义全部保持在同一次 mutateWorkspace callback 内。
 *
 * 依赖方向：community → core / audit / Node / types；禁止 import
 * workspace-store 或其他 domain。
 */

const ACTIVE_SHARED_STATUSES: ReadonlySet<SharedMaterial["status"]> = new Set(["可解锁", "已解锁"]);

function refreshCreditsFromLedger(state: WorkspaceState): void {
  state.profile.credits = Math.max(
    0,
    state.ledger.reduce((sum, item) => sum + item.amount, 0),
  );
}

export class CommunityStoreError extends WorkspaceStoreError {
  constructor(
    message: string,
    status = 400,
    readonly code = "COMMUNITY_ERROR",
  ) {
    super(message, status);
    this.name = "CommunityStoreError";
  }
}

function isSharedMaterialExpired(
  record: Pick<StoredSharedMaterial, "accessEndsOn">,
  today: string,
): boolean {
  // Invalid persisted expiry metadata is fail-closed. A shared file must not
  // remain downloadable indefinitely because an old state file was malformed.
  return !isValidDateOnly(record.accessEndsOn) || record.accessEndsOn < today;
}

function publicSharedMaterial(
  record: StoredSharedMaterial,
  state: WorkspaceState,
): PublicSharedMaterial {
  const owned = record.contributorId === state.profile.id;
  const inSchoolScope =
    profileCanUseCommunity(state) &&
    record.school === state.profile.school &&
    courseCodesForProfile(state).includes(record.courseCode);
  const hasGrant = state.unlockGrants.some(
    (grant) => grant.sharedMaterialId === record.id && !grant.revokedAt,
  );
  const canDownload =
    !isSharedMaterialExpired(record, workspaceToday(state)) &&
    ACTIVE_SHARED_STATUSES.has(record.status) &&
    (owned || (inSchoolScope && hasGrant));
  const {
    objectKey: _objectKey,
    sha256: _sha256,
    contributorId: _contributorId,
    consentedAt: _consentedAt,
    accessEndsOn: _accessEndsOn,
    createdAt: _createdAt,
    updatedAt: _updatedAt,
    ...publicRecord
  } = clone(record);
  return {
    ...publicRecord,
    isMine: owned,
    canDownload,
    ...(record.moderationReason ? { moderationReason: record.moderationReason } : {}),
  };
}

function profileCanUseCommunity(state: WorkspaceState): boolean {
  return Boolean(state.profile.email && state.profile.school && state.profile.verified);
}

function courseCodesForProfile(state: WorkspaceState): string[] {
  return state.courses.map((course) => course.code);
}

async function archiveExpiredSharedMaterialsWithWorkspace(): Promise<{
  workspace: WorkspaceState;
  objectKeys: string[];
}> {
  const result = await mutateWorkspaceConditionally((state) => {
    const today = workspaceToday(state);
    const expired = state.sharedMaterialRecords.filter((record) =>
      !["待审核", ...ACTIVE_SHARED_STATUSES].includes(record.status)
        ? false
        : isSharedMaterialExpired(record, today),
    );
    for (const record of expired) {
      record.status = "已归档";
      record.moderationReason = "访问期限已结束，系统已自动归档。";
      record.updatedAt = now();
      appendAudit(state, "community.material_archived", record.id, { reason: "access_expired" });
    }
    if (expired.length) {
      const expiredById = new Map(expired.map((record) => [record.id, record]));
      state.sharedMaterials = state.sharedMaterials.map((item) => {
        const current = expiredById.get(item.id);
        return current ? publicSharedMaterial(current, state) : item;
      });
    }
    return {
      changed: expired.length > 0,
      result: { state, objectKeys: expired.map((record) => record.objectKey) },
    };
  });
  await Promise.all(
    result.objectKeys.map((objectKey) => {
      const safeKey = path.basename(objectKey);
      return safeKey === objectKey
        ? unlink(path.join(getSharedDirectory(), safeKey)).catch(() => undefined)
        : Promise.resolve();
    }),
  );
  return { workspace: clone(result.state), objectKeys: result.objectKeys };
}

export async function archiveExpiredSharedMaterials(): Promise<number> {
  return (await archiveExpiredSharedMaterialsWithWorkspace()).objectKeys.length;
}

export async function listCommunityMaterials(): Promise<{
  materials: PublicSharedMaterial[];
  credits: number;
  ledger: CreditTransaction[];
}> {
  const { workspace: state } = await archiveExpiredSharedMaterialsWithWorkspace();
  const canBrowse = profileCanUseCommunity(state);
  const courseCodes = new Set(courseCodesForProfile(state));
  const records = state.sharedMaterialRecords
    .filter(
      (record) =>
        record.contributorId === state.profile.id ||
        (canBrowse &&
          record.school === state.profile.school &&
          courseCodes.has(record.courseCode) &&
          ACTIVE_SHARED_STATUSES.has(record.status)),
    )
    .map((record) => publicSharedMaterial(record, state));
  return {
    materials: records,
    credits: state.profile.credits,
    ledger: clone(state.ledger).slice(0, 50),
  };
}

export async function contributeSharedMaterial(input: {
  materialId: string;
  consent: boolean;
  privacyConfirmed: boolean;
}): Promise<{ material: PublicSharedMaterial; workspace: WorkspaceState }> {
  if (!input.consent || !input.privacyConfirmed)
    throw new CommunityStoreError(
      "共享资料前必须确认拥有分享权限，并确认已移除个人敏感信息。",
      400,
      "CONSENT_REQUIRED",
    );
  await archiveExpiredSharedMaterials();
  const current = await getWorkspace();
  if (!profileCanUseCommunity(current))
    throw new CommunityStoreError(
      "请先完成已验证邮箱和学校配置，才能提交校内资料。",
      403,
      "SCHOOL_VERIFICATION_REQUIRED",
    );
  const privateMaterial = current.materials.find((item) => item.id === input.materialId);
  if (!privateMaterial)
    throw new CommunityStoreError("未找到要共享的私有资料。", 404, "MATERIAL_NOT_FOUND");
  if (
    (privateMaterial.status !== "已分析" && privateMaterial.status !== "需确认") ||
    !current.documentAnalyses[input.materialId]
  )
    throw new CommunityStoreError(
      "只有完成 AI 分析的资料才能提交审核。",
      422,
      "MATERIAL_NOT_ANALYZED",
    );
  if (
    current.sharedMaterialRecords.some(
      (record) =>
        record.sha256 === privateMaterial.sha256 &&
        ["待审核", "可解锁", "已解锁"].includes(record.status),
    )
  )
    throw new CommunityStoreError("这份资料已经提交过，不能重复共享。", 409, "DUPLICATE_SHARE");
  const course = current.courses.find((item) => item.id === privateMaterial.courseId);
  if (!course) throw new CommunityStoreError("资料所属课程不存在。", 404, "COURSE_NOT_FOUND");
  const id = randomUUID();
  const extension = path.extname(privateMaterial.objectKey).replace(/^\./, "").toLowerCase();
  const objectKey = `${id}.${extension || "bin"}`;
  await ensureDirectories();
  const sourcePath = path.join(getUploadsDirectory(), path.basename(privateMaterial.objectKey));
  const targetPath = path.join(getSharedDirectory(), objectKey);
  try {
    await copyFile(sourcePath, targetPath);
    const analysis = current.documentAnalyses[input.materialId];
    const createdAt = now();
    const record: StoredSharedMaterial = {
      id,
      school: current.profile.school,
      courseName: course.name,
      courseCode: course.code,
      teacher: course.teacher,
      term: course.term,
      title: privateMaterial.name,
      kind: privateMaterial.kind,
      pages: privateMaterial.pages,
      mimeType: privateMaterial.mimeType,
      ...(privateMaterial.byteSize ? { byteSize: privateMaterial.byteSize } : {}),
      contributor: current.profile.displayName || "已验证贡献者",
      quality: "待核验",
      credits: 10,
      tags: analysis.keyPoints.slice(0, 5).map((point) => point.title),
      preview: analysis.summary.slice(0, 500),
      status: "待审核",
      unlocks: 0,
      objectKey,
      sha256: privateMaterial.sha256,
      contributorId: current.profile.id,
      createdAt,
      updatedAt: createdAt,
      consentedAt: createdAt,
      accessEndsOn: course.examDate,
    };
    const workspace = await mutateWorkspace((state) => {
      const liveMaterial = state.materials.find((item) => item.id === input.materialId);
      if (
        !liveMaterial ||
        liveMaterial.sha256 !== privateMaterial.sha256 ||
        (liveMaterial.status !== "已分析" && liveMaterial.status !== "需确认") ||
        !state.documentAnalyses[input.materialId]
      ) {
        throw new CommunityStoreError(
          "资料在提交期间发生变化，请刷新后重试。",
          409,
          "MATERIAL_CHANGED",
        );
      }
      if (
        state.sharedMaterialRecords.some(
          (item) =>
            item.sha256 === liveMaterial.sha256 &&
            (item.status === "待审核" || ACTIVE_SHARED_STATUSES.has(item.status)),
        )
      ) {
        throw new CommunityStoreError("这份资料已经提交过，不能重复共享。", 409, "DUPLICATE_SHARE");
      }
      state.sharedMaterialRecords.unshift(record);
      state.sharedMaterials.unshift(publicSharedMaterial(record, state));
      const owned = state.materials.find((item) => item.id === input.materialId);
      if (owned) owned.shared = true;
      appendAudit(state, "community.contribution_submitted", id, { materialId: input.materialId });
      return clone(state);
    });
    return { material: publicSharedMaterial(record, workspace), workspace };
  } catch (error) {
    await unlink(targetPath).catch(() => undefined);
    throw error;
  }
}

export async function moderateSharedMaterial(input: {
  materialId: string;
  decision: "approve" | "reject";
  quality?: "优质" | "已核验" | "待核验";
  reason?: string;
}): Promise<{ material: PublicSharedMaterial; workspace: WorkspaceState }> {
  if (input.decision !== "approve" && input.decision !== "reject")
    throw new CommunityStoreError("审核决定无效。", 400, "INVALID_DECISION");
  if (input.quality !== undefined && !["优质", "已核验", "待核验"].includes(input.quality))
    throw new CommunityStoreError("资料质量标记无效。", 400, "INVALID_QUALITY");
  await archiveExpiredSharedMaterials();
  const workspace = await mutateWorkspace((state) => {
    const record = state.sharedMaterialRecords.find((item) => item.id === input.materialId);
    if (!record) throw new CommunityStoreError("未找到共享资料。", 404, "SHARE_NOT_FOUND");
    if (!["待审核", "可解锁"].includes(record.status))
      throw new CommunityStoreError(
        "该资料已完成审核，不能重复处理。",
        409,
        "SHARE_ALREADY_MODERATED",
      );
    record.updatedAt = now();
    record.moderationReason = input.reason?.trim().slice(0, 500);
    if (input.decision === "approve") {
      record.status = "可解锁";
      record.quality = input.quality ?? "已核验";
      const idempotencyKey = `contribution:${record.id}`;
      if (!state.ledger.some((item) => item.id === idempotencyKey)) {
        const transaction: CreditTransaction = {
          id: idempotencyKey,
          label: `贡献《${record.title}》通过审核`,
          amount: record.credits,
          createdAt: now(),
          kind: "earn",
        };
        state.ledger.unshift(transaction);
      }
      appendAudit(state, "community.contribution_approved", record.id, { credits: record.credits });
    } else {
      record.status = "已拒绝";
      const contributionKey = `contribution:${record.id}`;
      const reversalKey = `reversal:${record.id}`;
      if (
        state.ledger.some((item) => item.id === contributionKey) &&
        !state.ledger.some((item) => item.id === reversalKey)
      ) {
        state.ledger.unshift({
          id: reversalKey,
          label: `撤销《${record.title}》贡献积分`,
          amount: -record.credits,
          createdAt: now(),
          kind: "reversal",
        });
      }
      for (const grant of state.unlockGrants) {
        if (grant.sharedMaterialId === record.id && !grant.revokedAt) grant.revokedAt = now();
      }
      appendAudit(state, "community.contribution_rejected", record.id, {
        reason: record.moderationReason ?? "",
      });
    }
    refreshCreditsFromLedger(state);
    state.sharedMaterials = state.sharedMaterials.map((item) =>
      item.id === record.id ? publicSharedMaterial(record, state) : item,
    );
    return clone(state);
  });
  const record = workspace.sharedMaterialRecords.find((item) => item.id === input.materialId);
  if (!record) throw new CommunityStoreError("共享资料状态读取失败。", 500);
  return { material: publicSharedMaterial(record, workspace), workspace };
}

export async function unlockSharedMaterial(
  materialId: string,
): Promise<{ material: PublicSharedMaterial; workspace: WorkspaceState }> {
  await archiveExpiredSharedMaterials();
  const workspace = await mutateWorkspace((state) => {
    if (!profileCanUseCommunity(state))
      throw new CommunityStoreError(
        "请先完成邮箱和学校验证。",
        403,
        "SCHOOL_VERIFICATION_REQUIRED",
      );
    const record = state.sharedMaterialRecords.find((item) => item.id === materialId);
    if (!record) throw new CommunityStoreError("未找到共享资料。", 404, "SHARE_NOT_FOUND");
    if (record.contributorId === state.profile.id) return clone(state);
    if (
      !ACTIVE_SHARED_STATUSES.has(record.status) ||
      isSharedMaterialExpired(record, workspaceToday(state))
    )
      throw new CommunityStoreError("该资料尚未通过审核或已归档。", 409, "SHARE_NOT_AVAILABLE");
    if (
      record.school !== state.profile.school ||
      !courseCodesForProfile(state).includes(record.courseCode)
    )
      throw new CommunityStoreError("仅同校且匹配课程的用户可解锁。", 403, "SCHOOL_SCOPE_MISMATCH");
    if (
      state.unlockGrants.some((grant) => grant.sharedMaterialId === materialId && !grant.revokedAt)
    )
      return clone(state);
    refreshCreditsFromLedger(state);
    if (state.profile.credits < record.credits)
      throw new CommunityStoreError("积分不足。", 402, "INSUFFICIENT_CREDITS");
    const transactionId = `unlock:${state.profile.id}:${record.id}`;
    if (state.ledger.some((item) => item.id === transactionId)) return clone(state);
    state.ledger.unshift({
      id: transactionId,
      label: `解锁《${record.title}》`,
      amount: -record.credits,
      createdAt: now(),
      kind: "spend",
    });
    refreshCreditsFromLedger(state);
    if (state.profile.credits < 0)
      throw new CommunityStoreError("积分不足。", 402, "INSUFFICIENT_CREDITS");
    state.unlockGrants.unshift({ id: randomUUID(), sharedMaterialId: record.id, grantedAt: now() });
    record.unlocks += 1;
    appendAudit(state, "community.material_unlocked", record.id, { credits: record.credits });
    return clone(state);
  });
  const record = workspace.sharedMaterialRecords.find((item) => item.id === materialId);
  if (!record) throw new CommunityStoreError("共享资料状态读取失败。", 500);
  return { material: publicSharedMaterial(record, workspace), workspace };
}

export async function reportSharedMaterial(input: {
  materialId: string;
  reason: string;
  detail?: string;
}): Promise<WorkspaceState> {
  const reason = input.reason.trim().slice(0, 100);
  const detail = (input.detail ?? "").trim().slice(0, 1_000);
  if (!reason) throw new CommunityStoreError("举报原因不能为空。", 400, "REPORT_REASON_REQUIRED");
  await archiveExpiredSharedMaterials();
  return mutateWorkspace((state) => {
    if (!profileCanUseCommunity(state))
      throw new CommunityStoreError(
        "请先完成邮箱和学校验证后再举报共享资料。",
        403,
        "SCHOOL_VERIFICATION_REQUIRED",
      );
    const record = state.sharedMaterialRecords.find((item) => item.id === input.materialId);
    if (!record) throw new CommunityStoreError("未找到共享资料。", 404, "SHARE_NOT_FOUND");
    if (
      state.sharedReports.some(
        (report) => report.sharedMaterialId === input.materialId && !report.resolvedAt,
      )
    )
      throw new CommunityStoreError("你已经举报过这份资料。", 409, "REPORT_DUPLICATE");
    state.sharedReports.unshift({
      id: randomUUID(),
      sharedMaterialId: input.materialId,
      reason,
      detail,
      createdAt: now(),
    });
    appendAudit(state, "community.material_reported", input.materialId, { reason });
    return clone(state);
  });
}

/** Operator-facing queue: pending contributions and unresolved reports. */
export async function listModerationQueue(): Promise<ModerationQueue> {
  await archiveExpiredSharedMaterials();
  const state = await getWorkspace();
  const pending = state.sharedMaterialRecords
    .filter((record) => record.status === "待审核")
    .map((record) => publicSharedMaterial(record, state));
  const reports = state.sharedReports
    .filter((report) => !report.resolvedAt)
    .map((report) => ({
      id: report.id,
      sharedMaterialId: report.sharedMaterialId,
      materialTitle:
        state.sharedMaterialRecords.find((record) => record.id === report.sharedMaterialId)
          ?.title ?? "（资料已删除）",
      reason: report.reason,
      detail: report.detail,
      createdAt: report.createdAt,
    }));
  const active = state.sharedMaterialRecords.filter(
    (record) =>
      ACTIVE_SHARED_STATUSES.has(record.status) &&
      !isSharedMaterialExpired(record, workspaceToday(state)),
  );
  return { pending, reports, activeCount: active.length };
}

export async function resolveSharedReport(
  reportId: string,
  resolution: string,
): Promise<WorkspaceState> {
  const note = resolution.trim().slice(0, 500);
  if (!note) throw new CommunityStoreError("处理说明不能为空。", 400, "REPORT_RESOLUTION_REQUIRED");
  return mutateWorkspace((state) => {
    const report = state.sharedReports.find((item) => item.id === reportId);
    if (!report) throw new CommunityStoreError("未找到该举报记录。", 404, "REPORT_NOT_FOUND");
    if (report.resolvedAt)
      throw new CommunityStoreError("该举报已处理，不能重复处理。", 409, "REPORT_ALREADY_RESOLVED");
    report.resolvedAt = now();
    report.resolution = note;
    appendAudit(state, "community.report_resolved", reportId, {
      sharedMaterialId: report.sharedMaterialId,
    });
    return clone(state);
  });
}

export async function getSharedMaterialFileReference(
  materialId: string,
): Promise<{ material: PublicSharedMaterial; filePath: string; byteSize: number }> {
  await archiveExpiredSharedMaterials();
  const state = await getWorkspace();
  const record = state.sharedMaterialRecords.find((item) => item.id === materialId);
  if (!record) throw new CommunityStoreError("未找到共享资料。", 404, "SHARE_NOT_FOUND");
  const publicRecord = publicSharedMaterial(record, state);
  if (!publicRecord.canDownload)
    throw new CommunityStoreError("请先解锁这份资料。", 403, "SHARE_LOCKED");
  const safeKey = path.basename(record.objectKey);
  if (safeKey !== record.objectKey)
    throw new CommunityStoreError("共享资料存储键无效。", 500, "SHARE_STORAGE_INVALID");
  const filePath = path.join(getSharedDirectory(), safeKey);
  try {
    const fileInfo = await stat(filePath);
    if (!fileInfo.isFile()) throw new Error("shared material path is not a regular file");
    return { material: publicRecord, filePath, byteSize: fileInfo.size };
  } catch (error) {
    if (isNodeError(error, "ENOENT"))
      throw new CommunityStoreError("共享资料文件不存在。", 410, "SHARE_FILE_MISSING");
    throw error;
  }
}

export async function readSharedMaterialFile(
  materialId: string,
): Promise<{ material: PublicSharedMaterial; buffer: Buffer }> {
  const reference = await getSharedMaterialFileReference(materialId);
  return { material: reference.material, buffer: await readFile(reference.filePath) };
}

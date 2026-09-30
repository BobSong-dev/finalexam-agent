import "server-only";

import { createReadStream } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { Readable } from "node:stream";
import {
  WorkspaceStoreError,
  clone,
  emptyWorkspace,
  ensureDirectories,
  getWorkspace,
  getWorkspaceDataDirectory,
  getStatePath,
  isWorkspaceState,
  mutateWorkspace,
  normalizeWorkspaceState,
  now,
} from "./core";
import { appendAudit } from "./audit";
import { sanitizeDownloadFilename } from "./materials";
import { migrateWorkspaceRaw } from "../workspace-migrations";
import { WORKSPACE_SCHEMA_VERSION } from "../workspace-types";
import type { WorkspaceState } from "../workspace-types";

/**
 * Batch 12（P2）：工作区转移 domain（导出/导入/重置/附件下载响应）。
 * 逐字搬家（自 workspace-store），无行为修改。
 *
 * invariant：导入顺序逐字保持——校验 → 版本迁移 → normalize → ensureDirs
 * → 备份当前文件（pre-import 时间戳）→ 原子 mutation 替换 → 返回；
 * 任何一步失败不破坏现有数据。附件响应的 headers/private,no-store 逐字。
 *
 * 依赖方向：transfer → core / audit / materials(sanitize) / migrations / types；
 * 禁止依赖 workspace-store 或其他 domain。
 */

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

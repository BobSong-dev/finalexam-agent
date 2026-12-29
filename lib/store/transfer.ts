import "server-only";

import { createReadStream } from "node:fs";
import { randomUUID } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { Readable } from "node:stream";
import {
  WorkspaceStoreError,
  clone,
  emptyWorkspace,
  getWorkspace,
  getWorkspaceDataDirectory,
  getStatePath,
  isNodeError,
  mutateWorkspace,
  now,
} from "./core";
import { appendAudit } from "./audit";
import { sanitizeDownloadFilename } from "./materials";
import { prepareImport, verifyImportFiles } from "./import-validation";
import type { WorkspaceState } from "../workspace-types";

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
  const { state: imported, version } = prepareImport(input as Record<string, unknown>);
  const stamp = now().replace(/[:.]/g, "-");
  const backupPath = path.join(
    /* turbopackIgnore: true */ getWorkspaceDataDirectory(),
    `workspace.pre-import-${stamp}-${randomUUID()}.json`,
  );
  const workspace = await mutateWorkspace(async (state) => {
    await verifyImportFiles(imported);
    const revision = state.revision;
    const original = await readFile(/* turbopackIgnore: true */ getStatePath(), "utf8").catch(
      (error) => {
        if (!isNodeError(error, "ENOENT")) throw error;
        return JSON.stringify(emptyWorkspace());
      },
    );
    await writeFile(backupPath, original, { encoding: "utf8", flag: "wx", flush: true });
    for (const key of Object.keys(state)) Reflect.deleteProperty(state, key);
    Object.assign(state, imported, { revision, updatedAt: now() });
    appendAudit(state, "workspace.imported", "workspace", {
      courses: imported.courses.length,
      materials: imported.materials.length,
      fromVersion: version,
    });
    return clone(state);
  });
  return {
    workspace,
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

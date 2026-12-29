import { NextResponse } from "next/server";
import { withRoute } from "@/lib/route-kit";
import { importWorkspaceData, toPublicWorkspace } from "@/lib/workspace-store";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** 导入上限：与导出文件规模匹配，避免用超大 JSON 把进程拖垮。 */
const MAX_IMPORT_BYTES = 64 * 1024 * 1024;

/**
 * 用导出的 JSON 覆盖当前工作区。导入是整份替换，服务端在替换前会把现有
 * workspace.json 另存为 workspace.pre-import-<时间>.json。
 */
export const POST = withRoute(
  {
    origin: "same",
    fallback: "工作区导入失败，现有数据未被修改。",
    limit: { scope: "workspace-import", max: 5 },
  },
  async (request) => {
    const raw = request.headers.get("content-length");
    if (raw !== null) {
      const length = Number(raw);
      if (!Number.isSafeInteger(length) || length > MAX_IMPORT_BYTES) {
        return NextResponse.json({ error: "导入文件过大（上限 64 MB）。" }, { status: 413 });
      }
    }
    const reader = request.body?.getReader();
    const decoder = new TextDecoder("utf-8", { fatal: true });
    let size = 0;
    let body: unknown;
    try {
      let json = "";
      while (reader) {
        const chunk = await reader.read();
        if (chunk.done) break;
        size += chunk.value.byteLength;
        if (size > MAX_IMPORT_BYTES) {
          await reader.cancel();
          return NextResponse.json({ error: "导入文件过大（上限 64 MB）。" }, { status: 413 });
        }
        json += decoder.decode(chunk.value, { stream: true });
      }
      body = JSON.parse(json + decoder.decode());
    } catch {
      body = undefined;
    } finally {
      reader?.releaseLock();
    }
    if (body === undefined) {
      return NextResponse.json({ error: "导入内容不是有效的 JSON。" }, { status: 400 });
    }
    const payload =
      body && typeof body === "object" && !Array.isArray(body) && "workspace" in body
        ? (body as { workspace?: unknown }).workspace
        : body;
    const result = await importWorkspaceData(payload);
    return NextResponse.json(
      {
        accepted: true,
        workspace: toPublicWorkspace(result.workspace),
        notice: `已导入 ${result.courses} 门课程与 ${result.materials} 份资料；导入前的数据已备份为 ${result.backupPath.split(/[\\/]/).pop()}。`,
      },
      { headers: { "Cache-Control": "no-store" } },
    );
  },
);

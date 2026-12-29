import { NextResponse } from "next/server";
import { withRoute } from "@/lib/route-kit";
import { getCurrentWorkspace } from "@/lib/store/scheduling";
import { toPublicWorkspace, updateWorkspacePatch } from "@/lib/workspace-store";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// 现状语义：GET 仅限流（轮询用的公开投影读取），PATCH 才有 same-origin；
// 同文件两种安全语义并存，不为统一而给 GET 补 origin。
export const GET = withRoute(
  {
    origin: "none",
    fallback: "工作区暂时无法读取，请检查数据目录权限后重试。",
    limit: { scope: "workspace-read", max: 120 },
  },
  async (_request) => {
    return NextResponse.json(toPublicWorkspace(await getCurrentWorkspace()), {
      headers: { "Cache-Control": "no-store" },
    });
  },
);

export const PATCH = withRoute(
  {
    origin: "same",
    fallback: "工作区暂时无法读取，请检查数据目录权限后重试。",
    limit: { scope: "workspace-update", max: 60 },
  },
  async (request) => {
    const body: unknown = await request.json().catch(() => undefined);
    if (!isRecord(body))
      return NextResponse.json({ error: "工作区更新必须是 JSON 对象。" }, { status: 400 });
    const invalidStringField = profileStringFields.find(
      (field) =>
        Object.prototype.hasOwnProperty.call(body, field) && typeof body[field] !== "string",
    );
    if (invalidStringField)
      return NextResponse.json({ error: `${invalidStringField} 必须是字符串。` }, { status: 400 });
    const workspace = await updateWorkspacePatch({
      displayName: typeof body.displayName === "string" ? body.displayName : undefined,
      email: typeof body.email === "string" ? body.email : undefined,
      school: typeof body.school === "string" ? body.school : undefined,
      examGoal: typeof body.examGoal === "string" ? body.examGoal : undefined,
      timezone: typeof body.timezone === "string" ? body.timezone : undefined,
      studyDayStart: typeof body.studyDayStart === "string" ? body.studyDayStart : undefined,
      learningNotifications: body.learningNotifications as Parameters<
        typeof updateWorkspacePatch
      >[0]["learningNotifications"],
      availability: body.availability,
    });
    return NextResponse.json(toPublicWorkspace(workspace), {
      headers: { "Cache-Control": "no-store" },
    });
  },
);

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

const profileStringFields = [
  "displayName",
  "email",
  "school",
  "examGoal",
  "timezone",
  "studyDayStart",
] as const;

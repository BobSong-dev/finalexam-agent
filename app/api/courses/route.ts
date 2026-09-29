import { NextResponse } from "next/server";
import { withRoute } from "@/lib/route-kit";
import { createCourse, toPublicWorkspace } from "@/lib/workspace-store";
import type { CourseInput } from "@/lib/workspace-types";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export const POST = withRoute(
  {
    origin: "same",
    fallback: "创建课程失败，请稍后重试。",
    limit: { scope: "course-create", max: 60 },
  },
  async (request) => {
    const body: unknown = await request.json().catch(() => undefined);
    if (!isRecord(body))
      return NextResponse.json({ error: "课程请求必须是 JSON 对象。" }, { status: 400 });
    const result = await createCourse(body as unknown as CourseInput);
    return NextResponse.json(
      { ...result, workspace: toPublicWorkspace(result.workspace) },
      { status: 201, headers: { "Cache-Control": "no-store" } },
    );
  },
);

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

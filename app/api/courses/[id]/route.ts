import { NextResponse } from "next/server";
import { withRoute } from "@/lib/route-kit";
import { deleteCourse, toPublicWorkspace, updateCourse } from "@/lib/workspace-store";
import type { Course } from "@/lib/types";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type CoursePatch = Partial<Pick<Course, "name" | "teacher" | "term" | "examDate" | "priority">>;

export const PATCH = withRoute<RouteContext<"/api/courses/[id]">>(
  {
    origin: "same",
    fallback: "课程更新失败，请稍后重试。",
    limit: { scope: "course-update", max: 60 },
  },
  async (request, context) => {
    const { id } = await context.params;
    const body: unknown = await request.json().catch(() => undefined);
    if (!isCoursePatch(body))
      return NextResponse.json({ error: "课程更新请求必须是 JSON 对象。" }, { status: 400 });
    const workspace = await updateCourse(id, body);
    return NextResponse.json(
      { workspace: toPublicWorkspace(workspace) },
      { headers: { "Cache-Control": "no-store" } },
    );
  },
);

export const DELETE = withRoute<RouteContext<"/api/courses/[id]">>(
  {
    origin: "same",
    fallback: "课程删除失败，请稍后重试。",
    limit: { scope: "course-delete", max: 30 },
  },
  async (request, context) => {
    const { id } = await context.params;
    return NextResponse.json(toPublicWorkspace(await deleteCourse(id)), {
      headers: { "Cache-Control": "no-store" },
    });
  },
);

function isCoursePatch(value: unknown): value is CoursePatch {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const allowed = new Set(["name", "teacher", "term", "examDate", "priority"]);
  const entries = Object.entries(value);
  return (
    entries.length > 0 &&
    entries.every(([key, item]) => allowed.has(key) && typeof item === "string")
  );
}

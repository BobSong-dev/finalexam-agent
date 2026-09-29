import { NextResponse } from "next/server";
import { withRoute } from "@/lib/route-kit";
import { resolveSharedReport } from "@/lib/workspace-store";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export const POST = withRoute<RouteContext<"/api/shared/reports/[id]/resolve">>(
  {
    origin: "same",
    fallback: "举报处理失败，请稍后重试。",
    limit: { scope: "community-report-resolve", max: 60 },
    admin: true,
  },
  async (request, context) => {
    const { id } = await context.params;
    const body: unknown = await request.json().catch(() => undefined);
    if (!body || typeof body !== "object" || Array.isArray(body))
      return NextResponse.json({ error: "处理请求必须是 JSON 对象。" }, { status: 400 });
    const resolution = (body as { resolution?: unknown }).resolution;
    if (typeof resolution !== "string" || !resolution.trim())
      return NextResponse.json({ error: "resolution 为必填项。" }, { status: 400 });
    await resolveSharedReport(id, resolution);
    return NextResponse.json(
      { accepted: true, notice: "举报已标记为已处理。" },
      { headers: { "Cache-Control": "private, no-store" } },
    );
  },
);

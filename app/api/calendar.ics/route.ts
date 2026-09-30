import { withRoute } from "@/lib/route-kit";
import { getWorkspace } from "@/lib/workspace-store";
import { workspaceToday } from "@/lib/store/core";
import { verifyCalendarToken } from "@/lib/store/calendar";
import { buildCalendarIcs } from "@/lib/calendar/ics";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * F6 · PART A：日历订阅（RFC5545 ICS）。
 * 外部日历客户端无法携带 session cookie——用高熵订阅 token（query 参数）
 * 认证；token 只授权本端点。读取纯本地事实，不调 AI、不写状态。
 */
export const GET = withRoute(
  {
    origin: "none",
    fallback: "日历暂时无法读取，请稍后重试。",
    limit: { scope: "calendar-ics", max: 240 },
  },
  async (request) => {
    const token = new URL(request.url).searchParams.get("token");
    if (!(await verifyCalendarToken(token))) {
      return new Response("Invalid calendar token.", {
        status: 401,
        headers: { "Content-Type": "text/plain; charset=utf-8" },
      });
    }
    const state = await getWorkspace();
    const body = buildCalendarIcs(state, workspaceToday(state));
    return new Response(body, {
      status: 200,
      headers: {
        "Content-Type": "text/calendar; charset=utf-8",
        "Content-Disposition": 'inline; filename="finalexam-study.ics"',
        "Cache-Control": "no-store",
      },
    });
  },
);

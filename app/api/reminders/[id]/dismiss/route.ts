import { NextResponse } from "next/server";
import { withRoute } from "@/lib/route-kit";
import { dismissReminder } from "@/lib/store/reminders";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** 每类提醒的忽略时长（到明天为止 = 当天不再出现）。 */
function dismissUntilHours(id: string): number {
  return id.startsWith("HIGH_RISK:") ? 24 : 20;
}

/** F6 · PART B：暂时忽略一条提醒（只写 reminderState 元数据）。 */
export const POST = withRoute<RouteContext<"/api/reminders/[id]/dismiss">>(
  {
    origin: "same",
    fallback: "操作失败，请稍后重试。",
    limit: { scope: "reminder-dismiss", max: 60 },
  },
  async (_request, context) => {
    const { id } = await context.params;
    const until = new Date(Date.now() + dismissUntilHours(id) * 3_600_000).toISOString();
    await dismissReminder(id.slice(0, 120), until);
    return NextResponse.json(
      { dismissed: true, until },
      { headers: { "Cache-Control": "no-store" } },
    );
  },
);

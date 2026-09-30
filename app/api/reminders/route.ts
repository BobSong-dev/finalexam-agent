import { NextResponse } from "next/server";
import { withRoute } from "@/lib/route-kit";
import { getWorkspace } from "@/lib/workspace-store";
import { now, workspaceToday } from "@/lib/store/core";
import { deriveLearningReminders, deliverableReminders } from "@/lib/learning/reminders";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * F6 · PART B：站内提醒（纯读取）。确定性规则决定候选与过滤；本端点
 * 不写状态——送达标记只在用户显式忽略或邮件 sweep 时写入，避免
 * 「打开页面就把提醒标记成已送达」。
 */
export const GET = withRoute(
  {
    origin: "none",
    fallback: "提醒暂时无法读取，请稍后重试。",
    limit: { scope: "reminders-read", max: 240 },
  },
  async () => {
    const state = await getWorkspace();
    const today = workspaceToday(state);
    const candidates = deriveLearningReminders(state, today);
    const visible = deliverableReminders(candidates, state.reminderState, now());
    return NextResponse.json(
      { today, reminders: visible.slice(0, 5) },
      { headers: { "Cache-Control": "no-store" } },
    );
  },
);

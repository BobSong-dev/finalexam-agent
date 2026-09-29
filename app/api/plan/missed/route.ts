import { NextResponse } from "next/server";
import { withRoute } from "@/lib/route-kit";
import { rescheduleMissedTasks, toPublicWorkspace } from "@/lib/workspace-store";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const MAX_TASK_IDS = 100;

/**
 * 把错过的任务重新排进计划。不传 taskIds 时重排全部；
 * 重排后的知识点以「今天到期」的间隔复习参与排期，仍然受每日容量约束。
 */
export const POST = withRoute(
  {
    origin: "same",
    fallback: "重排错过的任务失败，请稍后重试。",
    limit: { scope: "plan-missed", max: 30 },
  },
  async (request) => {
    // 现状语义：畸形 JSON 解析失败时兜底为空对象，视为「未传 taskIds」而重排全部，
    // 只有显式的原始值/数组 body 才是 400。不得统一为 undefined 兜底。
    const body: unknown = await request.json().catch(() => ({}));
    if (body !== null && (typeof body !== "object" || Array.isArray(body))) {
      return NextResponse.json({ error: "请求必须是 JSON 对象。" }, { status: 400 });
    }
    const rawIds = (body as { taskIds?: unknown } | null)?.taskIds;
    if (
      rawIds !== undefined &&
      (!Array.isArray(rawIds) ||
        rawIds.length > MAX_TASK_IDS ||
        rawIds.some((id) => typeof id !== "string" || !id || id.length > 200))
    ) {
      return NextResponse.json(
        { error: `taskIds 必须是至多 ${MAX_TASK_IDS} 个任务 id。` },
        { status: 400 },
      );
    }
    const result = await rescheduleMissedTasks(rawIds as string[] | undefined);
    return NextResponse.json(
      {
        accepted: true,
        rescheduled: result.rescheduled,
        workspace: toPublicWorkspace(result.workspace),
        notice: `已把 ${result.rescheduled} 个错过的任务重新排进计划（仍受每日可用时间限制）。`,
      },
      { headers: { "Cache-Control": "no-store" } },
    );
  },
);

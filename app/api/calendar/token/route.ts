import { NextResponse } from "next/server";
import { withRoute } from "@/lib/route-kit";
import { issueCalendarToken, readCalendarSubscription } from "@/lib/store/calendar";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** 订阅状态（不含任何密钥材料）。 */
export const GET = withRoute(
  {
    origin: "none",
    fallback: "日历订阅状态暂时无法读取，请稍后重试。",
    limit: { scope: "calendar-token-read", max: 120 },
  },
  async () => {
    return NextResponse.json(await readCalendarSubscription(), {
      headers: { "Cache-Control": "no-store" },
    });
  },
);

/**
 * 签发/重新生成订阅 token（撤销旧 token）。明文 token 只出现在本响应一次，
 * 服务端只保留哈希；客户端负责展示订阅地址。
 */
export const POST = withRoute(
  {
    origin: "same",
    fallback: "日历订阅地址生成失败，请稍后重试。",
    limit: { scope: "calendar-token-issue", max: 10 },
  },
  async () => {
    const { token, createdAt } = await issueCalendarToken();
    return NextResponse.json(
      {
        token,
        createdAt,
        note: "订阅地址仅在本次生成时完整显示；重新生成会使旧地址立即失效。",
      },
      { headers: { "Cache-Control": "no-store" } },
    );
  },
);

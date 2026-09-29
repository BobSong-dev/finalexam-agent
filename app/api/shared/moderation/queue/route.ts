import { NextResponse } from "next/server";
import { withRoute } from "@/lib/route-kit";
import { listModerationQueue } from "@/lib/workspace-store";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * Operator-only queue: pending contributions and unresolved reports. Requires
 * the COMMUNITY_ADMIN_TOKEN bearer credential and is never exposed in the
 * public workspace payload.
 */
export const GET = withRoute(
  {
    origin: "same",
    fallback: "审核队列暂时无法读取。",
    limit: { scope: "community-moderation-queue", max: 60 },
    admin: true,
  },
  async () => {
    return NextResponse.json(await listModerationQueue(), {
      headers: { "Cache-Control": "private, no-store" },
    });
  },
);

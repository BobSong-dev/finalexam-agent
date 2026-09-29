import { NextResponse } from "next/server";
import { withRoute } from "@/lib/route-kit";
import { verifyEmailOtp } from "@/lib/auth-store";
import { WorkspaceStoreError, toPublicWorkspace } from "@/lib/workspace-store";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export const POST = withRoute(
  {
    origin: "same",
    fallback: "验证码校验失败，请稍后重试。",
    limit: { scope: "auth-otp-verify", max: 12, windowMs: 15 * 60_000 },
    // consumeOtpChallenge 的过期/错误/耗尽以 WorkspaceStoreError 表达，
    // 这里给它加上 verify 专属的稳定 code；security/capacity 错误到不了这里。
    mapError: (error) =>
      error instanceof WorkspaceStoreError
        ? NextResponse.json(
            { error: error.message, code: "OTP_CHALLENGE_REJECTED" },
            { status: error.status },
          )
        : undefined,
  },
  async (request) => {
    const body: unknown = await request.json().catch(() => undefined);
    if (!body || typeof body !== "object" || Array.isArray(body))
      return NextResponse.json({ error: "email 和 code 为必填项。" }, { status: 400 });
    const payload = body as { email?: unknown; code?: unknown };
    const result = await verifyEmailOtp(payload.email, payload.code);
    return NextResponse.json(
      {
        verified: true,
        schoolMatched: result.schoolMatched,
        workspace: toPublicWorkspace(result.workspace),
      },
      { headers: { "Cache-Control": "no-store" } },
    );
  },
);

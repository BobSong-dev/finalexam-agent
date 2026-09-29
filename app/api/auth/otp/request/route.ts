import { NextResponse } from "next/server";
import { withRoute } from "@/lib/route-kit";
import { requestEmailOtp } from "@/lib/auth-store";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export const POST = withRoute(
  {
    origin: "same",
    fallback: "验证码请求无法完成，请稍后重试。",
    limit: { scope: "auth-otp-request", max: 5, windowMs: 15 * 60_000 },
  },
  async (request) => {
    const body: unknown = await request.json().catch(() => undefined);
    const email =
      body && typeof body === "object" && !Array.isArray(body)
        ? (body as { email?: unknown }).email
        : undefined;
    const result = await requestEmailOtp(email);
    return NextResponse.json(
      {
        accepted: true,
        email: result.email,
        expiresInSeconds: result.expiresInSeconds,
        message: "验证码已发送，请检查邮箱。",
      },
      { headers: { "Cache-Control": "no-store" } },
    );
  },
);

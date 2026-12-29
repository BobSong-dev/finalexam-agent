import { NextResponse } from "next/server";
import { withRoute } from "@/lib/route-kit";
import { runLearningDigestSweep } from "@/lib/learning/digest-sweep";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * F6 · PART B：digest 定时入口（不是常驻后台任务）。
 * 由部署平台定时调用（如 cron / systemd timer / 容器编排的定时 curl），
 * 必须携带 FINALE_CRON_SECRET 对应的 x-cron-secret 头——禁止匿名触发
 * 批量邮件。幂等由 digestState 保证，重复调用安全。
 *
 * 部署示例（每天 08:00）：
 *   0 8 * * * curl -fsS --data '' -H "x-cron-secret: $FINALE_CRON_SECRET" \
 *     http://127.0.0.1:3000/api/cron/digest
 */
export const POST = withRoute(
  {
    origin: "none",
    fallback: "学习简报调度失败，请稍后重试。",
    limit: { scope: "cron-digest", max: 30 },
  },
  async (request) => {
    const secret = process.env.FINALE_CRON_SECRET?.trim();
    if (!secret || secret.length < 16) {
      return NextResponse.json(
        { error: "管理员尚未配置 FINALE_CRON_SECRET，调度入口关闭。", code: "CRON_NOT_CONFIGURED" },
        { status: 503 },
      );
    }
    if (request.headers.get("x-cron-secret") !== secret) {
      return NextResponse.json({ error: "无效的调度凭据。" }, { status: 401 });
    }
    const result = await runLearningDigestSweep(new Date());
    return NextResponse.json(result, { headers: { "Cache-Control": "no-store" } });
  },
);

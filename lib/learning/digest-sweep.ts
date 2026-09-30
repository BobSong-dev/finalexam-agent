import "server-only";

import { dateOnlyInTimeZone, getWorkspace, mutateWorkspace } from "../store/core";
import { appendAudit } from "../store/audit";
import { deliverEmail } from "../mail";
import {
  buildDailyDigestFacts,
  buildWeeklyDigestFacts,
  dailyDigestText,
  isoWeekOf,
  weeklyDigestText,
} from "./digest";
import { generateDigestSummary } from "../agent/digest-summary";

/**
 * F6 · PART B：digest sweep（可测试、不依赖具体 scheduler）。
 *
 * 幂等契约：同一学习者时区的同一天（daily）/ 同一 ISO 周（weekly）只发
 * 一次；**发送成功之后**才写 digestState——失败不记为已发送。
 * 用户控制：profile.learningNotifications 全部默认关闭；未配置邮箱 /
 * 未开启对应偏好 → 静默跳过。邮件正文 = deterministic 模板 + 可选 AI 导语
 * （AI 任何失败都只是缺导语）。riskAlerts 偏好控制风险段是否并入简报。
 */

export interface DigestSweepResult {
  ranAt: string;
  daily: { skipped: boolean; sent: boolean; reason?: string };
  weekly: { skipped: boolean; sent: boolean; reason?: string };
}

function effectiveDailyText(state: Parameters<typeof buildDailyDigestFacts>[0], today: string) {
  const facts = buildDailyDigestFacts(state, today);
  const includeRisks = state.profile.learningNotifications?.riskAlerts ?? false;
  const visibleFacts = includeRisks ? facts : { ...facts, highRisks: [] };
  return { facts, text: dailyDigestText(visibleFacts) };
}

function effectiveWeeklyText(state: Parameters<typeof buildWeeklyDigestFacts>[0], today: string) {
  const facts = buildWeeklyDigestFacts(state, today);
  const includeRisks = state.profile.learningNotifications?.riskAlerts ?? false;
  const visibleFacts = includeRisks ? facts : { ...facts, highRisks: [] };
  return { facts, text: weeklyDigestText(visibleFacts) };
}

async function markDigestSent(patch: { dailyDate?: string; weeklyWeek?: string }): Promise<void> {
  await mutateWorkspace((state) => {
    state.digestState = {
      ...(state.digestState ?? {}),
      ...(patch.dailyDate ? { lastDailyDigestDate: patch.dailyDate } : {}),
      ...(patch.weeklyWeek ? { lastWeeklyDigestWeek: patch.weeklyWeek } : {}),
    };
    appendAudit(state, "digest.sent", "workspace", {
      ...(patch.dailyDate ? { daily: patch.dailyDate } : {}),
      ...(patch.weeklyWeek ? { weekly: patch.weeklyWeek } : {}),
    });
    return state;
  });
}

/** 一次 sweep：检查偏好与幂等锚点 → 组装 → （可选 AI 导语）→ 发送 → 标记。 */
export async function runLearningDigestSweep(nowDate = new Date()): Promise<DigestSweepResult> {
  const ranAt = nowDate.toISOString();
  const state = await getWorkspace();
  const prefs = state.profile.learningNotifications;
  const email = state.profile.email.trim();
  const timezone = state.profile.timezone || "Asia/Shanghai";
  const today = dateOnlyInTimeZone(timezone, nowDate);
  const week = isoWeekOf(today);

  const result: DigestSweepResult = {
    ranAt,
    daily: { skipped: true, sent: false },
    weekly: { skipped: true, sent: false },
  };

  if (!email)
    return {
      ...result,
      daily: { ...result.daily, reason: "no-email" },
      weekly: { ...result.weekly, reason: "no-email" },
    };

  if (!prefs?.dailyDigest) {
    result.daily.reason = "disabled";
  } else if (state.digestState?.lastDailyDigestDate === today) {
    result.daily.reason = "already-sent";
  } else {
    const { facts, text } = effectiveDailyText(state, today);
    const lead = await generateDigestSummary({}, "daily", facts);
    const body = lead ? `${lead}\n\n${text}` : text;
    try {
      await deliverEmail({
        to: email,
        subject: `期末星图每日简报 · ${today}`,
        text: body,
        purpose: "finale-daily-digest",
      });
      // 发送成功后才标记；失败抛出 → 不写入 digestState，下次 sweep 重试。
      await markDigestSent({ dailyDate: today });
      result.daily = { skipped: false, sent: true };
    } catch {
      result.daily = { skipped: false, sent: false, reason: "delivery-failed" };
    }
  }

  if (!prefs?.weeklyDigest) {
    result.weekly.reason = "disabled";
  } else if (state.digestState?.lastWeeklyDigestWeek === week) {
    result.weekly.reason = "already-sent";
  } else {
    const { facts, text } = effectiveWeeklyText(state, today);
    const lead = await generateDigestSummary({}, "weekly", facts);
    const body = lead ? `${lead}\n\n${text}` : text;
    try {
      await deliverEmail({
        to: email,
        subject: `期末星图每周简报 · ${week}`,
        text: body,
        purpose: "finale-weekly-digest",
      });
      await markDigestSent({ weeklyWeek: week });
      result.weekly = { skipped: false, sent: true };
    } catch {
      result.weekly = { skipped: false, sent: false, reason: "delivery-failed" };
    }
  }

  return result;
}

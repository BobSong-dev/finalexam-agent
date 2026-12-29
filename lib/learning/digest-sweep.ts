import "server-only";

import { randomUUID } from "node:crypto";
import {
  dateOnlyInTimeZone,
  getWorkspace,
  mutateWorkspace,
  mutateWorkspaceConditionally,
  readWorkspaceInternal,
} from "../store/core";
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
  return { facts: visibleFacts, text: dailyDigestText(visibleFacts) };
}

function effectiveWeeklyText(state: Parameters<typeof buildWeeklyDigestFacts>[0], today: string) {
  const facts = buildWeeklyDigestFacts(state, today);
  const includeRisks = state.profile.learningNotifications?.riskAlerts ?? false;
  const visibleFacts = includeRisks ? facts : { ...facts, highRisks: [] };
  return { facts: visibleFacts, text: weeklyDigestText(visibleFacts) };
}

async function markDigestSent(
  id: string,
  patch: { dailyDate?: string; weeklyWeek?: string },
): Promise<void> {
  await mutateWorkspace((state) => {
    if (state.digestState?.reservation?.id !== id) throw new Error("简报预约已失效");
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
  const id = randomUUID();
  const reserved = await mutateWorkspaceConditionally((state) => {
    const prefs = state.profile.learningNotifications;
    const day = dateOnlyInTimeZone(state.profile.timezone || "Asia/Shanghai", nowDate);
    const needed =
      state.profile.email.trim() &&
      ((prefs?.dailyDigest && state.digestState?.lastDailyDigestDate !== day) ||
        (prefs?.weeklyDigest && state.digestState?.lastWeeklyDigestWeek !== isoWeekOf(day)));
    if (!needed) return { changed: false, result: "skip" };
    if ((state.digestState?.reservation?.expiresAt ?? 0) > Date.now())
      return { changed: false, result: "busy" };
    (state.digestState ??= {}).reservation = { id, expiresAt: Date.now() + 10 * 60_000 };
    return { changed: true, result: "reserved" };
  });
  if (reserved === "busy")
    return {
      ranAt: nowDate.toISOString(),
      daily: { skipped: true, sent: false, reason: "in-progress" },
      weekly: { skipped: true, sent: false, reason: "in-progress" },
    };
  try {
    return await sendReserved(nowDate, id);
  } finally {
    if (reserved === "reserved")
      await mutateWorkspaceConditionally((state) => {
        if (state.digestState?.reservation?.id !== id) return { changed: false, result: undefined };
        delete state.digestState.reservation;
        return { changed: true, result: undefined };
      });
  }
}

async function sendReserved(nowDate: Date, id: string): Promise<DigestSweepResult> {
  const ranAt = nowDate.toISOString();
  const state = await getWorkspace();
  const prefs = state.profile.learningNotifications;
  const email = state.profile.email.trim();
  const timezone = state.profile.timezone || "Asia/Shanghai";
  const today = dateOnlyInTimeZone(timezone, nowDate);
  async function confirm(key: "dailyDigest" | "weeklyDigest") {
    const latest = await readWorkspaceInternal();
    if (
      latest.digestState?.reservation?.id !== id ||
      latest.digestState.reservation.expiresAt <= Date.now() ||
      !latest.profile.learningNotifications?.[key] ||
      latest.profile.email.trim() !== email ||
      latest.profile.learningNotifications.riskAlerts !== prefs?.riskAlerts
    )
      throw new Error("通知配置已变化");
  }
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
      await confirm("dailyDigest");
      await deliverEmail({
        to: email,
        subject: `期末星图每日简报 · ${today}`,
        text: body,
        purpose: "finale-daily-digest",
      });
      // 发送成功后才标记；失败抛出 → 不写入 digestState，下次 sweep 重试。
      await markDigestSent(id, { dailyDate: today });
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
      await confirm("weeklyDigest");
      await deliverEmail({
        to: email,
        subject: `期末星图每周简报 · ${week}`,
        text: body,
        purpose: "finale-weekly-digest",
      });
      await markDigestSent(id, { weeklyWeek: week });
      result.weekly = { skipped: false, sent: true };
    } catch {
      result.weekly = { skipped: false, sent: false, reason: "delivery-failed" };
    }
  }

  return result;
}

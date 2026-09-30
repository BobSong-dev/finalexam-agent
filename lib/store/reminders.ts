import "server-only";

import { mutateWorkspace, now } from "./core";
import { appendAudit } from "./audit";
import type { ReminderDelivery } from "../workspace-types";

/**
 * F6 · PART B：提醒送达状态域。
 *
 * 只持久化 reminderId 级元数据（lastDeliveredAt / dismissedUntil /
 * lastFingerprint），绝不持久化提醒内容；≤100 条，超限确定性淘汰最旧。
 */

const STATE_MAX_ENTRIES = 100;

function prune(state: Record<string, ReminderDelivery>): Record<string, ReminderDelivery> {
  // 先反转再稳定排序：同一时刻写入的记录里，后插入（更新）的优先保留。
  const entries = Object.entries(state)
    .reverse()
    .sort((left, right) => right[1].lastDeliveredAt.localeCompare(left[1].lastDeliveredAt));
  return Object.fromEntries(entries.slice(0, STATE_MAX_ENTRIES));
}

/** 记录送达（站内提醒条仅在用户显式忽略时写入；邮件链路由 sweep 写入）。 */
export async function recordRemindersDelivered(
  deliveries: Array<{ id: string; fingerprint?: string }>,
): Promise<void> {
  if (!deliveries.length) return;
  const at = now();
  await mutateWorkspace((state) => {
    const current = { ...(state.reminderState ?? {}) };
    for (const entry of deliveries) {
      const previous = current[entry.id];
      current[entry.id] = {
        lastDeliveredAt: at,
        ...(previous?.dismissedUntil ? { dismissedUntil: previous.dismissedUntil } : {}),
        ...(entry.fingerprint ? { lastFingerprint: entry.fingerprint } : {}),
      };
    }
    state.reminderState = prune(current);
    appendAudit(state, "reminders.delivered", "workspace", { count: deliveries.length });
    return state;
  });
}

/** 暂时忽略一条提醒（dismissedUntil 之前不再交付）。 */
export async function dismissReminder(id: string, untilIso: string): Promise<void> {
  const at = now();
  await mutateWorkspace((state) => {
    const current = { ...(state.reminderState ?? {}) };
    const previous = current[id];
    current[id] = {
      lastDeliveredAt: previous?.lastDeliveredAt ?? at,
      dismissedUntil: untilIso,
      ...(previous?.lastFingerprint ? { lastFingerprint: previous.lastFingerprint } : {}),
    };
    state.reminderState = prune(current);
    appendAudit(state, "reminder.dismissed", id, { until: untilIso.slice(0, 10) });
    return state;
  });
}

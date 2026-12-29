import "server-only";

import {
  WorkspaceStoreError,
  clone,
  isValidDateOnly,
  mutateWorkspace,
  mutateWorkspaceConditionally,
  PLAN_WINDOW_DAYS,
} from "./core";
import { appendAudit } from "./audit";
import { isValidClockTime, rebuildTasksInState } from "./scheduling";
import type { WorkspaceState } from "../workspace-types";

/**
 * Batch 10（P2）：profile / availability domain。逐字搬家（自 workspace-store），
 * 无行为修改。
 *
 * mutation invariant（三个 API 逐字保持）：
 * - updateWorkspaceProfile：1× mutateWorkspace，prepare → 写 profile →
 *   scheduleChanged 则 rebuild → audit → clone；
 * - updateAvailability：normalize（mutation 外校验）→ 1× mutateWorkspace，
 *   写 availability → rebuild → audit → clone；
 * - updateWorkspacePatch：组合 PATCH——availability 校验先于 mutation
 *   （无效组合请求不能持久化其 profile 半边），单次 conditional mutation 内
 *   完成 profile/availability 写入、rebuild、audit（profile 优先于
 *   availability 的 audit 顺序保持），partial-patch 语义（未提供字段不覆盖）、
 *   verified 重置边界（email/school 变更）逐字保持。
 *
 * 依赖方向：profile → core / audit / scheduling / types；
 * 禁止依赖 workspace-store 或其他 domain。
 */

export function isValidTimeZone(value: string): boolean {
  if (typeof value !== "string" || !value.trim() || value.length > 64) return false;
  try {
    new Intl.DateTimeFormat("en-CA", { timeZone: value.trim() });
    return true;
  } catch {
    return false;
  }
}

type EditableWorkspaceProfile = Pick<
  WorkspaceState["profile"],
  "displayName" | "email" | "school" | "examGoal" | "timezone" | "studyDayStart"
>;
type WorkspaceProfilePatch = Partial<EditableWorkspaceProfile> & {
  /** F6：主动学习通知偏好（三个布尔，默认全关）。 */
  learningNotifications?: WorkspaceState["profile"]["learningNotifications"];
};

interface PreparedProfileUpdate {
  profile: WorkspaceState["profile"];
  changed: boolean;
  verificationBoundaryChanged: boolean;
  scheduleChanged: boolean;
}

/** 布尔三元组校验：多余键/类型错误一律拒绝（不静默修复）。 */
function normalizeNotificationPrefs(
  input: WorkspaceProfilePatch["learningNotifications"],
  current: WorkspaceState["profile"]["learningNotifications"],
): WorkspaceState["profile"]["learningNotifications"] {
  if (input === undefined) return current;
  if (!input || typeof input !== "object" || Array.isArray(input))
    throw new WorkspaceStoreError("通知偏好格式无效。", 400);
  for (const key of ["dailyDigest", "weeklyDigest", "riskAlerts"] as const) {
    if (typeof input[key] !== "boolean")
      throw new WorkspaceStoreError(`通知偏好 ${key} 必须是布尔值。`, 400);
  }
  return {
    dailyDigest: input.dailyDigest,
    weeklyDigest: input.weeklyDigest,
    riskAlerts: input.riskAlerts,
  };
}

function prepareProfileUpdate(
  state: WorkspaceState,
  input: WorkspaceProfilePatch,
): PreparedProfileUpdate {
  const displayName =
    typeof input.displayName === "string" ? input.displayName.trim() : state.profile.displayName;
  const email =
    typeof input.email === "string" ? input.email.trim().toLowerCase() : state.profile.email;
  const school = typeof input.school === "string" ? input.school.trim() : state.profile.school;
  const examGoal =
    typeof input.examGoal === "string" ? input.examGoal.trim() : state.profile.examGoal;
  const timezone =
    typeof input.timezone === "string" && input.timezone.trim()
      ? input.timezone.trim()
      : state.profile.timezone;
  const studyDayStart =
    typeof input.studyDayStart === "string" && input.studyDayStart.trim()
      ? input.studyDayStart.trim()
      : state.profile.studyDayStart;
  const learningNotifications = normalizeNotificationPrefs(
    input.learningNotifications,
    state.profile.learningNotifications,
  );
  if (
    displayName.length > 80 ||
    email.length > 160 ||
    school.length > 120 ||
    examGoal.length > 240
  ) {
    throw new WorkspaceStoreError("个人资料字段超出允许长度。", 400);
  }
  if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    throw new WorkspaceStoreError("邮箱格式无效。", 400);
  }
  if (!isValidTimeZone(timezone))
    throw new WorkspaceStoreError("时区无效，请使用 IANA 时区名，例如 Asia/Shanghai。", 400);
  if (!isValidClockTime(studyDayStart))
    throw new WorkspaceStoreError("每日学习开始时间必须是 HH:MM。", 400);
  const verificationBoundaryChanged =
    email !== state.profile.email || school !== state.profile.school;
  const scheduleChanged =
    timezone !== state.profile.timezone || studyDayStart !== state.profile.studyDayStart;
  const profile = {
    ...state.profile,
    displayName,
    email,
    school,
    examGoal,
    timezone,
    studyDayStart,
    ...(learningNotifications ? { learningNotifications } : {}),
    // A manually edited email or school must never retain a previous
    // verification grant. The next OTP verification re-establishes the
    // school boundary from the configured domain mapping.
    verified: verificationBoundaryChanged ? false : state.profile.verified,
  };
  const notificationsChanged =
    JSON.stringify(learningNotifications) !== JSON.stringify(state.profile.learningNotifications);
  return {
    profile,
    changed:
      displayName !== state.profile.displayName ||
      email !== state.profile.email ||
      school !== state.profile.school ||
      examGoal !== state.profile.examGoal ||
      timezone !== state.profile.timezone ||
      studyDayStart !== state.profile.studyDayStart ||
      profile.verified !== state.profile.verified ||
      notificationsChanged,
    verificationBoundaryChanged,
    scheduleChanged,
  };
}

function appendProfileUpdateAudit(state: WorkspaceState, update: PreparedProfileUpdate): void {
  appendAudit(state, "profile.updated", "workspace", {
    hasEmail: Boolean(update.profile.email),
    hasSchool: Boolean(update.profile.school),
    verificationReset: update.verificationBoundaryChanged,
    scheduleChanged: update.scheduleChanged,
  });
}

export async function updateWorkspaceProfile(
  input: Partial<WorkspaceState["profile"]>,
): Promise<WorkspaceState> {
  return mutateWorkspace((state) => {
    const update = prepareProfileUpdate(state, input);
    state.profile = update.profile;
    // A changed timezone or first study slot shifts the whole plan window.
    if (update.scheduleChanged) rebuildTasksInState(state);
    appendProfileUpdateAudit(state, update);
    return clone(state);
  });
}

function normalizeAvailabilityInput(input: unknown): WorkspaceState["availability"] {
  // The persisted plan window is a rolling 7 days (rollAvailabilityForward
  // normalizes to exactly PLAN_WINDOW_DAYS entries). Accepting more would
  // silently drop the extra days on the next mutation, so the contract is
  // aligned with what is actually honored.
  if (!Array.isArray(input) || input.length < 1 || input.length > PLAN_WINDOW_DAYS) {
    throw new WorkspaceStoreError(`可用时间必须包含 1–${PLAN_WINDOW_DAYS} 天。`, 400);
  }
  const entries = input.map((value) => {
    if (!value || typeof value !== "object" || Array.isArray(value))
      throw new WorkspaceStoreError("可用时间格式无效。", 400);
    const item = value as { date?: unknown; minutes?: unknown };
    if (
      typeof item.date !== "string" ||
      !isValidDateOnly(item.date) ||
      typeof item.minutes !== "number" ||
      !Number.isInteger(item.minutes) ||
      item.minutes < 0 ||
      item.minutes > 720
    ) {
      throw new WorkspaceStoreError("可用时间必须是有效日期和 0–720 的整数分钟。", 400);
    }
    return { date: item.date, minutes: item.minutes };
  });
  const dates = new Set<string>();
  for (const item of entries) {
    if (dates.has(item.date)) throw new WorkspaceStoreError("可用时间日期不能重复。", 400);
    dates.add(item.date);
  }
  return entries.sort((left, right) => left.date.localeCompare(right.date));
}

function availabilityMatches(
  left: WorkspaceState["availability"],
  right: WorkspaceState["availability"],
): boolean {
  return (
    left.length === right.length &&
    left.every((entry, index) => {
      const other = right[index];
      return Boolean(other && entry.date === other.date && entry.minutes === other.minutes);
    })
  );
}

export async function updateAvailability(input: unknown): Promise<WorkspaceState> {
  const entries = normalizeAvailabilityInput(input);
  return mutateWorkspace((state) => {
    state.availability = entries;
    rebuildTasksInState(state);
    appendAudit(state, "availability.updated", "workspace", { days: entries.length });
    return clone(state);
  });
}

/** Apply profile and availability fields as one all-or-nothing PATCH. */
export async function updateWorkspacePatch(
  input: WorkspaceProfilePatch & { availability?: unknown },
): Promise<WorkspaceState> {
  // Availability validation is state-independent. Run it before entering the
  // mutation so an invalid combined request cannot persist its profile half.
  const availabilityProvided = input.availability !== undefined;
  const availability = availabilityProvided
    ? normalizeAvailabilityInput(input.availability)
    : undefined;
  const profileProvided =
    [
      input.displayName,
      input.email,
      input.school,
      input.examGoal,
      input.timezone,
      input.studyDayStart,
    ].some((value) => typeof value === "string") || input.learningNotifications !== undefined;

  const state = await mutateWorkspaceConditionally((current) => {
    const profileUpdate = profileProvided ? prepareProfileUpdate(current, input) : undefined;
    const availabilityChanged = Boolean(
      availability && !availabilityMatches(current.availability, availability),
    );
    if (profileUpdate?.changed) current.profile = profileUpdate.profile;
    if (availability && availabilityChanged) current.availability = availability;

    if (profileUpdate?.scheduleChanged || availabilityChanged) rebuildTasksInState(current);
    if (profileUpdate?.changed) appendProfileUpdateAudit(current, profileUpdate);
    if (availabilityChanged)
      appendAudit(current, "availability.updated", "workspace", {
        days: availability?.length ?? 0,
      });

    return {
      changed: Boolean(profileUpdate?.changed || availabilityChanged),
      // Return the live object so the conditional wrapper's updatedAt change
      // is visible before the outer clone is made.
      result: current,
    };
  });
  return clone(state);
}

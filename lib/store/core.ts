import "server-only";

import { randomUUID } from "node:crypto";
import { mkdir, open, readFile, readdir, rename, stat, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { isImageMaterial } from "../material-file";
import { repairInsightCards } from "../learning/insights";
import { dataDirectoryInput } from "../config";
import { migrateWorkspaceRaw } from "../workspace-migrations";
import {
  LEARNING_PROFILE_MAX_BYTES,
  TUTOR_MESSAGE_MAX_CHARS,
  TUTOR_THREADS_MAX,
  TUTOR_THREAD_MESSAGES_MAX,
  TUTOR_THREADS_MAX_BYTES,
  WORKSPACE_SCHEMA_VERSION,
} from "../workspace-types";
import type {
  LearningProfileHighlight,
  LearningProfileSnapshot,
  TutorThread,
  WorkspaceState,
  AssessmentAttempt,
} from "../workspace-types";
import type { Insight } from "../types";

/** Batch 0a 随 emptyWorkspace 一并迁入的领域默认值（profile 侧也引用）。 */
export const DEFAULT_STUDY_DAY_START = "18:30";

export function clamp(value: number, lower: number, upper: number): number {
  return Math.max(lower, Math.min(upper, value));
}

/**
 * 唯一性约束：writeTail / stateCache / uploadReconciliation / orphanSweeper
 * 四个模块级可变状态只允许存在于本文件。域模块（及过渡态的 workspace-store）
 * 一律从这里 import 读写原语，禁止复制状态或包装出第二份。
 *
 * 本文件禁止 import 任何 domain 模块与 workspace-store 本身。
 */

const STATE_FILENAME = "workspace.json";

const UPLOAD_DIRECTORY = "uploads";

export const DEFAULT_AVAILABILITY_MINUTES = 120;

export const PLAN_WINDOW_DAYS = 7;

export const UPLOAD_ORPHAN_GRACE_MS = 120_000;

const STATE_LOCK_STALE_MS = 30_000;

const ORPHAN_SWEEP_INTERVAL_MS = 10 * 60_000;

let emptySnapshot: { file: string; day: string; updatedAt: string } | undefined;
let writeTail: Promise<void> = Promise.resolve();
let uploadReconciliation: Promise<void> | undefined;
let orphanSweeper: NodeJS.Timeout | undefined;

/**
 * 进程内读取缓存。每次 getWorkspace 都重新读盘 + 解析整份 JSON，在 2 秒轮询下
 * 会变成持续的全量 IO；这里用文件路径、inode、mtime 和 size 判断文件是否真的变了。
 */
let stateCache:
  | { ino: number; filename: string; state: WorkspaceState; mtimeMs: number; size: number }
  | undefined;

function invalidateStateCache(): void {
  stateCache = undefined;
}

export class WorkspaceStoreError extends Error {
  constructor(
    message: string,
    readonly status = 400,
  ) {
    super(message);
    this.name = "WorkspaceStoreError";
  }
}

export function getWorkspaceDataDirectory(): string {
  // The data root is deliberately configurable for self-hosting. It is used
  // only by Node runtime route handlers, never bundled into a client asset.
  return path.resolve(/* turbopackIgnore: true */ dataDirectoryInput() || "data");
}

export function getStatePath(): string {
  return path.join(/* turbopackIgnore: true */ getWorkspaceDataDirectory(), STATE_FILENAME);
}

export function getUploadsDirectory(): string {
  return path.join(/* turbopackIgnore: true */ getWorkspaceDataDirectory(), UPLOAD_DIRECTORY);
}

export function getSharedDirectory(): string {
  return path.join(
    /* turbopackIgnore: true */ getWorkspaceDataDirectory(),
    UPLOAD_DIRECTORY,
    "shared",
  );
}

export function now(): string {
  return new Date().toISOString();
}

function dateOnly(date = new Date()): string {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

/**
 * Calendar date "today" in a named IANA timezone. The self-hosted runtime may
 * run in a different timezone than the learner (Docker defaults to UTC), so
 * the plan window must roll at the learner's midnight, not the host's.
 */
export function dateOnlyInTimeZone(timeZone: string, date = new Date()): string {
  try {
    const parts = new Intl.DateTimeFormat("en-CA", {
      timeZone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    }).formatToParts(date);
    const year = parts.find((part) => part.type === "year")?.value;
    const month = parts.find((part) => part.type === "month")?.value;
    const day = parts.find((part) => part.type === "day")?.value;
    if (year && month && day) return `${year}-${month}-${day}`;
  } catch {
    // Invalid persisted timezone values are fail-safe: fall back to host date.
  }
  return dateOnly(date);
}

export function addDaysToDateOnly(date: string, offset: number): string {
  const value = new Date(`${date}T00:00:00.000Z`);
  value.setUTCDate(value.getUTCDate() + offset);
  return value.toISOString().slice(0, 10);
}

/** 今天（学习者时区）。纯 helper：community/plan/practice 共用，随日期工具存放。 */
export function workspaceToday(state: WorkspaceState): string {
  return dateOnlyInTimeZone(state.profile.timezone || "Asia/Shanghai");
}

/** 纯日期字符串校验（YYYY-MM-DD 且为真实日历日）。 */
export function isValidDateOnly(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const date = new Date(`${value}T00:00:00.000Z`);
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

export function defaultAvailability(timeZone = "Asia/Shanghai"): WorkspaceState["availability"] {
  const today = dateOnlyInTimeZone(timeZone);
  return Array.from({ length: PLAN_WINDOW_DAYS }, (_, index) => ({
    date: addDaysToDateOnly(today, index),
    minutes: DEFAULT_AVAILABILITY_MINUTES,
  }));
}

export function emptyWorkspace(): WorkspaceState {
  return {
    version: WORKSPACE_SCHEMA_VERSION,
    updatedAt: now(),
    planSource: "schedule",
    planGenerationLease: undefined,
    profile: {
      id: "local-workspace",
      displayName: "",
      email: "",
      school: "",
      verified: false,
      credits: 0,
      examGoal: "在期末前完成一轮高频考点复习",
      timezone: "Asia/Shanghai",
      studyDayStart: DEFAULT_STUDY_DAY_START,
      aiUsage: { inputTokens: 0, outputTokens: 0, requests: 0 },
    },
    courses: [],
    availability: defaultAvailability("Asia/Shanghai"),
    materials: [],
    insights: [],
    questions: [],
    tasks: [],
    sharedMaterials: [],
    ledger: [],
    documentAnalyses: {},
    courseSyntheses: {},
    assessmentAttempts: [],
    knowledgeMastery: {},
    practiceSessions: [],
    auditLog: [],
    sharedMaterialRecords: [],
    sharedReports: [],
    unlockGrants: [],
    otpChallenges: [],
    missedTasks: [],
    processingJobs: [],
    processingErrors: [],
    hiddenInsights: [],
    answerOverrides: {},
  };
}

export function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

export function isWorkspaceState(value: unknown): value is WorkspaceState {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const candidate = value as Record<string, unknown>;
  return (
    candidate.version === WORKSPACE_SCHEMA_VERSION &&
    Boolean(
      candidate.profile &&
      typeof candidate.profile === "object" &&
      !Array.isArray(candidate.profile),
    ) &&
    Array.isArray(candidate.courses) &&
    Array.isArray(candidate.materials)
  );
}

export function normalizeWorkspaceState(value: WorkspaceState): WorkspaceState {
  const empty = emptyWorkspace();
  const candidate = value as Partial<WorkspaceState>;
  const state: WorkspaceState = {
    ...empty,
    ...candidate,
    revision:
      Number.isSafeInteger(candidate.revision) && candidate.revision! >= 0 ? candidate.revision : 0,
    profile: {
      ...empty.profile,
      ...(candidate.profile && typeof candidate.profile === "object" ? candidate.profile : {}),
    },
    courses: Array.isArray(candidate.courses) ? candidate.courses : [],
    availability: Array.isArray(candidate.availability)
      ? candidate.availability
      : empty.availability,
    materials: Array.isArray(candidate.materials) ? candidate.materials : [],
    insights: Array.isArray(candidate.insights) ? candidate.insights.map(normalizeInsight) : [],
    questions: Array.isArray(candidate.questions) ? candidate.questions : [],
    tasks: Array.isArray(candidate.tasks) ? candidate.tasks : [],
    sharedMaterials: Array.isArray(candidate.sharedMaterials) ? candidate.sharedMaterials : [],
    ledger: Array.isArray(candidate.ledger) ? candidate.ledger : [],
    documentAnalyses: isRecord(candidate.documentAnalyses) ? candidate.documentAnalyses : {},
    courseSyntheses: isRecord(candidate.courseSyntheses) ? candidate.courseSyntheses : {},
    assessmentAttempts: Array.isArray(candidate.assessmentAttempts)
      ? candidate.assessmentAttempts.map(normalizeAttempt)
      : [],
    knowledgeMastery: sanitizeKnowledgeMastery(candidate.knowledgeMastery),
    practiceSessions: Array.isArray(candidate.practiceSessions) ? candidate.practiceSessions : [],
    auditLog: Array.isArray(candidate.auditLog) ? candidate.auditLog : [],
    sharedMaterialRecords: Array.isArray(candidate.sharedMaterialRecords)
      ? candidate.sharedMaterialRecords
      : [],
    sharedReports: Array.isArray(candidate.sharedReports) ? candidate.sharedReports : [],
    unlockGrants: Array.isArray(candidate.unlockGrants) ? candidate.unlockGrants : [],
    otpChallenges: Array.isArray(candidate.otpChallenges) ? candidate.otpChallenges : [],
    missedTasks: Array.isArray(candidate.missedTasks) ? candidate.missedTasks : [],
    processingJobs: Array.isArray(candidate.processingJobs) ? candidate.processingJobs : [],
    processingErrors: Array.isArray(candidate.processingErrors) ? candidate.processingErrors : [],
    hiddenInsights: Array.isArray(candidate.hiddenInsights)
      ? candidate.hiddenInsights.filter((id): id is string => typeof id === "string")
      : [],
    answerOverrides: isRecord(candidate.answerOverrides)
      ? (candidate.answerOverrides as WorkspaceState["answerOverrides"])
      : {},
    learningProfile: sanitizeLearningProfile(candidate.learningProfile),
    tutorThreads: sanitizeTutorThreads(candidate.tutorThreads),
    calendarToken: sanitizeCalendarToken(candidate.calendarToken),
    reminderState: sanitizeReminderState(candidate.reminderState),
    digestState: sanitizeDigestState(candidate.digestState),
  };
  for (const material of state.materials) {
    if (typeof material?.name !== "string" || !isImageMaterial(material)) continue;
    material.pages = 1;
    const analysis = state.documentAnalyses[material.id];
    if (analysis) analysis.pageCount = 1;
  }
  repairInsightCards(state);
  return state;
}

// ── F6：日历 token / 提醒状态 / digest 状态的确定性兜底 ────────────────

/**
 * F7 · 根因修复：knowledgeMastery 的读取侧确定性自愈。
 * 真实数据中出现过非数字 mastery（NaN）——它会让 EMA/SRS 永久传播 NaN
 * （clamp 对 NaN 不生效）。修复策略（保守、可恢复）：
 * - mastery 非数字 → 0（"未知视为偏弱"），保留 attempts/correct/SRS 事实；
 * - attempts/correct 非法 → 收敛为非负整数；
 * - ease/intervalDays 非法 → 丢弃字段（回到默认调度）；
 * - due 非法日期 → 丢弃字段（回到「无到期」）。
 * 不删除任何记录、不动 key/title。
 */
function sanitizeKnowledgeMastery(value: unknown): WorkspaceState["knowledgeMastery"] {
  if (!isRecord(value)) return {};
  const result: WorkspaceState["knowledgeMastery"] = {};
  for (const [courseId, rawBucket] of Object.entries(value)) {
    if (!courseId || !isRecord(rawBucket)) continue;
    const bucket: WorkspaceState["knowledgeMastery"][string] = {};
    for (const [key, rawRecord] of Object.entries(rawBucket)) {
      if (!key || !isRecord(rawRecord)) continue;
      const record = rawRecord as Record<string, unknown>;
      const title = typeof record.title === "string" ? record.title : key;
      const mastery =
        typeof record.mastery === "number" && Number.isFinite(record.mastery)
          ? clamp(Math.round(record.mastery), 0, 100)
          : 0;
      const attempts =
        typeof record.attempts === "number" && Number.isFinite(record.attempts)
          ? Math.max(0, Math.round(record.attempts))
          : 0;
      const correct =
        typeof record.correct === "number" && Number.isFinite(record.correct)
          ? Math.max(0, Math.round(record.correct))
          : 0;
      const ease =
        typeof record.ease === "number" && Number.isFinite(record.ease) ? record.ease : undefined;
      const intervalDays =
        typeof record.intervalDays === "number" && Number.isFinite(record.intervalDays)
          ? record.intervalDays
          : undefined;
      const due =
        typeof record.due === "string" && isValidDateOnly(record.due) ? record.due : undefined;
      const lastPracticedAt =
        typeof record.lastPracticedAt === "string" && record.lastPracticedAt.length <= 40
          ? record.lastPracticedAt
          : undefined;
      bucket[key] = {
        key,
        title,
        mastery,
        attempts,
        correct,
        ...(lastPracticedAt ? { lastPracticedAt } : {}),
        ...(intervalDays !== undefined ? { intervalDays } : {}),
        ...(ease !== undefined ? { ease } : {}),
        ...(due ? { due } : {}),
        ...(record.rescheduled === true ? { rescheduled: true } : {}),
      };
    }
    if (Object.keys(bucket).length) result[courseId] = bucket;
  }
  return result;
}

function sanitizeCalendarToken(value: unknown): WorkspaceState["calendarToken"] {
  if (!isRecord(value)) return undefined;
  const tokenHash = typeof value.tokenHash === "string" ? value.tokenHash.trim() : "";
  const createdAt = typeof value.createdAt === "string" ? value.createdAt : "";
  if (!/^[0-9a-f]{64}$/.test(tokenHash) || !createdAt || createdAt.length > 40) return undefined;
  return { tokenHash, createdAt };
}

/** 只保留合法 id 的最近 100 条送达记录（按 lastDeliveredAt 淘汰最旧）。 */
function sanitizeReminderState(value: unknown): WorkspaceState["reminderState"] {
  if (!isRecord(value)) return undefined;
  const entries: Array<[string, NonNullable<WorkspaceState["reminderState"]>[string]]> = [];
  for (const [id, raw] of Object.entries(value)) {
    if (!id || id.length > 120 || !isRecord(raw)) continue;
    const lastDeliveredAt = typeof raw.lastDeliveredAt === "string" ? raw.lastDeliveredAt : "";
    const dismissedUntil = typeof raw.dismissedUntil === "string" ? raw.dismissedUntil : undefined;
    const lastFingerprint =
      typeof raw.lastFingerprint === "string" ? raw.lastFingerprint.slice(0, 128) : undefined;
    if (!lastDeliveredAt || lastDeliveredAt.length > 40) continue;
    entries.push([
      id,
      {
        lastDeliveredAt,
        ...(dismissedUntil && dismissedUntil.length <= 40 ? { dismissedUntil } : {}),
        ...(lastFingerprint ? { lastFingerprint } : {}),
      },
    ]);
  }
  if (!entries.length) return undefined;
  // 与 store/reminders 相同的平局语义：同一时刻后写入的优先保留。
  entries
    .reverse()
    .sort((left, right) => right[1].lastDeliveredAt.localeCompare(left[1].lastDeliveredAt));
  return Object.fromEntries(entries.slice(0, 100));
}

function sanitizeDigestState(value: unknown): WorkspaceState["digestState"] {
  if (!isRecord(value)) return undefined;
  const lastDailyDigestDate =
    typeof value.lastDailyDigestDate === "string" &&
    /^\d{4}-\d{2}-\d{2}$/.test(value.lastDailyDigestDate)
      ? value.lastDailyDigestDate
      : undefined;
  const lastWeeklyDigestWeek =
    typeof value.lastWeeklyDigestWeek === "string" &&
    /^\d{4}-W\d{2}$/.test(value.lastWeeklyDigestWeek)
      ? value.lastWeeklyDigestWeek
      : undefined;
  const r = value.reservation;
  const reservation =
    isRecord(r) &&
    typeof r.id === "string" &&
    typeof r.expiresAt === "number" &&
    r.expiresAt > Date.now()
      ? { id: r.id, expiresAt: r.expiresAt }
      : undefined;
  if (!lastDailyDigestDate && !lastWeeklyDigestWeek && !reservation) return undefined;
  return {
    ...(reservation ? { reservation } : {}),
    ...(lastDailyDigestDate ? { lastDailyDigestDate } : {}),
    ...(lastWeeklyDigestWeek ? { lastWeeklyDigestWeek } : {}),
  };
}

// ── F4：Tutor 线程的确定性兜底裁剪（磁盘旧数据 / 手工编辑共用）────────

function sanitizeTutorMessage(value: unknown): TutorThread["messages"][number] | undefined {
  if (!isRecord(value)) return undefined;
  const role = value.role === "user" || value.role === "assistant" ? value.role : undefined;
  const content = typeof value.content === "string" ? value.content.trim() : "";
  const createdAt = typeof value.createdAt === "string" ? value.createdAt : "";
  if (!role || !content || !createdAt || createdAt.length > 40) return undefined;
  const citations = Array.isArray(value.citations)
    ? value.citations.filter(
        (id): id is string => typeof id === "string" && /^src-[0-9a-f]{10}$/.test(id),
      )
    : [];
  return {
    role,
    content: content.slice(0, TUTOR_MESSAGE_MAX_CHARS),
    ...(citations.length ? { citations: [...new Set(citations)] } : {}),
    createdAt,
  };
}

/** 结构校验 + 上限裁剪：无效线程丢弃，超限从最旧开始删。 */
export function sanitizeTutorThreads(value: unknown): Record<string, TutorThread> {
  if (!isRecord(value)) return {};
  const threads: Record<string, TutorThread> = {};
  for (const [insightId, raw] of Object.entries(value)) {
    if (!insightId || insightId.length > 200 || !isRecord(raw)) continue;
    const courseId = typeof raw.courseId === "string" ? raw.courseId : "";
    const updatedAt = typeof raw.updatedAt === "string" ? raw.updatedAt : "";
    const rawMessages = Array.isArray(raw.messages) ? raw.messages : [];
    if (!courseId || !updatedAt || updatedAt.length > 40 || !rawMessages.length) continue;
    const messages = rawMessages
      .map(sanitizeTutorMessage)
      .filter((message): message is TutorThread["messages"][number] => Boolean(message))
      .slice(0, TUTOR_THREAD_MESSAGES_MAX);
    if (!messages.length) continue;
    threads[insightId] = {
      insightId,
      courseId,
      updatedAt,
      messages,
    };
  }
  // 线程数与总字节硬顶：确定性淘汰最久未更新的线程。
  const byRecency = Object.values(threads).sort((left, right) =>
    right.updatedAt.localeCompare(left.updatedAt),
  );
  while (byRecency.length > TUTOR_THREADS_MAX) {
    const dropped = byRecency.pop();
    if (dropped) delete threads[dropped.insightId];
  }
  const totalBytes = () => Buffer.byteLength(JSON.stringify(threads), "utf8");
  while (totalBytes() > TUTOR_THREADS_MAX_BYTES && byRecency.length) {
    const dropped = byRecency.pop();
    if (!dropped) break;
    delete threads[dropped.insightId];
  }
  return threads;
}

// ── F3：学习画像快照的确定性裁剪（磁盘旧数据 / AI 输出共用）──────────────

const PROFILE_HIGHLIGHTS_MAX = 5;
const PROFILE_NOTES_MAX = 3;
const PROFILE_NARRATIVE_MAX = 200;
const PROFILE_NOTE_MAX = 80;

function sanitizeHighlight(value: unknown): LearningProfileHighlight | undefined {
  if (!isRecord(value)) return undefined;
  const knowledgeKey = typeof value.knowledgeKey === "string" ? value.knowledgeKey.trim() : "";
  const title = typeof value.title === "string" ? value.title.trim() : "";
  const note = typeof value.note === "string" ? value.note.trim() : "";
  if (!knowledgeKey || knowledgeKey.length > 120 || !title || title.length > 160) return undefined;
  if (!note) return undefined;
  return { knowledgeKey, title, note: note.slice(0, PROFILE_NOTE_MAX) };
}

function sanitizeHighlights(value: unknown): LearningProfileHighlight[] {
  if (!Array.isArray(value)) return [];
  const highlights: LearningProfileHighlight[] = [];
  for (const entry of value) {
    const sanitized = sanitizeHighlight(entry);
    if (sanitized) highlights.push(sanitized);
    if (highlights.length >= PROFILE_HIGHLIGHTS_MAX) break;
  }
  return highlights;
}

function byteLength(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(value) ?? "", "utf8");
}

/**
 * 校验并裁剪画像快照：字段形状、条数/长度上限、总大小 ≤4KB
 * （超限时从各列表尾部逐步丢弃）。任何关键字段无效 → 整体丢弃（缺省），
 * 绝不返回半修复的数据——画像只是 AI 总结，丢弃即回退为"未生成"。
 */
export function sanitizeLearningProfile(value: unknown): LearningProfileSnapshot | undefined {
  if (!isRecord(value)) return undefined;
  const updatedAt = typeof value.updatedAt === "string" ? value.updatedAt : "";
  const promptVersion = typeof value.promptVersion === "string" ? value.promptVersion.trim() : "";
  const inputFingerprint =
    typeof value.inputFingerprint === "string" ? value.inputFingerprint.trim() : "";
  const narrative = typeof value.narrative === "string" ? value.narrative.trim() : "";
  if (!updatedAt || updatedAt.length > 40 || !promptVersion || promptVersion.length > 40)
    return undefined;
  if (!inputFingerprint || inputFingerprint.length > 128 || !narrative) return undefined;
  const snapshot: LearningProfileSnapshot = {
    updatedAt,
    promptVersion,
    inputFingerprint,
    narrative: narrative.slice(0, PROFILE_NARRATIVE_MAX),
    strengths: sanitizeHighlights(value.strengths),
    weaknesses: sanitizeHighlights(value.weaknesses),
    commonMistakes: sanitizeHighlights(value.commonMistakes),
    learningStyleNotes: Array.isArray(value.learningStyleNotes)
      ? value.learningStyleNotes
          .filter((note): note is string => typeof note === "string" && Boolean(note.trim()))
          .map((note) => note.trim().slice(0, PROFILE_NOTE_MAX))
          .slice(0, PROFILE_NOTES_MAX)
      : [],
  };
  // 防膨胀硬顶：超预算时先丢 style notes，再从尾部丢各列表条目。
  while (byteLength(snapshot) > LEARNING_PROFILE_MAX_BYTES) {
    if (snapshot.learningStyleNotes.length)
      snapshot.learningStyleNotes = snapshot.learningStyleNotes.slice(0, -1);
    else if (snapshot.commonMistakes.length)
      snapshot.commonMistakes = snapshot.commonMistakes.slice(0, -1);
    else if (snapshot.weaknesses.length) snapshot.weaknesses = snapshot.weaknesses.slice(0, -1);
    else if (snapshot.strengths.length) snapshot.strengths = snapshot.strengths.slice(0, -1);
    else {
      snapshot.narrative = snapshot.narrative.slice(0, Math.max(1, snapshot.narrative.length - 50));
    }
  }
  return snapshot;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function normalizeAttempt(value: AssessmentAttempt): AssessmentAttempt {
  return {
    ...value,
    items: Array.isArray(value.items) ? value.items : [],
    graded: Number.isFinite(value.graded) ? value.graded : value.total,
  };
}

function normalizeInsight(value: Insight): Insight {
  const frequency = Number.isFinite(value.frequency) ? Math.max(1, Math.round(value.frequency)) : 1;
  const importance =
    Number.isInteger(value.importance) && value.importance >= 1 && value.importance <= 5
      ? value.importance
      : Math.min(5, frequency);
  const mastery = Number.isFinite(value.mastery) ? clamp(Math.round(value.mastery), 0, 100) : 0;
  return { ...value, frequency, importance, mastery };
}

export async function ensureDirectories(): Promise<void> {
  await Promise.all([
    mkdir(getWorkspaceDataDirectory(), { recursive: true }),
    mkdir(getUploadsDirectory(), { recursive: true }),
    mkdir(getSharedDirectory(), { recursive: true }),
  ]);
}

export async function readWorkspaceInternal(): Promise<WorkspaceState> {
  // 首次清扫与写入共用锁，导入时不能在附件校验之前按旧索引删除文件。
  await reconcileUploadDirectoryOnce();
  return readWorkspaceSnapshot();
}

async function readWorkspaceSnapshot(): Promise<WorkspaceState> {
  await ensureDirectories();
  const cached = await readCachedWorkspace();
  if (cached) {
    scheduleOrphanSweep();
    return cached;
  }
  let state: WorkspaceState;
  try {
    const handle = await open(/* turbopackIgnore: true */ getStatePath(), "r");
    let raw: string, info;
    try {
      raw = await handle.readFile("utf8");
      info = await handle.stat();
    } finally {
      await handle.close();
    }
    const parsed = JSON.parse(raw) as unknown;
    const upgraded = await upgradeWorkspaceIfNeeded(parsed, raw);
    if (!isWorkspaceState(upgraded))
      throw new WorkspaceStoreError(
        "本地工作区数据格式无效。请备份 data/workspace.json 后重新启动。",
        500,
      );
    state = normalizeWorkspaceState(upgraded);
    if (parsed === upgraded)
      stateCache = {
        filename: getStatePath(),
        state,
        mtimeMs: info.mtimeMs,
        size: info.size,
        ino: info.ino,
      };
  } catch (error) {
    if (!isNodeError(error, "ENOENT")) throw error;
    state = emptyWorkspace();
    const file = getStatePath(),
      day = workspaceToday(state);
    if (emptySnapshot?.file === file && emptySnapshot.day === day)
      state.updatedAt = emptySnapshot.updatedAt;
    else emptySnapshot = { file, day, updatedAt: state.updatedAt };
  }
  scheduleOrphanSweep();
  return state;
}

async function readCachedWorkspace(): Promise<WorkspaceState | undefined> {
  if (!stateCache) return undefined;
  try {
    const info = await stat(/* turbopackIgnore: true */ getStatePath());
    if (
      stateCache &&
      stateCache.filename === getStatePath() &&
      info.ino === stateCache.ino &&
      info.mtimeMs === stateCache.mtimeMs &&
      info.size === stateCache.size
    )
      return stateCache.state;
  } catch {
    // 文件被外部删除或暂不可读：退回正常读取路径。
  }
  invalidateStateCache();
  return undefined;
}

/**
 * 孤儿文件回收原来只在进程生命周期内跑一次，长期运行的实例不会发现中途产生的孤儿；
 * 现在改为最多每 10 分钟一次的后台清扫，并覆盖共享资料目录。
 */
function scheduleOrphanSweep(): void {
  if (orphanSweeper) return;
  orphanSweeper = setInterval(() => {
    void sweepOrphanUploads().catch(() => undefined);
  }, ORPHAN_SWEEP_INTERVAL_MS);
  orphanSweeper.unref?.();
}

export async function sweepOrphanUploads(): Promise<number> {
  return withStateFileLock(async () => {
    // 恢复时可能先放回附件，再导入 JSON。没有索引时无法判定孤儿。
    try {
      await stat(/* turbopackIgnore: true */ getStatePath());
    } catch (error) {
      if (isNodeError(error, "ENOENT")) return 0;
      throw error;
    }
    return reconcileUploadDirectory(await readWorkspaceSnapshot());
  });
}

/**
 * 旧版本 JSON 在读取时就地迁移。迁移前把原文件保留为 workspace.v{N}.bak.json，
 * 迁移结果立即原子写回，之后的正常读写只看到新版本。
 */
async function upgradeWorkspaceIfNeeded(parsed: unknown, raw: string): Promise<unknown> {
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return parsed;
  const candidate = parsed as Record<string, unknown>;
  const version = typeof candidate.version === "number" ? candidate.version : 1;
  if (version >= WORKSPACE_SCHEMA_VERSION) return parsed;
  const { state } = migrateWorkspaceRaw(candidate, WORKSPACE_SCHEMA_VERSION);
  const backupPath = path.join(
    /* turbopackIgnore: true */ getWorkspaceDataDirectory(),
    `workspace.v${version}.bak.json`,
  );
  await writeFile(backupPath, raw, { encoding: "utf8", flag: "wx" }).catch((error: unknown) => {
    if (!isNodeError(error, "EEXIST")) throw error;
  });
  await writeWorkspaceInternal(state as unknown as WorkspaceState);
  return state;
}

function reconcileUploadDirectoryOnce(): Promise<void> {
  if (uploadReconciliation) return uploadReconciliation;
  uploadReconciliation = sweepOrphanUploads().then(
    () => undefined,
    () => undefined,
  );
  return uploadReconciliation;
}

// A pre-import snapshot is a live reference to its immutable uploads. If a
// snapshot cannot be read, defer deletion instead of guessing what it owned.
async function retainedFiles(state: WorkspaceState) {
  const uploads = new Set<string>();
  const shared = new Set<string>();
  function include(snapshot: WorkspaceState) {
    for (const item of snapshot.materials) uploads.add(item.objectKey);
    for (const item of snapshot.sharedMaterialRecords ?? []) {
      if (item.status !== "已归档") shared.add(item.objectKey);
    }
  }
  include(state);
  const root = getWorkspaceDataDirectory();
  for (const name of await readdir(/* turbopackIgnore: true */ root)) {
    if (/^workspace\.pre-import-.*\.json$/.test(name)) {
      include(
        JSON.parse(await readFile(path.join(/* turbopackIgnore: true */ root, name), "utf8")),
      );
    }
  }
  return { uploads, shared };
}

export async function removeUnreferencedFiles(keys: string[], shared = false) {
  if (!keys.length) return;
  // Re-check after the mutation, under the same lock as an interleaved restore.
  await withStateFileLock(async () => {
    const refs = await retainedFiles(await readWorkspaceSnapshot());
    const keep = shared ? refs.shared : refs.uploads;
    const dir = shared ? getSharedDirectory() : getUploadsDirectory();
    for (const key of keys) {
      if (UPLOAD_OBJECT_PATTERN.test(key) && !keep.has(key))
        await unlink(path.join(/* turbopackIgnore: true */ dir, key)).catch(() => undefined);
    }
  }).catch(() => undefined); // periodic sweep retries
}

async function reconcileUploadDirectory(state: WorkspaceState): Promise<number> {
  const refs = await retainedFiles(state);
  return (
    (await sweepDirectory(getUploadsDirectory(), refs.uploads)) +
    (await sweepDirectory(getSharedDirectory(), refs.shared))
  );
}

export const UPLOAD_OBJECT_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.(?:pdf|ppt|pptx|doc|docx|jpg|jpeg|png|webp)$/i;

async function sweepDirectory(directory: string, referenced: Set<string>): Promise<number> {
  let entries;
  try {
    entries = await readdir(directory, { withFileTypes: true });
  } catch {
    return 0;
  }
  const nowMs = Date.now();
  let removed = 0;
  await Promise.all(
    entries.map(async (entry) => {
      if (!entry.isFile()) return;
      const isIncoming = entry.name.endsWith(".incoming");
      const isOrphan = UPLOAD_OBJECT_PATTERN.test(entry.name) && !referenced.has(entry.name);
      if (!isIncoming && !isOrphan) return;
      const filePath = path.join(directory, entry.name);
      try {
        const info = await stat(filePath);
        if (nowMs - info.mtimeMs < UPLOAD_ORPHAN_GRACE_MS) return;
        await unlink(filePath);
        removed += 1;
      } catch {
        // 已被其他清理流程或外部操作移除。
      }
    }),
  );
  return removed;
}

/** Windows 读句柄可能短暂阻止替换。只重试已同步的同一份文件，绝不重放业务写入。 */
export async function retryWindowsRename(replace: () => Promise<void>) {
  for (let retry = 0; ; retry++) {
    try {
      return await replace();
    } catch (error) {
      if (retry >= 5 || (!isNodeError(error, "EPERM") && !isNodeError(error, "EBUSY"))) throw error;
      await new Promise((resolve) => setTimeout(resolve, 20 * 2 ** retry));
    }
  }
}

async function writeWorkspaceInternal(state: WorkspaceState): Promise<void> {
  await ensureDirectories();
  invalidateStateCache();
  const statePath = getStatePath();
  const temporaryPath = `${statePath}.${randomUUID()}.tmp`;
  const handle = await open(temporaryPath, "wx");
  try {
    const serialized =
      process.env.NODE_ENV === "production"
        ? JSON.stringify(state)
        : `${JSON.stringify(state, null, 2)}\n`;
    await handle.writeFile(serialized, "utf8");
    await handle.sync();
  } finally {
    await handle.close();
  }
  const replace = () => rename(temporaryPath, statePath);
  try {
    if (process.platform === "win32") await retryWindowsRename(replace);
    else await replace();
  } catch (error) {
    await unlink(temporaryPath).catch(() => undefined);
    throw error;
  }
  stateCache = undefined;
  try {
    const directory = await open(/* turbopackIgnore: true */ getWorkspaceDataDirectory(), "r");
    try {
      await directory.sync();
    } finally {
      await directory.close();
    }
  } catch {
    // Windows 等环境可能不允许对目录 fsync，文件本身已经 sync + rename。
  }
}

async function withStateFileLock<T>(operation: () => Promise<T>): Promise<T> {
  await ensureDirectories();
  const lockPath = `${getStatePath()}.lock`;
  const deadline = Date.now() + 10_000;
  while (true) {
    try {
      const handle = await open(lockPath, "wx");
      try {
        await handle.writeFile(`${process.pid}\n`, "utf8");
        const heartbeat = setInterval(() => {
          const date = new Date();
          void handle.utimes(date, date).catch(() => undefined);
        }, STATE_LOCK_STALE_MS / 3);
        try {
          return await operation();
        } finally {
          clearInterval(heartbeat);
        }
      } finally {
        await handle.close().catch(() => undefined);
        await unlink(lockPath).catch(() => undefined);
      }
    } catch (error) {
      if (!isNodeError(error, "EEXIST")) throw error;
      if (Date.now() > deadline) throw new WorkspaceStoreError("工作区正忙，请稍后重试。", 503);
      try {
        const info = await stat(lockPath);
        if (Date.now() - info.mtimeMs > STATE_LOCK_STALE_MS)
          await unlink(lockPath).catch(() => undefined);
      } catch {
        // 锁文件可能刚被释放。
      }
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
  }
}

/** Real read/write probe used by /api/health. It never touches user state. */
export async function checkWorkspaceStorage(): Promise<void> {
  await ensureDirectories();
  const probePath = path.join(
    /* turbopackIgnore: true */ getWorkspaceDataDirectory(),
    `.health-${randomUUID()}.tmp`,
  );
  try {
    await writeFile(probePath, "ok\n", { encoding: "utf8", flag: "wx" });
    await readFile(probePath, "utf8");
  } finally {
    await unlink(probePath).catch(() => undefined);
  }
}

export function isNodeError(error: unknown, code: string): error is NodeJS.ErrnoException {
  return Boolean(
    error &&
    typeof error === "object" &&
    "code" in error &&
    (error as NodeJS.ErrnoException).code === code,
  );
}

interface ConditionalWorkspaceMutation<T> {
  changed: boolean;
  result: T;
}

/**
 * Serialize a read/modify decision with normal writes, but persist only when
 * the mutator reports a real state change. This keeps read-triggered
 * maintenance from advancing updatedAt or rewriting the complete JSON file.
 */
export async function mutateWorkspaceConditionally<T>(
  mutator: (
    state: WorkspaceState,
  ) => ConditionalWorkspaceMutation<T> | Promise<ConditionalWorkspaceMutation<T>>,
): Promise<T> {
  const run = writeTail.then(async () =>
    withStateFileLock(async () => {
      const previous = await readWorkspaceSnapshot();
      const state = clone(previous);
      state.revision = (previous.revision ?? 0) + 1;
      state.updatedAt = now();
      let mutation: ConditionalWorkspaceMutation<T>;
      try {
        mutation = await mutator(state);
      } catch (error) {
        // 失败的 mutation 可能已经改动了内存中的状态对象；缓存必须丢弃，
        // 否则未持久化的半成品会留在下一次读取里。
        invalidateStateCache();
        throw error;
      }
      if (mutation.changed) {
        await writeWorkspaceInternal(state);
      } else {
        state.updatedAt = previous.updatedAt;
        state.revision = previous.revision;
      }
      return mutation.result;
    }),
  );
  writeTail = run.then(
    () => undefined,
    () => undefined,
  );
  return run;
}

export async function mutateWorkspace<T>(
  mutator: (state: WorkspaceState) => T | Promise<T>,
): Promise<T> {
  return mutateWorkspaceConditionally(async (state) => ({
    changed: true,
    result: await mutator(state),
  }));
}

export async function getWorkspace(): Promise<WorkspaceState> {
  return clone(await readWorkspaceInternal());
}

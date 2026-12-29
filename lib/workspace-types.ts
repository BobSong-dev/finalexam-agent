import type {
  AiTokenUsage,
  CourseSynthesis,
  DocumentAnalysis,
  ProcessingFailure,
  ProcessingJob,
} from "./ai-types";
import type {
  Availability,
  Course,
  CreditTransaction,
  Insight,
  KnowledgeMasteryRecord,
  Material,
  PracticeGrade,
  Question,
  SharedMaterial,
  StudyTask,
} from "./types";

/**
 * JSON-persisted workspace used by the self-hosted runtime. Object keys are
 * private server metadata and are never sent to the browser.
 */
export interface StoredMaterial extends Material {
  objectKey: string;
  sha256: string;
  uploadedAt: string;
  updatedAt: string;
  /** Active analysis ownership token. Server-only; never expose to clients. */
  analysisLease?: MaterialAnalysisLease;
}

export interface MaterialAnalysisLease {
  runId: string;
  startedAt: string;
}

/** F6：主动学习通知偏好（默认全部关闭，用户主动开启）。 */
export interface LearningNotificationPrefs {
  dailyDigest: boolean;
  weeklyDigest: boolean;
  /** 是否在学习简报中包含 HIGH/CRITICAL 风险段（不单独发事件邮件）。 */
  riskAlerts: boolean;
}

export interface WorkspaceProfile {
  id: string;
  displayName: string;
  email: string;
  school: string;
  verified: boolean;
  credits: number;
  examGoal: string;
  timezone: string;
  /** First study slot of the day, "HH:MM" in the profile timezone. */
  studyDayStart: string;
  aiUsage?: AiTokenUsage;
  learningNotifications?: LearningNotificationPrefs;
}

export interface AssessmentAttemptItem {
  questionId: string;
  /** 知识点键与标题快照：题目被重新生成后仍可追溯错题。 */
  knowledgeKey: string;
  knowledge: string;
  prompt: string;
  answer: string;
  grade: PracticeGrade;
  /** F2：判级来源（旧数据无此字段 = rule/self 混合的历史路径）。 */
  gradingSource?: "ai" | "self" | "rule";
  /** F2：AI 判分反馈（≤150 字，仅展示；旧数据无此字段）。 */
  feedback?: string;
}

export interface AssessmentAttempt {
  id: string;
  courseId: string;
  sessionId?: string;
  questionIds: string[];
  answers: Record<string, string>;
  /** 每轮按知识点汇总的实际掌握度变化。旧记录无此字段。 */
  masteryChanges?: Array<{ key: string; before: number | null; after: number; score: number }>;
  /** 逐题快照（v2 起）；旧记录迁移时由当时的题目补齐。 */
  items: AssessmentAttemptItem[];
  correct: number;
  total: number;
  /** 参与计分的题数（不含 pending 的简答）。 */
  graded: number;
  score: number;
  selfRating?: number;
  createdAt: string;
}

/** 服务端抽好的练习题集；提交时只对会话内题目判分。 */
export interface PracticeSession {
  questionVersion?: string;
  sourceTask?: { id: string; identity: string };
  id: string;
  courseId: string;
  questionIds: string[];
  knowledgeKey?: string;
  /** 创建会话的计划动作，便于提交后回写任务闭环。 */
  intent?: import("./types").StudyTaskIntent;
  createdAt: string;
  expiresAt: string;
  consumedAt?: string;
}

export interface AuditEvent {
  id: string;
  action: string;
  resource: string;
  createdAt: string;
  metadata?: Record<string, string | number | boolean>;
}

/** Server-only fields for a material submitted to the local community catalog. */
export interface StoredSharedMaterial extends SharedMaterial {
  objectKey: string;
  byteSize?: number;
  sha256: string;
  contributorId: string;
  createdAt: string;
  updatedAt: string;
  consentedAt: string;
  accessEndsOn: string;
  moderationReason?: string;
}

export interface SharedReport {
  id: string;
  sharedMaterialId: string;
  reason: string;
  detail: string;
  createdAt: string;
  resolvedAt?: string;
  resolution?: string;
}

export interface UnlockGrant {
  id: string;
  sharedMaterialId: string;
  grantedAt: string;
  revokedAt?: string;
}

export interface OtpChallenge {
  id: string;
  email: string;
  codeHash: string;
  purpose: "verify_email";
  expiresAt: string;
  attempts: number;
  sentAt: string;
  consumedAt?: string;
}

export interface PlanGenerationLease {
  runId: string;
  inputHash: string;
  startedAt: string;
}

/**
 * F3 · Phase 2：AI 长期学习画像（单槽覆盖，总大小 ≤ LEARNING_PROFILE_MAX_BYTES）。
 * 只保存 AI 的总结性表述；mastery/attempts/trend 等事实一律不复制——
 * 事实唯一来源仍是 knowledgeMastery / assessmentAttempts / auditLog。
 */
export interface LearningProfileHighlight {
  /** 必须命中派生信号输入中的 knowledgeKey；幻觉 key 整体判无效（502）。 */
  knowledgeKey: string;
  /** 必须与输入中该 knowledgeKey 的标题逐字一致（确定性可校验，不可编造）。 */
  title: string;
  /** ≤80 字的自然语言说明，只解释、不产生新事实。 */
  note: string;
}

export interface LearningProfileSnapshot {
  updatedAt: string;
  promptVersion: string;
  /** SHA-256(promptVersion + model + 压缩后的信号输入)；未变则不重复调用 AI。 */
  inputFingerprint: string;
  /** ≤200 字整体叙事。 */
  narrative: string;
  strengths: LearningProfileHighlight[];
  weaknesses: LearningProfileHighlight[];
  commonMistakes: LearningProfileHighlight[];
  /** 可观察的学习习惯描述（来自校准/节奏信号），≤3 条，禁止人格评判。 */
  learningStyleNotes: string[];
}

/** 序列化后的画像快照字节数上限（防膨胀硬顶）。 */
export const LEARNING_PROFILE_MAX_BYTES = 4096;

/**
 * F4 · Tutor 会话记忆（短期）。只持久化 user message / assistant answer /
 * citation ids / createdAt——不存 TutorContext 副本、画像副本、prompt 或
 * 模型原始输出。上限由 lib/store/tutor.ts 在写入时强制执行。
 */
export interface TutorMessage {
  role: "user" | "assistant";
  content: string;
  /** assistant 消息的已验证 citation sourceId（服务端构建，AI 不可编造）。 */
  citations?: string[];
  createdAt: string;
}

export interface TutorThread {
  insightId: string;
  courseId: string;
  updatedAt: string;
  /** 追加后 ≤ 16 条；超限确定性删除最旧。 */
  messages: TutorMessage[];
}

/** Tutor 会话记忆的防膨胀上限（写入侧与 normalize 兜底共用）。 */
export const TUTOR_THREAD_MESSAGES_MAX = 16;
export const TUTOR_THREADS_MAX = 20;
/** 全部线程序列化后的总字节硬顶。 */
export const TUTOR_THREADS_MAX_BYTES = 65_536;
/** 单条消息内容上限（user 侧在 API 再限 2000）。 */
export const TUTOR_MESSAGE_MAX_CHARS = 4_000;

/** F6：日历订阅凭据——只存哈希；token 明文仅在签发响应中出现一次。 */
export interface CalendarSubscription {
  tokenHash: string;
  createdAt: string;
}

/** F6：提醒送达状态（只记 id 级元数据，不持久化提醒内容；≤100 条）。 */
export interface ReminderDelivery {
  lastDeliveredAt: string;
  dismissedUntil?: string;
  lastFingerprint?: string;
}

/** F6：digest 发送幂等锚点（发送成功后才写入）。 */
export interface DigestState {
  reservation?: { id: string; expiresAt: number };
  lastDailyDigestDate?: string;
  lastWeeklyDigestWeek?: string;
}

export const WORKSPACE_SCHEMA_VERSION = 5;

export interface WorkspaceState {
  revision?: number;
  version: typeof WORKSPACE_SCHEMA_VERSION;
  updatedAt: string;
  /** Where the currently persisted plan came from; surfaced honestly in the UI. */
  planSource?: "ai" | "schedule";
  /** Active AI-plan ownership token. Server-only; never expose to clients. */
  planGenerationLease?: PlanGenerationLease;
  profile: WorkspaceProfile;
  courses: Course[];
  availability: Availability[];
  materials: StoredMaterial[];
  insights: Insight[];
  questions: Question[];
  tasks: StudyTask[];
  sharedMaterials: SharedMaterial[];
  ledger: CreditTransaction[];
  documentAnalyses: Record<string, DocumentAnalysis>;
  courseSyntheses: Record<string, CourseSynthesis>;
  assessmentAttempts: AssessmentAttempt[];
  /** courseId → knowledgeKey → 练习掌握度。独立于 AI 生成的考点卡片。 */
  knowledgeMastery: Record<string, Record<string, KnowledgeMasteryRecord>>;
  practiceSessions: PracticeSession[];
  auditLog: AuditEvent[];
  sharedMaterialRecords: StoredSharedMaterial[];
  sharedReports: SharedReport[];
  unlockGrants: UnlockGrant[];
  otpChallenges: OtpChallenge[];
  /** Uncompleted tasks from days before the current plan window. */
  missedTasks: StudyTask[];
  processingJobs?: ProcessingJob[];
  /** 后台任务失败记录（重启后仍可见）。 */
  processingErrors?: ProcessingFailure[];
  /** 用户手动忽略的考点 id；只影响展示与排期，不删除原始分析。 */
  hiddenInsights?: string[];
  /** 用户修正过的题目答案（questionId → 覆盖值）。 */
  answerOverrides?: Record<string, { answer: string; updatedAt: string }>;
  /** F3：AI 长期学习画像（单槽；v3 起存在，旧数据缺省 = 尚未生成）。 */
  learningProfile?: LearningProfileSnapshot;
  /** F4：Tutor 会话线程（insightId → thread；v4 起存在，≤20 个线程）。 */
  tutorThreads?: Record<string, TutorThread>;
  /** F6：日历订阅 token（单槽哈希；v5 起存在）。 */
  calendarToken?: CalendarSubscription;
  /** F6：提醒送达/忽略状态（reminderId → 元数据；≤100 条）。 */
  reminderState?: Record<string, ReminderDelivery>;
  /** F6：digest 幂等状态。 */
  digestState?: DigestState;
}

export type PublicMaterial = Omit<
  StoredMaterial,
  "objectKey" | "sha256" | "uploadedAt" | "updatedAt" | "analysisLease"
>;
/** 提交前不下发标准答案与解析，避免练习页被直接读穿。 */
export type PublicQuestion = Omit<Question, "answer" | "explanation">;
export type PracticeReveal = {
  questionId: string;
  correct: boolean;
  grade: PracticeGrade;
  answer: string;
  explanation: string;
};
export type PublicAttempt = Omit<AssessmentAttempt, "items" | "answers"> & {
  items: Array<Omit<AssessmentAttemptItem, "answer"> & { answered?: boolean; answer?: string }>;
};
export type PublicWorkspaceState = Pick<
  WorkspaceState,
  | "version"
  | "updatedAt"
  | "revision"
  | "profile"
  | "courses"
  | "availability"
  | "insights"
  | "tasks"
  | "missedTasks"
  | "sharedMaterials"
  | "ledger"
  | "knowledgeMastery"
  | "processingJobs"
  | "processingErrors"
  | "planSource"
> & {
  assessmentAttempts: PublicAttempt[];
  materials: PublicMaterial[];
  questions: PublicQuestion[];
  documentAnalyses: WorkspaceState["documentAnalyses"];
  courseSyntheses: WorkspaceState["courseSyntheses"];
};

export type PublicSharedMaterial = SharedMaterial & {
  canDownload?: boolean;
  isMine?: boolean;
  moderationReason?: string;
};

/** Operator-facing moderation queue entry (admin token protected). */
export interface ModerationQueueReport {
  id: string;
  sharedMaterialId: string;
  materialTitle: string;
  reason: string;
  detail: string;
  createdAt: string;
}

export interface ModerationQueue {
  pending: PublicSharedMaterial[];
  reports: ModerationQueueReport[];
  activeCount: number;
}

export interface CourseInput {
  name: string;
  code: string;
  teacher: string;
  term: string;
  examDate: string;
  priority: Course["priority"];
}

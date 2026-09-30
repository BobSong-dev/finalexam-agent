import type { DocumentAnalysis } from "@/lib/ai-types";
import type { Course } from "@/lib/types";

export type View = "总览" | "学习计划" | "资料分析" | "练习测验" | "校内互助";

export const VIEW_QUERY: Record<View, string> = {
  总览: "overview",
  学习计划: "plan",
  资料分析: "analysis",
  练习测验: "practice",
  校内互助: "community",
};

export const QUERY_VIEW: Record<string, View> = {
  overview: "总览",
  plan: "学习计划",
  analysis: "资料分析",
  practice: "练习测验",
  community: "校内互助",
};

export function viewFromQuery(value: string | string[] | undefined): View {
  const raw = Array.isArray(value) ? value[0] : value;
  return (raw && QUERY_VIEW[raw]) || "总览";
}

/** “开始分析”的三种结果：已完成 / 已在后台开始 / 未能开始（需要重试）。 */
export type AnalysisStartStatus = "done" | "started" | "failed";

export type AnalysisAttempt = {
  persisted: boolean;
  analyzed: boolean;
  /** 后台分析已开始：文件卡应关闭，进度由资料卡展示。 */
  started?: boolean;
  materialId?: string;
};

export type ProfileDraft = {
  displayName: string;
  email: string;
  school: string;
  examGoal: string;
  timezone: string;
  studyDayStart: string;
  /** F6：主动学习通知偏好（默认全关）。 */
  learningNotifications?: {
    dailyDigest: boolean;
    weeklyDigest: boolean;
    riskAlerts: boolean;
  };
};

export type CourseDraft = {
  name: string;
  code: string;
  teacher: string;
  term: string;
  examDate: string;
  priority: Course["priority"];
};

export type CourseAiRecord = {
  status: "analyzing" | "synthesizing" | "ready" | "error";
  documentCount: number;
  summary: string;
  provider: string;
  model: string;
  warnings: string[];
  studyActions: string[];
  questionPatterns: DocumentAnalysis["questionPatterns"];
  synthesized: boolean;
};

"use client";
import StarField from "../components/star-field";
import WorkspaceIcon from "../components/workspace-icon";
import { sessionAiHeaders } from "../hooks/use-ai-session";

import type { MasteryReader } from "@/lib/learning/mastery";
import MasteryDetails from "../components/mastery-details";

import { useCallback, useEffect, useRef, useState } from "react";
import { todayQueue, type StudyAction } from "@/lib/learning/today";
import type { PublicWorkspaceState } from "@/lib/workspace-types";
import { TaskRow } from "../components/task-row";
import type { View } from "../ui-types";
import { courseById, daysUntilExam, formatExamDate } from "../ui-helpers";
import {
  useLearningProfile,
  type LearningProfileHighlightDto,
} from "../hooks/use-learning-profile";

/** F1 · R1：deterministic 风险卡的 DTO（与服务端 lib/agent/risk.ts 结构一致）。 */
export interface RiskItem {
  id: string;
  courseId: string;
  courseName: string;
  type: string;
  severity: "INFO" | "MEDIUM" | "HIGH" | "CRITICAL";
  score: number;
  title: string;
  reasons: string[];
  metrics: Record<string, number | string>;
}

/** F1 · R2：AI 解读 DTO（只含自然语言；事实字段一律来自 RiskItem）。 */
interface RiskAdviceState {
  status: "idle" | "loading" | "success" | "error";
  summary?: string;
  priorityRisks?: Array<{ riskId: string; explanation: string; action: string }>;
  suggestedActions?: string[];
  encouragement?: string;
  unavailable?: boolean;
}

type OverviewProps = {
  mastery: MasteryReader;
  workspace: PublicWorkspaceState;
  today: string;
  aiReady: boolean;
  onStart: (action: StudyAction) => void;
  onRefresh: () => void;
  risks: RiskItem[];
  onComplete: (id: string, completed: boolean) => void;
  onNavigate: (view: View) => void;
  onRegenerate: () => void;
  isRegenerating: boolean;
};

const SEVERITY_LABEL: Record<RiskItem["severity"], string> = {
  CRITICAL: "严重风险",
  HIGH: "高风险",
  MEDIUM: "中风险",
  INFO: "提示",
};

/**
 * AI 解读区（F1 · R2）：仅在用户展开并点击「AI 解读」后才请求；
 * 以 risks 指纹（id+score+metrics）防重复——fingerprint 未变时
 * 重新展开/收起不再请求。失败（含 AI 未配置 401）降级为轻提示，
 * deterministic 风险区不受影响。
 */
function RiskAdviceSection({ risks }: { risks: RiskItem[] }) {
  const [advice, setAdvice] = useState<RiskAdviceState>({ status: "idle" });
  const fetchedFor = useRef("");

  const fingerprint = risks
    .map((risk) => `${risk.id}:${risk.score}:${JSON.stringify(risk.metrics)}`)
    .join("|");

  const request = useCallback(async () => {
    setAdvice({ status: "loading" });
    try {
      const response = await fetch("/api/risks/advice", {
        method: "POST",
        headers: sessionAiHeaders(),
      });
      if (response.status === 401 || response.status === 503) {
        setAdvice({ status: "error", unavailable: true });
        return;
      }
      if (!response.ok) {
        setAdvice({ status: "error" });
        return;
      }
      const payload = (await response.json()) as {
        advice?: {
          summary: string;
          priorityRisks: Array<{ riskId: string; explanation: string; action: string }>;
          suggestedActions: string[];
          encouragement?: string;
        };
      };
      if (!payload.advice) {
        setAdvice({ status: "error" });
        return;
      }
      setAdvice({
        status: "success",
        summary: payload.advice.summary,
        priorityRisks: payload.advice.priorityRisks,
        suggestedActions: payload.advice.suggestedActions,
        encouragement: payload.advice.encouragement,
      });
    } catch {
      setAdvice({ status: "error" });
    }
  }, []);

  const load = () => {
    if (advice.status === "loading") return;
    // fingerprint 未变且已有成功/失败结果：不重复请求。
    if (fetchedFor.current === fingerprint && advice.status !== "idle") return;
    fetchedFor.current = fingerprint;
    void request();
  };

  if (advice.status === "idle") {
    return (
      <button type="button" className="risk-advice-trigger" onClick={load}>
        ✦ AI 解读
      </button>
    );
  }
  if (advice.status === "loading") {
    return (
      <div className="risk-advice" aria-busy="true">
        <p className="risk-advice-heading">AI 解读</p>
        <p className="risk-advice-loading">正在生成解读…</p>
      </div>
    );
  }
  if (advice.status === "error") {
    return (
      <div className="risk-advice" role="status">
        <p className="risk-advice-heading">AI 解读</p>
        <p className="risk-advice-error">
          {advice.unavailable
            ? "AI 解读暂不可用，以上风险数据仍可正常使用。"
            : "AI 解读失败，以上风险数据仍可正常使用。"}
        </p>
        {!advice.unavailable && (
          <button type="button" className="risk-advice-retry" onClick={load}>
            重试
          </button>
        )}
      </div>
    );
  }
  return (
    <div className="risk-advice">
      <p className="risk-advice-heading">✦ AI 解读</p>
      <p className="risk-advice-summary">{advice.summary}</p>
      {advice.priorityRisks?.map((entry) => {
        const risk = risks.find((item) => item.id === entry.riskId);
        return (
          <div className="risk-advice-entry" key={entry.riskId}>
            <b>{risk ? `${risk.courseName} · ${SEVERITY_LABEL[risk.severity]}` : "风险项"}</b>
            <p>{entry.explanation}</p>
            <small>建议：{entry.action}</small>
          </div>
        );
      })}
      {advice.suggestedActions?.length ? (
        <ul className="risk-advice-actions">
          {advice.suggestedActions.map((action) => (
            <li key={action}>{action}</li>
          ))}
        </ul>
      ) : null}
      {advice.encouragement ? (
        <p className="risk-advice-encourage">{advice.encouragement}</p>
      ) : null}
    </div>
  );
}

/** F1 · R3：抢救方案预览 DTO（proposal + 确定性 diff）。 */
interface RescuePreviewData {
  summary: string;
  movedCount: number;
  droppedCount: number;
  splitCount: number;
  beforeCount: number;
  afterCount: number;
  changes: Array<{ type: string; taskId: string; reason: string }>;
}

type RescueState =
  | { phase: "idle" }
  | { phase: "loading" }
  | {
      phase: "preview";
      revision: number;
      data: RescuePreviewData;
      riskIds: string[];
      proposal: unknown;
    }
  | { phase: "applying" }
  | { phase: "done" }
  | { phase: "error"; message: string };

const RESCUE_TYPE_LABEL: Record<string, string> = {
  MOVE_TASK: "提前",
  DROP_LOW_PRIORITY: "移除",
  SPLIT_TASK: "拆分",
};

/** 抢救流（F1 · R3）：预览不写状态；应用必须用户显式确认。 */
function RescueSection({ risks, onApplied }: { risks: RiskItem[]; onApplied: () => void }) {
  const [state, setState] = useState<RescueState>({ phase: "idle" });
  const actionable = risks.some((risk) => risk.severity === "HIGH" || risk.severity === "CRITICAL");

  const generatePreview = async () => {
    setState({ phase: "loading" });
    try {
      const response = await fetch("/api/plan/rescue/preview", {
        method: "POST",
        headers: sessionAiHeaders(),
      });
      if (response.status === 400) {
        setState({ phase: "error", message: "当前没有需要抢救的高风险。" });
        return;
      }
      if (response.status === 401) {
        setState({ phase: "error", message: "AI 未配置，无法生成抢救方案。" });
        return;
      }
      if (!response.ok) {
        const payload = (await response.json().catch(() => ({}))) as { error?: string };
        setState({ phase: "error", message: payload.error ?? "生成失败，请稍后重试。" });
        return;
      }
      const payload = (await response.json()) as {
        revision: number;
        proposal: unknown;
        preview: {
          movedCount: number;
          droppedCount: number;
          splitCount: number;
          beforeCount: number;
          afterCount: number;
          changes: RescuePreviewData["changes"];
        };
        riskIds: string[];
      };
      setState({
        phase: "preview",
        revision: payload.revision,
        data: {
          summary: (payload.proposal as { summary?: string })?.summary ?? "",
          movedCount: payload.preview.movedCount,
          droppedCount: payload.preview.droppedCount,
          splitCount: payload.preview.splitCount,
          beforeCount: payload.preview.beforeCount,
          afterCount: payload.preview.afterCount,
          changes: payload.preview.changes,
        },
        riskIds: payload.riskIds,
        proposal: payload.proposal,
      });
    } catch {
      setState({ phase: "error", message: "网络错误，请稍后重试。" });
    }
  };

  const apply = async () => {
    if (state.phase !== "preview") return;
    setState({ phase: "applying" });
    try {
      const response = await fetch("/api/plan/rescue/apply", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          proposal: state.proposal,
          riskIds: state.riskIds,
          revision: state.revision,
        }),
      });
      if (!response.ok) {
        const payload = (await response.json().catch(() => ({}))) as { error?: string };
        setState({ phase: "error", message: payload.error ?? "应用失败，请重新生成预览。" });
        return;
      }
      setState({ phase: "done" });
      onApplied();
    } catch {
      setState({ phase: "error", message: "网络错误，请重新生成预览。" });
    }
  };

  if (!actionable) return null;
  if (state.phase === "idle") {
    return (
      <button type="button" className="risk-advice-trigger" onClick={() => void generatePreview()}>
        ⚡ 生成抢救方案
      </button>
    );
  }
  if (state.phase === "loading" || state.phase === "applying") {
    return (
      <p className="risk-advice-loading">
        {state.phase === "loading" ? "正在生成抢救方案…" : "正在应用调整…"}
      </p>
    );
  }
  if (state.phase === "done") {
    return <p className="risk-advice-loading">已应用调整，计划与风险已更新。</p>;
  }
  if (state.phase === "error") {
    return (
      <div>
        <p className="risk-advice-error">{state.message}</p>
        <button type="button" className="risk-advice-retry" onClick={() => void generatePreview()}>
          重新生成
        </button>
      </div>
    );
  }
  const { data } = state;
  return (
    <div className="risk-rescue">
      <p className="risk-advice-heading">⚡ 抢救方案预览</p>
      <p className="risk-advice-summary">{data.summary}</p>
      <p className="risk-rescue-stats">
        计划调整：提前 {data.movedCount} · 移除 {data.droppedCount} · 拆分 {data.splitCount}
        （任务 {data.beforeCount} → {data.afterCount}）
      </p>
      <ul className="risk-rescue-changes">
        {data.changes.map((change) => (
          <li key={`${change.taskId}:${change.type}`}>
            <b>[{RESCUE_TYPE_LABEL[change.type] ?? change.type}]</b> {change.reason}
          </li>
        ))}
      </ul>
      <div className="risk-rescue-actions">
        <button
          type="button"
          className="risk-rescue-cancel"
          onClick={() => setState({ phase: "idle" })}
        >
          取消
        </button>
        <button type="button" className="risk-rescue-apply" onClick={() => void apply()}>
          应用调整
        </button>
      </div>
    </div>
  );
}

/** 只显示最高的一条 actionable 风险；无 actionable 时如有 INFO（考试已过）用普通提示态。 */
function RiskStrip({
  mastery,
  risks,
  onRescueApplied,
}: {
  mastery: MasteryReader;
  risks: RiskItem[];
  onRescueApplied: () => void;
}) {
  const [expanded, setExpanded] = useState(false);
  const actionable = risks.filter((risk) => risk.severity !== "INFO");
  const top = actionable[0];
  if (top) {
    return (
      <div className={`risk-strip risk-${top.severity.toLowerCase()}`}>
        <button
          type="button"
          className="risk-strip-main"
          aria-expanded={expanded}
          onClick={() => setExpanded((current) => !current)}
        >
          <span className="risk-badge" aria-hidden="true">
            ⚠
          </span>
          <span className="risk-strip-text">
            <b>
              {SEVERITY_LABEL[top.severity]} · {top.courseName}
            </b>
            <small>{top.title}</small>
          </span>
          <span className="risk-toggle">{expanded ? "收起" : "查看原因"}</span>
        </button>
        {expanded && (
          <div className="risk-detail">
            <ul className="risk-reasons">
              {top.reasons.map((reason) => (
                <li key={reason}>{reason}</li>
              ))}
            </ul>
            <MasteryDetails value={mastery(top.courseId)} title="课程依据" />
            <RiskAdviceSection risks={risks} />
            <RescueSection risks={risks} onApplied={onRescueApplied} />
          </div>
        )}
      </div>
    );
  }
  const info = risks.find((risk) => risk.severity === "INFO");
  if (!info) return null;
  return (
    <div className="risk-strip risk-info">
      <div className="risk-strip-main">
        <span className="risk-badge" aria-hidden="true">
          ○
        </span>
        <span className="risk-strip-text">
          <b>{info.courseName}</b>
          <small>{info.title}，请确认考试日期是否仍有效。</small>
        </span>
      </div>
    </div>
  );
}

/** F3：AI 画像条目列表（优势/薄弱点/常见错误共用）。 */
function ProfileHighlightList({
  label,
  icon,
  items,
}: {
  label: string;
  icon: string;
  items: LearningProfileHighlightDto[];
}) {
  if (!items.length) return null;
  return (
    <div className="learning-profile-group">
      <p className="learning-profile-group-title">
        <span aria-hidden="true">{icon}</span> {label}
      </p>
      <ul>
        {items.map((item) => (
          <li key={`${label}:${item.knowledgeKey}`}>
            <b>{item.title}</b>
            <small>{item.note}</small>
          </li>
        ))}
      </ul>
    </div>
  );
}

/** F6：站内提醒 DTO（与服务端 LearningReminder 的公开字段一致）。 */
interface ReminderItem {
  id: string;
  type: string;
  severity: "INFO" | "MEDIUM" | "HIGH" | "CRITICAL";
  title: string;
  reasons: string[];
  actionTarget: "plan" | "practice" | "risks";
}

const REMINDER_ACTION_LABEL: Record<ReminderItem["actionTarget"], View> = {
  plan: "学习计划",
  practice: "练习测验",
  risks: "总览",
};

/**
 * F6 · PART B：今日提醒条（确定性规则产出；最多展示 5 条）。
 * 「暂时忽略」写入服务端 reminderState（当天不再出现）；跳转按
 * actionTarget 导航。网络失败静默——提醒缺席不影响页面。
 */
function ReminderStrip({
  onNavigate,
  updatedAt,
  topRisk,
}: {
  onNavigate: (view: View) => void;
  updatedAt: string;
  topRisk?: string;
}) {
  const [reminders, setReminders] = useState<ReminderItem[]>([]);
  const [loaded, setLoaded] = useState(false);

  useEffect(() => {
    let cancelled = false;
    const load = async () => {
      try {
        const response = await fetch("/api/reminders", { cache: "no-store" });
        if (!response.ok) return;
        const payload = (await response.json()) as { reminders?: ReminderItem[] };
        if (!cancelled) setReminders(payload.reminders ?? []);
      } catch {
        // 提醒是增强信息：失败静默。
      } finally {
        if (!cancelled) setLoaded(true);
      }
    };
    void load();
    return () => {
      cancelled = true;
    };
  }, [updatedAt]);

  const dismiss = async (id: string) => {
    setReminders((current) => current.filter((item) => item.id !== id));
    try {
      await fetch(`/api/reminders/${encodeURIComponent(id)}/dismiss`, { method: "POST" });
    } catch {
      // 本地已隐藏；下次读取仍是服务端真相。
    }
  };

  // 到期与补做已并入队列，最高风险由可展开的风险卡承接。
  const visible = reminders.filter(
    (r) => r.type !== "REVIEW_DUE" && r.type !== "MISSED_TASKS" && r.id !== "HIGH_RISK:" + topRisk,
  );
  if (!loaded || !visible.length) return null;
  return (
    <div className="reminder-strip" role="status">
      <p className="reminder-heading">
        <span aria-hidden="true">✦</span> 今日提醒
      </p>
      <ul>
        {visible.map((reminder) => (
          <li
            key={reminder.id}
            className={`reminder-item severity-${reminder.severity.toLowerCase()}`}
          >
            <div className="reminder-text">
              <b>{reminder.title}</b>
              {reminder.type !== "TASKS_TODAY" && reminder.reasons[0] ? (
                <small>{reminder.reasons[0]}</small>
              ) : null}
            </div>
            <div className="reminder-actions">
              <button
                type="button"
                onClick={() =>
                  onNavigate(
                    reminder.actionTarget === "risks"
                      ? "学习计划"
                      : REMINDER_ACTION_LABEL[reminder.actionTarget],
                  )
                }
              >
                查看
              </button>
              <button
                type="button"
                className="reminder-dismiss"
                onClick={() => void dismiss(reminder.id)}
              >
                忽略
              </button>
            </div>
          </li>
        ))}
      </ul>
    </div>
  );
}

/**
 * F3：学习画像展示入口。确定性信号（优势/薄弱点/常见错误）始终可看，
 * AI 画像（narrative + 总结）是增强层：未生成时可一键生成，未配置 AI 时
 * 降级为轻提示。卡片自包含拉取，不依赖父级 props。
 */
function LearningProfileCard() {
  const { view, status, generating, generate } = useLearningProfile();
  const profile = view?.profile ?? null;
  const derived = view?.derived;
  const hasSignals = Boolean(
    derived &&
    (derived.strengths.length || derived.weaknesses.length || derived.commonMistakes.length),
  );

  return (
    <article className="learning-profile-card">
      <div className="card-top">
        <div>
          <h2>学习画像</h2>
        </div>
        {status !== "unavailable" && (
          <button
            onClick={() => void generate()}
            disabled={generating || (!hasSignals && !profile)}
          >
            {generating ? "生成中…" : profile ? "刷新画像 ↻" : "✦ 生成学习画像"}
          </button>
        )}
      </div>

      {status === "unavailable" && (
        <p className="learning-profile-hint">AI 未配置，以下学习信号由本地数据直接计算。</p>
      )}
      {status === "error" && (
        <p className="learning-profile-hint">画像生成失败，学习信号不受影响，可稍后重试。</p>
      )}

      {!view && (status === "idle" || status === "loading") ? (
        <p className="empty-state">正在读取学习信号…</p>
      ) : profile ? (
        <div className="learning-profile-body">
          <p className="learning-profile-narrative">{profile.narrative}</p>
          <div className="learning-profile-grid">
            <ProfileHighlightList label="优势" icon="✓" items={profile.strengths} />
            <ProfileHighlightList label="薄弱点" icon="△" items={profile.weaknesses} />
            <ProfileHighlightList label="常见错误" icon="✗" items={profile.commonMistakes} />
          </div>
          {profile.learningStyleNotes.length ? (
            <ul className="learning-profile-notes">
              {profile.learningStyleNotes.map((note) => (
                <li key={note}>{note}</li>
              ))}
            </ul>
          ) : null}
          <small className="learning-profile-updated">
            AI 总结更新于 {profile.updatedAt.slice(0, 10)}；掌握度与练习记录以数据页为准。
          </small>
        </div>
      ) : derived && hasSignals ? (
        <div className="learning-profile-body">
          <div className="learning-profile-grid">
            {derived.strengths.length ? (
              <div className="learning-profile-group">
                <p className="learning-profile-group-title">
                  <span aria-hidden="true">✓</span> 优势
                </p>
                <ul>
                  {derived.strengths.map((entry) => (
                    <li key={`s:${entry.courseName}:${entry.title}`}>
                      <b>{entry.title}</b>
                      <small>
                        {entry.courseName} · 掌握 {entry.mastery}% · {entry.attempts} 题已判分
                      </small>
                    </li>
                  ))}
                </ul>
              </div>
            ) : null}
            {derived.weaknesses.length ? (
              <div className="learning-profile-group">
                <p className="learning-profile-group-title">
                  <span aria-hidden="true">△</span> 薄弱点
                </p>
                <ul>
                  {derived.weaknesses.map((entry) => (
                    <li key={`w:${entry.courseName}:${entry.title}`}>
                      <b>{entry.title}</b>
                      <small>
                        {entry.courseName} · 掌握 {entry.mastery}% · {entry.attempts} 题已判分
                        {entry.due ? ` · 复习到期 ${entry.due}` : ""}
                      </small>
                    </li>
                  ))}
                </ul>
              </div>
            ) : null}
            {derived.commonMistakes.length ? (
              <div className="learning-profile-group">
                <p className="learning-profile-group-title">
                  <span aria-hidden="true">✗</span> 常见错误
                </p>
                <ul>
                  {derived.commonMistakes.map((entry) => (
                    <li key={`m:${entry.courseName}:${entry.title}`}>
                      <b>{entry.title}</b>
                      <small>
                        {entry.courseName} · 错 {entry.wrongCount} 次 · 部分 {entry.partialCount} 次
                      </small>
                    </li>
                  ))}
                </ul>
              </div>
            ) : null}
          </div>
          <small className="learning-profile-updated">
            以上由练习记录直接计算；生成 AI 画像可获得跨课程的长期总结。
          </small>
        </div>
      ) : (
        <p className="empty-state">
          还没有足够的练习记录。完成几次练习后，这里会沉淀你的长期学习画像。
        </p>
      )}
    </article>
  );
}

function reasons(row: StudyAction) {
  return (
    [
      row.due && "复习到期 · " + row.due,
      row.mistake && "上次失分 · " + row.mistake.slice(0, 80),
      row.missed && "曾错过 · " + row.missed,
    ]
      .filter(Boolean)
      .join(" / ") || row.task?.reason
  );
}

export function Overview({
  mastery,
  workspace,
  today,
  risks,
  aiReady,
  onStart,
  onRefresh,
  onComplete,
  onNavigate,
  onRegenerate,
  isRegenerating,
}: OverviewProps) {
  const courseList = workspace.courses;
  const activeRisks = risks.filter((r) => r.severity !== "INFO");
  const { focus, capacity, planned, completed, pendingCount, due, mistake, missedCount } =
    todayQueue(
      workspace,
      today,
      activeRisks.map((r) => r.courseId),
    );
  const [first, ...rest] = focus;
  const completedMinutes = completed.reduce((n, t) => n + t.duration, 0);
  const progress = planned ? Math.round((100 * completedMinutes) / planned) : 0;
  const exam = courseList
    .filter((c) => c.examDate >= today)
    .sort((a, b) => a.examDate.localeCompare(b.examDate))[0];
  const days = exam && daysUntilExam(exam.examDate, today);
  const courseName = (row: StudyAction) => courseById(row.courseId, courseList)?.name;
  const actionLabel = (row: StudyAction) =>
    row.canPractice
      ? row.topic
        ? "开始专项练习"
        : "开始练习"
      : workspace.materials.some((m) => m.courseId === row.courseId)
        ? "查看课程资料"
        : "上传课程资料";
  return (
    <div className="view-content overview">
      <section className="today-grid" aria-label="今日学习安排">
        <div className="hero-card today-lead">
          <StarField />
          {first ? (
            <>
              <p className="first-task">
                <span>
                  <WorkspaceIcon name="clock" size={16} />
                  {first.task
                    ? `${first.task.start} · ${first.task.duration} 分钟 · ${first.task.type}`
                    : "计划外补练"}
                </span>
                <span>{courseName(first)}</span>
              </p>
              <h2>{first.topic || first.task?.title || "课程练习"}</h2>
              <p className="hero-note">{reasons(first)}</p>
              {!first.canPractice && (
                <p className="hero-note">
                  {aiReady
                    ? "暂无匹配题目，先查看或补充资料。"
                    : "未配置 AI，可先保存资料并按计划自习。"}
                </p>
              )}
              <div className="today-controls">
                <button className="light-button" onClick={() => onStart(first)}>
                  {actionLabel(first)} <span aria-hidden="true">→</span>
                </button>
                {first.task && (
                  <button className="today-done" onClick={() => onComplete(first.task!.id, true)}>
                    <WorkspaceIcon name="check" size={17} /> 标记完成
                  </button>
                )}
              </div>
            </>
          ) : (
            <>
              <p>今日安排</p>
              <h2>
                {completed.length
                  ? "今天的计划已完成"
                  : capacity === 0
                    ? "今天没有安排复习时间"
                    : "今天没有待办任务"}
              </h2>
              <p className="hero-note">
                {!exam
                  ? "所有考试日期均已过去，可在资料分析页更新课程。"
                  : completed.length
                    ? "可以休息一下，或提前看看明天的安排。"
                    : "在学习计划中调整可用时间，安排下一次复习。"}
              </p>
              <button
                className="light-button"
                onClick={() => onNavigate(exam ? "学习计划" : "资料分析")}
              >
                {exam ? "查看学习计划" : "管理课程"} →
              </button>
            </>
          )}
        </div>
        <div className="progress-card today-time">
          <div className="card-top">
            <span>今日可用 {capacity} 分钟</span>
            <button onClick={onRegenerate} disabled={isRegenerating}>
              {isRegenerating ? "重排中…" : "重新排期 ↻"}
            </button>
          </div>
          <div className="today-load">
            <div
              className="ring"
              style={{ "--progress": progress * 3.6 + "deg" } as React.CSSProperties}
            >
              <div>
                <strong>{planned ? progress + "%" : "—"}</strong>
                <span>计划完成</span>
              </div>
            </div>
            <dl className="time-stats">
              <div>
                <dt>已排</dt>
                <dd>{planned} 分钟</dd>
              </div>
              <div>
                <dt>待完成</dt>
                <dd>{planned - completedMinutes} 分钟</dd>
              </div>
              <div>
                <dt>{planned > capacity ? "超出" : "空余"}</dt>
                <dd>{Math.abs(capacity - planned)} 分钟</dd>
              </div>
            </dl>
          </div>
          {exam && (
            <small>
              <WorkspaceIcon name="calendar" size={16} />
              <span>
                最近考试 · {exam.name} · {formatExamDate(exam.examDate)}（
                {days === 0 ? "今天" : days + " 天后"}）
              </span>
            </small>
          )}
        </div>
      </section>
      <div className="today-signals">
        <div>
          到期复习 · {due.length} 项
          {due.length > 0 && !focus.includes(due[0]!) && (
            <small>
              {courseName(due[0]!)} · {due[0]!.topic}
            </small>
          )}
        </div>
        <div>
          上次练习
          {mistake ? (
            <small>
              {courseName(mistake)} · {mistake.topic}
              {!focus.includes(mistake) && " · " + mistake.mistake?.slice(0, 80)}
            </small>
          ) : (
            <small>
              {workspace.assessmentAttempts.length
                ? workspace.assessmentAttempts[0]?.graded
                  ? workspace.assessmentAttempts[0].correct ===
                    workspace.assessmentAttempts[0].graded
                    ? "已判分题目全部正确"
                    : "有失分题目，查看练习记录"
                  : "等待自评"
                : "尚无练习记录"}
            </small>
          )}
        </div>
        {missedCount > 0 && (
          <button onClick={() => onNavigate("学习计划")}>
            错过 {missedCount} 个主题 · 查看补做 →
          </button>
        )}
      </div>
      <RiskStrip mastery={mastery} risks={risks} onRescueApplied={onRefresh} />
      <section className="section-heading">
        <div>
          <h2>{rest.length ? "接下来" : "今日小结"}</h2>
        </div>
        <button className="text-button" onClick={() => onNavigate("学习计划")}>
          完整计划 →
        </button>
      </section>
      <div className="task-list">
        {rest.map((row) => (
          <article
            className="task-row"
            key={row.task?.id ?? JSON.stringify([row.courseId, row.topic])}
          >
            <span
              className="course-dot"
              style={{ backgroundColor: courseById(row.courseId, courseList)?.color }}
            />
            <div className="task-copy">
              <h3>
                {courseName(row)} · {row.topic || row.task?.title}
              </h3>
              <p>
                {row.task
                  ? row.task.type + " · " + row.task.start + " · " + row.task.duration + " 分钟"
                  : "计划外补练"}{" "}
                · {reasons(row)}
              </p>
            </div>
            <button className="text-button" onClick={() => onStart(row)}>
              {actionLabel(row)}
            </button>
            {row.task && (
              <button className="text-button" onClick={() => onComplete(row.task!.id, true)}>
                标记完成
              </button>
            )}
          </article>
        ))}
        {pendingCount > 3 && (
          <button className="text-button" onClick={() => onNavigate("学习计划")}>
            另有 {pendingCount - 3} 项待办，查看完整计划 →
          </button>
        )}
        {completed.map((task) => (
          <TaskRow
            key={task.id}
            task={task}
            course={courseById(task.courseId, courseList)}
            onToggle={onComplete}
          />
        ))}
      </div>
      <ReminderStrip
        updatedAt={workspace.updatedAt}
        topRisk={activeRisks[0]?.id}
        onNavigate={onNavigate}
      />
      <section className="today-courses">
        <article className="mastery-card">
          <div className="card-top">
            <div>
              <h2>掌握度一览</h2>
            </div>
            <button onClick={() => onNavigate("练习测验")}>去练习 →</button>
          </div>
          {courseList.map((course) => (
            <div key={course.id}>
              <div className="mastery-row">
                <span className="course-dot" style={{ backgroundColor: course.color }} />
                <div>
                  <b>{course.name}</b>
                  <small>
                    {course.code} · {course.examDate.slice(5).replace("-", "/")}
                  </small>
                </div>
                <div className="bar">
                  <i
                    style={{
                      width: `${mastery(course.id).mastery ?? 0}%`,
                      background: course.color,
                    }}
                  />
                </div>
                <strong>
                  {mastery(course.id).mastery === null ? "—" : mastery(course.id).mastery + "%"}
                </strong>
              </div>
              <MasteryDetails value={mastery(course.id)} />
            </div>
          ))}
          {!courseList.some((course) => mastery(course.id).attempts > 0) && (
            <p className="empty-state">还没有练习记录；完成一次练习后这里会显示真实掌握度。</p>
          )}
        </article>
        <LearningProfileCard />
      </section>
    </div>
  );
}

"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import type { Course, Insight, StudyTask } from "@/lib/types";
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
  courseList: Course[];
  tasks: StudyTask[];
  plannedMinutes: number;
  completedMinutes: number;
  insights: Insight[];
  today: string;
  missedCount: number;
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
      const response = await fetch("/api/risks/advice", { method: "POST" });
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
  | { phase: "preview"; data: RescuePreviewData; riskIds: string[]; proposal: unknown }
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
      const response = await fetch("/api/plan/rescue/preview", { method: "POST" });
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
        body: JSON.stringify({ proposal: state.proposal, riskIds: state.riskIds }),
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
function RiskStrip({ risks, onRescueApplied }: { risks: RiskItem[]; onRescueApplied: () => void }) {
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
function ReminderStrip({ onNavigate }: { onNavigate: (view: View) => void }) {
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
  }, []);

  const dismiss = async (id: string) => {
    setReminders((current) => current.filter((item) => item.id !== id));
    try {
      await fetch(`/api/reminders/${encodeURIComponent(id)}/dismiss`, { method: "POST" });
    } catch {
      // 本地已隐藏；下次读取仍是服务端真相。
    }
  };

  if (!loaded || !reminders.length) return null;
  return (
    <div className="reminder-strip" role="status">
      <p className="reminder-heading">
        <span aria-hidden="true">✦</span> 今日提醒
      </p>
      <ul>
        {reminders.map((reminder) => (
          <li
            key={reminder.id}
            className={`reminder-item severity-${reminder.severity.toLowerCase()}`}
          >
            <div className="reminder-text">
              <b>{reminder.title}</b>
              {reminder.reasons[0] ? <small>{reminder.reasons[0]}</small> : null}
            </div>
            <div className="reminder-actions">
              <button
                type="button"
                onClick={() => onNavigate(REMINDER_ACTION_LABEL[reminder.actionTarget])}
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
          <p className="eyebrow">LEARNING PROFILE</p>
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
                        {entry.courseName} · 掌握 {entry.mastery}% · {entry.attempts} 次练习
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
                        {entry.courseName} · 掌握 {entry.mastery}% · {entry.attempts} 次练习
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

export function Overview({
  courseList,
  tasks,
  plannedMinutes,
  completedMinutes,
  insights,
  today,
  missedCount,
  risks,
  onComplete,
  onNavigate,
  onRegenerate,
  isRegenerating,
}: OverviewProps) {
  const upcomingCourses = courseList.filter((course) => course.examDate >= today);
  const urgentCourse =
    [...upcomingCourses].sort((left, right) => left.examDate.localeCompare(right.examDate))[0] ??
    [...courseList].sort((left, right) => left.examDate.localeCompare(right.examDate))[0];
  const nextInsight = insights[0];
  const progress = plannedMinutes ? Math.round((completedMinutes / plannedMinutes) * 100) : 0;
  const daysLeft = urgentCourse ? daysUntilExam(urgentCourse.examDate, today) : null;
  const overdue = daysLeft !== null && daysLeft < 0;
  const nextTask = tasks[0];

  return (
    <div className="view-content overview">
      <section className="hero-grid">
        <div className="hero-card">
          <div className="hero-orbit orbit-a" />
          <div className="hero-orbit orbit-b" />
          <p>最近一场考试</p>
          <div className="countdown">
            <strong>{daysLeft === null ? "—" : overdue ? "已过" : daysLeft}</strong>
            <span>{daysLeft === null ? "待设置" : overdue ? "考试日" : "天"}</span>
          </div>
          <h2>
            {urgentCourse
              ? `${urgentCourse.name} · ${formatExamDate(urgentCourse.examDate)}`
              : "先创建课程"}
          </h2>
          <p className="hero-note">计划会按照考试日期、优先级、掌握度和可用时间自动重排。</p>
          <button className="light-button" type="button" onClick={() => onNavigate("学习计划")}>
            查看复习计划 <span>→</span>
          </button>
        </div>

        <div className="progress-card">
          <div className="card-top">
            <span>今日进度</span>
            <button onClick={onRegenerate} disabled={isRegenerating}>
              {isRegenerating ? "重排中…" : "重新排期 ↻"}
            </button>
          </div>
          <div
            className="ring"
            style={{ "--progress": `${progress * 3.6}deg` } as React.CSSProperties}
          >
            <div>
              <strong>{progress}%</strong>
              <span>已完成</span>
            </div>
          </div>
          <div className="progress-stats">
            <div>
              <b>{completedMinutes}</b>
              <span>已学习分钟</span>
            </div>
            <div>
              <b>{plannedMinutes}</b>
              <span>计划分钟</span>
            </div>
          </div>
        </div>

        <div className="insight-card">
          <div className="sparkle">✦</div>
          <p>Agent 发现</p>
          <h3>
            {nextInsight ? (
              <>
                {nextInsight.title}
                <br />
                <em>{nextInsight.trend}</em>
              </>
            ) : (
              <>
                上传资料后
                <br />
                生成你的
                <br />
                <em>高频薄弱点</em>
              </>
            )}
          </h3>
          <button onClick={() => onNavigate("资料分析")}>查看依据与来源 →</button>
        </div>
      </section>

      <section className="section-heading">
        <div>
          <p className="eyebrow">TODAY&apos;S FOCUS</p>
          <h2>今天的复习路径</h2>
        </div>
        <button className="text-button" onClick={() => onNavigate("学习计划")}>
          完整计划 <span>→</span>
        </button>
      </section>

      <div className="task-list">
        {tasks.length ? (
          tasks.map((task) => (
            <TaskRow
              key={task.id}
              task={task}
              course={courseById(task.courseId, courseList)}
              onToggle={onComplete}
            />
          ))
        ) : (
          <p className="empty-state">尚无今日任务。点击“重新排期”即可生成首个计划。</p>
        )}
      </div>
      <ReminderStrip onNavigate={onNavigate} />
      <RiskStrip risks={risks} onRescueApplied={onRegenerate} />
      {missedCount > 0 && (
        <p className="missed-hint">有 {missedCount} 个错过的任务记录在学习计划页，可重新安排。</p>
      )}

      <LearningProfileCard />

      <section className="lower-grid">
        <article className="mastery-card">
          <div className="card-top">
            <div>
              <p className="eyebrow">MASTERY MAP</p>
              <h2>掌握度一览</h2>
            </div>
            <button onClick={() => onNavigate("练习测验")}>去练习 →</button>
          </div>
          {courseList.map((course) => (
            <div className="mastery-row" key={course.id}>
              <span className="course-dot" style={{ backgroundColor: course.color }} />
              <div>
                <b>{course.name}</b>
                <small>
                  {course.code} · {course.examDate.slice(5).replace("-", "/")}
                </small>
              </div>
              <div className="bar">
                <i style={{ width: `${course.mastery}%`, background: course.color }} />
              </div>
              <strong>{course.mastery}%</strong>
            </div>
          ))}
          {!courseList.some((course) => course.mastery > 0) && (
            <p className="empty-state">还没有练习记录；完成一次练习后这里会显示真实掌握度。</p>
          )}
        </article>

        <article className="nudge-card">
          <span>⌁</span>
          <p>下一步</p>
          <h3>{nextTask?.start || "生成计划"}</h3>
          <b>{nextTask?.title || "上传一份课程资料"}</b>
          <small>
            {nextTask
              ? `${nextTask.duration} 分钟 · ${nextTask.reason}`
              : "资料分析完成后会生成专属任务"}
          </small>
          <button onClick={() => onNavigate(nextTask ? "学习计划" : "资料分析")}>继续</button>
        </article>
      </section>
    </div>
  );
}

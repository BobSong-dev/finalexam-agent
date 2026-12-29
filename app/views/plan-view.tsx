"use client";

import type { MasteryReader } from "@/lib/learning/mastery";
import type { PublicQuestion } from "@/lib/workspace-types";
import { knowledgeKeysRelated, normalizeKnowledgeKey } from "@/lib/knowledge";
import MasteryDetails from "../components/mastery-details";

import { useState } from "react";
import type { Availability, Course, StudyTask, StudyTaskIntent } from "@/lib/types";
import { examPhaseLabel } from "@/lib/plan-engine";
import CalendarSubscribeCard from "../components/calendar-subscribe-card";
import { courseById, daysUntilExam, formatExamDate, formatWeekday } from "../ui-helpers";

type PlanViewProps = {
  mastery: MasteryReader;
  tasks: StudyTask[];
  questions: PublicQuestion[];
  onMaterials: (id: string) => void;
  courseList: Course[];
  availability: Availability[];
  planSource?: "ai" | "schedule";
  missedTasks: StudyTask[];
  today: string;
  onComplete: (id: string, completed: boolean) => void;
  onOpenPractice: (
    courseId: string,
    knowledge?: string,
    intent?: StudyTaskIntent,
    taskId?: string,
  ) => void;
  onRegenerate: () => void;
  /** 把错过的任务重新排进计划。 */
  onRescheduleMissed: () => void;
  isRegenerating: boolean;
  onSaveAvailability: (availability: Availability[]) => Promise<void>;
  savingAvailability: boolean;
};

export default function PlanView(props: PlanViewProps) {
  const {
    tasks,
    courseList,
    availability,
    planSource,
    missedTasks,
    today,
    onComplete,
    onOpenPractice,
    onRegenerate,
    onRescheduleMissed,
    isRegenerating,
    onSaveAvailability,
    savingAvailability,
  } = props;

  // 编辑草稿跟随服务端值变化。用「渲染期比对」而不是 useEffect 同步：
  // 后者会多渲染一次，而且 React 明确不建议在副作用里直接 setState。
  const [draft, setDraft] = useState<Availability[]>(availability);
  const [syncedFrom, setSyncedFrom] = useState(availability);
  const [selectedDay, setSelectedDay] = useState<string | null>(null);
  if (
    syncedFrom !== availability &&
    (syncedFrom.length !== availability.length ||
      syncedFrom.some(
        (d, i) => d.date !== availability[i]?.date || d.minutes !== availability[i]?.minutes,
      ))
  ) {
    setSyncedFrom(availability);
    setDraft(availability);
  }

  const days = availability
    .map((item) => item.date)
    .sort()
    .slice(0, 7);
  const updateDay = (index: number, minutes: number) => {
    setDraft((current) =>
      current.map((item, itemIndex) => (itemIndex === index ? { ...item, minutes } : item)),
    );
  };

  const activeDay =
    selectedDay === "week" || (selectedDay && days.includes(selectedDay)) ? selectedDay : today;
  const weekly = tasks.filter((t) => days.includes(t.date));
  return (
    <div className="view-content plan-view">
      <div className="page-heading">
        <div>
          <h2>未来 7 天</h2>
          <p>
            共 {weekly.length} 项任务 · 已完成 {weekly.filter((t) => t.status === "已完成").length}{" "}
            项
          </p>
        </div>
        <button className="primary" onClick={onRegenerate} disabled={isRegenerating}>
          {isRegenerating ? "正在重排…" : "重新生成计划"}
        </button>
      </div>
      <div className="week-picker" role="group" aria-label="切换计划日期">
        {days.map((day) => {
          const tasksToday = tasks.filter((t) => t.date === day);
          const pending = tasksToday.filter((t) => t.status !== "已完成").length;
          const status = pending ? pending + " 项" : tasksToday.length ? "已完成" : "休息";
          return (
            <button
              key={day}
              type="button"
              aria-pressed={day === activeDay}
              aria-label={formatExamDate(day) + " " + formatWeekday(day) + " " + status}
              onClick={() => setSelectedDay(day)}
            >
              <span>{day === today ? "今天" : formatWeekday(day)}</span>
              <b>{day.slice(8)}</b>
              <small>{status}</small>
            </button>
          );
        })}
      </div>
      <div className="plan-notice">
        <button
          type="button"
          className="text-button"
          onClick={() => setSelectedDay(activeDay === "week" ? today : "week")}
        >
          {activeDay === "week" ? "只看今天" : "查看整周"}
        </button>
        <p>
          {planSource === "ai"
            ? "本计划由 AI 依据课程、已有考点与可用时间生成。练习后会补排错题，修改资料或时间后会按本地规则重排。"
            : "已按考试日期和掌握度排期。调整每天可用时间后，保存即可重排。"}
        </p>
      </div>
      <div className="schedule-grid" aria-live="polite">
        {days
          .filter((day) => activeDay === "week" || day === activeDay)
          .map((day) => {
            const items = tasks
              .filter((task) => task.date === day)
              .sort((a, b) => a.start.localeCompare(b.start));
            const capacity = availability.find((item) => item.date === day)?.minutes ?? 0;
            const used = items.reduce((total, task) => total + task.duration, 0);
            return (
              <section className="day-column" key={day}>
                <header>
                  <span>{day === today ? "今天" : formatWeekday(day)}</span>
                  <b>{day.slice(5).replace("-", "/")}</b>
                  <small>
                    已排 {used} / {capacity} 分钟
                  </small>
                </header>
                <div>
                  {items.map((task) => {
                    const course = courseById(task.courseId, courseList);
                    const done = task.status === "已完成";
                    const key = normalizeKnowledgeKey(task.knowledge ?? "");
                    const canPractice = props.questions.some(
                      (q) =>
                        q.courseId === task.courseId &&
                        (!key ||
                          knowledgeKeysRelated(
                            key,
                            q.knowledgeKey || normalizeKnowledgeKey(q.knowledge),
                          )),
                    );
                    return (
                      <article
                        className={`plan-task ${done ? "done" : ""}`}
                        style={{ borderLeftColor: course?.color }}
                        key={task.id}
                      >
                        <time>
                          {task.start} · {task.duration} 分钟
                        </time>
                        <div className="plan-task-copy">
                          <b>{task.title}</b>
                          <span>{task.type}</span>
                          <MasteryDetails value={props.mastery(task.courseId, task.knowledge)} />
                        </div>
                        <div className="plan-task-actions">
                          <button
                            type="button"
                            className="text-button"
                            onClick={() => onComplete(task.id, !done)}
                          >
                            {done ? "撤销完成" : "标记完成"}
                          </button>
                          {(task.type === "练习" || task.type === "回顾") &&
                            (canPractice ? (
                              <button
                                type="button"
                                className="text-button"
                                onClick={() =>
                                  onOpenPractice(
                                    task.courseId,
                                    task.knowledge,
                                    task.intent ?? (task.type === "回顾" ? "review" : "practice"),
                                    task.id,
                                  )
                                }
                              >
                                去练习
                              </button>
                            ) : (
                              <button
                                type="button"
                                className="text-button"
                                title="暂无匹配题目，请补充资料"
                                onClick={() => props.onMaterials(task.courseId)}
                              >
                                补充资料
                              </button>
                            ))}
                        </div>
                      </article>
                    );
                  })}
                  {!items.length && <p className="empty-day">预留给弹性调整</p>}
                </div>
              </section>
            );
          })}
      </div>

      <section className="availability-editor">
        <div className="section-heading">
          <div>
            <h2>每日可用时间</h2>
          </div>
          <button
            className="outline"
            onClick={() => void onSaveAvailability(draft)}
            disabled={savingAvailability}
          >
            {savingAvailability ? "保存中…" : "保存时间并重排"}
          </button>
        </div>
        <div className="availability-grid">
          {draft.slice(0, 7).map((item, index) => (
            <label key={`${item.date}-${index}`}>
              <span>
                {item.date === today ? "今天" : formatWeekday(item.date)}
                <small>{item.date.slice(5).replace("-", "/")}</small>
              </span>
              <div>
                <input
                  type="number"
                  min={0}
                  max={720}
                  step={15}
                  value={item.minutes}
                  onChange={(event) => updateDay(index, Number(event.target.value))}
                />
                <small>分钟</small>
              </div>
            </label>
          ))}
        </div>
      </section>

      {missedTasks.length > 0 && (
        <section className="missed-section">
          <div className="section-heading">
            <div>
              <p className="eyebrow">MISSED</p>
              <h2>错过的任务</h2>
            </div>
            <div className="missed-actions">
              <span>{missedTasks.length} 个未完成</span>
              <button
                className="outline"
                type="button"
                disabled={isRegenerating}
                onClick={onRescheduleMissed}
              >
                {isRegenerating ? "正在重排…" : "补做全部"}
              </button>
            </div>
          </div>
          <div className="missed-list">
            {missedTasks.slice(0, 12).map((task) => {
              const course = courseById(task.courseId, courseList);
              return (
                <article key={`${task.id}-${task.date}`}>
                  <span className="course-dot" style={{ backgroundColor: course?.color }} />
                  <div>
                    <b>{task.title}</b>
                    <small>
                      {task.date} · {task.duration} 分钟 · {course?.name ?? "已删除课程"}
                    </small>
                  </div>
                  <span className="missed-badge">已错过</span>
                </article>
              );
            })}
          </div>
          <p className="missed-hint">
            错过的任务不会自动补做；点击上方“重新生成计划”会按当前掌握度重新安排优先级。
          </p>
        </section>
      )}
      <PhasesOverview mastery={props.mastery} courseList={courseList} today={today} />
      <CalendarSubscribeCard />
    </div>
  );
}

/**
 * 阶段总览（P2-2）：7 天计划窗口之外的长期视角。
 *
 * 这里只给「什么时候该做什么阶段」的建议，不排具体任务——任务仍然由 7 天窗口
 * 与每日可用时间决定，避免界面展示一个做不到的长计划。
 */
function PhasesOverview({
  mastery,
  courseList,
  today,
}: {
  mastery: MasteryReader;
  courseList: Course[];
  today: string;
}) {
  const upcoming = courseList
    .map((course) => ({ course, daysLeft: daysUntilExam(course.examDate, today) }))
    .filter((item): item is { course: Course; daysLeft: number } => item.daysLeft !== null)
    .sort((left, right) => left.daysLeft - right.daysLeft);
  if (!upcoming.length) return null;

  return (
    <section className="phases-overview">
      <div className="section-heading">
        <div>
          <h2>到考试为止的阶段</h2>
        </div>
        <span>长期建议 · 具体任务仍按 7 天窗口排期</span>
      </div>
      <div className="phase-grid">
        {upcoming.map(({ course, daysLeft }) => {
          const phase = examPhaseLabel(Math.max(1, daysLeft));
          const masteryNote = mastery(course.id).next;
          return (
            <article key={course.id} className="phase-card">
              <header>
                <span className="course-dot" style={{ backgroundColor: course.color }} />
                <div>
                  <b>{course.name}</b>
                  <small>
                    {course.code} · 考试 {formatExamDate(course.examDate)}
                  </small>
                </div>
                <strong>{daysLeft < 0 ? "已结束" : `${daysLeft} 天`}</strong>
              </header>
              <p className="phase-current">
                当前阶段：<b>{phase}</b>
              </p>
              <p className="phase-note">{masteryNote}</p>
            </article>
          );
        })}
      </div>
    </section>
  );
}

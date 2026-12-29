"use client";

import { masteryLabel, type MasteryReader } from "@/lib/learning/mastery";
import MasteryDetails from "../components/mastery-details";

import { useState } from "react";
import type { Course, Insight, KnowledgeMasteryRecord, PracticeGrade } from "@/lib/types";
import type { PublicAttempt, PracticeReveal, PublicQuestion } from "@/lib/workspace-types";
import { knowledgeKeysRelated, normalizeKnowledgeKey } from "@/lib/knowledge";
import QuestionItem from "../components/question-item";
import TutorPanel from "../components/tutor-panel";
import MathText from "../components/math-text";
import { formatDateTime, initials } from "../ui-helpers";

const ACTION_TYPE_LABEL: Record<string, string> = {
  REVIEW_KNOWLEDGE: "继续复习",
  RETRY_PRACTICE: "重新练习",
  READ_MATERIAL: "回读资料",
};

type PracticeViewProps = {
  mastery: MasteryReader;
  selectedCourse: Course;
  courseList: Course[];
  /** 当前会话的题目；没有会话时为空数组。 */
  questions: PublicQuestion[];
  /** 该课程可练题目总数，用于“开始练习”前的说明。 */
  availableCount: number;
  timeZone: string;
  knowledgeFocus: string;
  loading: boolean;
  insights: Insight[];
  knowledgeMastery: Record<string, KnowledgeMasteryRecord>;
  attempts: PublicAttempt[];
  answers: Record<string, string>;
  grades: Record<string, PracticeGrade>;
  rating?: number;
  submitted: boolean;
  submitting: boolean;
  revealed: PracticeReveal[];
  /** F2：AI 判分反馈（questionId → advisory）。 */
  aiFeedback?: Record<
    string,
    { feedback: string; matchedPoints: string[]; missingPoints: string[]; nextSuggestion: string }
  >;
  /** F2 · P2：本次练习的 AI 学习诊断（advisory；AI 失败时缺省）。 */
  diagnosis?: {
    summary: string;
    strengths: string[];
    weaknesses: Array<{ knowledgeKey: string; reason: string }>;
    nextActions: string[];
  } | null;
  /** F2 · P3：自适应行动建议（确定性候选 + AI 排序；失败缺省）。 */
  actions?: {
    actions: Array<{ type: string; knowledgeKey: string; reason: string }>;
    summary: string;
  } | null;
  onSelectCourse: (id: string) => void;
  onMaterials: () => void;
  onStart: (knowledge?: string) => void;
  onChange: (id: string, value: string) => void;
  onGradeChange: (id: string, grade: PracticeGrade | undefined) => void;
  onCorrectAnswer: (id: string, answer: string) => void;
  onRatingChange: (rating: number | undefined) => void;
  onSubmit: () => void;
  onReset: () => void;
  onDiscard: () => void;
};

export default function PracticeView(props: PracticeViewProps) {
  const {
    selectedCourse,
    courseList,
    questions,
    availableCount,
    knowledgeFocus,
    loading,
    insights,
    knowledgeMastery,
    attempts,
    answers,
    grades,
    rating,
    submitted,
    submitting,
    revealed,
    aiFeedback,
    diagnosis,
    actions,
    onSelectCourse,
    onStart,
    onChange,
    onGradeChange,
    onCorrectAnswer,
    onRatingChange,
    onSubmit,
    onReset,
  } = props;
  const revealById = new Map(revealed.map((item) => [item.questionId, item]));
  const unanswered = questions.filter(
    (question) => !String(answers[question.id] ?? "").trim(),
  ).length;
  const essaysNeedingGrade = questions.filter(
    (question) =>
      question.type === "简答" && String(answers[question.id] ?? "").trim() && !grades[question.id],
  ).length;
  const weakest = Object.values(knowledgeMastery)
    .filter((record) => record.attempts > 0)
    .sort((left, right) => left.mastery - right.mastery)
    .slice(0, 3);
  const focusTitles = insights.slice(0, 4).map((item) => item.title);

  return (
    <div className="view-content practice-view">
      <aside className="course-selector practice-course-selector">
        <p>练习课程</p>
        {courseList.map((course) => (
          <button
            type="button"
            className={course.id === selectedCourse.id ? "selected" : ""}
            onClick={() => onSelectCourse(course.id)}
            key={course.id}
            aria-pressed={course.id === selectedCourse.id}
          >
            <span style={{ backgroundColor: course.color }}>{initials(course.name)}</span>
            <div>
              <b>{course.name}</b>
              <small>
                {course.code} · {masteryLabel(props.mastery(course.id))}
              </small>
            </div>
          </button>
        ))}
      </aside>

      {!availableCount ? (
        <section className="onboarding-card">
          <p className="eyebrow">先有资料再有练习</p>
          <h2>先上传并分析一份资料</h2>
          <p>分析「{selectedCourse.name}」的课件或试卷后，就能按考点练习。</p>
          <button type="button" className="primary" onClick={props.onMaterials}>
            前往资料分析
          </button>
        </section>
      ) : !questions.length ? (
        <section className="practice-start">
          <div className="onboarding-card">
            <p className="eyebrow">
              {selectedCourse.name} · {availableCount} 题可练
            </p>
            <h2>{knowledgeFocus ? `围绕「${knowledgeFocus}」练习` : "开始一组练习"}</h2>
            <p>
              优先练习近期错题和薄弱知识点，每组最多 {Math.min(10, availableCount)}{" "}
              题。提交后查看答案与解析。
            </p>
            <div className="practice-start-actions">
              <button
                className="primary"
                type="button"
                disabled={loading}
                onClick={() => onStart(knowledgeFocus || undefined)}
              >
                {loading ? "正在抽题…" : knowledgeFocus ? "开始专项练习" : "开始练习"}
              </button>
              {knowledgeFocus && (
                <button
                  className="outline"
                  type="button"
                  disabled={loading}
                  onClick={() => onStart(undefined)}
                >
                  改为全课程练习
                </button>
              )}
            </div>
            {focusTitles.length > 0 && (
              <div className="practice-focus-list">
                <small>按知识点练习：</small>
                {focusTitles.map((title) => (
                  <button
                    key={title}
                    type="button"
                    className="text-button"
                    disabled={loading}
                    onClick={() => onStart(title)}
                  >
                    {title}
                  </button>
                ))}
              </div>
            )}
          </div>
          <PracticeSidebar timeZone={props.timeZone} weakest={weakest} attempts={attempts} />
        </section>
      ) : (
        <div className="practice-layout">
          <section className="practice-panel">
            <div className="practice-top">
              <div>
                <span className="pulse" />
                本次练习 · 预计 {Math.max(8, questions.length * 4)} 分钟 · 共 {questions.length} 题
                {knowledgeFocus ? ` · ${knowledgeFocus}` : ""}
              </div>
              <small>
                {submitted
                  ? "已提交"
                  : `已答 ${questions.length - unanswered} / ${questions.length} 题`}
              </small>
            </div>
            <progress
              className="answer-progress"
              value={questions.length - unanswered}
              max={questions.length}
              aria-label="答题进度"
            />
            <div className="practice-hint">
              {submitted
                ? "已保存本次练习，可逐题查看解析。"
                : "未作答的题目按错误计分。简答题可自评。"}
              {!submitted && (
                <button
                  type="button"
                  className="text-button"
                  disabled={submitting}
                  onClick={props.onDiscard}
                >
                  放弃本组
                </button>
              )}
            </div>

            {questions.map((question, index) => (
              <div key={question.id} className="practice-question-block">
                <QuestionItem
                  index={index}
                  question={question}
                  answer={answers[question.id] ?? ""}
                  grade={grades[question.id]}
                  reveal={revealById.get(question.id)}
                  submitted={submitted}
                  aiFeedback={aiFeedback?.[question.id]}
                  gradingSource={
                    grades[question.id] ? "self" : aiFeedback?.[question.id] ? "ai" : "rule"
                  }
                  onChange={onChange}
                  onGradeChange={onGradeChange}
                  onCorrectAnswer={onCorrectAnswer}
                />
                {submitted && revealById.get(question.id)?.grade !== "correct" && (
                  <WrongAnswerTutor
                    mastery={props.mastery}
                    question={question}
                    insights={insights}
                    attemptId={
                      attempts.find((attempt) => attempt.courseId === selectedCourse.id)?.id
                    }
                  />
                )}
              </div>
            ))}

            <div className="practice-submit-row">
              <label className="self-rating">
                自评掌握度（仅记录）
                <select
                  value={rating ?? ""}
                  onChange={(event) =>
                    onRatingChange(event.target.value ? Number(event.target.value) : undefined)
                  }
                  disabled={submitted}
                >
                  <option value="">不填写</option>
                  <option value="1">1 · 完全不会</option>
                  <option value="2">2 · 需要帮助</option>
                  <option value="3">3 · 基本理解</option>
                  <option value="4">4 · 比较熟练</option>
                  <option value="5">5 · 可以讲解</option>
                </select>
              </label>
              <button
                className="primary submit-practice"
                type="button"
                onClick={onSubmit}
                disabled={submitted || submitting}
              >
                {submitting
                  ? "正在保存…"
                  : submitted
                    ? "练习记录已保存"
                    : essaysNeedingGrade
                      ? `提交（${essaysNeedingGrade} 道简答待自评）`
                      : unanswered
                        ? `提交全部 ${questions.length} 题（${unanswered} 题未作答）`
                        : "提交并更新复习计划"}
              </button>
              {submitted && (
                <button className="outline" type="button" onClick={onReset} disabled={loading}>
                  {loading ? "正在抽题…" : "↻ 再练一组"}
                </button>
              )}
            </div>
            {submitted && (
              <section className="practice-diagnosis">
                <h3>本轮知识点反馈</h3>
                {Array.from(
                  new Map(
                    questions
                      .filter((q) => {
                        const grade = revealById.get(q.id)?.grade;
                        return grade && grade !== "pending";
                      })
                      .map((q) => [
                        q.knowledgeKey || normalizeKnowledgeKey(q.knowledge),
                        q.knowledge,
                      ]),
                  ),
                ).map(([key, title]) => (
                  <MasteryDetails
                    key={key}
                    value={props.mastery(selectedCourse.id, key)}
                    title={title}
                    expanded
                  />
                ))}
                {revealed.some((r) => r.grade === "pending") && <p>待自评的题目未计入掌握度。</p>}
              </section>
            )}
            {submitted && diagnosis && (
              <div className="practice-diagnosis">
                <p className="practice-diagnosis-heading">✦ AI 学习诊断（参考建议，非评分事实）</p>
                <p className="practice-diagnosis-summary">{diagnosis.summary}</p>
                {diagnosis.strengths.length ? (
                  <div className="practice-diagnosis-block">
                    <b>本次掌握较好</b>
                    <ul>
                      {diagnosis.strengths.map((item) => (
                        <li key={item}>{item}</li>
                      ))}
                    </ul>
                  </div>
                ) : null}
                {diagnosis.weaknesses.length ? (
                  <div className="practice-diagnosis-block">
                    <b>薄弱点</b>
                    <ul>
                      {diagnosis.weaknesses.map((item) => (
                        <li key={item.knowledgeKey}>
                          <em>{item.knowledgeKey}</em> — {item.reason}
                        </li>
                      ))}
                    </ul>
                  </div>
                ) : null}
                {diagnosis.nextActions.length ? (
                  <div className="practice-diagnosis-block">
                    <b>下一步建议</b>
                    <ul>
                      {diagnosis.nextActions.map((item) => (
                        <li key={item}>{item}</li>
                      ))}
                    </ul>
                  </div>
                ) : null}
              </div>
            )}
            {submitted && actions && actions.actions.length > 0 && (
              <div className="practice-actions-card">
                <p className="practice-diagnosis-heading">⚡ 下一步学习建议</p>
                <p className="practice-diagnosis-summary">{actions.summary}</p>
                <ul className="practice-actions-list">
                  {actions.actions.map((action) => (
                    <li key={`${action.type}:${action.knowledgeKey}`}>
                      <b>{ACTION_TYPE_LABEL[action.type] ?? action.type}</b>
                      <em>{action.knowledgeKey}</em>
                      <span>{action.reason}</span>
                      {action.type === "RETRY_PRACTICE" && (
                        <button
                          type="button"
                          className="practice-action-go"
                          onClick={() => onStart(action.knowledgeKey)}
                        >
                          去练习 →
                        </button>
                      )}
                    </li>
                  ))}
                </ul>
              </div>
            )}
          </section>
          <PracticeSidebar timeZone={props.timeZone} weakest={weakest} attempts={attempts} />
        </div>
      )}
    </div>
  );
}

function PracticeSidebar({
  weakest,
  attempts,
  timeZone,
}: {
  timeZone: string;
  weakest: KnowledgeMasteryRecord[];
  attempts: PublicAttempt[];
}) {
  return (
    <aside className="practice-side">
      <div className="agent-note">
        <span>✦</span>
        <p>最需要巩固</p>
        <h3>
          {weakest.length
            ? weakest.map((record) => (
                <span key={record.key}>
                  {record.title} · {record.mastery}%<br />
                </span>
              ))
            : "完成第一次练习后，这里会显示掌握度最低的知识点"}
        </h3>
        <small>掌握度只由你的练习结果决定，重新分析资料不会重置它。</small>
      </div>
      <div className="practice-stat">
        <p>答题后，Agent 将</p>
        <ul>
          <li>只更新本次涉及知识点的掌握度</li>
          <li>把错题安排进后续回顾</li>
          <li>AI 计划保留，仅插入错题回顾</li>
        </ul>
      </div>
      {attempts.length > 0 && (
        <div className="practice-history">
          <p className="eyebrow">最近练习</p>
          {attempts.slice(0, 6).map((attempt) => (
            <article key={attempt.id}>
              <div>
                <b>{attempt.score} 分</b>
                <small>{formatDateTime(attempt.createdAt, timeZone)}</small>
                <AttemptDetail id={attempt.id} />
              </div>
              <span>
                {attempt.correct}/{attempt.graded ?? attempt.total} 题
                {attempt.graded !== undefined && attempt.graded < attempt.total
                  ? ` · ${attempt.total - attempt.graded} 题未计分`
                  : ""}
                {attempt.selfRating ? ` · 自评 ${attempt.selfRating}/5` : ""}
              </span>
            </article>
          ))}
        </div>
      )}
    </aside>
  );
}

/**
 * F5：错题「问 Tutor」入口。insight 解析只是导航（与练习/风险引擎同一套
 * knowledgeKeysRelated 匹配器）；错题上下文（题干/作答/判级/判分反馈）由
 * 服务端根据 attemptId+questionId 从事实数据重建——客户端提交的任何
 * "事实"都不被采信。没有匹配考点时诚实降级为提示。
 */
function WrongAnswerTutor({
  mastery,
  question,
  insights,
  attemptId,
}: {
  question: PublicQuestion;
  mastery: MasteryReader;
  insights: Insight[];
  attemptId?: string;
}) {
  const [open, setOpen] = useState(false);
  const questionKey = normalizeKnowledgeKey(question.knowledgeKey ?? question.knowledge ?? "");
  const insight = insights.find((item) =>
    knowledgeKeysRelated(questionKey, normalizeKnowledgeKey(item.title)),
  );
  if (!insight) {
    return <p className="wrong-tutor-hint">该题知识点尚未识别为考点，暂不能问 Tutor。</p>;
  }
  return (
    <div className="wrong-tutor">
      <button
        className="text-button tutor-trigger"
        type="button"
        aria-expanded={open}
        onClick={() => setOpen((current) => !current)}
      >
        ✦ {open ? "收起 Tutor" : "问 Tutor：这道题为什么错？"}
      </button>
      {open && (
        <TutorPanel
          mastery={mastery(insight.courseId, insight.title)}
          insight={insight}
          focus={attemptId ? { attemptId, questionId: question.id } : undefined}
        />
      )}
    </div>
  );
}

function AttemptDetail({ id }: { id: string }) {
  const [items, setItems] =
    useState<Array<{ prompt: string; answer: string; grade: PracticeGrade; feedback?: string }>>();
  const [error, setError] = useState(false);
  const [loading, setLoading] = useState(false);
  const labels = { correct: "正确", wrong: "错误", partial: "部分正确", pending: "未计分" };
  async function load() {
    if (items || loading) return;
    setLoading(true);
    setError(false);
    try {
      const response = await fetch("/api/assessments/" + encodeURIComponent(id), {
        cache: "no-store",
      });
      if (!response.ok) throw new Error();
      setItems((await response.json()).items);
    } catch {
      setError(true);
    } finally {
      setLoading(false);
    }
  }
  return (
    <details
      onToggle={(e) => {
        if (e.currentTarget.open) void load();
      }}
    >
      <summary>查看作答</summary>
      {loading && <p>正在读取…</p>}
      {error && (
        <button className="text-button" type="button" onClick={() => void load()}>
          读取失败，重试
        </button>
      )}
      {items?.map((item, i) => (
        <section style={{ overflowWrap: "anywhere" }} key={i}>
          <p>
            {i + 1}. <MathText text={item.prompt} />
          </p>
          <p>
            {labels[item.grade]} · {item.answer || "未作答"}
          </p>
          {item.feedback && <p>{item.feedback}</p>}
        </section>
      ))}
    </details>
  );
}

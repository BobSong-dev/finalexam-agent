"use client";

import { sessionAiHeaders } from "./use-ai-session";
import { useCallback, useEffect, useRef, useState } from "react";
import type { PracticeGrade, StudyTaskIntent } from "@/lib/types";
import type { PracticeReveal, PublicQuestion, PublicWorkspaceState } from "@/lib/workspace-types";
import { JSON_HEADERS, responseError } from "../client-api";

export interface PracticeSessionState {
  id: string;
  courseId: string;
  questions: PublicQuestion[];
  expiresAt: string;
  knowledge?: string;
  intent?: StudyTaskIntent;
}

const draftKey = (courseId: string) => "finale.practice." + courseId;
function removeDraft(courseId: string) {
  try {
    sessionStorage.removeItem(draftKey(courseId));
  } catch {
    /* Storage may be disabled. */
  }
}

interface Draft {
  session: Omit<PracticeSessionState, "questions">;
  ids: string[];
  answers: Record<string, string>;
  grades: Record<string, PracticeGrade>;
  rating?: number;
}

/**
 * 练习会话状态：抽题、作答、自评、提交。
 * 题目由服务端会话决定，提交时只对会话内题目判分。
 */
export function usePractice(
  notify: (message: string) => void,
  onWorkspace: (workspace: PublicWorkspaceState) => void,
  selectedId: string,
  available: PublicQuestion[] | undefined,
) {
  const [session, setSession] = useState<PracticeSessionState | null>(null);
  const [loading, setLoading] = useState(false);
  const [answers, setAnswers] = useState<Record<string, string>>({});
  const [grades, setGrades] = useState<Record<string, PracticeGrade>>({});
  const [rating, setRating] = useState<number | undefined>(undefined);
  const [submitted, setSubmitted] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [reveal, setReveal] = useState<PracticeReveal[]>([]);
  /** F2：AI 判分反馈（questionId → advisory 信息，仅展示）。 */
  const [aiFeedback, setAiFeedback] = useState<
    Record<
      string,
      { feedback: string; matchedPoints: string[]; missingPoints: string[]; nextSuggestion: string }
    >
  >({});
  /** F2 · P2：本次练习的 AI 学习诊断（按练习记录轮询，不持久化）。 */
  const [diagnosis, setDiagnosis] = useState<{
    summary: string;
    strengths: string[];
    weaknesses: Array<{ knowledgeKey: string; reason: string }>;
    nextActions: string[];
  } | null>(null);
  /** F2 · P3：自适应行动建议（确定性候选 + AI 排序；不持久化）。 */
  const [actions, setActions] = useState<{
    actions: Array<{ type: string; knowledgeKey: string; reason: string }>;
    summary: string;
  } | null>(null);

  const active = useRef<AbortController | null>(null);
  const sending = useRef(false);
  useEffect(() => () => active.current?.abort(), []);
  const reset = useCallback(() => {
    active.current?.abort();
    active.current = null;
    sending.current = false;
    setSubmitting(false);
    setLoading(false);
    setAnswers({});
    setGrades({});
    setRating(undefined);
    setSubmitted(false);
    setReveal([]);
    setAiFeedback({});
    setDiagnosis(null);
    setActions(null);
  }, []);

  const clearSession = useCallback(() => {
    setSession(null);
    reset();
  }, [reset]);

  // Drafts live only in this tab. Rebuild the question set from the public
  // workspace; the server still checks expiry, version and single submission.
  useEffect(() => {
    if (!session || submitted || !Object.keys(answers).length) return;
    const { questions, ...metadata } = session;
    try {
      sessionStorage.setItem(
        draftKey(session.courseId),
        JSON.stringify({
          session: metadata,
          ids: questions.map((q) => q.id),
          answers,
          grades,
          rating,
        } satisfies Draft),
      );
    } catch {
      /* In-memory answers remain usable in private browsing. */
    }
  }, [session, submitted, answers, grades, rating]);

  const resume = useCallback(
    (courseId: string) => {
      if (!available) return false;
      try {
        const raw = sessionStorage.getItem(draftKey(courseId));
        if (!raw) return false;
        const d = JSON.parse(raw) as Draft;
        const pool = new Map(
          available.filter((q) => q.courseId === courseId).map((q) => [q.id, q]),
        );
        const questions = d.ids.map((id) => pool.get(id)).filter((q): q is PublicQuestion => !!q);
        if (
          d.session.courseId !== courseId ||
          !(Date.parse(d.session.expiresAt) > Date.now()) ||
          !questions.length ||
          questions.length !== d.ids.length ||
          !d.answers ||
          !d.grades
        )
          throw new Error("stale");
        reset();
        active.current = new AbortController();
        setSession({ ...d.session, questions });
        setAnswers(d.answers);
        setGrades(d.grades);
        setRating(d.rating);
        notify("已恢复本标签页未提交的练习。");
        return true;
      } catch {
        removeDraft(courseId);
        return false;
      }
    },
    [available, notify, reset],
  );

  useEffect(() => {
    if (!selectedId || !available || loading || session?.courseId === selectedId) return;
    let cancelled = false;
    queueMicrotask(() => {
      if (cancelled) return;
      if (session) clearSession();
      resume(selectedId);
    });
    return () => {
      cancelled = true;
    };
  }, [selectedId, available, loading, session, resume, clearSession]);

  const start = useCallback(
    async (
      courseId: string,
      knowledge?: string,
      options?: { intent?: StudyTaskIntent; taskId?: string },
    ) => {
      if (sending.current || resume(courseId)) return;
      reset();
      setSession(null);
      const controller = new AbortController();
      active.current = controller;
      const { signal } = controller;
      setLoading(true);
      try {
        const response = await fetch("/api/practice/sessions", {
          method: "POST",
          signal,
          headers: JSON_HEADERS,
          body: JSON.stringify({
            courseId,
            ...(knowledge ? { knowledge } : {}),
            ...(options?.intent ? { intent: options.intent } : {}),
            taskId: options?.taskId,
          }),
        });
        if (!response.ok) throw new Error(await responseError(response, "无法开始练习"));
        const payload = (await response.json()) as {
          sessionId?: string;
          expiresAt: string;
          questions?: PublicQuestion[];
        };
        if (signal.aborted) return;
        if (!payload.sessionId || !payload.questions)
          throw new Error("练习会话响应不完整，请重试。 ");
        setSession({
          id: payload.sessionId,
          expiresAt: payload.expiresAt,
          knowledge,
          courseId,
          questions: payload.questions,
          ...(options?.intent ? { intent: options.intent } : {}),
        });
      } catch (error) {
        if (signal.aborted) return;
        setSession(null);
        notify(`无法开始练习：${error instanceof Error ? error.message : "请稍后重试"}`);
      } finally {
        if (!signal.aborted) setLoading(false);
      }
    },
    [notify, reset, resume],
  );

  const submit = useCallback(async () => {
    const signal = active.current?.signal;
    if (!session || !signal || signal.aborted || sending.current || submitted) return;
    // 课程 id 以会话为准：抽题后切换选中课程不应把这次提交算到别的课程上。
    const courseId = session.courseId;
    if (!Object.keys(answers).length) {
      notify("请至少完成一题再提交。 ");
      return;
    }
    sending.current = true;
    setSubmitting(true);
    try {
      const response = await fetch("/api/assessments/submit", {
        method: "POST",
        signal,
        headers: { ...JSON_HEADERS, ...sessionAiHeaders() },
        body: JSON.stringify({
          courseId,
          sessionId: session.id,
          answers,
          selfGrades: grades,
          selfRating: rating,
        }),
      });
      if (!response.ok) {
        const message = await responseError(response, "练习提交失败");
        if (
          response.status === 410 ||
          (response.status === 409 && message.includes("已经提交过"))
        ) {
          removeDraft(courseId);
          notify(message);
          clearSession();
          return;
        }
        throw new Error(message);
      }
      const payload = (await response.json()) as {
        feedbackAttemptId?: string;
        pending?: boolean;
        workspace?: PublicWorkspaceState;
        correct?: number;
        total?: number;
        graded?: number;
        revealed?: PracticeReveal[];
        aiFeedback?: Record<
          string,
          {
            feedback: string;
            matchedPoints: string[];
            missingPoints: string[];
            nextSuggestion: string;
          }
        >;
        diagnosis?: {
          summary: string;
          strengths: string[];
          weaknesses: Array<{ knowledgeKey: string; reason: string }>;
          nextActions: string[];
        };
        actions?: {
          actions: Array<{ type: string; knowledgeKey: string; reason: string }>;
          summary: string;
        };
      };
      if (signal.aborted) return;
      if (!payload.workspace) throw new Error("练习结果响应不完整，请重试。 ");
      removeDraft(courseId);
      onWorkspace(payload.workspace);
      setReveal(payload.revealed ?? []);
      setAiFeedback(payload.aiFeedback ?? {});
      setDiagnosis(payload.diagnosis ?? null);
      setActions(payload.actions ?? null);
      setSubmitted(true);
      if (payload.feedbackAttemptId) {
        const url =
          "/api/assessments/submit?attemptId=" + encodeURIComponent(payload.feedbackAttemptId);
        void (async () => {
          for (let i = 0; i < 120 && !signal.aborted; i++) {
            await new Promise((resolve) => setTimeout(resolve, i < 5 ? 1000 : 3000));
            if (signal.aborted) return;
            const response = await fetch(url, { cache: "no-store", signal });
            if (!response.ok) return;
            const advice = (await response.json()) as typeof payload;
            if (signal.aborted) return;
            if (advice.diagnosis) setDiagnosis(advice.diagnosis);
            if (advice.actions) setActions(advice.actions);
            if (!advice.pending) return;
          }
        })().catch(() => undefined);
      }
      const graded = payload.graded ?? payload.total ?? 0;
      const pending = (payload.total ?? 0) - graded;
      notify(
        `练习结果已保存：${payload.correct ?? 0}/${graded} 题正确${pending ? `（${pending} 题待自评未计分）` : ""}，后续计划已更新。`,
      );
    } catch (error) {
      if (signal.aborted) return;
      notify(`练习未能提交：${error instanceof Error ? error.message : "请稍后重试"}`);
    } finally {
      if (!signal.aborted) {
        sending.current = false;
        setSubmitting(false);
      }
    }
  }, [submitted, answers, grades, notify, onWorkspace, rating, session, clearSession]);

  const setAnswer = useCallback((id: string, value: string) => {
    setAnswers((current) => ({ ...current, [id]: value }));
  }, []);

  const setGrade = useCallback((id: string, grade: PracticeGrade | undefined) => {
    setGrades((current) => {
      const next = { ...current };
      if (grade) next[id] = grade;
      else delete next[id];
      return next;
    });
  }, []);

  return {
    session,
    questions: session?.questions ?? [],
    loading,
    answers,
    grades,
    rating,
    submitted,
    submitting,
    reveal,
    aiFeedback,
    diagnosis,
    actions,
    start,
    submit,
    reset,
    clearSession,
    discard() {
      if (!session || sending.current) return;
      if (
        Object.values(answers).some((value) => value.trim()) &&
        !window.confirm("放弃这次练习并清除未提交的答案？")
      )
        return;
      removeDraft(session.courseId);
      clearSession();
    },
    setAnswer,
    setGrade,
    setRating,
  };
}

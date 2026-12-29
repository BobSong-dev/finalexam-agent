import { knowledgeKeysRelated, normalizeKnowledgeKey } from "../knowledge";
import type { KnowledgeMasteryRecord } from "../types";
import type { PublicAttempt, PublicWorkspaceState } from "../workspace-types";

export const MIN_GRADED_ROUNDS = 2;
type Evidence = Pick<PublicWorkspaceState, "knowledgeMastery" | "assessmentAttempts"> & {
  profile: { timezone: string };
};

/** 与考点投影共用匹配规则。精确匹配优先，避免把同名子项重复计入。 */
export function matchingRecords(bucket: Record<string, KnowledgeMasteryRecord>, key: string) {
  if (Object.hasOwn(bucket, key)) return [bucket[key]!];
  return Object.values(bucket).filter((r) => knowledgeKeysRelated(r.key, key));
}

export function averageMastery(records: KnowledgeMasteryRecord[]) {
  return records.length
    ? Math.round(records.reduce((sum, r) => sum + r.mastery, 0) / records.length)
    : 0;
}

function localDay(timestamp: string | undefined, timeZone: string) {
  if (!timestamp || !Number.isFinite(Date.parse(timestamp))) return undefined;
  try {
    return new Intl.DateTimeFormat("sv-SE", { timeZone }).format(new Date(timestamp));
  } catch {
    return undefined;
  }
}

/** 题数和正确率取累计账本，轮次、错题和变化仅引用保留的提交快照。 */
export function createMasteryReader(state: Evidence | null, today: string) {
  const history = new Map<string, PublicAttempt[]>();
  for (const attempt of state?.assessmentAttempts ?? []) {
    if (!attempt.graded) continue;
    const list = history.get(attempt.courseId) ?? [];
    list.push(attempt);
    history.set(attempt.courseId, list);
  }
  const cache = new Map<string, ReturnType<typeof explain>>();
  function explain(courseId: string, key: string, topic: boolean) {
    const bucket = state?.knowledgeMastery[courseId] ?? {};
    const matches = topic ? matchingRecords(bucket, key) : Object.values(bucket);
    const records = matches.filter((r) => r.attempts > 0 && Number.isFinite(r.mastery));
    const keys = new Set(records.map((r) => r.key));
    const attempts = records.reduce((n, r) => n + r.attempts, 0);
    const correct = records.reduce((n, r) => n + Math.min(r.correct, r.attempts), 0);
    const mastery = attempts ? averageMastery(records) : null;
    const dates = matches
      .flatMap((r) => (r.due && (r.attempts || r.rescheduled) ? [r.due] : []))
      .sort();
    const dueAt = dates.at(0);
    const dueCount = dates.filter((d) => d <= today).length;
    const lastPracticedAt = records
      .flatMap((r) => (r.lastPracticedAt ? [r.lastPracticedAt] : []))
      .sort()
      .at(-1);
    const rounds = (history.get(courseId) ?? []).filter(
      (a) => !topic || a.items.some((i) => i.grade !== "pending" && keys.has(i.knowledgeKey)),
    );
    const recent = rounds[0];
    const items = rounds.flatMap((a) =>
      a.items.filter((i) => i.grade !== "pending" && keys.has(i.knowledgeKey)),
    );
    const errors = items.filter((i) => i.grade === "wrong" || i.grade === "partial");
    const missing = errors.filter(
      (i) => i.answered === false || (typeof i.answer === "string" && !i.answer.trim()),
    ).length;
    const partial = errors.filter((i) => i.grade === "partial").length;
    const latest =
      recent?.items.filter((i) => i.grade !== "pending" && keys.has(i.knowledgeKey)) ?? [];
    const recentGrade = latest.length
      ? latest.every((i) => i.grade === "correct")
        ? "全部正确"
        : latest.every((i) => i.grade === "wrong")
          ? "全部答错"
          : "部分正确"
      : undefined;
    const change =
      topic && keys.size === 1 && Array.isArray(recent?.masteryChanges)
        ? recent.masteryChanges.find((c) => keys.has(c.key))
        : undefined;
    const status =
      mastery === null
        ? "尚无练习数据"
        : rounds.length < MIN_GRADED_ROUNDS
          ? "证据不足"
          : mastery >= 80
            ? "已掌握"
            : mastery >= 60
              ? "需巩固"
              : "优先补强";
    const next = dueCount
      ? "今天先做一次到期复习"
      : mastery === null
        ? "先做一组练习，建立掌握度记录"
        : recentGrade && recentGrade !== "全部正确"
          ? "对照解析订正，再做一道同类题"
          : status === "证据不足"
            ? "再独立练一轮，确认是否稳定"
            : status === "已掌握"
              ? "按期快速回顾，尝试限时自测"
              : status === "需巩固"
                ? "整理易错点，再做专项练习"
                : "回读资料中的定义与例题，再练习";
    return {
      mastery,
      status,
      attempts,
      correctRate: attempts ? Math.round((correct * 100) / attempts) : null,
      rounds: rounds.length,
      topics: records.length,
      topic,
      lastPracticedAt: localDay(
        lastPracticedAt ?? recent?.createdAt,
        state?.profile.timezone || "Asia/Shanghai",
      ),
      dueAt,
      dueCount,
      recentGrade,
      change,
      errors: errors.length,
      commonMistake:
        missing >= 2
          ? `有 ${missing} 题未作答`
          : partial >= 2
            ? `有 ${partial} 题只答对一部分`
            : undefined,
      feedback: errors[0]?.feedback?.slice(0, 80),
      lastErrorPrompt: errors[0]?.prompt?.slice(0, 60),
      next,
    };
  }
  return (courseId: string, title?: string) => {
    const key = normalizeKnowledgeKey(title ?? "");
    const id = JSON.stringify([courseId, title === undefined ? null : key]);
    const value = cache.get(id) ?? explain(courseId, key, title !== undefined);
    cache.set(id, value);
    return value;
  };
}
export type MasteryReader = ReturnType<typeof createMasteryReader>;
export type MasteryExplanation = ReturnType<MasteryReader>;
export function masteryLabel(value: MasteryExplanation) {
  return value.mastery === null ? "尚无练习数据" : `掌握度 ${value.mastery}% · ${value.status}`;
}

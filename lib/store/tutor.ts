import "server-only";

import { getWorkspace, mutateWorkspace, now } from "./core";
import { appendAudit } from "./audit";
import {
  TUTOR_MESSAGE_MAX_CHARS,
  TUTOR_THREADS_MAX,
  TUTOR_THREADS_MAX_BYTES,
  TUTOR_THREAD_MESSAGES_MAX,
} from "../workspace-types";
import type { TutorMessage, TutorThread } from "../workspace-types";

/**
 * F4 · Tutor 会话记忆域（tutor domain）。
 *
 * 职责边界：只管「短期会话记忆」的读写与 bounded pruning；
 * 不组装 TutorContext（lib/learning/tutor-context.ts）、不调 AI
 * （lib/agent/tutor.ts）。Tutor 是解释/教学层——本域（以及整个 Tutor 链路）
 * 绝不写 mastery / SRS / plan / risk。
 *
 * 原子性：appendTutorExchange 在单次 mutation 内成对写入 user + assistant
 * 消息（AI 失败时路由根本不会调用本函数——半条消息不会落盘）。
 *
 * 依赖方向：tutor → core / audit / types；禁止依赖其他 domain、agent
 * 或 workspace-store。
 */

/** 读取某个考点的会话线程；未开启过为 null。 */
export async function getTutorThread(insightId: string): Promise<TutorThread | null> {
  const state = await getWorkspace();
  return state.tutorThreads?.[insightId] ?? null;
}

export interface TutorExchange {
  userMessage: string;
  assistant: {
    answer: string;
    citations: string[];
  };
}

/**
 * 成对追加一轮问答（单一 mutation），并执行全部防膨胀上限：
 * - 消息内容在写入前截断到 TUTOR_MESSAGE_MAX_CHARS；
 * - 线程消息 > TUTOR_THREAD_MESSAGES_MAX：确定性删除最旧；
 * - 线程数 > TUTOR_THREADS_MAX 或总量 > TUTOR_THREADS_MAX_BYTES：
 *   淘汰最久未更新（当前线程永不淘汰）。
 */
export async function appendTutorExchange(
  insightId: string,
  courseId: string,
  exchange: TutorExchange,
): Promise<TutorThread> {
  const createdAt = now();
  const messages: TutorMessage[] = [
    { role: "user", content: exchange.userMessage.slice(0, TUTOR_MESSAGE_MAX_CHARS), createdAt },
    {
      role: "assistant",
      content: exchange.assistant.answer.slice(0, TUTOR_MESSAGE_MAX_CHARS),
      ...(exchange.assistant.citations.length
        ? { citations: [...new Set(exchange.assistant.citations)] }
        : {}),
      createdAt,
    },
  ];
  return mutateWorkspace((state) => {
    const threads = { ...(state.tutorThreads ?? {}) };
    const existing = threads[insightId];
    const merged = [...(existing?.messages ?? []), ...messages];
    threads[insightId] = {
      insightId,
      courseId,
      updatedAt: createdAt,
      messages: merged.slice(Math.max(0, merged.length - TUTOR_THREAD_MESSAGES_MAX)),
    };
    // 惰性清理：考点已随课程删除的孤儿线程（20 个上限兜底，这里保持整洁）。
    for (const id of Object.keys(threads)) {
      if (id !== insightId && !state.insights.some((item) => item.id === id)) delete threads[id];
    }
    pruneThreads(threads, insightId);
    state.tutorThreads = threads;
    appendAudit(state, "tutor.exchange_appended", insightId, {
      courseId,
      messages: threads[insightId].messages.length,
    });
    return threads[insightId];
  });
}

/** 清除某个考点的会话（不清除任何学习事实数据）。返回是否存在过线程。 */
export async function clearTutorThread(insightId: string): Promise<boolean> {
  return mutateWorkspace((state) => {
    if (!state.tutorThreads || !(insightId in state.tutorThreads)) return false;
    const threads = { ...state.tutorThreads };
    delete threads[insightId];
    state.tutorThreads = threads;
    appendAudit(state, "tutor.thread_cleared", insightId, {});
    return true;
  });
}

/** 线程数 / 总字节上限：淘汰最久未更新；keepInsightId 指向的线程永不淘汰。 */
function pruneThreads(threads: Record<string, TutorThread>, keepInsightId: string): void {
  // 固定淘汰顺序：从最久未更新的一端开始删（当前线程排除在外）。
  const droppable = Object.values(threads)
    .filter((thread) => thread.insightId !== keepInsightId)
    .sort((left, right) => left.updatedAt.localeCompare(right.updatedAt));
  const totalBytes = () => Buffer.byteLength(JSON.stringify(threads), "utf8");
  for (const thread of droppable) {
    if (
      Object.keys(threads).length <= TUTOR_THREADS_MAX &&
      totalBytes() <= TUTOR_THREADS_MAX_BYTES
    ) {
      break;
    }
    delete threads[thread.insightId];
  }
}

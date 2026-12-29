"use client";
import MathText from "./math-text";
import { sessionAiHeaders } from "../hooks/use-ai-session";

import { masteryLabel, type MasteryExplanation } from "@/lib/learning/mastery";

import { useCallback, useEffect, useRef, useState } from "react";
import type { Insight } from "@/lib/types";
import { openSourceFocus } from "../source-focus";

/**
 * F4 · Tutor 对话面板（每个考点内联展开，自包含拉取）。
 *
 * 服务端契约：POST /api/tutor/[insightId] 只发 { message } 与可选的
 * { attemptId, questionId } 引用；mastery / 风险 / 画像 / 来源 / 错题反馈
 * 全部由服务端从事实数据组装。AI 未配置（401）降级为「Tutor 暂不可用」，
 * 不影响任何其他功能。citation 只渲染服务端 validated 的 sourceId →
 * 资料名 · 页码标签 + evidence 片段预览（F5）。
 */

interface TutorPanelMessage {
  role: "user" | "assistant";
  content: string;
  citations?: string[];
}

interface TutorSourceDto {
  sourceId: string;
  label: string;
  /** evidence 片段预览（≤80 字 + 省略号；label-only 来源缺省）。 */
  preview?: string;
  /** F6 深链：服务端 mapping 携带的资料定位（label-only 来源缺省）。 */
  materialId?: string;
  location?: string;
  quote?: string;
}

/** 错题焦点引用：练习页入口传入；服务端据此重建权威上下文。 */
export interface TutorFocus {
  attemptId: string;
  questionId: string;
}

const QUICK_ACTIONS = [
  "用更简单的方式解释这个考点",
  "结合我最近的错误讲解",
  "给我一个提示，先不公布答案",
];

export default function TutorPanel({
  insight,
  focus,
  mastery,
}: {
  mastery: MasteryExplanation;
  insight: Insight;
  focus?: TutorFocus;
}) {
  const [messages, setMessages] = useState<TutorPanelMessage[]>([]);
  const [sources, setSources] = useState<TutorSourceDto[]>([]);
  const [status, setStatus] = useState<"loading" | "ready" | "unavailable" | "error">("loading");
  const [sending, setSending] = useState(false);
  const [draft, setDraft] = useState("");
  const [followUps, setFollowUps] = useState<string[]>([]);
  const listRef = useRef<HTMLDivElement>(null);

  const sourceFor = useCallback(
    (sourceId: string) => sources.find((source) => source.sourceId === sourceId),
    [sources],
  );

  useEffect(() => {
    let cancelled = false;
    const load = async () => {
      try {
        const response = await fetch(`/api/tutor/${encodeURIComponent(insight.id)}/thread`, {
          cache: "no-store",
        });
        if (!response.ok) {
          if (!cancelled) setStatus("error");
          return;
        }
        const payload = (await response.json()) as {
          thread: { messages: TutorPanelMessage[] } | null;
          sources: TutorSourceDto[];
        };
        if (cancelled) return;
        setMessages(payload.thread?.messages ?? []);
        setSources(payload.sources ?? []);
        setStatus("ready");
      } catch {
        if (!cancelled) setStatus("error");
      }
    };
    void load();
    return () => {
      cancelled = true;
    };
  }, [insight.id]);

  useEffect(() => {
    // 新消息到达时滚到底部。
    listRef.current?.scrollTo({ top: listRef.current.scrollHeight });
  }, [messages, sending]);

  const send = useCallback(
    async (text: string) => {
      const message = text.trim().slice(0, 2000);
      if (!message || sending) return;
      setSending(true);
      setFollowUps([]);
      try {
        const response = await fetch(`/api/tutor/${encodeURIComponent(insight.id)}`, {
          method: "POST",
          headers: { "content-type": "application/json", ...sessionAiHeaders() },
          body: JSON.stringify({
            message,
            ...(focus ? { attemptId: focus.attemptId, questionId: focus.questionId } : {}),
          }),
        });
        if (response.status === 401) {
          setStatus("unavailable");
          return;
        }
        if (response.status === 404) {
          setStatus("error");
          return;
        }
        if (!response.ok) {
          setStatus("error");
          return;
        }
        const payload = (await response.json()) as {
          answer?: string;
          citations?: Array<{ sourceId: string }>;
          followUps?: string[];
        };
        const answer = payload.answer;
        if (!answer) {
          setStatus("error");
          return;
        }
        setStatus("ready");
        setMessages((current) => [
          ...current,
          { role: "user", content: message },
          {
            role: "assistant",
            content: answer,
            ...(payload.citations?.length
              ? { citations: payload.citations.map((entry) => entry.sourceId) }
              : {}),
          },
        ]);
        setFollowUps(payload.followUps ?? []);
        setDraft("");
      } catch {
        setStatus("error");
      } finally {
        setSending(false);
      }
    },
    [insight.id, focus, sending],
  );

  const clearConversation = useCallback(async () => {
    try {
      await fetch(`/api/tutor/${encodeURIComponent(insight.id)}/thread`, { method: "DELETE" });
    } catch {
      // 清除失败静默：本地视图照常重置，下次读取仍是服务端真相。
    }
    setMessages([]);
    setFollowUps([]);
  }, [insight.id]);

  return (
    <div className="tutor-panel">
      <div className="tutor-head">
        <div>
          <b>✦ Tutor</b>
          <small>
            {insight.title} · {masteryLabel(mastery)} · 回答基于你的资料与练习记录
          </small>
        </div>
        {messages.length > 0 && (
          <button type="button" className="tutor-clear" onClick={() => void clearConversation()}>
            清除对话
          </button>
        )}
      </div>

      {status === "unavailable" && (
        <p className="tutor-notice">Tutor 暂不可用（AI 未配置）。练习、计划与风险功能不受影响。</p>
      )}
      {status === "error" && (
        <p className="tutor-notice tutor-notice-error">Tutor 回答失败，请稍后重试。</p>
      )}

      <div className="tutor-messages" ref={listRef} aria-live="polite">
        {messages.length === 0 && status === "ready" && (
          <p className="tutor-empty">
            针对「{insight.title}」提问，Tutor 会结合你的掌握度、最近错题与资料来源回答。
          </p>
        )}
        {messages.map((message, index) => (
          <div key={index} className={`tutor-message ${message.role}`}>
            <MathText text={message.content} />
            {message.role === "assistant" && message.citations?.length ? (
              <div className="tutor-citations">
                <span>来源：</span>
                {message.citations.map((sourceId) => {
                  const source = sourceFor(sourceId);
                  const label = source?.label ?? "来源已更新";
                  // F6 深链：有 materialId 的 citation 可点击跳到资料详情。
                  if (source?.materialId) {
                    return (
                      <button
                        type="button"
                        className="tutor-citation tutor-citation-link"
                        key={sourceId}
                        title={source.location ? `定位到 ${source.location}` : "打开资料详情"}
                        onClick={() =>
                          openSourceFocus({
                            materialId: source.materialId!,
                            location: source.location,
                            quote: source.quote,
                          })
                        }
                      >
                        ⌁ {label}
                      </button>
                    );
                  }
                  return (
                    <span className="tutor-citation" key={sourceId}>
                      ⌁ {label}
                    </span>
                  );
                })}
                {message.citations
                  .map((sourceId) => sourceFor(sourceId)?.preview)
                  .filter((preview): preview is string => Boolean(preview))
                  .slice(0, 2)
                  .map((preview) => (
                    <small className="tutor-citation-preview" key={preview}>
                      “{preview}”
                    </small>
                  ))}
              </div>
            ) : null}
          </div>
        ))}
        {sending && (
          <div className="tutor-message assistant tutor-pending">正在结合你的资料思考…</div>
        )}
      </div>

      {followUps.length > 0 && !sending && (
        <div className="tutor-quick">
          {followUps.map((question) => (
            <button type="button" key={question} onClick={() => void send(question)}>
              {question}
            </button>
          ))}
        </div>
      )}

      {messages.length === 0 && (
        <div className="tutor-quick">
          {QUICK_ACTIONS.map((action) => (
            <button type="button" key={action} onClick={() => void send(action)}>
              {action}
            </button>
          ))}
        </div>
      )}

      <form
        className="tutor-input"
        onSubmit={(event) => {
          event.preventDefault();
          void send(draft);
        }}
      >
        <input
          value={draft}
          onChange={(event) => setDraft(event.target.value)}
          placeholder={`问一个关于「${insight.title}」的问题…`}
          maxLength={2000}
          disabled={status === "unavailable" || sending}
          aria-label="向 Tutor 提问"
        />
        <button type="submit" disabled={!draft.trim() || sending || status === "unavailable"}>
          发送
        </button>
      </form>
    </div>
  );
}

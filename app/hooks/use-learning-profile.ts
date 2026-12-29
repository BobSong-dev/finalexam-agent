"use client";
import { sessionAiHeaders } from "./use-ai-session";

import { useCallback, useEffect, useRef, useState } from "react";

/**
 * F3：学习画像 DTO（与服务端 LearningProfileSnapshot 的公开字段一致；
 * fingerprint/promptVersion 是服务端缓存细节，不下发到 UI 决策层以外）。
 */
export interface LearningProfileHighlightDto {
  knowledgeKey: string;
  title: string;
  note: string;
}

export interface LearningProfileDto {
  updatedAt: string;
  narrative: string;
  strengths: LearningProfileHighlightDto[];
  weaknesses: LearningProfileHighlightDto[];
  commonMistakes: LearningProfileHighlightDto[];
  learningStyleNotes: string[];
}

/** 确定性信号展示（AI 画像缺省时的兜底视图）。 */
export interface DerivedLearningView {
  strengths: Array<{ courseName: string; title: string; mastery: number; attempts: number }>;
  weaknesses: Array<{
    courseName: string;
    title: string;
    mastery: number;
    attempts: number;
    due: string | null;
  }>;
  commonMistakes: Array<{
    courseName: string;
    title: string;
    wrongCount: number;
    partialCount: number;
  }>;
}

export interface LearningProfileView {
  profile: LearningProfileDto | null;
  derived: DerivedLearningView;
}

export type LearningProfileStatus = "idle" | "loading" | "ready" | "unavailable" | "error";

/**
 * F3：总览学习画像入口的数据 hook。
 * - GET /api/profile/learning：确定性信号 + 已持久化画像（AI 失败时只有 derived）；
 * - generate()：POST 生成/刷新画像（服务端指纹门控，事实未变则零模型调用）；
 * - AI 未配置（401）降级为轻提示，确定性视图不受影响。
 * workspaceUpdatedAt 缺省时按"挂载即取"工作（卡片自包含，不依赖父级 props）。
 */
export function useLearningProfile(workspaceUpdatedAt?: string) {
  const [view, setView] = useState<LearningProfileView | null>(null);
  const [status, setStatus] = useState<LearningProfileStatus>("idle");
  const [generating, setGenerating] = useState(false);
  const lastFetchedFor = useRef("");

  const load = useCallback(async () => {
    try {
      const response = await fetch("/api/profile/learning", { cache: "no-store" });
      if (!response.ok) {
        setStatus("error");
        return;
      }
      const payload = (await response.json()) as Partial<LearningProfileView>;
      setView({
        profile: payload.profile ?? null,
        derived: payload.derived ?? { strengths: [], weaknesses: [], commonMistakes: [] },
      });
      setStatus("ready");
    } catch {
      // 画像是增强信息：网络失败静默降级。
      setStatus("error");
    }
  }, []);

  useEffect(() => {
    const fingerprint = workspaceUpdatedAt ?? "mount";
    if (lastFetchedFor.current === fingerprint) return;
    lastFetchedFor.current = fingerprint;
    void load();
  }, [workspaceUpdatedAt, load]);

  const generate = useCallback(async () => {
    if (generating) return;
    setGenerating(true);
    try {
      const response = await fetch("/api/profile/learning", {
        method: "POST",
        headers: sessionAiHeaders(),
      });
      if (response.status === 401) {
        setStatus("unavailable");
        return;
      }
      if (!response.ok) {
        setStatus("error");
        return;
      }
      const payload = (await response.json()) as { profile?: LearningProfileDto | null };
      if (payload.profile) {
        setView((current) => ({
          profile: payload.profile ?? null,
          derived: current?.derived ?? { strengths: [], weaknesses: [], commonMistakes: [] },
        }));
        setStatus("ready");
      } else {
        setStatus("error");
      }
    } catch {
      setStatus("error");
    } finally {
      setGenerating(false);
    }
  }, [generating]);

  return { view, status, generating, generate };
}

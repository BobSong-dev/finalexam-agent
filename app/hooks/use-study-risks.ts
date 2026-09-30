"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import type { RiskItem } from "../views/overview";

export interface RiskReportState {
  risks: RiskItem[];
  today: string;
}

/**
 * F1 · R1：拉取确定性风险报告（无 AI）。以 workspace.updatedAt 为指纹——
 * 工作区没变就不重复请求；失败静默（风险条缺席不阻塞页面，下一次
 * 工作区刷新会重试）。
 */
export function useStudyRisks(workspaceUpdatedAt: string | undefined) {
  const [report, setReport] = useState<RiskReportState>({ risks: [], today: "" });
  const lastFetchedFor = useRef<string>("");

  const load = useCallback(async () => {
    try {
      const response = await fetch("/api/risks", { cache: "no-store" });
      if (!response.ok) return;
      const payload = (await response.json()) as RiskReportState;
      setReport({ risks: payload.risks ?? [], today: payload.today ?? "" });
    } catch {
      // 风险是增强信息：网络失败静默降级，不打扰主流程。
    }
  }, []);

  useEffect(() => {
    if (!workspaceUpdatedAt || lastFetchedFor.current === workspaceUpdatedAt) return;
    lastFetchedFor.current = workspaceUpdatedAt;
    void load();
  }, [workspaceUpdatedAt, load]);

  return report;
}

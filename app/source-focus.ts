"use client";

/**
 * F6 · PART C：Tutor citation → 资料详情深链。
 *
 * TutorPanel 嵌在多个视图（考点卡片 / 练习错题）里，逐层传 callback 会
 * 侵入整条 props 管道；这里用一个类型化的窗口事件把「打开某份资料的
 * 某个位置」广播给唯一的监听者（home-client），由它导航到资料分析视图
 * 并打开带高亮的 AnalysisDetail。data 全部来自服务端 citation mapping，
 * 不从 sourceId 反解。
 */

export interface SourceFocusDetail {
  materialId: string;
  /** 页码/章节（仅用于高亮匹配与展示）。 */
  location?: string;
  /** evidence 摘录（≤200 字，用于高亮匹配）。 */
  quote?: string;
}

export const SOURCE_FOCUS_EVENT = "finale:open-source";

export function openSourceFocus(detail: SourceFocusDetail): void {
  window.dispatchEvent(new CustomEvent<SourceFocusDetail>(SOURCE_FOCUS_EVENT, { detail }));
}

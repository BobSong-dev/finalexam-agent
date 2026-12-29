"use client";
import MathText from "./math-text";

import { useState } from "react";
import type { Insight } from "@/lib/types";
import type { MasteryExplanation } from "@/lib/learning/mastery";
import MasteryDetails from "./mastery-details";
import TutorPanel from "./tutor-panel";

export default function InsightCard({
  insight,
  mastery,
  onToggleHidden,
}: {
  insight: Insight;
  mastery: MasteryExplanation;
  /** 忽略这个考点（不删除分析结果，可随时恢复）。 */
  onToggleHidden: () => void;
}) {
  const [tutorOpen, setTutorOpen] = useState(false);
  return (
    <article>
      <div className="insight-title">
        <span className={`trend ${insight.trend}`}>
          {insight.trend === "已掌握" ? mastery.status : insight.trend}
        </span>
        <h3>{insight.title}</h3>
        <strong>
          重要度 {insight.importance}/5 · 出现 {insight.frequency} 份
        </strong>
      </div>
      <p>
        <MathText text={insight.summary} />
      </p>
      <div className="source-links">
        {insight.sources.map((source) => (
          <span className="source-link" key={source}>
            ⌁ {source}
          </span>
        ))}
      </div>
      <MasteryDetails value={mastery} />
      <div className="insight-actions">
        <button
          className="text-button tutor-trigger"
          type="button"
          aria-expanded={tutorOpen}
          onClick={() => setTutorOpen((current) => !current)}
        >
          ✦ {tutorOpen ? "收起 Tutor" : "问 Tutor"}
        </button>
        <button className="text-button insight-dismiss" type="button" onClick={onToggleHidden}>
          忽略这个考点
        </button>
      </div>
      {tutorOpen && <TutorPanel mastery={mastery} insight={insight} />}
    </article>
  );
}

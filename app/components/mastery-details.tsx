import { masteryLabel, type MasteryExplanation } from "@/lib/learning/mastery";

export default function MasteryDetails({
  value,
  title,
  expanded = false,
}: {
  value: MasteryExplanation;
  title?: string;
  expanded?: boolean;
}) {
  const { change, dueAt, dueCount, topic } = value;
  return (
    <details className="mastery-details" open={expanded}>
      <summary>
        {title && <>{title} · </>}
        {masteryLabel(value)}
        {dueCount > 0 && <> · {topic ? "复习已到期" : dueCount + " 项到期"}</>}
      </summary>
      <div>
        {value.mastery !== null && (
          <>
            <div>
              已判分 {value.attempts} 题 · 正确率 {value.correctRate}%
              {value.lastPracticedAt && <> · 最近练习 {value.lastPracticedAt}</>}
            </div>
            <div>
              保留记录中有 {value.rounds} 轮已判分练习
              {value.recentGrade && <> · 最近一轮{value.recentGrade}</>}
              {value.errors > 0 && <> · 共 {value.errors} 题未完全答对</>}
            </div>
            {value.status === "证据不足" && <div>至少需要两轮独立练习才能判断掌握情况。</div>}
            {change && (
              <div>
                最近一轮得分 {change.score} 分 ·{" "}
                {change.before === null ? "首次记录 " : change.before + "% → "}
                {change.after}%
              </div>
            )}
            <div>
              {!topic || value.topics > 1
                ? "按 " + value.topics + " 个已练知识点的掌握度取平均。"
                : "首次取本轮得分的 60%，之后保留原掌握度的 65%，加上本轮得分的 35%。部分正确计半分。"}
            </div>
            {value.lastErrorPrompt && <div>最近失分题 · {value.lastErrorPrompt}</div>}
            {value.commonMistake && <div>重复失分 · {value.commonMistake}</div>}
            {value.feedback && <div>判分反馈 · {value.feedback}</div>}
          </>
        )}
        {dueAt && <div>复习日期 · {dueAt}</div>}
        <strong>下一步 · {value.next}</strong>
      </div>
    </details>
  );
}

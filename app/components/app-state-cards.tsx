"use client";
import { useRef } from "react";
import WorkspaceIcon from "./workspace-icon";
import StarField from "./star-field";

export function LoadingState() {
  return (
    <section className="onboarding-card">
      <p className="eyebrow">LOCAL WORKSPACE</p>
      <h2>正在读取你的学习工作区…</h2>
      <p>课程、资料、计划和练习结果都从本地持久化数据中恢复。</p>
    </section>
  );
}

export function WorkspaceError({ message, onRetry }: { message: string; onRetry: () => void }) {
  return (
    <section className="onboarding-card error">
      <p className="eyebrow">WORKSPACE UNAVAILABLE</p>
      <h2>暂时无法读取学习工作区</h2>
      <p>{message}</p>
      <button className="primary" onClick={onRetry}>
        重新连接
      </button>
    </section>
  );
}

export function Onboarding({
  onCreate,
  aiReady,
  onRestore,
  importing,
}: {
  onCreate: () => void;
  aiReady: boolean;
  onRestore: (file: File) => void;
  importing: boolean;
}) {
  const picker = useRef<HTMLInputElement>(null);
  return (
    <section className="welcome">
      <div className="welcome-night">
        <StarField />
        <div className="welcome-copy">
          <p>
            <WorkspaceIcon name="ai" size={18} /> 欢迎来到期末星图
          </p>
          <h2>先创建你的第一门课程</h2>
          <p>
            填好考试日期，星图会根据你的可用时间，
            <br />
            排出接下来 7 天的复习计划。
          </p>
          <button className="light-button" onClick={onCreate} disabled={importing}>
            创建第一门课程 <WorkspaceIcon name="arrow" size={18} />
          </button>
        </div>
      </div>
      <h3>建课后可以做什么？</h3>
      <ul className="welcome-guide">
        <li>
          <WorkspaceIcon name="calendar" />
          <div>
            <b>安排复习时间</b>
            <p>按天设置时长，忙时可设为 0 分钟。</p>
          </div>
        </li>
        <li>
          <WorkspaceIcon name="folder" />
          <div>
            <b>整理课程资料</b>
            <p>
              上传课件或试卷，
              {aiReady ? "让 AI 标出考点与出处。" : "配置 AI 后可提取考点和出处。"}
            </p>
          </div>
        </li>
        <li>
          <WorkspaceIcon name="practice" />
          <div>
            <b>针对薄弱点练习</b>
            <p>按考点练习，优先复习答错的内容。</p>
          </div>
        </li>
      </ul>
      <div className="restore-row">
        <WorkspaceIcon name="archive" size={18} /> 已有工作区备份？
        <button type="button" disabled={importing} onClick={() => picker.current?.click()}>
          {importing ? "正在恢复…" : "从 JSON 恢复"}
        </button>
        <input
          hidden
          ref={picker}
          type="file"
          accept="application/json,.json"
          onChange={(event) => {
            const file = event.currentTarget.files?.[0];
            event.currentTarget.value = "";
            if (file) onRestore(file);
          }}
        />
      </div>
    </section>
  );
}

export function DeferredViewLoading({ label }: { label: string }) {
  return (
    <section className="onboarding-card" role="status" aria-live="polite" aria-busy="true">
      <p className="eyebrow">LOADING VIEW</p>
      <h2>正在载入{label}…</h2>
      <p>页面资源正在按需加载，请稍候。</p>
    </section>
  );
}

export function DeferredModalLoading({ label }: { label: string }) {
  return (
    <div className="modal-backdrop" role="status" aria-live="polite" aria-busy="true">
      <section className="modal compact">
        <p className="eyebrow">OPENING</p>
        <h2>正在打开{label}…</h2>
      </section>
    </div>
  );
}

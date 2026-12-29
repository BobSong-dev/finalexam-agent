"use client";

import type { Course } from "@/lib/types";
import type { View } from "../ui-types";
import WorkspaceIcon from "./workspace-icon";

const navItems = [
  { view: "总览", icon: "overview", subtitle: "今天的复习重点" },
  { view: "学习计划", icon: "calendar", subtitle: "可完成的复习节奏" },
  { view: "练习测验", icon: "practice", subtitle: "带着依据练习" },
  { view: "资料分析", icon: "folder", subtitle: "从资料提取考点" },
  { view: "校内互助", icon: "people", subtitle: "审核后同校共享" },
] as const;

export default function Sidebar({
  courseList,
  activeView,
  workspaceLoading,
  onNavigate,
  onRefresh,
  onCourse,
  communityEnabled,
}: {
  courseList: Course[];
  activeView: View;
  workspaceLoading: boolean;
  onNavigate: (view: View) => void;
  onRefresh: () => void;
  onCourse: (id: string) => void;
  communityEnabled: boolean;
}) {
  return (
    <aside className="sidebar">
      <div className="brand">
        <div className="brand-mark" aria-hidden="true">
          <svg viewBox="0 0 40 40" fill="none" width="36" height="36">
            <path d="M20 5Q22 18 34 20Q22 22 20 35Q18 22 6 20Q18 18 20 5" fill="white" />
            <ellipse
              cx="20"
              cy="20"
              rx="18"
              ry="6.5"
              transform="rotate(-37 20 20)"
              stroke="white"
              strokeWidth="1.6"
            />
            <circle cx="32" cy="9" r="3" fill="#ffdf9b" />
          </svg>
        </div>
        <div>
          <strong>期末星图</strong>
          <span>Finalexam Agent</span>
        </div>
      </div>
      <nav aria-label="复习空间">
        <p className="nav-label">复习空间</p>
        {navItems
          .filter((item) => communityEnabled || item.view !== "校内互助")
          .map((item) => (
            <button
              key={item.view}
              type="button"
              className={`nav-item ${activeView === item.view ? "active" : ""}`}
              aria-label={`${item.view}：${item.subtitle}`}
              aria-current={activeView === item.view ? "page" : undefined}
              onClick={() => onNavigate(item.view)}
              disabled={!courseList.length && item.view !== "总览"}
            >
              <WorkspaceIcon name={item.icon} />
              <b>{item.view}</b>
            </button>
          ))}
      </nav>
      {courseList.length > 0 && (
        <section className="course-shortcuts" aria-label="课程资料快捷入口">
          <p className="nav-label">我的课程</p>
          {courseList.map((course) => (
            <button
              key={course.id}
              type="button"
              onClick={() => onCourse(course.id)}
              title={course.name + " · " + course.term}
              aria-label={"查看课程资料 " + course.name + " " + course.term}
            >
              <i style={{ background: course.color }} />
              <span>{course.name}</span>
            </button>
          ))}
        </section>
      )}
      <div className="sidebar-bottom">
        <span className="local-indicator" />
        本地工作区
        <button
          onClick={onRefresh}
          disabled={workspaceLoading}
          aria-label="刷新工作区"
          title="刷新工作区"
        >
          <WorkspaceIcon name="refresh" size={17} />
        </button>
      </div>
    </aside>
  );
}

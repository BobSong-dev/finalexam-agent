import assert from "node:assert/strict";
import test from "node:test";
import { emptyWorkspace } from "../lib/store/core";
import { fitSchedule, earliestToday } from "../lib/store/scheduling";
import type { StudyTask } from "../lib/types";

test("replanning keeps completed work, budgets its time and never backdates new tasks", () => {
  const state = emptyWorkspace();
  state.courses = [
    {
      id: "c",
      code: "c",
      color: "red",
      name: "数学",
      examDate: "2027-01-02",
      priority: "高",
      mastery: 0,
      teacher: "",
      term: "",
      highFrequencyWeight: 0,
    },
  ];
  state.availability = [
    { date: "2026-12-29", minutes: 90 },
    { date: "2026-12-30", minutes: 60 },
  ];
  const done: StudyTask = {
    id: "slot",
    courseId: "c",
    date: "2026-12-29",
    start: "18:30",
    duration: 60,
    title: "已学",
    type: "复习",
    status: "已完成",
    reason: "",
  };
  state.tasks = [done];
  const next: StudyTask = {
    ...done,
    title: "冲刺模拟 · 新错题",
    reason: "距考试 4 天 · 4 天后考试",
    status: "待完成",
    type: "回顾",
  };
  const evening = new Date("2026-12-29T14:21:00Z");
  assert.equal(earliestToday("Asia/Shanghai", evening), 22 * 60 + 30);
  assert.equal(earliestToday("UTC", evening), 14 * 60 + 30);
  const result = fitSchedule(state, [next], evening);
  assert.deepEqual(result[0], done);
  assert.notEqual(result[1].id, done.id);
  assert.equal(result[1].duration, 30);
  assert.equal(result[1].start, "22:30");
  const late = fitSchedule(state, [next], new Date("2026-12-29T15:58:00Z"));
  assert.equal(late[1].date, "2026-12-30");
  assert.equal(late[1].start, "18:30");
  assert.equal(late[1].title, "考前冲刺 · 新错题");
  assert.equal(late[1].reason, "距考试 3 天 · 3 天后考试");
});

import assert from "node:assert/strict";
import test from "node:test";
import { todayQueue } from "../lib/learning/today";
import type { StudyTask, Course } from "../lib/types";

const today = "2026-10-03";
const course: Course = {
  id: "a",
  name: "数学",
  code: "M",
  teacher: "",
  term: "",
  examDate: today,
  priority: "中",
  mastery: 0,
  highFrequencyWeight: 0,
  color: "#000",
};
const task: StudyTask = {
  id: "1",
  courseId: "a",
  date: today,
  start: "10:00",
  duration: 30,
  title: "复习极限",
  knowledge: "极限",
  type: "复习",
  status: "待完成",
  reason: "高频",
};
const state: Parameters<typeof todayQueue>[0] = {
  courses: [course, { ...course, id: "b" }],
  availability: [{ date: today, minutes: 120 }],
  questions: [
    { id: "q", type: "填空", courseId: "a", knowledge: "极限", source: "", prompt: "求极限" },
  ],
  tasks: [],
  knowledgeMastery: {
    a: { 极限: { key: "极限", title: "极 限", attempts: 1, correct: 0, mastery: 20, due: today } },
  },
  missedTasks: [{ ...task, status: "已错过", date: "2026-10-02" }],
  assessmentAttempts: [
    {
      id: "last",
      courseId: "a",
      createdAt: today,
      questionIds: ["q"],
      items: [
        {
          questionId: "q",
          knowledgeKey: "极限",
          knowledge: "极限",
          prompt: "求极限",
          answer: "",
          grade: "partial",
          feedback: "检查符号",
        },
      ],
      correct: 0,
      total: 1,
      graded: 1,
      score: 50,
    },
  ],
};

test("同课到期、部分正确和错过信号合并到已有计划，不改变计划时长", () => {
  const result = todayQueue({ ...state, tasks: [task] }, today, []);
  assert.equal(result.focus.length, 1);
  assert.deepEqual(result.focus[0], {
    courseId: "a",
    topic: "极限",
    task,
    due: today,
    mistake: "检查符号",
    missed: "2026-10-02",
    canPractice: true,
  });
  assert.equal(result.planned, 30);
});
test("计划内先到期再按风险和时间排序，最多三项，同名跨课不串题", () => {
  const tasks = [
    { ...task, id: "2", courseId: "b" },
    { ...task, id: "3", knowledge: "导数", start: "11:00" },
    { ...task, id: "4", knowledge: "积分" },
    task,
  ];
  const result = todayQueue({ ...state, tasks }, today, ["b"]);
  assert.deepEqual(
    result.focus.map((r) => r.task?.id),
    ["1", "2", "4"],
  );
  assert.deepEqual(
    result.focus.map((r) => r.canPractice),
    [true, false, false],
  );
  assert.equal(result.pendingCount, 4);
});
test("计划外补练不绑定任务，满额时仅保留信号", () => {
  const queue = todayQueue(state, today, []);
  assert.equal(queue.focus.length, 1);
  assert.equal(queue.focus[0]?.task, undefined);
  assert.equal(queue.planned, 0);
  const full = todayQueue(
    { ...state, tasks: [{ ...task, knowledge: "导数", duration: 120 }] },
    today,
    [],
  );
  assert.equal(full.focus.length, 1);
  assert.equal(full.due.length, 1);
  assert.equal(todayQueue({ ...state, availability: [] }, today, []).focus.length, 0);
});
test("当天完成后保留撤销和到期记录，避免重复推荐", () => {
  const result = todayQueue({ ...state, tasks: [{ ...task, status: "已完成" }] }, today, []);
  assert.equal(result.focus.length, 0);
  assert.equal(result.completed.length, 1);
  assert.equal(result.planned, 30);
  assert.equal(result.due.length, 1);
});
test("空工作区与考试已过的课程不推荐练习", () => {
  for (const courses of [[], [{ ...course, examDate: "2026-10-02" }]]) {
    const result = todayQueue({ ...state, courses, tasks: [task] }, today, []);
    assert.equal(result.focus.length, 0);
    assert.equal(result.planned, 0);
  }
});

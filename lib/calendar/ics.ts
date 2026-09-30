import "server-only";

import type { WorkspaceState } from "../workspace-types";

/**
 * F6 · PART A：学习计划 → RFC5545 ICS 导出（纯函数、零依赖）。
 *
 * 约定：
 * - 任务事件只导出「未来（date >= today）且待完成」的任务——日历的用途是
 *   提醒接下来要做什么，已完成/已错过的任务不进日历；
 * - 考试事件固定 09:00–11:00（本地时区）——只有日期事实，没有时刻事实，
 *   用确定性默认值而不是编造具体时间；
 * - UID 稳定：`task-{taskId}@finalexam.local` / `exam-{courseId}@finalexam.local`
 *   （重新导出同一 workspace 得到同一 UID，日历客户端据此去重更新）；
 * - DTSTAMP 用 workspace.updatedAt（稳定）；TZID 用 profile.timezone，
 *   不内嵌 VTIMEZONE（主流客户端按 IANA 名解析；不编造偏移）。
 * - 文本按 RFC5545 §3.3.11 转义；行按 75 八位组折叠；一律 CRLF。
 */

const CRLF = "\r\n";

export function buildCalendarIcs(state: WorkspaceState, today: string): string {
  const timezone = state.profile.timezone || "Asia/Shanghai";
  const stamp = icsTimestampUtc(state.updatedAt) ?? `${today.replace(/-/g, "")}T000000Z`;
  const courseName = new Map(state.courses.map((course) => [course.id, course.name]));

  const lines: string[] = [
    "BEGIN:VCALENDAR",
    "VERSION:2.0",
    "PRODID:-//Finalexam Agent//Study Plan//ZH",
    "CALSCALE:GREGORIAN",
    "METHOD:PUBLISH",
    `X-WR-CALNAME:${escapeText("期末星图 · 学习计划")}`,
    `X-WR-TIMEZONE:${escapeText(timezone)}`,
  ];

  for (const task of state.tasks) {
    if (task.date < today || task.status !== "待完成") continue;
    const course = courseName.get(task.courseId) ?? "课程";
    const { end, crossesMidnight } = addMinutes(task.date, task.start, task.duration);
    lines.push(
      "BEGIN:VEVENT",
      `UID:${taskUid(task.id)}`,
      `DTSTAMP:${stamp}`,
      `DTSTART;TZID=${timezone}:${task.date.replace(/-/g, "")}T${task.start.replace(":", "")}00`,
      `DTEND;TZID=${timezone}:${end.date.replace(/-/g, "")}T${end.time.replace(":", "")}00`,
      `SUMMARY:${escapeText(`${course} · ${task.title}（${task.type}）`)}`,
      `DESCRIPTION:${escapeText(
        [
          task.reason,
          task.knowledge ? `知识点：${task.knowledge}` : "",
          task.reviewKind === "missed"
            ? "错题重练"
            : task.reviewKind === "due"
              ? "间隔复习到期"
              : "",
          crossesMidnight ? "（跨午夜，结束时间为次日）" : "",
        ]
          .filter(Boolean)
          .join("\n"),
      )}`,
      `CATEGORIES:${escapeText(task.type)}`,
      "END:VEVENT",
    );
  }

  for (const course of state.courses) {
    if (course.examDate < today) continue;
    lines.push(
      "BEGIN:VEVENT",
      `UID:${examUid(course.id)}`,
      `DTSTAMP:${stamp}`,
      `DTSTART;TZID=${timezone}:${course.examDate.replace(/-/g, "")}T090000`,
      `DTEND;TZID=${timezone}:${course.examDate.replace(/-/g, "")}T110000`,
      `SUMMARY:${escapeText(`考试 · ${course.name}`)}`,
      `DESCRIPTION:${escapeText(
        [
          course.code ? `课程代码 ${course.code}` : "",
          course.teacher ? `授课 ${course.teacher}` : "",
        ]
          .filter(Boolean)
          .join("\n"),
      )}`,
      "BEGIN:VALARM",
      "TRIGGER:-P1D",
      "ACTION:DISPLAY",
      `DESCRIPTION:${escapeText(`明天考试：${course.name}`)}`,
      "END:VALARM",
      "END:VEVENT",
    );
  }

  lines.push("END:VCALENDAR");
  return lines.map(foldLine).join(CRLF) + CRLF;
}

export function taskUid(taskId: string): string {
  return `task-${taskId}@finalexam.local`;
}

export function examUid(courseId: string): string {
  return `exam-${courseId}@finalexam.local`;
}

/** RFC5545 §3.3.11：反斜杠、分号、逗号转义；换行转义为字面 \n。 */
export function escapeText(value: string): string {
  return value
    .replace(/\\/g, "\\\\")
    .replace(/;/g, "\\;")
    .replace(/,/g, "\\,")
    .replace(/\r\n/g, "\\n")
    .replace(/[\r\n]/g, "\\n");
}

/** DTSTAMP 用（UTC、稳定）。无效输入返回 undefined。 */
function icsTimestampUtc(iso: string): string | undefined {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return undefined;
  return `${date.toISOString().replace(/[-:]/g, "").split(".")[0]}Z`;
}

/** 墙钟加分钟（可跨午夜）；返回结束日期与 HH:MM。 */
function addMinutes(
  date: string,
  clock: string,
  minutes: number,
): { end: { date: string; time: string }; crossesMidnight: boolean } {
  const [hourRaw, minuteRaw] = clock.split(":");
  const total = Number(hourRaw ?? 0) * 60 + Number(minuteRaw ?? 0) + Math.max(0, minutes);
  const days = Math.floor(total / (24 * 60));
  const remainder = total % (24 * 60);
  const hour = String(Math.floor(remainder / 60)).padStart(2, "0");
  const minute = String(remainder % 60).padStart(2, "0");
  return {
    end: { date: shiftDate(date, days), time: `${hour}:${minute}` },
    crossesMidnight: days > 0,
  };
}

function shiftDate(date: string, offsetDays: number): string {
  const value = new Date(`${date}T00:00:00.000Z`);
  value.setUTCDate(value.getUTCDate() + offsetDays);
  return value.toISOString().slice(0, 10);
}

/** 75 八位组折叠（RFC5545 §3.1）；在码点边界折，避免切断多字节字符。 */
function foldLine(line: string): string {
  const maxFirst = 75;
  const maxRest = 74;
  const chunks: string[] = [];
  let current = "";
  let currentBytes = 0;
  let limit = maxFirst;
  for (const char of line) {
    const size = Buffer.byteLength(char, "utf8");
    if (currentBytes + size > limit) {
      chunks.push(current);
      current = "";
      currentBytes = 0;
      limit = maxRest;
    }
    current += char;
    currentBytes += size;
  }
  chunks.push(current);
  return chunks.join(CRLF + " ");
}

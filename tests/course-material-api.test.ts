import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { NextRequest } from "next/server";
import {
  DELETE as deleteCourseRoute,
  PATCH as updateCourseRoute,
} from "../app/api/courses/[id]/route";
import { POST as createCourseRoute } from "../app/api/courses/route";
import {
  DELETE as deleteMaterialRoute,
  GET as getMaterialRoute,
} from "../app/api/materials/[id]/route";
import { createCourse, getWorkspace, storeUploadedMaterial } from "../lib/workspace-store";
import type { WorkspaceState } from "../lib/workspace-types";

const temporaryDataDirectory = path.join(
  os.tmpdir(),
  `finale-course-material-api-${process.pid}-${randomUUID()}`,
);
const previousDataDirectory = process.env.FINALE_DATA_DIR;

process.env.FINALE_DATA_DIR = temporaryDataDirectory;

test.after(async () => {
  if (previousDataDirectory === undefined) delete process.env.FINALE_DATA_DIR;
  else process.env.FINALE_DATA_DIR = previousDataDirectory;
  await rm(temporaryDataDirectory, { recursive: true, force: true });
});

function jsonRequest(
  url: string,
  method: "PATCH" | "DELETE" | "GET" | "POST",
  body?: unknown,
  extraHeaders: Record<string, string> = {},
): NextRequest {
  const headers: Record<string, string> = { host: "localhost", ...extraHeaders };
  if (body !== undefined) headers["content-type"] = "application/json";
  return new NextRequest(url, {
    method,
    headers,
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
}

function idContext(id: string): { params: Promise<{ id: string }> } {
  return { params: Promise.resolve({ id }) };
}

function makeStudyFile(name: string): File {
  return new File([Buffer.from("%PDF-1.4\n api contract fixture\n", "utf8")], name, {
    type: "application/pdf",
  });
}

interface ApiSeed {
  courseAId: string;
  courseBId: string;
  courseCId: string;
  materialA1Id: string;
}

let seed: ApiSeed;

test("fixture：三门课程（B/C 同课码）与一份已上传资料", async () => {
  const suffix = randomUUID().slice(0, 8);
  const courseA = (
    await createCourse({
      name: "契约课程 A",
      code: `APA-${suffix}`,
      teacher: "张老师",
      term: "2026 秋",
      examDate: "2099-12-30",
      priority: "高",
    })
  ).course;
  const courseB = (
    await createCourse({
      name: "契约课程 B",
      code: `APB-${suffix}`,
      teacher: "王老师",
      term: "2026 秋",
      examDate: "2099-12-30",
      priority: "中",
    })
  ).course;
  // 与 B 同课码：PATCH 的 409 重复守护需要同课码才可能撞车。
  const courseC = (
    await createCourse({
      name: "契约课程 C",
      code: `APB-${suffix}`,
      teacher: "李老师",
      term: "2027 春",
      examDate: "2099-12-30",
      priority: "低",
    })
  ).course;
  const materialA1 = (await storeUploadedMaterial(courseA.id, makeStudyFile("api-a1.pdf")))
    .material;
  seed = {
    courseAId: courseA.id,
    courseBId: courseB.id,
    courseCId: courseC.id,
    materialA1Id: materialA1.id,
  };
  assert.ok(seed.courseAId);
});

test("POST /api/courses 跨站 Origin 被拒绝：403 ORIGIN_REJECTED", async () => {
  // 抓什么：若 wrapper 迁移把 origin option 误写为 "none"（或前置未执行），
  // 跨站创建会 200/201 而不是 403——现有 success 测试无法发现这种静默丢失。
  const response = await createCourseRoute(
    jsonRequest(
      "http://localhost/api/courses",
      "POST",
      {
        name: "跨站创建",
        code: "EVIL",
        teacher: "x",
        term: "x",
        examDate: "2099-12-30",
        priority: "高",
      },
      { origin: "https://evil.example" },
    ),
  );
  assert.equal(response.status, 403);
  assert.equal(((await response.json()) as { code?: string }).code, "ORIGIN_REJECTED");
});

test("PATCH /api/courses/:id 正常更新：200 + 公共工作区投影，课程字段生效", async () => {
  // 防止的数据事故：更新接口返回未投影的数据，把 objectKey/sha256 等服务端私有字段泄漏给浏览器。
  const response = await updateCourseRoute(
    jsonRequest(`http://localhost/api/courses/${seed.courseAId}`, "PATCH", {
      name: "契约课程 A（改名）",
      priority: "低",
    }),
    idContext(seed.courseAId),
  );
  assert.equal(response.status, 200);
  const payload = (await response.json()) as { workspace: WorkspaceState };
  const course = payload.workspace.courses.find((item) => item.id === seed.courseAId);
  assert.equal(course?.name, "契约课程 A（改名）");
  assert.equal(course?.priority, "低");
  const material = payload.workspace.materials.find((item) => item.id === seed.materialA1Id);
  assert.ok(material);
  assert.equal("objectKey" in material, false);
  assert.equal("sha256" in material, false);
});

test("PATCH /api/courses/:id 非法请求体一律 400（数组、空对象、越权键、非字符串值）", async () => {
  // 防止的数据事故：畸形请求体绕过键白名单，把任意键写进课程记录。
  for (const body of [[], {}, { code: "HACK" }, { name: 42 }, { name: null }]) {
    const response = await updateCourseRoute(
      jsonRequest(`http://localhost/api/courses/${seed.courseAId}`, "PATCH", body),
      idContext(seed.courseAId),
    );
    assert.equal(response.status, 400, `body=${JSON.stringify(body)}`);
    const payload = (await response.json()) as { error: string };
    assert.match(payload.error, /JSON 对象/);
  }
});

test("PATCH /api/courses/:id 未知课程 404，错误语义与 store 层一致", async () => {
  const missingId = `missing-${randomUUID()}`;
  const response = await updateCourseRoute(
    jsonRequest(`http://localhost/api/courses/${missingId}`, "PATCH", { name: "任意" }),
    idContext(missingId),
  );
  assert.equal(response.status, 404);
  assert.equal(((await response.json()) as { error: string }).error, "未找到课程。");
});

test("PATCH /api/courses/:id 业务校验错误透传：优先级 400、日期 400、重复 409", async () => {
  // 防止的数据事故：路由吞掉 store 层错误码，客户端无法区分「可修复输入错误」与「冲突」。
  const invalidPriority = await updateCourseRoute(
    jsonRequest(`http://localhost/api/courses/${seed.courseAId}`, "PATCH", { priority: "最重要" }),
    idContext(seed.courseAId),
  );
  assert.equal(invalidPriority.status, 400);
  assert.equal(((await invalidPriority.json()) as { error: string }).error, "课程优先级无效。");

  const invalidDate = await updateCourseRoute(
    jsonRequest(`http://localhost/api/courses/${seed.courseAId}`, "PATCH", {
      examDate: "2026-02-30",
    }),
    idContext(seed.courseAId),
  );
  assert.equal(invalidDate.status, 400);
  assert.equal(((await invalidDate.json()) as { error: string }).error, "考试日期无效。");

  const courseB = (await getWorkspace()).courses.find((item) => item.id === seed.courseBId);
  assert.ok(courseB);
  const duplicate = await updateCourseRoute(
    jsonRequest(`http://localhost/api/courses/${seed.courseCId}`, "PATCH", {
      teacher: courseB.teacher,
      term: courseB.term,
      name: "改名也不会救它",
    }),
    idContext(seed.courseCId),
  );
  assert.equal(duplicate.status, 409);
  assert.equal(((await duplicate.json()) as { error: string }).error, "这门课程已存在。");
  // 409 意味着整个更新被丢弃：C 的名称必须保持原值。
  const courseC = (await getWorkspace()).courses.find((item) => item.id === seed.courseCId);
  assert.equal(courseC?.name, "契约课程 C");
});

test("PATCH /api/courses/:id 跨站 Origin 被拒绝：403 ORIGIN_REJECTED", async () => {
  // 防止的数据事故：恶意页面借用户浏览器发起跨站课程篡改。
  const response = await updateCourseRoute(
    jsonRequest(
      `http://localhost/api/courses/${seed.courseAId}`,
      "PATCH",
      { name: "跨站改名" },
      { origin: "https://evil.example" },
    ),
    idContext(seed.courseAId),
  );
  assert.equal(response.status, 403);
  assert.equal(((await response.json()) as { code?: string }).code, "ORIGIN_REJECTED");
});

test("GET /api/materials/:id 成功：无 Origin 校验、不限流（现状语义），投影不泄漏", async () => {
  // 防止的回归：route-kit 迁移后悄悄给 GET 补上 origin 校验或限流。
  // 现状契约：该 GET 无 assertSameOrigin、无 enforceRateLimit——即使跨站 Origin
  // 也必须照常返回（与 DELETE 的 same-origin 形成同一文件内的两种安全语义）。
  const plain = await getMaterialRoute(
    jsonRequest(`http://localhost/api/materials/${seed.materialA1Id}`, "GET"),
    idContext(seed.materialA1Id),
  );
  assert.equal(plain.status, 200);
  const material = ((await plain.json()) as { material: Record<string, unknown> }).material;
  assert.equal("objectKey" in material, false);
  assert.equal("sha256" in material, false);

  const crossSite = await getMaterialRoute(
    jsonRequest(`http://localhost/api/materials/${seed.materialA1Id}`, "GET", undefined, {
      origin: "https://evil.example",
    }),
    idContext(seed.materialA1Id),
  );
  assert.equal(crossSite.status, 200, "GET 现状不做 origin 校验，跨站读取也返回 200");
});

test("DELETE /api/materials/:id 跨站 Origin 被拒绝：403 ORIGIN_REJECTED 且资料未被删除", async () => {
  const response = await deleteMaterialRoute(
    jsonRequest(`http://localhost/api/materials/${seed.materialA1Id}`, "DELETE", undefined, {
      origin: "https://evil.example",
    }),
    idContext(seed.materialA1Id),
  );
  assert.equal(response.status, 403);
  assert.equal(((await response.json()) as { code?: string }).code, "ORIGIN_REJECTED");
  // 被拒绝的删除不得产生副作用。
  const stillThere = await getMaterialRoute(
    jsonRequest(`http://localhost/api/materials/${seed.materialA1Id}`, "GET"),
    idContext(seed.materialA1Id),
  );
  assert.equal(stillThere.status, 200);
});

test("DELETE /api/materials/:id 正常删除：200 + 级联可见；随后 GET 同一资料 404", async () => {
  // 防止的数据事故：资料删除成功后仍可被读取，删除语义出现裂缝。
  const deleteResponse = await deleteMaterialRoute(
    jsonRequest(`http://localhost/api/materials/${seed.materialA1Id}`, "DELETE"),
    idContext(seed.materialA1Id),
  );
  assert.equal(deleteResponse.status, 200);
  const workspace = (await deleteResponse.json()) as WorkspaceState;
  assert.ok(!workspace.materials.some((item) => item.id === seed.materialA1Id));

  const getResponse = await getMaterialRoute(
    jsonRequest(`http://localhost/api/materials/${seed.materialA1Id}`, "GET"),
    idContext(seed.materialA1Id),
  );
  assert.equal(getResponse.status, 404);
});

test("DELETE /api/materials/:id 未知资料 404", async () => {
  const missingId = `missing-${randomUUID()}`;
  const response = await deleteMaterialRoute(
    jsonRequest(`http://localhost/api/materials/${missingId}`, "DELETE"),
    idContext(missingId),
  );
  assert.equal(response.status, 404);
  assert.equal(((await response.json()) as { error: string }).error, "未找到资料。");
});

test("DELETE /api/courses/:id 正常删除：200 + 级联在公共投影中可见", async () => {
  // 防止的数据事故：删除接口返回的工作区仍包含已删课程/资料，前端据此渲染幽灵条目。
  const response = await deleteCourseRoute(
    jsonRequest(`http://localhost/api/courses/${seed.courseAId}`, "DELETE"),
    idContext(seed.courseAId),
  );
  assert.equal(response.status, 200);
  const workspace = (await response.json()) as WorkspaceState;
  assert.ok(!workspace.courses.some((item) => item.id === seed.courseAId));
  assert.ok(!workspace.materials.some((item) => item.id === seed.materialA1Id));
  assert.ok(workspace.courses.some((item) => item.id === seed.courseBId));
});

test("DELETE /api/courses/:id 未知课程 404", async () => {
  const missingId = `missing-${randomUUID()}`;
  const response = await deleteCourseRoute(
    jsonRequest(`http://localhost/api/courses/${missingId}`, "DELETE"),
    idContext(missingId),
  );
  assert.equal(response.status, 404);
  assert.equal(((await response.json()) as { error: string }).error, "未找到课程。");
});

import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { NextRequest } from "next/server";
import { GET as catalogRoute } from "../app/api/shared/catalog/route";
import { POST as contributeRoute } from "../app/api/shared/contribute/route";
import { POST as unlockRoute } from "../app/api/shared/unlock/route";
import { POST as reportRoute } from "../app/api/shared/report/route";

const temporaryDataDirectory = path.join(
  os.tmpdir(),
  `finale-shared-routes-${process.pid}-${randomUUID()}`,
);
const previousDataDirectory = process.env.FINALE_DATA_DIR;
process.env.FINALE_DATA_DIR = temporaryDataDirectory;

test.after(async () => {
  if (previousDataDirectory === undefined) delete process.env.FINALE_DATA_DIR;
  else process.env.FINALE_DATA_DIR = previousDataDirectory;
  await rm(temporaryDataDirectory, { recursive: true, force: true });
});

function request(
  url: string,
  method: "GET" | "POST",
  body?: unknown,
  origin?: string,
): NextRequest {
  const headers: Record<string, string> = { host: "localhost" };
  if (origin) headers.origin = origin;
  if (body !== undefined) headers["content-type"] = "application/json";
  return new NextRequest(url, {
    method,
    headers,
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
}

test("catalog GET：same-origin 契约（跨站 403），成功响应 private, no-store", async () => {
  // 抓什么：catalog 是唯一的「GET 但带 same-origin」route。若迁移把 origin
  // 误写为 "none"（被“GET 一般不校验”的直觉带偏），跨站 403 会静默消失；
  // 若 Cache-Control 被普通 no-store 习惯覆盖，private 语义丢失。
  const rejected = await catalogRoute(
    request("http://localhost/api/shared/catalog", "GET", undefined, "https://evil.example"),
  );
  assert.equal(rejected.status, 403);
  assert.equal(((await rejected.json()) as { code?: string }).code, "ORIGIN_REJECTED");

  const ok = await catalogRoute(request("http://localhost/api/shared/catalog", "GET"));
  assert.equal(ok.status, 200);
  assert.equal(ok.headers.get("cache-control"), "private, no-store");
  const body = (await ok.json()) as { materials?: unknown[]; credits?: unknown };
  assert.ok(Array.isArray(body.materials), "目录响应必须包含 materials 数组");
});

test("contribute：400 校验文案与 CommunityStoreError {error, code} 信封（未验证 403 路径）", async () => {
  // 抓什么：{error, code} 信封是 shared family 的核心契约。CommunityStoreError
  // 映射若在迁移中丢失（例如退回普通 {error}），这条断言会立刻失败。
  const badBody = await contributeRoute(
    request("http://localhost/api/shared/contribute", "POST", []),
  );
  assert.equal(badBody.status, 400);
  assert.equal(((await badBody.json()) as { error: string }).error, "共享请求必须是 JSON 对象。");

  const missingFields = await contributeRoute(
    request("http://localhost/api/shared/contribute", "POST", { materialId: "" }),
  );
  assert.equal(missingFields.status, 400);
  assert.equal(
    ((await missingFields.json()) as { error: string }).error,
    "materialId、consent 和 privacyConfirmed 为必填项。",
  );

  // 未验证 profile 的真实可达路径：403 + SCHOOL_VERIFICATION_REQUIRED。
  const unverified = await contributeRoute(
    request("http://localhost/api/shared/contribute", "POST", {
      materialId: randomUUID(),
      consent: true,
      privacyConfirmed: true,
    }),
  );
  assert.equal(unverified.status, 403);
  const envelope = (await unverified.json()) as { code?: string; error?: string };
  assert.equal(envelope.code, "SCHOOL_VERIFICATION_REQUIRED");
  assert.ok(envelope.error);
});

test("unlock：400 缺 materialId；未验证 profile 返回 403 code 信封", async () => {
  const missing = await unlockRoute(request("http://localhost/api/shared/unlock", "POST", {}));
  assert.equal(missing.status, 400);
  assert.equal(((await missing.json()) as { error: string }).error, "materialId 为必填项。");

  const unverified = await unlockRoute(
    request("http://localhost/api/shared/unlock", "POST", { materialId: randomUUID() }),
  );
  assert.equal(unverified.status, 403);
  assert.equal(
    ((await unverified.json()) as { code?: string }).code,
    "SCHOOL_VERIFICATION_REQUIRED",
  );
});

test("report：400 校验文案与 403 code 信封", async () => {
  const badBody = await reportRoute(request("http://localhost/api/shared/report", "POST", null));
  assert.equal(badBody.status, 400);
  assert.equal(((await badBody.json()) as { error: string }).error, "举报请求必须是 JSON 对象。");

  const missingFields = await reportRoute(
    request("http://localhost/api/shared/report", "POST", { materialId: "x", reason: 42 }),
  );
  assert.equal(missingFields.status, 400);
  assert.equal(
    ((await missingFields.json()) as { error: string }).error,
    "materialId、reason 为必填项。",
  );

  const unverified = await reportRoute(
    request("http://localhost/api/shared/report", "POST", {
      materialId: randomUUID(),
      reason: "内容与描述不符",
    }),
  );
  assert.equal(unverified.status, 403);
  assert.equal(
    ((await unverified.json()) as { code?: string }).code,
    "SCHOOL_VERIFICATION_REQUIRED",
  );
});

// ── admin routes（moderate / queue / resolve）────────────────────────────

/** 本测试块自带 admin token 环境管理（与 http-security.test 相同的 save/restore 模式）。 */
const adminToken = "shared-routes-test-admin-token";

test("moderate：origin 先于 admin——跨站 + 合法 token 仍返回 ORIGIN_REJECTED 403", async () => {
  // 抓什么：若 wrapper 的前置顺序被改变（admin 抢在 origin 前），跨站请求会
  // 得到 admin 403 信封甚至 handler 执行；本用例断言跨站请求永远拿到
  // 标准 origin 403，且 body 不是 admin 文案。
  const previous = process.env.COMMUNITY_ADMIN_TOKEN;
  process.env.COMMUNITY_ADMIN_TOKEN = adminToken;
  try {
    const { POST: moderateRoute } = await import("../app/api/shared/moderate/route");
    const response = await moderateRoute(
      new NextRequest("http://localhost/api/shared/moderate", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          origin: "https://evil.example",
          authorization: `Bearer ${adminToken}`,
        },
        body: JSON.stringify({ materialId: "x", decision: "approve" }),
      }),
    );
    assert.equal(response.status, 403);
    const body = (await response.json()) as { code?: string; error?: string };
    assert.equal(body.code, "ORIGIN_REJECTED");
    assert.equal(body.error, "请求来源与当前站点不一致。");
    assert.equal(JSON.stringify(body).includes("管理员审核凭据"), false);
  } finally {
    if (previous === undefined) delete process.env.COMMUNITY_ADMIN_TOKEN;
    else process.env.COMMUNITY_ADMIN_TOKEN = previous;
  }
});

test("moderate：origin 合法但 token 缺失/错误 → admin 403；token 合法 → 400 校验与 404 code 信封", async () => {
  const previous = process.env.COMMUNITY_ADMIN_TOKEN;
  process.env.COMMUNITY_ADMIN_TOKEN = adminToken;
  try {
    const { POST: moderateRoute } = await import("../app/api/shared/moderate/route");
    // token 缺失：403（admin 校验在 handler 之前）。
    const noToken = await moderateRoute(
      request("http://localhost/api/shared/moderate", "POST", {
        materialId: "x",
        decision: "approve",
      }),
    );
    assert.equal(noToken.status, 403);
    // token 错误：同样 403。
    const badToken = await moderateRoute(
      new NextRequest("http://localhost/api/shared/moderate", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: "Bearer wrong-token",
        },
        body: JSON.stringify({ materialId: "x", decision: "approve" }),
      }),
    );
    assert.equal(badToken.status, 403);

    // token 合法：handler 执行，命中业务校验 400（原文案）。
    const missingFields = await moderateRoute(
      new NextRequest("http://localhost/api/shared/moderate", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${adminToken}`,
        },
        body: JSON.stringify({ materialId: "x" }),
      }),
    );
    assert.equal(missingFields.status, 400);
    assert.equal(
      ((await missingFields.json()) as { error: string }).error,
      "materialId 和 decision 为必填项。",
    );

    // token 合法：store 层 CommunityStoreError → {error, code} 信封（404 SHARE_NOT_FOUND）。
    const notFound = await moderateRoute(
      new NextRequest("http://localhost/api/shared/moderate", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${adminToken}`,
        },
        body: JSON.stringify({ materialId: `missing-${randomUUID()}`, decision: "approve" }),
      }),
    );
    assert.equal(notFound.status, 404);
    assert.deepEqual(await notFound.json(), {
      error: "未找到共享资料。",
      code: "SHARE_NOT_FOUND",
    });
  } finally {
    if (previous === undefined) delete process.env.COMMUNITY_ADMIN_TOKEN;
    else process.env.COMMUNITY_ADMIN_TOKEN = previous;
  }
});

test("queue：无 token 403；合法 token 200 + private, no-store + 队列结构", async () => {
  const previous = process.env.COMMUNITY_ADMIN_TOKEN;
  process.env.COMMUNITY_ADMIN_TOKEN = adminToken;
  try {
    const { GET: queueRoute } = await import("../app/api/shared/moderation/queue/route");
    const rejected = await queueRoute(
      request("http://localhost/api/shared/moderation/queue", "GET"),
    );
    assert.equal(rejected.status, 403);

    const ok = await queueRoute(
      new NextRequest("http://localhost/api/shared/moderation/queue", {
        method: "GET",
        headers: { authorization: `Bearer ${adminToken}` },
      }),
    );
    assert.equal(ok.status, 200);
    assert.equal(ok.headers.get("cache-control"), "private, no-store");
    const body = (await ok.json()) as { pending?: unknown[]; reports?: unknown[] };
    assert.ok(Array.isArray(body.pending) && Array.isArray(body.reports));
  } finally {
    if (previous === undefined) delete process.env.COMMUNITY_ADMIN_TOKEN;
    else process.env.COMMUNITY_ADMIN_TOKEN = previous;
  }
});

test("resolve：动态 params 保持；token 合法时未知举报返回 404 REPORT_NOT_FOUND 信封", async () => {
  const previous = process.env.COMMUNITY_ADMIN_TOKEN;
  process.env.COMMUNITY_ADMIN_TOKEN = adminToken;
  try {
    const { POST: resolveRoute } = await import("../app/api/shared/reports/[id]/resolve/route");
    const response = await resolveRoute(
      new NextRequest("http://localhost/api/shared/reports/unknown/resolve", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${adminToken}`,
        },
        body: JSON.stringify({ resolution: "已下架并通知贡献者" }),
      }),
      { params: Promise.resolve({ id: "unknown" }) },
    );
    assert.equal(response.status, 404);
    assert.deepEqual(await response.json(), {
      error: "未找到该举报记录。",
      code: "REPORT_NOT_FOUND",
    });
  } finally {
    if (previous === undefined) delete process.env.COMMUNITY_ADMIN_TOKEN;
    else process.env.COMMUNITY_ADMIN_TOKEN = previous;
  }
});

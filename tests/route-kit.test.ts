import assert from "node:assert/strict";
import test from "node:test";
import { NextRequest, NextResponse } from "next/server";
import { AiAnalysisError } from "../lib/ai-analysis";
import { AuthError } from "../lib/auth-store";
import { RequestSecurityError } from "../lib/http-security";
import { PlanValidationError } from "../lib/plan-engine";
import { RuntimeCapacityError } from "../lib/runtime-capacity";
import { toErrorResponse, withRoute, type RouteOptions } from "../lib/route-kit";
import { CommunityStoreError, WorkspaceStoreError } from "../lib/workspace-store";

function makeRequest(
  url: string,
  init: { method?: string; origin?: string; admin?: boolean } = {},
): NextRequest {
  const headers: Record<string, string> = { host: "localhost" };
  if (init.origin) headers.origin = init.origin;
  if (init.admin) headers.authorization = "Bearer test-admin-token";
  return new NextRequest(url, { method: init.method ?? "GET", headers });
}

interface TestContext {
  params: Promise<{ id: string }>;
}

function testContext(id: string): TestContext {
  return { params: Promise.resolve({ id }) };
}

/** 基线 options：不限流，避免用例间共享限流桶造成串扰。 */
function baseOptions(overrides: Partial<RouteOptions> = {}): RouteOptions {
  return { origin: "none", fallback: "kit 测试兜底文案。", ...overrides };
}

test("handler 正常返回的 Response 原样返回（同一实例、status、body、自定义 header）", async () => {
  const expected = NextResponse.json(
    { ok: true },
    { status: 201, headers: { "Cache-Control": "no-store", "X-Test-Header": "kept" } },
  );
  const handler = () => expected;
  const wrapped = withRoute<TestContext>(baseOptions(), handler);
  const response = await wrapped(makeRequest("http://localhost/api/kit"), testContext("x"));
  assert.equal(response, expected, "成功响应必须原样透传，不做任何包装");
  assert.equal(response.status, 201);
  assert.equal((await response.json()).ok, true);
  assert.equal(response.headers.get("x-test-header"), "kept");
});

test("静态 route：单参 handler 导出单参函数，可只传 request 调用", async () => {
  // 防止的类型回归：withRoute 把静态 route 的导出签名统一成双参，
  // 迫使直接调用 handler 的测试写成 handler(request, undefined)。
  const wrapped = withRoute(baseOptions(), async (request: NextRequest) =>
    NextResponse.json({ path: new URL(request.url).pathname }, { status: 201 }),
  );
  const response = await wrapped(makeRequest("http://localhost/api/kit-static"));
  assert.equal(response.status, 201);
  assert.equal(((await response.json()) as { path: string }).path, "/api/kit-static");
});

test("动态 route：context 仍为必填，缺省必须保持编译错误", async () => {
  const wrapped = withRoute<TestContext>(baseOptions(), async (request, context) => {
    const { id } = await context.params;
    return NextResponse.json({ id });
  });
  // 编译期守护：若有人把 context 弱化为 optional，这条 @ts-expect-error 会
  // 因「未使用的期望错误」而让 typecheck 失败。
  // @ts-expect-error 动态 route 的 context 不能省略
  const response = await wrapped(makeRequest("http://localhost/api/kit"));
  // 运行时守护：即使绕过类型系统传入空 context，也只会走统一 500 兜底，
  // 不会抛出未处理异常。
  assert.equal(response.status, 500);
  const withContext = await wrapped(makeRequest("http://localhost/api/kit"), testContext("x"));
  assert.equal(((await withContext.json()) as { id: string }).id, "x");
});

test("origin 校验在 handler 之前执行：跨站请求 403 ORIGIN_REJECTED 且 handler 不执行", async () => {
  let handlerCalls = 0;
  const wrapped = withRoute<TestContext>(baseOptions({ origin: "same" }), () => {
    handlerCalls += 1;
    return NextResponse.json({ ok: true });
  });
  const response = await wrapped(
    makeRequest("http://localhost/api/kit", { method: "POST", origin: "https://evil.example" }),
    testContext("x"),
  );
  assert.equal(response.status, 403);
  const body = (await response.json()) as { code?: string };
  assert.equal(body.code, "ORIGIN_REJECTED");
  assert.equal(handlerCalls, 0, "安全校验失败后 handler 不得执行");
  assert.equal(response.headers.get("cache-control"), "no-store");
});

test("429 保留 RATE_LIMITED code 与 Retry-After，超限后 handler 不再执行", async () => {
  let handlerCalls = 0;
  const wrapped = withRoute<TestContext>(
    baseOptions({
      origin: "same",
      limit: { scope: `route-kit-429-${Math.random()}`, max: 1 },
    }),
    () => {
      handlerCalls += 1;
      return NextResponse.json({ ok: true });
    },
  );
  const first = await wrapped(
    makeRequest("http://localhost/api/kit", { method: "POST", origin: "http://localhost" }),
    testContext("x"),
  );
  assert.equal(first.status, 200);
  const second = await wrapped(
    makeRequest("http://localhost/api/kit", { method: "POST", origin: "http://localhost" }),
    testContext("x"),
  );
  assert.equal(second.status, 429);
  const body = (await second.json()) as { code?: string };
  assert.equal(body.code, "RATE_LIMITED");
  assert.ok(Number(second.headers.get("retry-after")) >= 1);
  assert.equal(handlerCalls, 1, "限流命中后 handler 不得执行");
});

test("WorkspaceStoreError：status 与 {error} 信封逐字保留", async () => {
  const wrapped = withRoute<TestContext>(baseOptions(), () => {
    throw new WorkspaceStoreError("未找到课程。", 404);
  });
  const response = await wrapped(makeRequest("http://localhost/api/kit"), testContext("x"));
  assert.equal(response.status, 404);
  assert.deepEqual(await response.json(), { error: "未找到课程。" });
});

test("CommunityStoreError：{error, code} 信封，默认与自定义 code 都透传", async () => {
  const defaultCode = withRoute<TestContext>(baseOptions(), () => {
    throw new CommunityStoreError("共享请求无效。", 400);
  });
  const defaultResponse = await defaultCode(
    makeRequest("http://localhost/api/kit"),
    testContext("x"),
  );
  assert.equal(defaultResponse.status, 400);
  assert.deepEqual(await defaultResponse.json(), {
    error: "共享请求无效。",
    code: "COMMUNITY_ERROR",
  });

  const customCode = withRoute<TestContext>(baseOptions(), () => {
    throw new CommunityStoreError("这份资料已经提交过，不能重复共享。", 409, "DUPLICATE_SHARE");
  });
  const customResponse = await customCode(
    makeRequest("http://localhost/api/kit"),
    testContext("x"),
  );
  assert.equal(customResponse.status, 409);
  assert.deepEqual(await customResponse.json(), {
    error: "这份资料已经提交过，不能重复共享。",
    code: "DUPLICATE_SHARE",
  });
});

test("AuthError：{error, code} 信封按现状透传", async () => {
  const wrapped = withRoute<TestContext>(baseOptions(), () => {
    throw new AuthError("请输入有效的邮箱地址。", 400, "INVALID_EMAIL");
  });
  const response = await wrapped(makeRequest("http://localhost/api/kit"), testContext("x"));
  assert.equal(response.status, 400);
  assert.deepEqual(await response.json(), {
    error: "请输入有效的邮箱地址。",
    code: "INVALID_EMAIL",
  });
});

test("AiAnalysisError：status 与 {error} 信封正确映射", async () => {
  const wrapped = withRoute<TestContext>(baseOptions(), () => {
    throw new AiAnalysisError("模型未返回可解析的分析结果，请更换资料或稍后重试。", 502);
  });
  const response = await wrapped(makeRequest("http://localhost/api/kit"), testContext("x"));
  assert.equal(response.status, 502);
  assert.deepEqual(await response.json(), {
    error: "模型未返回可解析的分析结果，请更换资料或稍后重试。",
  });
});

test("runtime capacity：503 SERVER_BUSY + Retry-After", async () => {
  const wrapped = withRoute<TestContext>(baseOptions(), () => {
    throw new RuntimeCapacityError("服务器正在处理其他大文件，请稍后重试。", 5);
  });
  const response = await wrapped(makeRequest("http://localhost/api/kit"), testContext("x"));
  assert.equal(response.status, 503);
  const body = (await response.json()) as { code?: string };
  assert.equal(body.code, "SERVER_BUSY");
  assert.equal(response.headers.get("retry-after"), "5");
});

test("PlanValidationError：固定映射为 400 {error}", async () => {
  const wrapped = withRoute<TestContext>(baseOptions(), () => {
    throw new PlanValidationError("课程列表格式无效或数量过多。");
  });
  const response = await wrapped(makeRequest("http://localhost/api/kit"), testContext("x"));
  assert.equal(response.status, 400);
  assert.deepEqual(await response.json(), { error: "课程列表格式无效或数量过多。" });
});

test("未知 Error 使用 route 提供的 fallback 500 文案", async () => {
  const wrapped = withRoute<TestContext>(baseOptions(), () => {
    throw new Error("数据库连接被重置 ECONNRESET");
  });
  const response = await wrapped(makeRequest("http://localhost/api/kit"), testContext("x"));
  assert.equal(response.status, 500);
  assert.deepEqual(await response.json(), { error: "kit 测试兜底文案。" });
});

test("未知错误对象恰好带有 code/status 属性：任何内容都不泄漏给客户端", async () => {
  const sneaky = Object.assign(new Error("内部故障细节：/app/data/workspace.json"), {
    code: "SUPER_SECRET_CODE",
    status: 418,
  });
  const wrapped = withRoute<TestContext>(baseOptions(), () => {
    throw sneaky;
  });
  const response = await wrapped(makeRequest("http://localhost/api/kit"), testContext("x"));
  assert.equal(response.status, 500, "未知错误的 status 属性不得生效");
  const body = (await response.json()) as { error?: string; code?: string };
  assert.equal(body.error, "kit 测试兜底文案。", "内部错误消息不得泄漏");
  assert.equal(body.code, undefined, "未知错误的 code 属性不得自动暴露");
  assert.equal(JSON.stringify(body).includes("SUPER_SECRET_CODE"), false);
  assert.equal(JSON.stringify(body).includes("workspace.json"), false);
});

test("mapError 返回 Response 时对领域错误优先采用", async () => {
  const escaped = NextResponse.json(
    { error: "自定义信封", code: "OTP_CHALLENGE_REJECTED" },
    {
      status: 410,
    },
  );
  const wrapped = withRoute<TestContext>(baseOptions({ mapError: () => escaped }), () => {
    throw new Error("不会被看到");
  });
  const response = await wrapped(makeRequest("http://localhost/api/kit"), testContext("x"));
  assert.equal(response, escaped, "mapError 的返回值必须优先于默认映射");
  assert.equal(response.status, 410);
});

test("mapError 返回 undefined 时继续标准映射", async () => {
  const wrapped = withRoute<TestContext>(
    baseOptions({
      mapError: (error) => (error instanceof AuthError ? undefined : undefined),
    }),
    () => {
      throw new WorkspaceStoreError("练习会话不存在或已过期，请重新开始练习。", 410);
    },
  );
  const response = await wrapped(makeRequest("http://localhost/api/kit"), testContext("x"));
  assert.equal(response.status, 410);
  assert.deepEqual(await response.json(), { error: "练习会话不存在或已过期，请重新开始练习。" });
});

/** 对任何错误都试图返回自定义响应的 mapError：验证基础设施级错误到不了它。 */
function greedyEscape(): NonNullable<RouteOptions["mapError"]> {
  return () =>
    NextResponse.json(
      { error: "mapError 不该看到这个", code: "SHOULD_NOT_APPEAR" },
      {
        status: 418,
      },
    );
}

test("mapError 不得拦截 security 错误：跨站仍返回标准 403 ORIGIN_REJECTED", async () => {
  const wrapped = withRoute<TestContext>(
    baseOptions({ origin: "same", mapError: greedyEscape() }),
    () => NextResponse.json({ ok: true }),
  );
  const response = await wrapped(
    makeRequest("http://localhost/api/kit", { method: "POST", origin: "https://evil.example" }),
    testContext("x"),
  );
  assert.equal(response.status, 403);
  const body = (await response.json()) as { code?: string; error?: string };
  assert.equal(body.code, "ORIGIN_REJECTED");
  assert.equal(body.error, "请求来源与当前站点不一致。");
  assert.equal(JSON.stringify(body).includes("SHOULD_NOT_APPEAR"), false);
});

test("mapError 不得拦截 capacity 错误：仍返回标准 503 SERVER_BUSY + Retry-After", async () => {
  const wrapped = withRoute<TestContext>(baseOptions({ mapError: greedyEscape() }), () => {
    throw new RuntimeCapacityError("服务器正在处理其他大文件，请稍后重试。", 5);
  });
  const response = await wrapped(makeRequest("http://localhost/api/kit"), testContext("x"));
  assert.equal(response.status, 503);
  const body = (await response.json()) as { code?: string; error?: string };
  assert.equal(body.code, "SERVER_BUSY");
  assert.equal(response.headers.get("retry-after"), "5");
  assert.equal(JSON.stringify(body).includes("SHOULD_NOT_APPEAR"), false);
});

test("mapError 对领域错误仍然优先：WorkspaceStoreError 被自定义响应替代", async () => {
  const wrapped = withRoute<TestContext>(baseOptions({ mapError: greedyEscape() }), () => {
    throw new WorkspaceStoreError("领域错误，本应映射为 {error} 信封。", 409);
  });
  const response = await wrapped(makeRequest("http://localhost/api/kit"), testContext("x"));
  assert.equal(response.status, 418, "领域错误必须到达 mapError 并采用其响应");
  assert.deepEqual(await response.json(), {
    error: "mapError 不该看到这个",
    code: "SHOULD_NOT_APPEAR",
  });
});

test("admin: true 的前置顺序与现状一致：origin 先于 admin，admin 失败 handler 不执行", async () => {
  const previousToken = process.env.COMMUNITY_ADMIN_TOKEN;
  process.env.COMMUNITY_ADMIN_TOKEN = "test-admin-token";
  try {
    // origin 与 admin 同时失败：必须返回 origin 的 403（origin 先执行）。
    let handlerCalls = 0;
    const both = withRoute<TestContext>(baseOptions({ origin: "same", admin: true }), () => {
      handlerCalls += 1;
      return NextResponse.json({ ok: true });
    });
    const originRejected = await both(
      makeRequest("http://localhost/api/kit", {
        method: "POST",
        origin: "https://evil.example",
        admin: true,
      }),
      testContext("x"),
    );
    assert.equal(originRejected.status, 403);
    assert.equal(handlerCalls, 0);

    // origin 通过、admin 失败：403 且 handler 不执行。
    const adminRejected = await both(
      makeRequest("http://localhost/api/kit", { method: "POST", origin: "http://localhost" }),
      testContext("x"),
    );
    assert.equal(adminRejected.status, 403);
    assert.equal(handlerCalls, 0);

    // 全部通过：handler 正常执行。
    const accepted = await both(
      makeRequest("http://localhost/api/kit", {
        method: "POST",
        origin: "http://localhost",
        admin: true,
      }),
      testContext("x"),
    );
    assert.equal(accepted.status, 200);
    assert.equal(handlerCalls, 1);
  } finally {
    if (previousToken === undefined) delete process.env.COMMUNITY_ADMIN_TOKEN;
    else process.env.COMMUNITY_ADMIN_TOKEN = previousToken;
  }
});

test("HTTP 等价细节：领域错误响应不带 Cache-Control（与现状一致），仅 security/capacity 自带", async () => {
  const domain = await toErrorResponse(new WorkspaceStoreError("未找到课程。", 404), "兜底");
  assert.equal(domain.headers.get("cache-control"), null, "领域错误现状没有 Cache-Control");

  const security = toErrorResponse(new RequestSecurityError("请求来源未获允许。", 403), "兜底");
  assert.equal(security.headers.get("cache-control"), "no-store");

  const capacity = toErrorResponse(
    new RuntimeCapacityError("服务器正在处理其他大文件，请稍后重试。", 5),
    "兜底",
  );
  assert.equal(capacity.headers.get("cache-control"), "no-store");
});

test("toErrorResponse 独立使用：与手写 catch 链同序", async () => {
  const response = toErrorResponse(new WorkspaceStoreError("这门课程已存在。", 409), "兜底");
  assert.equal(response.status, 409);
  assert.deepEqual(await response.json(), { error: "这门课程已存在。" });
});

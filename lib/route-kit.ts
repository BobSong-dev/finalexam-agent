import "server-only";

import { NextResponse, type NextRequest } from "next/server";
import { AiAnalysisError } from "./ai-analysis";
import { AuthError } from "./auth-store";
import {
  assertCommunityAdmin,
  assertNotCrossSite,
  assertSameOrigin,
  enforceRateLimit,
  securityErrorResponse,
} from "./http-security";
import { PlanValidationError } from "./plan-engine";
import { runtimeCapacityErrorResponse } from "./runtime-capacity";
import { CommunityStoreError, WorkspaceStoreError } from "./workspace-store";

/**
 * 薄 route 包装器：只统一「安全前置」与「错误映射」两件在每个 route 里逐字
 * 重复的事。成功响应（status/headers/body）完全由 handler 自己构造。
 *
 * 错误映射是显式的 instanceof 链（见 toErrorResponse）：未知错误即使带有
 * code/status 属性也不会把其中任何内容暴露给客户端。
 */
export interface RouteOptions {
  /** 现状声明：same = assertSameOrigin；cross-site-safe = assertNotCrossSite（下载/导出）；none = 不校验。 */
  origin: "same" | "cross-site-safe" | "none";
  /** 该 route 的 500 兜底文案。各 route 的文案有意不同（便于定位），必须逐字传入。 */
  fallback: string;
  /** enforceRateLimit 的直接透传；不传则与现状一致地不做限流。 */
  limit?: { scope: string; max: number; windowMs?: number };
  /** 管理员 Bearer 校验。执行顺序与现有 admin route 一致：origin → limit → admin。 */
  admin?: true;
  /**
   * route 级领域逃逸口（如 otp/verify 的 OTP_CHALLENGE_REJECTED 信封）。
   * 固定次序中的第 3 位：security 与 capacity 错误永远先于它处理，因此
   * mapError 不可能覆盖 403 ORIGIN_REJECTED、429 RATE_LIMITED、503 SERVER_BUSY。
   * 返回 Response 则优先于后续领域映射；返回 undefined 则继续标准链。
   */
  mapError?: (error: unknown) => Response | undefined;
}

/**
 * 统一错误映射。次序固定为：
 * 1. security（403 ORIGIN_REJECTED / 429 RATE_LIMITED + Retry-After）
 * 2. runtime capacity（503 SERVER_BUSY + Retry-After）
 * 3. mapError（领域逃逸口；基础设施级错误到不了这里）
 * 4. CommunityStoreError（{error, code}）
 * 5. AuthError（{error, code}）
 * 6. WorkspaceStoreError / 7. AiAnalysisError（{error}）
 * 8. PlanValidationError（400）
 * 9. 500 fallback 文案（route 专属，逐字保留）
 *
 * 领域映射全部是显式 instanceof：未知错误即使带有 code/status 属性也不会把
 * 任何内容暴露给客户端。
 *
 * 有意不做的事：不给映射结果注入 Cache-Control——现状中仅 security 与
 * capacity 错误自带 no-store，领域错误响应没有；迁移的等价基准是
 * 「客户端可观察契约」，这里逐项保持。
 */
export function toErrorResponse(
  error: unknown,
  fallbackMessage: string,
  mapError?: (error: unknown) => Response | undefined,
): Response {
  const security = securityErrorResponse(error);
  if (security) return security;
  const capacity = runtimeCapacityErrorResponse(error);
  if (capacity) return capacity;
  const mapped = mapError?.(error);
  if (mapped) return mapped;
  // CommunityStoreError extends WorkspaceStoreError：必须先于它判定。
  if (error instanceof CommunityStoreError)
    return NextResponse.json({ error: error.message, code: error.code }, { status: error.status });
  if (error instanceof AuthError)
    return NextResponse.json({ error: error.message, code: error.code }, { status: error.status });
  if (error instanceof WorkspaceStoreError || error instanceof AiAnalysisError)
    return NextResponse.json({ error: error.message }, { status: error.status });
  if (error instanceof PlanValidationError)
    return NextResponse.json({ error: error.message }, { status: 400 });
  return NextResponse.json({ error: fallbackMessage }, { status: 500 });
}

/**
 * 包装一个 route handler：按显式 options 执行安全前置（任一失败会抛
 * RequestSecurityError 并走统一错误映射，handler 不会执行），catch handler
 * 的错误并映射为响应。返回的函数签名与手写 route handler 相同，可直接
 * `export const PATCH = withRoute(...)`。
 *
 * 类型层保留 handler 自身的 arity：context 泛型为 void 时（静态 route）返回
 * 单参函数，测试与框架都可以只传 request；为其他 Context 时（动态 route）
 * context 参数保持必填，不被弱化为 optional。
 */
export function withRoute(
  options: RouteOptions,
  handler: (request: NextRequest) => Response | Promise<Response>,
): (request: NextRequest) => Promise<Response>;
export function withRoute<Context>(
  options: RouteOptions,
  handler: (request: NextRequest, context: Context) => Response | Promise<Response>,
): (request: NextRequest, context: Context) => Promise<Response>;
export function withRoute<Context>(
  options: RouteOptions,
  handler: (request: NextRequest, context: Context) => Response | Promise<Response>,
): (request: NextRequest, context?: Context) => Promise<Response> {
  return async (request, context) => {
    try {
      if (options.origin === "same") assertSameOrigin(request);
      else if (options.origin === "cross-site-safe") assertNotCrossSite(request);
      if (options.limit)
        enforceRateLimit(request, options.limit.scope, options.limit.max, options.limit.windowMs);
      if (options.admin) assertCommunityAdmin(request);
      return await handler(request, context as Context);
    } catch (error) {
      return toErrorResponse(error, options.fallback, options.mapError);
    }
  };
}

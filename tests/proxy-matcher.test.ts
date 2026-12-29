import assert from "node:assert/strict";
import test from "node:test";
import { tryToParsePath } from "next/dist/lib/try-to-parse-path";
import { getMiddlewareRouteMatcher } from "next/dist/shared/lib/router/utils/middleware-route-matcher";
import { config } from "../proxy";

/**
 * Proxy matcher 的语义由 Next 决定：条目之间是「任一匹配即执行」。
 * 这里复用 Next 构建期（get-page-static-info → tryToParsePath）与运行期
 * （middleware-route-matcher）的同款实现，保证测的就是真实行为而不是
 * 我们自己想象的转换结果。
 */
function matcherFromConfig(): (pathname: string) => boolean {
  const matchers = config.matcher.map((source) => {
    const parsed = tryToParsePath(source);
    assert.ok(parsed.regexStr, `matcher 无法被 Next 解析：${source}`);
    return { regexp: parsed.regexStr, originalSource: source };
  });
  // matcher 条目没有 has/missing 条件，request/query 不会被用到。
  return getMiddlewareRouteMatcher(matchers) as unknown as (pathname: string) => boolean;
}

test("proxy matcher 放行 /api/materials 上传端点，避免请求体被 1mb 限制截断", () => {
  const matches = matcherFromConfig();
  // 上传端点不能进 Proxy：proxyClientMaxBodySize 会在 1MB 处静默截断 multipart，
  // 大文件上传会变成一个误导性的 400「multipart 内容无效」。
  assert.equal(matches("/api/materials"), false);
  assert.equal(matches("/api/materials/"), false);
  assert.equal(matches("/api/workspace/import"), false);
  assert.equal(matches("/api/workspace/import/"), false);
});

test("proxy matcher 继续覆盖其余页面与 API（CSP nonce 依赖它）", () => {
  const matches = matcherFromConfig();
  for (const path of [
    "/api/materials/abc",
    "/api/materials/abc/download",
    "/api/courses",
    "/api/workspace",
    "/",
  ]) {
    assert.equal(matches(path), true, `${path} 应继续被 Proxy 覆盖`);
  }
  // 静态产物仍然跳过。
  assert.equal(matches("/_next/static/chunk.js"), false);
});

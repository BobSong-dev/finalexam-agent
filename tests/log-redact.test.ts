import assert from "node:assert/strict";
import test from "node:test";
import { redactErrorMessage, redactRequestSnapshot } from "../lib/log-redact";

test("redactRequestSnapshot 把密钥请求头替换为 [redacted]，普通头保留", async () => {
  // 防止的数据事故：浏览器会话 API Key / 管理员 Bearer 随请求快照进入日志或错误上报。
  const snapshot = redactRequestSnapshot({
    method: "POST",
    url: "https://api.example.com/v1/files",
    headers: {
      "x-openai-api-key": "sk-session-secret-123",
      authorization: "Bearer admin-token-456",
      "x-request-id": "req-1",
      "content-type": "application/json",
    },
  });
  assert.equal(snapshot.method, "POST");
  const headers = snapshot.headers as Record<string, string>;
  assert.equal(headers["x-openai-api-key"], "[redacted]");
  assert.equal(headers.authorization, "[redacted]");
  assert.equal(headers["x-request-id"], "req-1");
  assert.equal(headers["content-type"], "application/json");
  assert.equal(JSON.stringify(snapshot).includes("sk-session-secret-123"), false);
  assert.equal(JSON.stringify(snapshot).includes("admin-token-456"), false);
});

test("redactRequestSnapshot 同时接受 Headers 实例与普通对象", async () => {
  // 防止的数据事故：两种请求头形态只脱敏其一，另一种原样落日志。
  const headers = new Headers({ "x-openai-api-key": "sk-from-headers-instance" });
  const fromHeaders = redactRequestSnapshot({ url: "https://x.example", headers });
  assert.equal((fromHeaders.headers as Record<string, string>)["x-openai-api-key"], "[redacted]");

  const fromObject = redactRequestSnapshot({
    url: "https://x.example",
    headers: { authorization: "Bearer abc" },
  });
  assert.equal((fromObject.headers as Record<string, string>).authorization, "[redacted]");
});

test("redactRequestSnapshot 对查询串中的 key/token/secret 参数脱敏", async () => {
  // 防止的数据事故：把密钥放在 URL 查询串的服务地址被整条记入日志。
  const snapshot = redactRequestSnapshot({
    method: "GET",
    url: "https://api.example.com/v1/models?api_key=sk-query-secret&foo=bar&token=abc123456&api-key=zzz987654",
  });
  const url = String(snapshot.url);
  assert.equal(url.includes("sk-query-secret"), false);
  assert.equal(url.includes("abc123456"), false);
  assert.equal(url.includes("zzz987654"), false);
  assert.ok(url.includes("foo=bar"), "无关查询参数必须原样保留，便于排障");
});

test("redactRequestSnapshot 对无法解析的 URL 走正则兜底，且普通头截断到 200 字符", async () => {
  // 防止的数据事故：畸形 URL 抛异常导致整条快照（含密钥头）被原样输出。
  const longValue = "v".repeat(500);
  const snapshot = redactRequestSnapshot({
    method: "GET",
    url: "http://[::1/?token=should-not-leak",
    headers: { "x-long-header": longValue },
  });
  assert.equal(String(snapshot.url).includes("should-not-leak"), false);
  assert.ok(String(snapshot.url).includes("[redacted]"));
  assert.equal((snapshot.headers as Record<string, string>)["x-long-header"].length, 200);
});

test("redactErrorMessage 脱敏 OpenAI 风格密钥与 Bearer 凭据，其余内容不动", async () => {
  // 防止的数据事故：SDK 报错消息里内嵌完整密钥，随 console/上报泄漏。
  assert.equal(
    redactErrorMessage("请求失败：sk-abcdef12 invalid key"),
    "请求失败：sk-[redacted] invalid key",
  );
  assert.equal(
    redactErrorMessage("Unauthorized: Bearer eyJhbGciOiJIUzI1NiJ9.abc"),
    "Unauthorized: Bearer [redacted]",
  );
  // sk- 前缀大小写不敏感：非官方网关的日志里密钥前缀可能以大写出现。
  // Bearer 替换为字面量「Bearer [redacted]」（输入大小写被归一）。
  assert.equal(
    redactErrorMessage("bearer abcdefghi and SK-12345678"),
    "Bearer [redacted] and sk-[redacted]",
  );
  // 少于 8 个字符的短串不匹配（避免误伤普通单词）。
  assert.equal(redactErrorMessage("task sk-1234567 done"), "task sk-1234567 done");
  assert.equal(redactErrorMessage("bearer x only"), "bearer x only");
  // 普通消息原样返回。
  assert.equal(
    redactErrorMessage("AI 分析失败，可检查配置后重试。"),
    "AI 分析失败，可检查配置后重试。",
  );
  // 同一条消息里的多个密钥全部脱敏。
  const multi = redactErrorMessage("sk-aaaaaaaa play Bearer bbbbbbbb done");
  assert.equal(multi, "sk-[redacted] play Bearer [redacted] done");
  assert.equal(multi.includes("aaaaaaaa"), false);
});

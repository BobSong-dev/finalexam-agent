import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { randomUUID } from "node:crypto";
import { rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { NextRequest } from "next/server";
import type { DocumentAnalysis } from "../lib/ai-types";
import {
  beginMaterialAnalysis,
  createCourse,
  saveDocumentAnalysis,
  storeUploadedMaterial,
} from "../lib/workspace-store";

const temporaryDataDirectory = path.join(
  os.tmpdir(),
  `finale-special-routes-${process.pid}-${randomUUID()}`,
);
const previousDataDirectory = process.env.FINALE_DATA_DIR;
process.env.FINALE_DATA_DIR = temporaryDataDirectory;

/** OTP request 的 15 分钟窗口限流为 scope:direct 共享桶；本文件的请求预算按顺序编排。 */
let otpRequestBudgetUsed = 0;

// 邮件 provider：接收任何投递并返回 2xx，捕获正文中的 6 位验证码。
let sentCode = "";
const providerStarted = (async () => {
  const server = createServer((request, response) => {
    let body = "";
    request.on("data", (chunk) => {
      body += chunk;
    });
    request.on("end", () => {
      try {
        sentCode = JSON.parse(body).text.match(/\d{6}/)?.[0] ?? "";
      } catch {
        sentCode = "";
      }
      response.writeHead(200, { "Content-Type": "application/json" });
      response.end("{}");
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const address = server.address() as AddressInfo;
  process.env.AUTH_OTP_SECRET = "test-secret-that-is-long-enough-for-otp";
  process.env.EMAIL_PROVIDER_URL = `http://127.0.0.1:${address.port}/send`;
  return server;
})();
const runningProvider = providerStarted;

test.after(async () => {
  if (previousDataDirectory === undefined) delete process.env.FINALE_DATA_DIR;
  else process.env.FINALE_DATA_DIR = previousDataDirectory;
  await rm(temporaryDataDirectory, { recursive: true, force: true });
  (await runningProvider).close();
});

function request(
  url: string,
  method: "GET" | "POST",
  body?: unknown,
  origin?: string,
  extraHeaders: Record<string, string> = {},
): NextRequest {
  const headers: Record<string, string> = { host: "localhost", ...extraHeaders };
  if (origin) headers.origin = origin;
  if (body !== undefined) headers["content-type"] = "application/json";
  return new NextRequest(url, {
    method,
    headers,
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
}

// ── confirm route ────────────────────────────────────────────────────────

const lowConfidenceAnalysis: DocumentAnalysis = {
  documentTitle: "需确认试卷.pdf",
  materialKind: "试卷",
  pageCount: 1,
  summary: "置信度较低，需要人工确认。",
  confidence: "low",
  keyPoints: [
    {
      id: "k1",
      title: "需要确认的考点",
      importance: 3,
      evidence: { label: "卷", location: "第 1 页", quote: "内容" },
    },
  ],
  questionPatterns: [],
  studyActions: [],
  generatedQuestions: [],
  warnings: ["扫描质量较差"],
};

async function seedPendingConfirmation(): Promise<string> {
  const course = (
    await createCourse({
      name: `确认课程 ${randomUUID().slice(0, 6)}`,
      code: `CNF-${randomUUID().slice(0, 6)}`,
      teacher: "t",
      term: "2026 秋",
      examDate: "2099-12-30",
      priority: "中",
    })
  ).course;
  const material = (
    await storeUploadedMaterial(
      course.id,
      new File([Buffer.from("%PDF-1.4\n confirm fixture\n", "utf8")], "confirm.pdf", {
        type: "application/pdf",
      }),
    )
  ).material;
  const run = await beginMaterialAnalysis(material.id);
  await saveDocumentAnalysis(material.id, lowConfidenceAnalysis, run.runId);
  return material.id;
}

test("confirm route：origin 403；未知资料 404；需确认资料确认成功后再次确认 409", async () => {
  const { POST: confirmRoute } = await import("../app/api/materials/[id]/confirm/route");
  const context = (id: string) => ({ params: Promise.resolve({ id }) });

  // confirm handler 完全不读 body：即使没有 body 也必须先过 origin 校验。
  const crossSite = await confirmRoute(
    request(
      `http://localhost/api/materials/unknown/confirm`,
      "POST",
      undefined,
      "https://evil.example",
    ),
    context("unknown"),
  );
  assert.equal(crossSite.status, 403);
  assert.equal(((await crossSite.json()) as { code?: string }).code, "ORIGIN_REJECTED");

  const missing = await confirmRoute(
    request(`http://localhost/api/materials/unknown/confirm`, "POST"),
    context(`unknown-${randomUUID()}`),
  );
  assert.equal(missing.status, 404);
  assert.deepEqual(await missing.json(), { error: "未找到资料。" });

  const materialId = await seedPendingConfirmation();
  const success = await confirmRoute(
    request(`http://localhost/api/materials/${materialId}/confirm`, "POST"),
    context(materialId),
  );
  assert.equal(success.status, 200);
  assert.equal(success.headers.get("cache-control"), "no-store");
  const workspace = (await success.json()) as {
    materials: Array<{ id: string; status: string }>;
  };
  assert.equal(
    workspace.materials.find((item) => item.id === materialId)?.status,
    "已分析",
    "确认后资料转为已分析",
  );

  const again = await confirmRoute(
    request(`http://localhost/api/materials/${materialId}/confirm`, "POST"),
    context(materialId),
  );
  assert.equal(again.status, 409);
});

// ── OTP request / verify routes ──────────────────────────────────────────

test("otp request：origin 403；无效邮箱 AuthError code 信封；成功 body 结构", async () => {
  const { POST: requestOtp } = await import("../app/api/auth/otp/request/route");
  await runningProvider;

  const crossSite = await requestOtp(
    request(
      "http://localhost/api/auth/otp/request",
      "POST",
      { email: "a@example.edu" },
      "https://evil.example",
    ),
  );
  assert.equal(crossSite.status, 403);

  // 无 body / 非法邮箱：AuthError 标准映射 {error, code}。
  const invalid = await requestOtp(
    request("http://localhost/api/auth/otp/request", "POST", { email: "not-an-email" }),
  );
  assert.equal(invalid.status, 400);
  assert.deepEqual(await invalid.json(), {
    error: "请输入有效的邮箱地址。",
    code: "INVALID_EMAIL",
  });

  otpRequestBudgetUsed += 1;
  const ok = await requestOtp(
    request("http://localhost/api/auth/otp/request", "POST", {
      email: `success-${randomUUID().slice(0, 6)}@example.edu`,
    }),
  );
  assert.equal(ok.status, 200);
  assert.equal(ok.headers.get("cache-control"), "no-store");
  const body = (await ok.json()) as {
    accepted?: boolean;
    email?: string;
    expiresInSeconds?: number;
    message?: string;
  };
  assert.equal(body.accepted, true);
  assert.ok(body.email);
  assert.ok(typeof body.expiresInSeconds === "number");
  assert.ok(body.message);
  assert.ok(sentCode, "provider 必须收到 6 位验证码");
});

test("otp verify：origin 403；缺字段 400；AuthError 标准映射；OTP_CHALLENGE_REJECTED 信封；成功验证", async () => {
  const { POST: verifyOtp } = await import("../app/api/auth/otp/verify/route");

  const crossSite = await verifyOtp(
    request(
      "http://localhost/api/auth/otp/verify",
      "POST",
      { email: "a@example.edu", code: "123456" },
      "https://evil.example",
    ),
  );
  assert.equal(crossSite.status, 403);

  const malformed = await verifyOtp(request("http://localhost/api/auth/otp/verify", "POST", []));
  assert.equal(malformed.status, 400);
  assert.equal(((await malformed.json()) as { error: string }).error, "email 和 code 为必填项。");

  // AuthError 走 kit 标准映射（不经过 verify 的 mapError 特殊信封）。
  const invalidEmail = await verifyOtp(
    request("http://localhost/api/auth/otp/verify", "POST", {
      email: "not-an-email",
      code: "123456",
    }),
  );
  assert.equal(invalidEmail.status, 400);
  assert.deepEqual(await invalidEmail.json(), {
    error: "请输入有效的邮箱地址。",
    code: "INVALID_EMAIL",
  });

  // 无 challenge 的 WSE：mapError 特殊信封 OTP_CHALLENGE_REJECTED。
  const noChallenge = await verifyOtp(
    request("http://localhost/api/auth/otp/verify", "POST", {
      email: `no-challenge-${randomUUID().slice(0, 6)}@example.edu`,
      code: "000000",
    }),
  );
  assert.equal(noChallenge.status, 400);
  assert.deepEqual(await noChallenge.json(), {
    error: "验证码已过期或不存在，请重新获取。",
    code: "OTP_CHALLENGE_REJECTED",
  });

  // 成功路径：用 request 捕获的验证码完成验证。
  const email = `verify-success-${randomUUID().slice(0, 6)}@example.edu`;
  otpRequestBudgetUsed += 1;
  const requestResponse = await import("../app/api/auth/otp/request/route").then((m) =>
    m.POST(request("http://localhost/api/auth/otp/request", "POST", { email })),
  );
  assert.equal(requestResponse.status, 200);
  assert.ok(sentCode, "验证码必须已投递");

  const verified = await verifyOtp(
    request("http://localhost/api/auth/otp/verify", "POST", { email, code: sentCode }),
  );
  assert.equal(verified.status, 200);
  const verifiedBody = (await verified.json()) as {
    verified?: boolean;
    schoolMatched?: boolean;
    workspace?: { profile?: { email?: string; verified?: boolean } };
  };
  assert.equal(verifiedBody.verified, true);
  assert.equal(verifiedBody.schoolMatched, false, "未配置学校域名映射时不做学校边界验证");
  assert.equal(verifiedBody.workspace?.profile?.email, email);
  // 业务语义（workspace-store consumeOtpChallenge）：非学校域名邮箱验证成功后
  // profile.verified 保持 false——只记录邮箱验证，不开放校内资料共享。
  assert.equal(verifiedBody.workspace?.profile?.verified, false);
});

test("otp request：15 分钟窗口内超过 5 次触发 429 RATE_LIMITED", async () => {
  const { POST: requestOtp } = await import("../app/api/auth/otp/request/route");
  // 前面已用 2 个请求预算；这里打满剩余额度并验证第 6 次 429。
  let saw429 = false;
  for (let index = 0; index < 6 && !saw429; index += 1) {
    otpRequestBudgetUsed += 1;
    const response = await requestOtp(
      request("http://localhost/api/auth/otp/request", "POST", {
        email: `window-${randomUUID().slice(0, 8)}@example.edu`,
      }),
    );
    if (response.status === 429) {
      saw429 = true;
      const body = (await response.json()) as { code?: string };
      assert.equal(body.code, "RATE_LIMITED");
      assert.ok(Number(response.headers.get("retry-after")) >= 1);
    } else {
      assert.equal(response.status, 200);
    }
  }
  assert.ok(saw429, "15 分钟窗口内第 6 次请求必须 429");
  assert.ok(otpRequestBudgetUsed <= 6);
});

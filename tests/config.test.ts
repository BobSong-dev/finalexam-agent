import assert from "node:assert/strict";
import test from "node:test";
import {
  aiConcurrencyValue,
  allowCustomBaseUrl,
  allowUnauthenticatedServerKey,
  allowedOriginsRaw,
  authOtpSecretRaw,
  communityAdminTokenRaw,
  dataDirectoryInput,
  emailProviderTokenRaw,
  emailProviderUrlRaw,
  openaiBaseUrlRaw,
  openaiModelRaw,
  rateLimitDisabled,
  schoolEmailDomainsRaw,
  serverAiApiKey,
  trustProxy,
  uploadQuotaBytes,
} from "../lib/config";

/** 每个用例保存/恢复自己修改过的变量；undefined 状态用 delete 还原。 */
function withEnv(overrides: Record<string, string | undefined>, run: () => void | Promise<void>) {
  return async () => {
    const saved: Record<string, string | undefined> = {};
    for (const [name, value] of Object.entries(overrides)) {
      saved[name] = process.env[name];
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    try {
      await run();
    } finally {
      for (const [name, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
    }
  };
}

test(
  "serverAiApiKey：未设置 → undefined；设置 → trim 后的值；OPENAI_API_KEY 优先于 AI_API_KEY",
  withEnv({ OPENAI_API_KEY: undefined, AI_API_KEY: undefined }, () => {
    assert.equal(serverAiApiKey(), undefined);

    process.env.AI_API_KEY = "  alias-key  ";
    assert.equal(serverAiApiKey(), "alias-key", "别名生效且 trim");

    process.env.OPENAI_API_KEY = " primary-key ";
    assert.equal(serverAiApiKey(), "primary-key", "主名优先");

    process.env.OPENAI_API_KEY = "   ";
    assert.equal(serverAiApiKey(), "alias-key", "主名为纯空白时回退别名（|| 语义）");

    process.env.AI_API_KEY = "";
    assert.equal(serverAiApiKey(), undefined, "两者皆空 → undefined");
  }),
);

test(
  "openaiModelRaw：未设置 → undefined；设置 → trim；纯空白 trim 后为空串（现状语义）",
  withEnv({ OPENAI_MODEL: undefined }, () => {
    assert.equal(openaiModelRaw(), undefined);

    process.env.OPENAI_MODEL = "  gpt-5-nano  ";
    assert.equal(openaiModelRaw(), "gpt-5-nano");

    // 原读取是 `process.env.OPENAI_MODEL?.trim()`：纯空白 → ""（空串），
    // 不是 undefined。调用方全部以真值判断消费（`configured && …`），
    // 因此行为等价；config 镜像该现状而非“修正”它。
    process.env.OPENAI_MODEL = "   ";
    assert.equal(openaiModelRaw(), "");
  }),
);

test(
  'allowUnauthenticatedServerKey / allowCustomBaseUrl：非生产恒 true；生产按 === "true" 判定',
  withEnv(
    {
      NODE_ENV: "development",
      AI_ALLOW_UNAUTHENTICATED_SERVER_KEY: undefined,
      AI_ALLOW_CUSTOM_BASE_URL: undefined,
    },
    () => {
      assert.equal(allowUnauthenticatedServerKey(), true);
      assert.equal(allowCustomBaseUrl(), true);

      (process.env as Record<string, string>).NODE_ENV = "production";
      assert.equal(allowUnauthenticatedServerKey(), false, "生产未设置 → false");
      assert.equal(allowCustomBaseUrl(), false);

      process.env.AI_ALLOW_UNAUTHENTICATED_SERVER_KEY = "false";
      assert.equal(allowUnauthenticatedServerKey(), false, '非 "true" 字符串 → false');
      process.env.AI_ALLOW_CUSTOM_BASE_URL = "TRUE";
      assert.equal(allowCustomBaseUrl(), false, '大小写敏感："TRUE" 不生效');

      process.env.AI_ALLOW_UNAUTHENTICATED_SERVER_KEY = "true";
      process.env.AI_ALLOW_CUSTOM_BASE_URL = "true";
      assert.equal(allowUnauthenticatedServerKey(), true);
      assert.equal(allowCustomBaseUrl(), true);
    },
  ),
);

test(
  "uploadQuotaBytes：未设置/非法/越界 → 8GB 回退；合法数字字符串 → 解析值",
  withEnv({ FINALE_MAX_UPLOAD_BYTES: undefined }, () => {
    assert.equal(uploadQuotaBytes(), 8 * 1024 * 1024 * 1024);

    process.env.FINALE_MAX_UPLOAD_BYTES = "  1073741824  ";
    assert.equal(uploadQuotaBytes(), 1024 * 1024 * 1024, "纯数字（含 trim）生效");

    for (const invalid of ["abc", "12.5", "-5", "0", "1e10", "0x10", "  "]) {
      process.env.FINALE_MAX_UPLOAD_BYTES = invalid;
      assert.equal(uploadQuotaBytes(), 8 * 1024 * 1024 * 1024, `非法值 ${invalid} 回退`);
    }

    process.env.FINALE_MAX_UPLOAD_BYTES = "9007199254740993"; // Number.MAX_SAFE_INTEGER + 2
    assert.equal(uploadQuotaBytes(), 8 * 1024 * 1024 * 1024, "非安全整数回退");
  }),
);

test(
  "运行时更新可见性：修改 process.env 后再次调用 getter 必须读到新值（无 import 快照、无缓存）",
  withEnv({ OPENAI_MODEL: undefined, FINALE_MAX_UPLOAD_BYTES: undefined }, async () => {
    // 这一节是 config 存在的硬性约束：测试与部署都依赖 live-read。
    assert.equal(openaiModelRaw(), undefined);
    process.env.OPENAI_MODEL = "first-value";
    assert.equal(openaiModelRaw(), "first-value");
    process.env.OPENAI_MODEL = "second-value";
    assert.equal(openaiModelRaw(), "second-value");
    delete process.env.OPENAI_MODEL;
    assert.equal(openaiModelRaw(), undefined);

    assert.equal(uploadQuotaBytes(), 8 * 1024 * 1024 * 1024);
    process.env.FINALE_MAX_UPLOAD_BYTES = "2048";
    assert.equal(uploadQuotaBytes(), 2048);
    delete process.env.FINALE_MAX_UPLOAD_BYTES;
    assert.equal(uploadQuotaBytes(), 8 * 1024 * 1024 * 1024);

    process.env.OPENAI_API_KEY = "k1";
    assert.equal(serverAiApiKey(), "k1");
    process.env.AI_API_KEY = "k2";
    assert.equal(serverAiApiKey(), "k1");
    delete process.env.OPENAI_API_KEY;
    assert.equal(serverAiApiKey(), "k2");
    delete process.env.AI_API_KEY;
    assert.equal(serverAiApiKey(), undefined);
  }),
);

// ── Phase 4b：live-read 与特殊生命周期 ────────────────────────────────────

test(
  "live-read 矩阵：set A → getter=A → set B → getter=B（同进程立即可见，无快照/缓存）",
  withEnv(
    {
      FINALE_DATA_DIR: undefined,
      AUTH_OTP_SECRET: undefined,
      EMAIL_PROVIDER_URL: undefined,
      EMAIL_PROVIDER_TOKEN: undefined,
      SCHOOL_EMAIL_DOMAINS: undefined,
      OPENAI_BASE_URL: undefined,
      FINALE_ALLOWED_ORIGINS: undefined,
    },
    () => {
      process.env.FINALE_DATA_DIR = "  /tmp/a  ";
      assert.equal(dataDirectoryInput(), "/tmp/a");
      process.env.FINALE_DATA_DIR = "/tmp/b";
      assert.equal(dataDirectoryInput(), "/tmp/b");
      delete process.env.FINALE_DATA_DIR;
      assert.equal(dataDirectoryInput(), undefined, "未设置 → undefined（默认目录由 store 决定）");

      for (const [set, get] of [
        ["AUTH_OTP_SECRET", authOtpSecretRaw],
        ["EMAIL_PROVIDER_URL", emailProviderUrlRaw],
        ["EMAIL_PROVIDER_TOKEN", emailProviderTokenRaw],
      ] as const) {
        process.env[set] = " first ";
        assert.equal(get(), "first");
        process.env[set] = "second";
        assert.equal(get(), "second");
        delete process.env[set];
        assert.equal(get(), undefined);
      }

      process.env.SCHOOL_EMAIL_DOMAINS = "a.edu=甲";
      assert.equal(schoolEmailDomainsRaw(), "a.edu=甲");
      process.env.SCHOOL_EMAIL_DOMAINS = "";
      assert.equal(schoolEmailDomainsRaw(), "", '未设置 → 空串（现状 ?? "" 语义）');

      process.env.OPENAI_BASE_URL = " https://one.example/v1 ";
      assert.equal(openaiBaseUrlRaw(), "https://one.example/v1");
      process.env.OPENAI_BASE_URL = "https://two.example/v1";
      assert.equal(openaiBaseUrlRaw(), "https://two.example/v1");

      process.env.FINALE_ALLOWED_ORIGINS = "https://a.example";
      assert.equal(allowedOriginsRaw(), "https://a.example");
      process.env.FINALE_ALLOWED_ORIGINS = "https://b.example, https://c.example";
      assert.equal(allowedOriginsRaw(), "https://b.example, https://c.example");
    },
  ),
);

test(
  "TRUST_PROXY / RATE_LIMIT_DISABLED / ADMIN_TOKEN：翻转后立即可见（security 行为随 env 变化的前提）",
  withEnv(
    {
      FINALE_TRUST_PROXY: undefined,
      FINALE_RATE_LIMIT_DISABLED: undefined,
      COMMUNITY_ADMIN_TOKEN: undefined,
    },
    () => {
      assert.equal(trustProxy(), false);
      process.env.FINALE_TRUST_PROXY = "true";
      assert.equal(trustProxy(), true);
      process.env.FINALE_TRUST_PROXY = "TRUE";
      assert.equal(trustProxy(), false, "大小写敏感现状");

      assert.equal(rateLimitDisabled(), false);
      process.env.FINALE_RATE_LIMIT_DISABLED = "true";
      assert.equal(rateLimitDisabled(), true);

      assert.equal(communityAdminTokenRaw(), "");
      process.env.COMMUNITY_ADMIN_TOKEN = "  token-one  ";
      assert.equal(communityAdminTokenRaw(), "token-one");
      process.env.COMMUNITY_ADMIN_TOKEN = "token-two";
      assert.equal(communityAdminTokenRaw(), "token-two");
    },
  ),
);

test(
  "aiConcurrencyValue：纯解析 live-read（非法/越界回退 fallback，自身无缓存）",
  withEnv({ FINALE_AI_CONCURRENCY: undefined }, () => {
    assert.equal(aiConcurrencyValue(1), 1, "未设置 → fallback");
    process.env.FINALE_AI_CONCURRENCY = " 4 ";
    assert.equal(aiConcurrencyValue(1), 4);
    process.env.FINALE_AI_CONCURRENCY = "17";
    assert.equal(aiConcurrencyValue(1), 1, "超过 16 回退");
    process.env.FINALE_AI_CONCURRENCY = "0";
    assert.equal(aiConcurrencyValue(1), 1, "0 回退");
    process.env.FINALE_AI_CONCURRENCY = "abc";
    assert.equal(aiConcurrencyValue(1), 1);
    process.env.FINALE_AI_CONCURRENCY = "2";
    assert.equal(aiConcurrencyValue(9), 2, "合法值覆盖任意 fallback");
  }),
);

test("AI 并发 pool 生命周期：首次 pools() 冻结；重置后按当前 env 重建（语义保持）", async () => {
  // 直接驱动 runtime-capacity 的真实模块级池：删除 __finalePools 即「重启」等价物
  // （生产语义：进程内首次调用 aiPool() 时读取并冻结；无 reset API）。
  const capacity = await import("../lib/runtime-capacity");
  const globalStore = globalThis as typeof globalThis & {
    __finalePools?: { ai: { limit: number } };
  };
  const previousEnv = process.env.FINALE_AI_CONCURRENCY;
  try {
    delete globalStore.__finalePools;
    process.env.FINALE_AI_CONCURRENCY = "3";
    assert.equal(capacity.aiPool().limit, 3, "初始化前设置 env → 使用新值");

    process.env.FINALE_AI_CONCURRENCY = "12";
    assert.equal(capacity.aiPool().limit, 3, "初始化后修改 env → 已冻结的 pool 不变化");

    delete globalStore.__finalePools;
    assert.equal(capacity.aiPool().limit, 12, "重置（等价重启）后按当前 env 重建");
  } finally {
    if (previousEnv === undefined) delete process.env.FINALE_AI_CONCURRENCY;
    else process.env.FINALE_AI_CONCURRENCY = previousEnv;
    delete globalStore.__finalePools;
  }
});

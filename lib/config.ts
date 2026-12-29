import "server-only";

/**
 * 服务端环境配置的集中读取点。
 *
 * 硬性约束（Phase 4a/4b 批准的行为保持基线）：
 * - 全部 getter 在调用时实时读取 process.env：不做 import 时快照、不做缓存。
 *   测试（含运行期翻转 env 的用例）依赖这一语义。
 * - 每个变量只镜像其原有解析规则（trim/空值/布尔/回退），不做统一 parser、
 *   不改变任何默认值或优先级。
 *
 * 边界（永久保持，不因覆盖率为目标而扩大）：
 * - NODE_ENV / NEXT_RUNTIME / compose-only / test-only 变量属框架与部署层，
 *   不进 config；
 * - FINALE_AI_CONCURRENCY 的「首次 pools() 冻结」生命周期归 runtime-capacity，
 *   这里只提供纯解析（aiConcurrencyRaw）；
 * - FINALE_ALLOWED_ORIGINS 只提供原始值，split/URL 解析与请求安全判断留在
 *   http-security；
 * - OTP 是否启用、邮件 provider 校验、域名匹配、HMAC、恒时比较、token 长度
 *   规则等业务/安全语义全部留在原模块。
 */

/**
 * 服务端 AI Key。OPENAI_API_KEY 优先于别名 AI_API_KEY；返回 trim 后的原始
 * 字符串（可为任意密钥格式，格式校验属于使用方语义，不在这里做）。
 */
export function serverAiApiKey(): string | undefined {
  return process.env.OPENAI_API_KEY?.trim() || process.env.AI_API_KEY?.trim() || undefined;
}

/** OPENAI_MODEL 的原始 trim 值；是否为合法模型名的判断属于调用方。 */
export function openaiModelRaw(): string | undefined {
  return process.env.OPENAI_MODEL?.trim();
}

/** OPENAI_BASE_URL 的原始 trim 值；长度与 SSRF 校验留在 ai-analysis。 */
export function openaiBaseUrlRaw(): string | undefined {
  return process.env.OPENAI_BASE_URL?.trim();
}

/** 生产环境是否允许无登录使用服务端 Key；开发环境恒允许（现状分支）。 */
export function allowUnauthenticatedServerKey(): boolean {
  return (
    process.env.NODE_ENV !== "production" ||
    process.env.AI_ALLOW_UNAUTHENTICATED_SERVER_KEY === "true"
  );
}

/** 生产环境是否允许浏览器指定的自定义 AI 地址；开发环境恒允许（现状分支）。 */
export function allowCustomBaseUrl(): boolean {
  return process.env.NODE_ENV !== "production" || process.env.AI_ALLOW_CUSTOM_BASE_URL === "true";
}

const DEFAULT_UPLOAD_QUOTA_FALLBACK = 8 * 1024 * 1024 * 1024;

/**
 * 资料目录总容量（字节）。现状规则：纯数字字符串才解析，否则回退 8GB；
 * 解析结果必须为正安全整数，否则同样回退。
 */
export function uploadQuotaBytes(): number {
  const configured = process.env.FINALE_MAX_UPLOAD_BYTES?.trim();
  const limit =
    configured && /^\d+$/.test(configured) ? Number(configured) : DEFAULT_UPLOAD_QUOTA_FALLBACK;
  return Number.isSafeInteger(limit) && limit > 0 ? limit : DEFAULT_UPLOAD_QUOTA_FALLBACK;
}

/** 工作区数据目录（live-read）：空值回退 cwd()/data；路径解析归 workspace-store。 */
export function dataDirectoryInput(): string | undefined {
  return process.env.FINALE_DATA_DIR?.trim() || undefined;
}

/** 是否信任反代转发头（live-read，security 决策在 http-security）。 */
export function trustProxy(): boolean {
  return process.env.FINALE_TRUST_PROXY === "true";
}

/** 是否禁用进程内限流（live-read，限流决策在 http-security）。 */
export function rateLimitDisabled(): boolean {
  return process.env.FINALE_RATE_LIMIT_DISABLED === "true";
}

/** 管理员 Bearer 原始值（live-read）；恒时比较与长度规则在 http-security。 */
export function communityAdminTokenRaw(): string {
  return process.env.COMMUNITY_ADMIN_TOKEN?.trim() ?? "";
}

/** OTP HMAC secret 原始 trim 值（live-read）；长度校验与 HMAC 在 auth-store。 */
export function authOtpSecretRaw(): string | undefined {
  return process.env.AUTH_OTP_SECRET?.trim();
}

/** 邮件 provider 地址原始 trim 值（live-read）；URL/HTTPS 校验在 auth-store。 */
export function emailProviderUrlRaw(): string | undefined {
  return process.env.EMAIL_PROVIDER_URL?.trim();
}

/** 邮件 provider token 原始 trim 值（live-read）；生产必配校验在 auth-store。 */
export function emailProviderTokenRaw(): string | undefined {
  return process.env.EMAIL_PROVIDER_TOKEN?.trim();
}

/** 学校域名映射原始字符串（live-read，未设置时为空串）；解析与匹配在 auth-store。 */
export function schoolEmailDomainsRaw(): string {
  return process.env.SCHOOL_EMAIL_DOMAINS ?? "";
}

/** 允许 Origin 列表原始字符串（live-read）；split/URL 解析与安全判断在 http-security。 */
export function allowedOriginsRaw(): string {
  return process.env.FINALE_ALLOWED_ORIGINS ?? "";
}

/**
 * FINALE_AI_CONCURRENCY 的纯解析：当前 env 值 → 1–16 的整数，非法回退 1。
 * 「首次 pools() 读取一次并冻结」的生命周期完全归 runtime-capacity；
 * 本函数本身 live-read、无状态。
 */
export function aiConcurrencyValue(fallback: number): number {
  const trimmed = process.env.FINALE_AI_CONCURRENCY?.trim();
  if (!trimmed || !/^\d+$/.test(trimmed)) return fallback;
  const parsed = Number(trimmed);
  return Number.isSafeInteger(parsed) && parsed > 0 && parsed <= 16 ? parsed : fallback;
}

/** Community is opt-in because a single local workspace has no trustworthy school moderation boundary. */
export function communityEnabled(): boolean {
  return process.env.FINALE_ENABLE_COMMUNITY === "true";
}

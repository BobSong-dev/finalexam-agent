import "server-only";

import { emailProviderTokenRaw, emailProviderUrlRaw } from "./config";

/**
 * F6 · PART B：通用邮件传输（与 OTP 邮件同一 provider 语义：
 * EMAIL_PROVIDER_URL + 可选 Bearer EMAIL_PROVIDER_TOKEN，10s 超时，
 * 生产环境强制 HTTPS）。提醒引擎不直接依赖 provider——digest 组装层
 * 只依赖本模块的 deliverEmail。
 */

export class MailDeliveryError extends Error {
  constructor(
    message: string,
    readonly status = 502,
    readonly code = "EMAIL_DELIVERY_FAILED",
  ) {
    super(message);
    this.name = "MailDeliveryError";
  }
}

function providerUrl(): string {
  const value = emailProviderUrlRaw();
  if (!value)
    throw new MailDeliveryError(
      "管理员尚未配置 EMAIL_PROVIDER_URL，邮件功能暂不可用。",
      503,
      "EMAIL_PROVIDER_NOT_CONFIGURED",
    );
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new MailDeliveryError(
      "EMAIL_PROVIDER_URL 配置无效。",
      503,
      "EMAIL_PROVIDER_NOT_CONFIGURED",
    );
  }
  if (
    url.protocol !== "https:" &&
    !(
      process.env.NODE_ENV !== "production" &&
      url.protocol === "http:" &&
      (url.hostname === "localhost" || url.hostname === "127.0.0.1")
    )
  ) {
    throw new MailDeliveryError(
      "生产环境的 EMAIL_PROVIDER_URL 必须使用 HTTPS。",
      503,
      "EMAIL_PROVIDER_NOT_CONFIGURED",
    );
  }
  return url.toString();
}

/** 发送一封纯文本邮件；失败抛 MailDeliveryError（调用方据此不记录已发送）。 */
export async function deliverEmail(message: {
  to: string;
  subject: string;
  text: string;
  purpose: string;
}): Promise<void> {
  const url = providerUrl();
  const providerToken = emailProviderTokenRaw();
  if (process.env.NODE_ENV === "production" && !providerToken) {
    throw new MailDeliveryError(
      "管理员尚未配置 EMAIL_PROVIDER_TOKEN，邮件功能暂不可用。",
      503,
      "EMAIL_PROVIDER_NOT_CONFIGURED",
    );
  }
  const response = await fetch(url, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      ...(providerToken ? { Authorization: `Bearer ${providerToken}` } : {}),
    },
    body: JSON.stringify({
      to: message.to,
      subject: message.subject.slice(0, 200),
      text: message.text.slice(0, 20_000),
      purpose: message.purpose.slice(0, 80),
    }),
    signal: AbortSignal.timeout(10_000),
  }).catch(() => undefined);
  if (!response || !response.ok) throw new MailDeliveryError("邮件发送失败，请检查邮件服务配置。");
}

import "server-only";

import { randomUUID } from "node:crypto";
import { timingSafeEqualText } from "../http-security";
import {
  WorkspaceStoreError,
  clone,
  mutateWorkspace,
  mutateWorkspaceConditionally,
  now,
} from "./core";
import { appendAudit } from "./audit";
import type { WorkspaceState } from "../workspace-types";

/**
 * Batch 1（P2）：OTP 挑战的存取（auth leaf domain）。
 * 逐字搬家（自 workspace-store），无行为修改。
 *
 * 依赖方向：auth → core / audit / http-security(恒时比较) / Node / types；
 * 禁止 import workspace-store 或任何其他 domain。
 *
 * timingSafeEqualText 不随迁：扫描确认它同时被 http-security 的管理员
 * Bearer 校验使用，不是 auth 私有逻辑，保持单一实现在安全层。
 */
export async function saveOtpChallenge(input: {
  email: string;
  codeHash: string;
  expiresAt: string;
}): Promise<void> {
  if (
    !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(input.email) ||
    !/^[a-f0-9]{64}$/.test(input.codeHash) ||
    Number.isNaN(Date.parse(input.expiresAt))
  ) {
    throw new WorkspaceStoreError("邮箱验证码挑战格式无效。", 400);
  }
  await mutateWorkspace((state) => {
    const sentAt = now();
    state.otpChallenges = state.otpChallenges.filter(
      (challenge) =>
        challenge.email !== input.email && Date.parse(challenge.expiresAt) > Date.now(),
    );
    state.otpChallenges.unshift({
      id: randomUUID(),
      email: input.email,
      codeHash: input.codeHash,
      purpose: "verify_email",
      expiresAt: input.expiresAt,
      attempts: 0,
      sentAt,
    });
    if (state.otpChallenges.length > 20) state.otpChallenges.length = 20;
    appendAudit(state, "auth.otp_issued", "profile", { email: input.email });
  });
}

export async function consumeOtpChallenge(
  email: string,
  codeHash: string,
  matchedSchool?: string,
): Promise<WorkspaceState> {
  type ConsumptionResult = { error: WorkspaceStoreError } | { state: WorkspaceState };
  const result = await mutateWorkspaceConditionally<ConsumptionResult>((state) => {
    const challenge = state.otpChallenges.find((item) => item.email === email && !item.consumedAt);
    if (!challenge || Date.parse(challenge.expiresAt) <= Date.now()) {
      return {
        changed: false,
        result: { error: new WorkspaceStoreError("验证码已过期或不存在，请重新获取。", 400) },
      };
    }
    if (challenge.attempts >= 5) {
      return {
        changed: false,
        result: { error: new WorkspaceStoreError("验证码尝试次数过多，请重新获取。", 429) },
      };
    }
    challenge.attempts += 1;
    if (!timingSafeEqualText(challenge.codeHash, codeHash)) {
      // Persist the failed attempt while still inside the mutation queue. The
      // caller throws only after this conditional mutation has been written.
      return {
        changed: true,
        result: { error: new WorkspaceStoreError("验证码不正确。", 400) },
      };
    }
    challenge.consumedAt = now();
    state.profile.email = email;
    state.profile.verified = Boolean(matchedSchool);
    if (matchedSchool) state.profile.school = matchedSchool;
    else state.profile.school = "";
    appendAudit(state, "auth.email_verified", "profile", { schoolMatched: Boolean(matchedSchool) });
    return { changed: true, result: { state } };
  });
  if ("error" in result) throw result.error;
  return clone(result.state);
}

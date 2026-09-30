import "server-only";

import { createHash, randomBytes } from "node:crypto";
import { getWorkspace, mutateWorkspace, now } from "./core";
import { appendAudit } from "./audit";
import type { WorkspaceState } from "../workspace-types";

/**
 * F6 · PART A：日历订阅 token 域。
 *
 * 安全模型：token 高熵（32 字节 base64url，只在签发响应里出现一次明文），
 * 工作区只存 SHA-256 哈希；重新生成即撤销旧 token（单槽）；只授权
 * GET /api/calendar.ics 一个端点，不能访问其他 API；审计不记录 token 原文。
 */

const TOKEN_BYTES = 32;

function hashToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

export async function verifyCalendarToken(token: string | null): Promise<boolean> {
  if (!token || token.length < 20 || token.length > 200) return false;
  const state = await getWorkspace();
  return state.calendarToken?.tokenHash === hashToken(token);
}

/**
 * 签发新 token（撤销旧 token——单槽覆盖）。返回明文 token（仅此一次）。
 */
export async function issueCalendarToken(): Promise<{ token: string; createdAt: string }> {
  const token = randomBytes(TOKEN_BYTES).toString("base64url");
  const createdAt = now();
  await mutateWorkspace((state) => {
    state.calendarToken = { tokenHash: hashToken(token), createdAt };
    // 审计只记录事件与长度，绝不记录 token 或其哈希。
    appendAudit(state, "calendar.token_issued", "workspace", {
      rotated: Boolean(state.calendarToken),
      tokenLength: token.length,
    });
    return state;
  });
  return { token, createdAt };
}

/** 撤销订阅（不影响其他数据）。 */
export async function revokeCalendarToken(): Promise<boolean> {
  return mutateWorkspace((state) => {
    const existed = Boolean(state.calendarToken);
    delete state.calendarToken;
    if (existed) appendAudit(state, "calendar.token_revoked", "workspace", {});
    return existed;
  });
}

/** 读取订阅状态（不含任何密钥材料）。 */
export async function readCalendarSubscription(): Promise<{
  enabled: boolean;
  createdAt: string | null;
}> {
  const state = await getWorkspace();
  return {
    enabled: Boolean(state.calendarToken),
    createdAt: state.calendarToken?.createdAt ?? null,
  };
}

export type { WorkspaceState };

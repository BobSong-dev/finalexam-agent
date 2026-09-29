import "server-only";

import { randomUUID } from "node:crypto";
import { now } from "./core";
import type { AuditEvent, WorkspaceState } from "../workspace-types";

/**
 * Batch 1（P2）：审计追加。归属判据（扫描确认）：无 IO、不访问任何 module
 * singleton、只对传入 state 做确定性 mutation、被全部 domain 广泛调用
 * （28 处）。保持极薄——只做 unshift + 500 条上限截断，不做格式化/策略。
 */
export function appendAudit(
  state: WorkspaceState,
  action: string,
  resource: string,
  metadata?: AuditEvent["metadata"],
): void {
  state.auditLog.unshift({ id: randomUUID(), action, resource, createdAt: now(), metadata });
  if (state.auditLog.length > 500) state.auditLog.length = 500;
}

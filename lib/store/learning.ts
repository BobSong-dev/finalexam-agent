import "server-only";

import { getWorkspace, mutateWorkspaceConditionally, now, sanitizeLearningProfile } from "./core";
import { appendAudit } from "./audit";
import { LEARNING_PROFILE_MAX_BYTES } from "../workspace-types";
import type { LearningProfileSnapshot } from "../workspace-types";

/**
 * F3 · Phase 2：学习画像持久化域（learning domain）。
 *
 * 单槽覆盖：workspace.learningProfile 只有一个当前快照，没有历史数组——
 * 历史就是事实数据本身（assessmentAttempts / knowledgeMastery），画像只是
 * AI 对当前事实的总结性表述，旧表述没有保留价值。
 *
 * 依赖方向：learning → core / audit / types；禁止依赖其他 domain、
 * agent 或 workspace-store。AI 永远不直接写本域——只有本域的 save 函数
 * （内部先过 sanitizeLearningProfile 裁剪）是唯一写入口。
 */

/** 读取当前学习画像；未生成为 null（不是 undefined——便于 API 输出）。 */
export async function readLearningProfile(): Promise<LearningProfileSnapshot | null> {
  const state = await getWorkspace();
  return state.learningProfile ?? null;
}

/**
 * 保存学习画像快照（服务端权威时间戳；确定性裁剪到 ≤4KB）。
 * 指纹与 promptVersion 均未变化时不落盘（不推进 updatedAt、不写审计）。
 */
export async function saveLearningProfileSnapshot(
  snapshot: LearningProfileSnapshot,
): Promise<LearningProfileSnapshot> {
  const stamped: LearningProfileSnapshot = { ...snapshot, updatedAt: now() };
  const sanitized = sanitizeLearningProfile(stamped);
  if (!sanitized) throw new Error("学习画像快照无效。");
  const saved = await mutateWorkspaceConditionally((state) => {
    const current = state.learningProfile;
    if (
      current &&
      current.inputFingerprint === sanitized.inputFingerprint &&
      current.promptVersion === sanitized.promptVersion
    ) {
      return { changed: false, result: current };
    }
    state.learningProfile = sanitized;
    appendAudit(state, "learning.profile_updated", "workspace", {
      bytes: Buffer.byteLength(JSON.stringify(sanitized), "utf8"),
      strengths: sanitized.strengths.length,
      weaknesses: sanitized.weaknesses.length,
      commonMistakes: sanitized.commonMistakes.length,
    });
    return { changed: true, result: sanitized };
  });
  return saved;
}

export { LEARNING_PROFILE_MAX_BYTES };

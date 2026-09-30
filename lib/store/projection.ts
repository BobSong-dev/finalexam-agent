import "server-only";

import { clone } from "./core";
import type { CourseSynthesis, DocumentAnalysis } from "../ai-types";
import type { Question } from "../types";
import type {
  PublicMaterial,
  PublicQuestion,
  PublicWorkspaceState,
  StoredMaterial,
  WorkspaceState,
} from "../workspace-types";

/**
 * Batch 12（P2）：公开投影层（服务端 → 浏览器的脱敏边界）。
 * 逐字搬家（自 workspace-store），无行为修改——纯函数，无 IO、
 * 无 mutation、无 module 状态。
 *
 * 依赖方向：projection → core(clone) / types；禁止依赖其他任何模块。
 */

export function toPublicMaterial(material: StoredMaterial): PublicMaterial {
  const {
    objectKey: _objectKey,
    sha256: _sha256,
    uploadedAt: _uploadedAt,
    updatedAt: _updatedAt,
    analysisLease: _analysisLease,
    ...publicMaterial
  } = material;
  return publicMaterial;
}

export function toPublicQuestion(question: Question): PublicQuestion {
  const { answer: _answer, explanation: _explanation, ...publicQuestion } = question;
  return publicQuestion;
}

function redactDocumentAnalysis(analysis: DocumentAnalysis): DocumentAnalysis {
  return { ...analysis, generatedQuestions: [] };
}

function redactCourseSynthesis(synthesis: CourseSynthesis): CourseSynthesis {
  return { ...synthesis, generatedQuestions: [] };
}

export function toPublicWorkspace(workspace: WorkspaceState): PublicWorkspaceState {
  const cloned = clone(workspace);
  const {
    materials,
    questions,
    documentAnalyses,
    courseSyntheses,
    sharedMaterialRecords: _sharedMaterialRecords,
    sharedReports: _sharedReports,
    unlockGrants: _unlockGrants,
    auditLog: _auditLog,
    otpChallenges: _otpChallenges,
    planGenerationLease: _planGenerationLease,
    hiddenInsights,
    answerOverrides: _answerOverrides,
    ...publicFields
  } = cloned;
  // 被用户忽略的考点不再下发：界面、练习与排期都以“已忽略”为准。
  const hidden = new Set(hiddenInsights ?? []);
  return {
    ...publicFields,
    insights: publicFields.insights.filter((insight) => !hidden.has(insight.id)),
    materials: materials.map(toPublicMaterial),
    questions: questions.map(toPublicQuestion),
    documentAnalyses: Object.fromEntries(
      Object.entries(documentAnalyses).map(([id, analysis]) => [
        id,
        redactDocumentAnalysis(analysis),
      ]),
    ),
    courseSyntheses: Object.fromEntries(
      Object.entries(courseSyntheses).map(([id, synthesis]) => [
        id,
        redactCourseSynthesis(synthesis),
      ]),
    ),
  };
}

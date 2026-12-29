import "server-only";

import { standalonePrompt } from "../practice-quality";
import { clone } from "./core";
import { hiddenKnowledgeKeys } from "./review";
import { normalizeKnowledgeKey } from "../knowledge";
import type { CourseSynthesis, DocumentAnalysis } from "../ai-types";
import type { Question } from "../types";
import type {
  PublicMaterial,
  PublicQuestion,
  PublicWorkspaceState,
  StoredMaterial,
  WorkspaceState,
} from "../workspace-types";

/** 浏览器工作区只允许显式列出的字段。资料详情与历史作答由独立接口加载。 */
export function toPublicMaterial(material: StoredMaterial): PublicMaterial {
  const {
    id,
    courseId,
    name,
    kind,
    pages,
    status,
    source,
    shared,
    createdAt,
    mimeType,
    byteSize,
    error,
  } = material;
  return {
    id,
    courseId,
    name,
    kind,
    pages,
    status,
    source,
    shared,
    createdAt,
    mimeType,
    byteSize,
    error,
  };
}

export function toPublicQuestion(question: Question): PublicQuestion {
  const {
    id,
    courseId,
    type,
    prompt,
    choices,
    source,
    knowledge,
    knowledgeKey,
    difficulty,
    pitfalls,
  } = question;
  return {
    id,
    courseId,
    type,
    prompt,
    choices,
    source,
    knowledge,
    knowledgeKey,
    difficulty,
    pitfalls,
  };
}

function redactDocumentAnalysis(analysis: DocumentAnalysis): DocumentAnalysis {
  return { ...analysis, keyPoints: [], generatedQuestions: [] };
}

function redactCourseSynthesis(synthesis: CourseSynthesis): CourseSynthesis {
  return { ...synthesis, generatedQuestions: [] };
}

export function toPublicWorkspace(workspace: WorkspaceState): PublicWorkspaceState {
  const {
    version,
    updatedAt,
    revision,
    profile,
    courses,
    availability,
    materials,
    questions,
    insights,
    tasks,
    missedTasks,
    sharedMaterials,
    ledger,
    documentAnalyses,
    courseSyntheses,
    knowledgeMastery,
    assessmentAttempts,
    processingJobs,
    processingErrors,
    planSource,
  } = workspace;
  const hidden = new Set(workspace.hiddenInsights);
  const hiddenKeys = new Map(courses.map((c) => [c.id, hiddenKnowledgeKeys(workspace, c.id)]));
  const visible = (courseId: string, key: string) => !hiddenKeys.get(courseId)?.has(key);
  return clone({
    version,
    updatedAt,
    revision,
    profile,
    courses,
    availability,
    tasks,
    missedTasks,
    sharedMaterials,
    ledger,
    knowledgeMastery: Object.fromEntries(
      Object.entries(knowledgeMastery).map(([id, bucket]) => [
        id,
        Object.fromEntries(Object.entries(bucket).filter(([key]) => visible(id, key))),
      ]),
    ),
    assessmentAttempts: assessmentAttempts.map(({ answers: _answers, items, ...attempt }) => ({
      ...attempt,
      items: items
        .filter((i) => visible(attempt.courseId, i.knowledgeKey))
        .map(({ answer, ...i }) => ({ ...i, answered: Boolean(answer?.trim()) })),
    })),
    processingJobs,
    processingErrors,
    planSource,
    insights: insights.filter((i) => !hidden.has(i.id)),
    materials: materials.map(toPublicMaterial),
    questions: questions
      .filter(
        (q) =>
          standalonePrompt(q.prompt) &&
          visible(q.courseId, q.knowledgeKey || normalizeKnowledgeKey(q.knowledge)),
      )
      .map(toPublicQuestion),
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
  });
}

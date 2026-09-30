import "server-only";

/**
 * P2 拆分完成后的兼容 facade：全部原 public export 经此保持
 * `import { ... } from "@/lib/workspace-store"` 路径不变。
 * 本文件不包含任何业务逻辑、helper 或状态——它们分属 lib/store/ 下的
 * domain 模块与共享层：
 *
 *   core(persistence+singleton) / audit / usage / auth / community / practice /
 *   review / scheduling / content-lifecycle / materials / synthesis / plan /
 *   profile / courses / overrides / jobs / projection / transfer / learning
 */

export {
  UPLOAD_ORPHAN_GRACE_MS,
  WorkspaceStoreError,
  checkWorkspaceStorage,
  dateOnlyInTimeZone,
  getWorkspace,
  getWorkspaceDataDirectory,
  mutateWorkspace,
  mutateWorkspaceConditionally,
  sweepOrphanUploads,
} from "./store/core";

export { saveOtpChallenge, consumeOtpChallenge } from "./store/auth";

export {
  CommunityStoreError,
  archiveExpiredSharedMaterials,
  contributeSharedMaterial,
  getSharedMaterialFileReference,
  listCommunityMaterials,
  listModerationQueue,
  moderateSharedMaterial,
  readSharedMaterialFile,
  reportSharedMaterial,
  resolveSharedReport,
  unlockSharedMaterial,
} from "./store/community";

export {
  answerMatches,
  createPracticeSession,
  gradeAnswer,
  recordPractice,
} from "./store/practice";
export type { PracticeResult, PracticeSessionInput, PracticeSubmission } from "./store/practice";

export { isValidClockTime, clockTimeToMinutes } from "./store/scheduling";

export { createCourseSynthesisSourceSnapshot, saveCourseSynthesis } from "./store/synthesis";
export type { CourseSynthesisSourceSnapshot } from "./store/synthesis";

export {
  beginMaterialAnalysis,
  confirmMaterialAnalysis,
  deleteStoredMaterial,
  failMaterialAnalysis,
  findReusableAnalysis,
  getStoredMaterial,
  getStoredMaterialFileReference,
  materialKindFromFilename,
  readStoredMaterialFile,
  sanitizeDownloadFilename,
  saveDocumentAnalysis,
  saveReusedAnalysis,
  setMaterialStatus,
  storeUploadedMaterial,
} from "./store/materials";

export {
  abandonPlanGeneration,
  beginPlanGeneration,
  rebuildPlan,
  replacePlanWithGeneratedPlan,
  rescheduleMissedTasks,
  setTaskCompletion,
} from "./store/plan";
export type { PlanGenerationContext, PlanGenerationReservation } from "./store/plan";

export {
  isValidTimeZone,
  updateAvailability,
  updateWorkspacePatch,
  updateWorkspaceProfile,
} from "./store/profile";

export { createCourse, deleteCourse, updateCourse } from "./store/courses";

export { setInsightHidden, setQuestionAnswerOverride } from "./store/overrides";

export {
  clearProcessingFailure,
  getProcessingSnapshot,
  getStorageUsage,
  recoverInterruptedWork,
  recordProcessingFailure,
  removeProcessingJob,
  setProcessingJobStage,
  upsertProcessingJob,
} from "./store/jobs";

export { toPublicMaterial, toPublicWorkspace } from "./store/projection";

export {
  createFileDownloadResponse,
  exportWorkspaceData,
  importWorkspaceData,
  resetWorkspaceForTests,
} from "./store/transfer";

export { readLearningProfile, saveLearningProfileSnapshot } from "./store/learning";

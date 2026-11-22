/**
 * Public SDK subpath for memory host status and dreaming state helpers.
 */
// Port: docs/memory-chain.md §§3–4. Preserve upstream dreaming defaults and
// helpers; OpenCode renders its own status and does not use host cache summaries.
export {
  formatMemoryDreamingDay,
  resolveMemoryDreamingWorkspaces,
  resolveMemoryLightDreamingConfig,
  resolveMemoryRemDreamingConfig,
  DEFAULT_MEMORY_DEEP_DREAMING_MAX_PROMOTED_SNIPPET_TOKENS,
  DEFAULT_MEMORY_DEEP_DREAMING_MIN_RECALL_COUNT,
  DEFAULT_MEMORY_DEEP_DREAMING_MIN_SCORE,
  DEFAULT_MEMORY_DEEP_DREAMING_MIN_UNIQUE_QUERIES,
} from "../memory-host-sdk/dreaming.js";
export type {
  MemoryDreamingPhaseName,
  MemoryDreamingStorageConfig,
  RepairShortTermPromotionArtifactsResult,
  ShortTermAuditIssue,
  ShortTermAuditSummary,
  ShortTermDreamingStats,
  ShortTermDreamingStatsEntry,
} from "../memory-host-sdk/dreaming.js";

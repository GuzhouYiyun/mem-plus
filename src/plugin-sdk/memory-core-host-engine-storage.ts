/**
 * Private runtime facade for memory host storage, indexing, and search primitives.
 */
export {
  ensureMemoryEntryOriginsSchema,
  readMemoryEntryOriginsInDatabase,
  recordMemoryEntryOriginsInDatabase,
  type MemoryEntryOrigin,
} from "../../packages/memory-host-sdk/src/memory-entry-origins.js";

// Port seam: retain only upstream primitives consumed by the copied memory
// modules. OpenCode owns its index connection and vector service, so exporting
// OpenClaw's backend, sqlite-vec and shared-WAL runtime here only loads unused
// host code (memory-chain.md §2). See docs/port-plan.md.
export { listMemoryFiles } from "../../packages/memory-host-sdk/src/host/internal.js";
export { INVALID_PROJECT_ANNOTATION_KEY } from "../../packages/memory-host-sdk/src/host/curated-annotations.js";
export type { MemoryWorkspaceFiles } from "../../packages/memory-host-sdk/src/host/workspace-files.js";
export type { MemoryEntryProvenance } from "../../packages/memory-host-sdk/src/host/types.js";

/** Health probe result for embedding provider availability checks. */
export type MemoryEmbeddingProbeResult = {
  ok: boolean;
  error?: string;
  checked?: boolean;
  cached?: boolean;
  checkedAtMs?: number;
  cacheExpiresAtMs?: number;
};

/**
 * Public SDK subpath for memory host runtime file path helpers.
 */
// Port seam: all local consumers import erased provenance/search types. Do not
// evaluate OpenClaw's file-read/backend runtime for these type-only contracts.
// The contracts remain upstream's (memory-chain.md §§1, 2); see docs/port-plan.md.
export type {
  MemoryEntryProvenance,
  MemoryOriginClass,
  MemorySearchResult,
  MemorySearchRuntimeDebug,
  MemorySessionKind,
} from "../../packages/memory-host-sdk/src/host/types.js";

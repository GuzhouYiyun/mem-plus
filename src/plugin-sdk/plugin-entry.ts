// All public plugin SDK contracts are experimental; see docs/plugins/sdk-overview.md#api-stability.
// Port: docs/memory-chain.md §§3, 5, 7. Memory callers consume only these types;
// OpenCode owns registration, so no upstream plugin entry implementation is needed.
// Keep the original facade for unresolved vendored API contracts rather than
// inventing replacement shapes for types removed by the upstream tree trim.
export type {
  AnyAgentTool,
  OpenClawPluginApi,
  OpenClawPluginToolContext,
} from "../plugins/types.js";

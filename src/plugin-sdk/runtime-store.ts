// Runtime store exports expose plugin runtime type contracts without loading runtime code.
// Port: docs/memory-chain.md §1. OpenCode owns runtime instances; memory uses
// only upstream's type contract, never its host plugin-instance registry.
export type { PluginRuntime } from "../plugins/runtime/types.js";

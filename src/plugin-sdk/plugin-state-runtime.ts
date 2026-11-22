/**
 * Runtime SDK type surface for plugin-scoped keyed state stores.
 */
// Port: docs/memory-chain.md §§1–3. OpenCode supplies the keyed store adapter;
// only upstream's type contracts are consumed, not its SQLite store lifecycle.
export type {
  OpenKeyedStoreOptions,
  PluginStateCompareIntent,
  PluginStateCompareResult,
  PluginStateEntry,
  PluginStateKeyedStore,
  PluginStateObservation,
} from "../plugin-state/plugin-state-store.js";

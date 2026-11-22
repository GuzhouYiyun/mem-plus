// Narrow session-store helpers for channel hot paths.
// Port: docs/memory-chain.md §1. Memory transcript readers need only the
// canonical marker parser and path resolver. Both exports match upstream's
// current facade; legacy Feishu store projections and mutations have no caller
// in OpenCode, including the agent-selection cache used only by those projections.
export { parseSqliteSessionFileMarker } from "../config/sessions/legacy-sqlite-marker.js";
export { resolveSessionStorePathCore as resolveStorePath } from "../config/sessions/paths.js";

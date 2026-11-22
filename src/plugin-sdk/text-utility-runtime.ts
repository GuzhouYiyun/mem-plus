// Focused low-level text/runtime helpers used by bundled plugins.
// Port: docs/memory-chain.md §§3–6. Memory uses only upstream text primitives;
// channel probes and tool-result limits are unrelated host entrypoints.
export { escapeRegExp } from "../shared/regexp.js";
export { sliceUtf16Safe, truncateUtf16Safe } from "@openclaw/normalization-core/utf16-slice";

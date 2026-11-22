// Browser-safe primitive coercion, normalization, and UTF-16 helpers for plugins.

// Port: docs/memory-chain.md §§3–5. Keep original leaf implementations for
// memory callers rather than loading the host's unrelated helper exports.
export {
  normalizeLowercaseStringOrEmpty,
  normalizeOptionalString,
  readNonBlankString,
} from "../../packages/normalization-core/src/string-coerce.js";
export {
  asNullableRecord,
  asOptionalRecord,
  isRecord,
} from "../../packages/normalization-core/src/record-coerce.js";
export {
  normalizeStringEntries,
  normalizeUniqueTrimmedStringList,
  normalizeTrimmedStringList,
  uniqueStrings,
} from "../../packages/normalization-core/src/string-normalization.js";

// Numeric coercion helpers for plugin runtime inputs.

// Port: docs/memory-chain.md §§3, 5. Preserve original coercion functions;
// host history and timer convenience exports have no memory callers.
export {
  parseDateStringTimestampMs,
  resolveIntegerOption,
  parseStrictPositiveInteger,
} from "../../packages/normalization-core/src/number-coercion.js";

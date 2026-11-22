/**
 * Public SDK foundation surface for memory host engine config, paths, and shared helpers.
 */

// Port seam: ingestion only needs upstream's surrogate-safe truncation. utils.ts
// re-exports this exact leaf; its host config and process exports are unnecessary
// for memory-chain.md §§1, 3. See docs/port-plan.md.
export { truncateUtf16Safe } from "@openclaw/normalization-core/utf16-slice";

/** Public security runtime helpers for plugin-side trust boundaries. */

// Port: docs/memory-chain.md §§1, 6. Preserve the original safe file operations
// and atomic publication semantics. Channel policy, networking and secret helpers
// have no callers through this memory facade and belong to the OpenClaw host.
export { appendRegularFile, readRegularFile } from "../infra/fs-safe.js";
export { replaceFileAtomic } from "@openclaw/fs-safe/atomic";

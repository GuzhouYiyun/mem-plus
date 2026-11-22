// Public state/config path helpers for plugins that persist small caches.

// Port: docs/memory-chain.md §1. Memory uses the original state directory
// resolver; host OAuth and config path exports have no callers here.
export { resolveStateDir } from "../config/paths.js";

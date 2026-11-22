// Safe local-file helpers for plugin runtime media and bridge code.
// Port: docs/memory-chain.md §6. Keep original promotion-write primitives;
// OpenCode memory does not use the host's media, watcher or removal facade.
export { resolvePathPrefixSync } from "@openclaw/fs-safe/advanced";
export { writeFileWindowFully } from "../infra/file-descriptor.js";
export { isPathInside } from "../infra/path-guards.js";

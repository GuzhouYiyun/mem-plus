// Shared process/runtime utilities for plugins. This is the public boundary for
// logger wiring, runtime env shims, and global verbose console helpers.

// Port: docs/memory-chain.md §1. Only upstream sleep is used by memory's
// file-lock helper; OpenCode owns logging and process exception handlers.
export { sleep } from "../utils/sleep.js";

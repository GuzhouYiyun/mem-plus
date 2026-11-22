/**
 * Public SDK subpath for memory host event types and helpers.
 */
// Port: docs/memory-chain.md §3. Dreaming uses upstream event publication;
// host event-reader convenience exports have no callers through this facade.
export { appendMemoryHostEvent } from "../memory-host-sdk/events.js";

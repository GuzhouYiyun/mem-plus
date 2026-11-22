// Memory core host runtime exports bridge memory host runtime-core APIs into the SDK.
// Port seam: upstream exposes OpenClaw's entire host runtime through this barrel.
// OpenCode's consumers only use provenance listing (memory-chain.md §§1, 3) and
// standing-intent JSON results (§7). Keep those upstream implementations intact;
// unused host exports must not load config, agent, or transcript runtimes merely
// because a dreaming phase imports provenance. See docs/port-plan.md.
export { jsonResult } from "../agents/tools/tool-results.js";
export { listMemoryArtifactProvenance } from "../memory/memory-artifact-provenance.js";

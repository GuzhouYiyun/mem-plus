// Workspace access registration without loading agent execution runtime.
// Port: docs/memory-chain.md §6. Preserve upstream workspace admission;
// attachment preparation, bootstrap publication and worker APIs are host-owned.
export {
  WorkspaceAccessUnavailableError,
  getAgentWorkspaceAccess,
} from "../agents/workspace-access.js";

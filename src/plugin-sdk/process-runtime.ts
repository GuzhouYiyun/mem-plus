// Public process helpers for plugins that spawn or probe local commands.
// Port: docs/memory-chain.md §1. File locks retain original process identity
// checks. OpenCode owns command execution, PTYs and worker admission.
export {
  getFileLockProcessStartTime,
  isPidDefinitelyDead,
} from "../shared/pid-alive.js";

import { createHash } from "node:crypto";
import { readMemoryCoreWorkspaceEntry, resolveMemoryCoreWriteWorkspaceDir } from "./dreaming-state.js";

// Keep the capture dependency closure independent of the host plugin.
export function fragmentGuardKey(workspaceDir: string, sessionId: string) {
  return { workspaceDir, namespace: "forgotten-message-ids", key: createHash("sha256").update(sessionId).digest("hex") };
}

export function validSourceId(value: unknown): value is string {
  return typeof value === "string" && /^[A-Za-z0-9_-]{1,160}$/u.test(value);
}

export async function readFragmentGuard(workspaceDir: string, sessionId: string): Promise<ReadonlySet<string>> {
  const ids = await readMemoryCoreWorkspaceEntry<unknown>(fragmentGuardKey(workspaceDir, sessionId));
  if (ids === undefined) return new Set();
  if (!Array.isArray(ids) || !ids.every(validSourceId)) throw new Error("INVALID_FRAGMENT_GUARD");
  return new Set(ids);
}

export async function isCaptureFragmentForgotten(
  record: { workspaceDir: string; sessionId: string; messageId: string }, replyIds?: readonly string[],
) {
  const ids = await readFragmentGuard(resolveMemoryCoreWriteWorkspaceDir(record.workspaceDir), record.sessionId);
  return ids.size > 0 && (!validSourceId(record.messageId) || ids.has(record.messageId) ||
    !!replyIds?.some(id => !validSourceId(id) || ids.has(id)));
}

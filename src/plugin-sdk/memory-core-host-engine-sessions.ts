/** Private-local SDK subpath for memory session transcript helpers. */
import {
  listSessionTranscriptInstances,
  type SessionTranscriptInstance,
} from "../config/sessions/session-accessor.js";
import type { SessionParticipantIdentity } from "../config/sessions/session-participant-identity.js";
import { normalizeAgentId } from "../routing/session-key.js";

// Port: docs/memory-chain.md §1. Retain original ingestion helpers and metadata
// admission reads. No OpenCode caller uses the host's memory-forget selectors.
export {
  buildSessionEntry,
  listSessionTranscriptCorpusEntriesForAgent,
  matchesSessionEntryPrefixHash,
  parseUsageCountedSessionIdFromFileName,
  sessionPathForFile,
  statSessionEntrySync,
} from "../../packages/memory-host-sdk/src/engine-sessions.js";
export type {
  SessionTranscriptCorpusEntry,
} from "../../packages/memory-host-sdk/src/engine-sessions.js";

export type MemorySessionTarget = {
  agentId: string;
  sessionId: string;
  sessionKey?: string;
  resolution: "live" | "archived" | "unresolved";
  hookExternalContentSource: string | null;
  channel: string | null;
  accountId: string | null;
  chatType: string | null;
  createdAt?: number;
  participants: SessionParticipantIdentity[];
};

function projectSessionMetadata(
  instance: SessionTranscriptInstance,
  participants: SessionParticipantIdentity[] = [],
): MemorySessionTarget {
  return {
    agentId: instance.agentId,
    sessionId: instance.sessionId,
    sessionKey: instance.sessionKey,
    resolution: "live",
    ...instance.sourceMetadata,
    participants,
  };
}

/** Read authoritative admission facts without creating a missing agent database. */
export function loadMemorySessionMetadata(params: {
  agentId: string;
  sessionId: string;
  sessionKey?: string;
  storePath?: string;
}): MemorySessionTarget | undefined {
  const instance = listSessionTranscriptInstances(params, {
    includeAllWindows: true,
    sessionId: params.sessionId,
  }).find(
    (candidate) =>
      candidate.agentId === normalizeAgentId(params.agentId) &&
      (!params.sessionKey || candidate.sessionKey === params.sessionKey),
  );
  return instance ? projectSessionMetadata(instance) : undefined;
}

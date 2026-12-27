// Exact OpenCode persistence evidence. Keep the read-only audit and writer on
// the same verifier; neither chronology nor a shared file's last writer is proof.
import type { DatabaseSync } from "node:sqlite";
import type { LegacyBlock, LegacyEvidence } from "../../extensions/memory-core/src/legacy-flush-identity.js";
import { projectSlug } from "./paths.js";

export type LegacySource = {
  status: "mapped" | "unknown" | "conflict"; reason: string; sessionID?: string;
  evidence?: Extract<LegacyEvidence, { id: string }>;
};

/** Exact host identities are evidence. Time and shared-file provenance are not. */
export function resolveLegacyFlushSource(db: DatabaseSync, block: LegacyBlock, project: string): LegacySource {
  if (!block.compactionID) return { status: "unknown", reason: "occupancy-has-no-session-identity" };
  let sessionID: string | undefined;
  let evidence: LegacySource["evidence"];
  if (block.compactionID.startsWith("msg_")) {
    const row = db.prepare("SELECT session_id, type FROM session_message WHERE id = ?")
      .get(block.compactionID) as { session_id: string; type: string } | undefined;
    if (!row) return { status: "unknown", reason: "compaction-message-not-in-snapshot" };
    if (row.type !== "compaction") return { status: "conflict", reason: "message-is-not-compaction" };
    sessionID = row.session_id;
    evidence = { kind: "compaction-message", id: block.compactionID };
  } else if (block.compactionID.startsWith("evt_")) {
    const row = db.prepare("SELECT aggregate_id, type, data FROM event WHERE id = ?")
      .get(block.compactionID) as { aggregate_id: string; type: string; data: string } | undefined;
    if (!row) return { status: "unknown", reason: "compaction-event-not-in-snapshot" };
    let data: { sessionID?: unknown };
    try { data = JSON.parse(row.data); }
    catch { return { status: "conflict", reason: "invalid-event-data" }; }
    if (row.type !== "session.compaction.started" || !data || typeof data.sessionID !== "string" || data.sessionID !== row.aggregate_id) {
      return { status: "conflict", reason: "event-session-or-type-mismatch" };
    }
    sessionID = data.sessionID;
    evidence = { kind: "compaction-event", id: block.compactionID };
  } else return { status: "unknown", reason: "unrecognized-compaction-identity" };
  if (!/^[A-Za-z0-9_-]{1,160}$/u.test(sessionID)) return { status: "conflict", reason: "invalid-session-identity" };
  const session = db.prepare("SELECT directory, time_created FROM session_v2 WHERE id = ?")
    .get(sessionID) as { directory: string; time_created: number } | undefined;
  if (!session) return { status: "unknown", reason: "session-metadata-not-in-snapshot", sessionID, evidence };
  if (projectSlug(session.directory) !== project) return { status: "conflict", reason: "source-project-mismatch" };
  if (!Number.isFinite(session.time_created) || session.time_created > block.createdAt) {
    return { status: "conflict", reason: "session-starts-after-summary" };
  }
  return { status: "mapped", reason: "exact-host-identity", sessionID, evidence };
}

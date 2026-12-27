// OpenCode has one memory owner. Adapt OpenClaw's session tombstone admission to
// the snapshot, capture and derived-index paths absent from its session corpus.
import { statSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { resolveOpenClawAgentSqlitePath } from "../../../src/state/openclaw-agent-db.paths.js";
import { resolveStateDir } from "openclaw/plugin-sdk/state-paths";
import { scrubMemoryContent } from "./memory-forget-content.js";
import { LEGACY_DAILY_PATH, bindLegacyFlushForForget, hasUnresolvedLegacyFlushReference, legacyFail, legacyHash, readLegacyFlushBlocks,
  type LegacyFlushJournal,
  readLegacyJournalsInDatabase } from "./legacy-flush-identity.js";

export const MEMORY_AGENT_ID = "main";

// Admission only reads identity fences. Importing the origin writer also brings
// promotion, workspace maintenance and the host agent runtime into capture's
// dependency closure. Reuse its canonical database path, without creating a
// missing database or loading write/maintenance machinery on every capture.
function readFence<T>(empty: T, read: (db: DatabaseSync) => T): T {
  const file = resolveOpenClawAgentSqlitePath({ agentId: MEMORY_AGENT_ID,
    env: { ...process.env, OPENCLAW_STATE_DIR: resolveStateDir() } });
  try { statSync(file); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return empty;
    throw error;
  }
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    db.exec("PRAGMA busy_timeout = 5000");
    return read(db);
  } finally { db.close(); }
}

function tableExists(db: DatabaseSync, name: string): boolean {
  return db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name) !== undefined;
}

export function isMemorySessionForgotten(sessionId: string): boolean {
  return readFence(false, db => tableExists(db, "memory_session_tombstones") &&
    db.prepare("SELECT 1 FROM memory_session_tombstones WHERE agent_id = ? AND session_id = ?")
      .get(MEMORY_AGENT_ID, sessionId) !== undefined);
}

export function isMemoryEntryForgotten(entryID: string): boolean {
  return readFence(false, db => tableExists(db, "memory_entry_tombstones") &&
    db.prepare("SELECT 1 FROM memory_entry_tombstones WHERE agent_id = ? AND entry_key = ?")
      .get(MEMORY_AGENT_ID, entryID) !== undefined);
}

/** Pending migration blocks ordinary maintenance until resume or session forget. */
export function assertLegacyFlushSettled(home?: string): void {
  readFence(undefined, db => {
    if (readLegacyJournalsInDatabase(db, home).some(journal => journal.state === "planned" || journal.state === "ready")) {
      legacyFail("LEGACY_FLUSH_MIGRATION_PENDING");
    }
  });
}

type LegacyFlushReadFence = {
  paths: string[];
  identities: Pick<LegacyFlushJournal, "canonicalPath" | "legacyKey" | "entryID">[];
};

/** A settled source does not establish the version or ownership of a later derived copy. */
export function readLegacyFlushReadFence(home: string): LegacyFlushReadFence {
  return readFence<LegacyFlushReadFence>({ paths: [], identities: [] }, db => {
    const journals = readLegacyJournalsInDatabase(db, home);
    return {
      paths: [...new Set(journals.filter(journal => journal.state === "planned" || journal.state === "ready" || journal.state === "forgotten" &&
        (!tableExists(db, "memory_legacy_flush_forget_receipts") || !db.prepare(`SELECT 1 FROM memory_legacy_flush_forget_receipts
          WHERE agent_id = 'main' AND workspace_key = ? AND entry_key = ?`).get(journal.workspaceKey, journal.entryID)))
        .flatMap(journal => journal.files.map(file => file.path)))],
      identities: journals.map(({ canonicalPath, legacyKey, entryID }) => ({ canonicalPath, legacyKey, entryID })),
    };
  });
}

/** Readers fence pending publication and forgets whose index purge has not settled. */
export function pendingLegacyFlushPaths(home: string): string[] {
  return readLegacyFlushReadFence(home).paths;
}

/** Read the durable fence at publication time; never cache it across an await. */
export function scrubForgottenMemoryContent(content: string, context?: { home: string; relativePath: string }): string {
  return readFence(content, db => {
    const journals = readLegacyJournalsInDatabase(db, context?.home);
    const relative = context?.relativePath.replaceAll("\\", "/");
    const canonical = relative?.replace(/^archive\//u, "");
    const blocks = journals.length ? readLegacyFlushBlocks(content) : [];
    for (const journal of journals) {
      const related = context ? journal.canonicalPath === canonical : true;
      if (!related) {
        // Another daily path owns its own old key, even for equal block text.
        // A versionless copy elsewhere has no such independent identity.
        if (relative && !LEGACY_DAILY_PATH.test(relative) && blocks.some(block =>
          block.legacyKey === journal.legacyKey && block.blockHash === journal.blockHash)) legacyFail("LEGACY_FLUSH_STALE_COPY");
        if (hasUnresolvedLegacyFlushReference(content, relative, journal)) legacyFail("LEGACY_DERIVED_COPY_UNRESOLVED");
        continue;
      }
      if (journal.state === "planned" || journal.state === "ready") {
        const file = context && journal.files.find(file => file.path === relative);
        if (journal.state !== "ready" || !file || file.afterHash !== legacyHash(content)) legacyFail("LEGACY_FLUSH_MIGRATION_PENDING");
      }
      const stale = blocks.some(block => block.legacyKey === journal.legacyKey &&
        (context || block.blockHash === journal.blockHash));
      if (stale && (journal.state !== "forgotten" || !context)) legacyFail("LEGACY_FLUSH_STALE_COPY");
      if (!context && hasUnresolvedLegacyFlushReference(content, relative, journal)) legacyFail("LEGACY_DERIVED_COPY_UNRESOLVED");
    }
    const forgotten = journals.filter(journal => journal.state === "forgotten");
    const bound = bindLegacyFlushForForget(content, context?.relativePath, forgotten);
    const sessions = tableExists(db, "memory_session_tombstones") ? db.prepare("SELECT session_id FROM memory_session_tombstones WHERE agent_id = ?")
      .all(MEMORY_AGENT_ID) as { session_id: string }[] : [];
    const sessionIds = new Set(sessions.map(row => row.session_id));
    for (const journal of forgotten) sessionIds.add(journal.sessionID);
    if (sessionIds.size === 0) return content;
    const entryKeys = new Set(forgotten.map(journal => journal.entryID));
    // A failed purge keeps live origins for retry. Older forgets may predate the
    // entry tombstone table, so their surviving origins still participate.
    for (const table of ["memory_entry_tombstones", "memory_entry_origins"]) {
      if (!tableExists(db, table)) continue;
      if (!tableExists(db, "memory_session_tombstones")) continue;
      const rows = db.prepare(`SELECT entry_key FROM ${table} WHERE agent_id = ? AND session_id IN
        (SELECT session_id FROM memory_session_tombstones WHERE agent_id = ?)`).all(MEMORY_AGENT_ID, MEMORY_AGENT_ID) as { entry_key: string }[];
      for (const row of rows) entryKeys.add(row.entry_key);
    }
    return scrubMemoryContent({ content: bound, sessionIds, entryKeys, agentId: MEMORY_AGENT_ID,
      corpusSnippets: new Set<string>() }).content;
  });
}

import { mkdirSync, statSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  ensureMemoryEntryOriginsSchema,
  readMemoryEntryOriginsInDatabase,
  recordMemoryEntryOriginsInDatabase,
  type MemoryEntryOrigin,
} from "openclaw/plugin-sdk/memory-core-host-engine-storage";
import {
  executeSqliteQuerySync,
  getNodeSqliteKysely,
  resolveOpenClawAgentSqlitePath,
  runSqliteImmediateTransactionSync,
  tableExists,
} from "openclaw/plugin-sdk/sqlite-runtime";
import { resolveStateDir } from "openclaw/plugin-sdk/state-paths";
import { DREAMS_FILENAMES, readDreamsFile } from "./dreaming-dreams-file.js";
import {
  ensureMemorySessionTombstones,
  memorySessionTombstonesExist,
} from "./memory-session-tombstones.js";
import { extractPromotionKeys } from "./short-term-promotion-memory-write.js";
import { legacyFail, legacyWorkspaceKey, readLegacyJournalsInDatabase, type LegacyFlushJournal } from "./legacy-flush-identity.js";

export type { MemoryEntryOrigin };

type MemorySessionTombstone = {
  sessionId: string;
  agentId: string;
  reason: string;
  createdAt: number;
};

type MemorySessionTombstoneRow = {
  session_id: string;
  agent_id: string;
  reason: string;
  created_at: number;
};

type MemoryOriginDatabase = {
  memory_entry_origins: { entry_key: string; agent_id: string; session_id: string };
  memory_session_tombstones: MemorySessionTombstoneRow;
  memory_index_state: { id: number; revision: number };
  memory_index_chunks: { text: string; source: string };
};
// Four bindings per row stay below SQLite's historical 999-variable default.
const TOMBSTONE_INSERT_BATCH_SIZE = 128;
const ensuredDatabases = new WeakSet<DatabaseSync>();

// UPSTREAM: `memory_index_state(id, revision)` from
// `packages/memory-host-sdk/src/host/memory-schema-base.ts:91-94`, part of openclaw's
// strict index schema, which mem-plus never adopted.
//
// WHO ACTUALLY NEEDS IT, MEASURED HERE RATHER THAN ASSUMED
//   Exactly one function in this file touches the table:
//   `recordMemorySessionTombstonesInDatabase` (:186-192), which bumps `revision`
//   after inserting a tombstone. `recordMemoryEntryOrigins` and
//   `reserveMemoryEntryOrigins` do NOT read or write it -- promotion's own path was
//   never broken by the table's absence, and the probe in this change's evidence
//   confirms it: two origin rows written, no throw, `revision` untouched at 0.
//
//   So the earlier claim that promotion's lineage writes were failing was wrong, and
//   so was the inference that the empty `catch` in `plugin/src/promotion.ts:117` was
//   hiding it. What the missing table actually blocked was upstream's forget: its
//   `forget.mark` step records tombstones, so every forget would have thrown
//   `no such table: memory_index_state` before it could touch a single file. That
//   function had no caller in mem-plus, so nothing failed visibly until forget was
//   ported and wired.
//
// DDL AND SEED, FROM UPSTREAM
//   Upstream's table is `id INTEGER PRIMARY KEY CHECK (id = 1)`,
//   `revision INTEGER NOT NULL`, `STRICT`, with no DEFAULT. Upstream seeds it
//   explicitly and treats missing metadata as a rebuild request rather than
//   defaulting (`manager-db.ts:131`: "Missing metadata requests a rebuild; never
//   reuse an old revision (ABA)"). Reproduced as-is, including the missing DEFAULT:
//   0 is the value a freshly built index starts at, and it is the only value that is
//   safe for the increment above.
function ensureMemoryIndexStateSchema(db: DatabaseSync): void {
  if (tableExists(db, "memory_index_state")) {
    return;
  }
  db.exec(`CREATE TABLE IF NOT EXISTS memory_index_state (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      revision INTEGER NOT NULL
    ) STRICT`);
  // `revision` is NOT NULL with no DEFAULT, so the row cannot be inserted without
  // naming it. id is CHECK-constrained to 1, which is what upstream reads
  // (`MEMORY_INDEX_STATE_ID`, `manager-db-kernel.ts:20`).
  db.prepare("INSERT INTO memory_index_state (id, revision) VALUES (?, ?)").run(1, 0);
}

// MEM-PLUS DEVIATION (database open). The reasoning is the same one already recorded in
// `standing-intents.ts:38-49`: upstream's agent-database open is not available in this tree
// -- the admission owner and the worker thread were removed from the port -- so the
// connection is taken directly on the *same* path upstream resolves.
//
// What is additionally gone is the version gate those openers run.
// `assertCanonicalAgentPersistenceVersion` (`src/state/openclaw-agent-db-schema-read.ts:34`)
// refuses to read an agent database whose `user_version` predates openclaw's, and points at
// `openclaw doctor --fix` to repair it.
//
// That refusal is right for openclaw and wrong here, for two measured reasons.
//
// 1. What the gate protects does not exist. It exists because the agent database holds
//    sessions, transcripts and identity: reading one written by an older openclaw could hand
//    back rows the current code misinterprets. This database is created by
//    `ensureMemoryEntryOriginsSchema` below and by `standing-intents.ts`, and holds memory
//    lineage and standing intents. There is no session row in it to misinterpret.
// 2. The migration it asks for is not something a mem-plus user can perform. `openclaw` is
//    not installed and has no `doctor --fix`; running the real migration would materialise
//    openclaw's entire agent schema here to satisfy a version check over tables mem-plus
//    never reads.
//
// Measured, not assumed: with the gate in place `/api/forget` returned HTTP 500 and
// "uses schema version 0; run openclaw doctor --fix" for *every* input, so the browser's
// only deletion surface was dead on arrival. Registered in `docs/port-plan.md`.

const memoryOriginDatabases = new Map<string, DatabaseSync>();

function openMemoryOriginDatabase(agentId: string): DatabaseSync {
  // Upstream's opener returns a process-held handle and this mirrors that shape, which is
  // also what keeps `ensuredDatabases` meaningful: ensure once per connection.
  const held = memoryOriginDatabases.get(agentId);
  if (held) return held;
  const env = { ...process.env, OPENCLAW_STATE_DIR: resolveStateDir() };
  const pathname = resolveOpenClawAgentSqlitePath({ agentId, env });
  mkdirSync(path.dirname(pathname), { recursive: true });
  const db = new DatabaseSync(pathname);
  // Upstream's worker holds a WAL connection; a single in-process writer wants the same.
  db.exec("PRAGMA journal_mode = WAL");
  db.exec("PRAGMA busy_timeout = 5000");
  if (!ensuredDatabases.has(db)) {
    ensureMemoryEntryOriginsSchema(db);
    // Forget keeps identities, never body text. Session tombstones alone cannot
    // reject a restored promotion after its live lineage rows have been removed.
    db.exec(`CREATE TABLE IF NOT EXISTS memory_entry_tombstones (
      entry_key TEXT NOT NULL, agent_id TEXT NOT NULL, session_id TEXT NOT NULL,
      PRIMARY KEY (entry_key, agent_id, session_id)
    ) STRICT`);
    db.exec(`CREATE TABLE IF NOT EXISTS memory_legacy_flush_journal (
      agent_id TEXT NOT NULL, workspace_key TEXT NOT NULL, entry_key TEXT NOT NULL,
      session_id TEXT NOT NULL, state TEXT NOT NULL CHECK (state IN ('planned','ready','completed','forgotten')),
      plan TEXT NOT NULL, PRIMARY KEY (agent_id, workspace_key, entry_key)
    ) STRICT`);
    db.exec(`CREATE TABLE IF NOT EXISTS memory_legacy_flush_forget_receipts (
      agent_id TEXT NOT NULL, workspace_key TEXT NOT NULL, entry_key TEXT NOT NULL,
      PRIMARY KEY (agent_id, workspace_key, entry_key)
    ) STRICT`);
    // Same wrapper as the origins schema, so it runs inside the same WeakSet guard:
    // once per connection, and never on a database that already has the row.
    ensureMemoryIndexStateSchema(db);
    ensuredDatabases.add(db);
  }
  memoryOriginDatabases.set(agentId, db);
  return db;
}

/**
 * Upstream's `withOpenClawAgentDatabaseReadOnly` minus the version gate. Upstream borrows
 * the process-held handle when it is outside a transaction and opens a scoped connection
 * otherwise; the held handle is what this borrows, and it is the same one the write path
 * uses, so the schema guard above has already run on it.
 */
function withMemoryOriginDatabaseReadOnly<T>(
  operation: (db: DatabaseSync) => T,
  agentId: string,
): T {
  return operation(openMemoryOriginDatabase(agentId));
}

export function listMemoryEntryOrigins(params: {
  agentId: string;
  sessionIds?: readonly string[];
  entryKeys?: readonly string[];
}): MemoryEntryOrigin[] {
  if (params.sessionIds?.length === 0 || params.entryKeys?.length === 0) {
    return [];
  }
  return withMemoryOriginDatabaseReadOnly((db) => {
    if (!tableExists(db, "memory_entry_origins")) {
      return [];
    }
    return readMemoryEntryOriginsInDatabase(db, params);
  }, params.agentId);
}

export function listMemorySessionTombstones(params: {
  agentId: string;
  sessionIds?: readonly string[];
}): MemorySessionTombstone[] {
  if (params.sessionIds?.length === 0) {
    return [];
  }
  return withMemoryOriginDatabaseReadOnly((db) => {
    if (!memorySessionTombstonesExist(db)) {
      return [];
    }
    const kysely = getNodeSqliteKysely<MemoryOriginDatabase>(db);
    let query = kysely
      .selectFrom("memory_session_tombstones")
      .selectAll()
      .where("agent_id", "=", params.agentId);
    if (params.sessionIds) {
      query = query.where("session_id", "in", params.sessionIds);
    }
    return executeSqliteQuerySync(db, query.orderBy("session_id", "asc")).rows.map((row) => ({
      sessionId: row.session_id,
      agentId: row.agent_id,
      reason: row.reason,
      createdAt: row.created_at,
    }));
  }, params.agentId);
}

/** Record on the supplied connection; the caller retains write admission. */
export function recordMemorySessionTombstonesInDatabase(
  db: DatabaseSync,
  params: {
    agentId: string;
    sessionIds: readonly string[];
    reason?: string;
    createdAt?: number;
    entryOrigins?: readonly { entryKey: string; sessionId: string }[];
  },
): number {
  const sessionIds = [...new Set(params.sessionIds)];
  if (sessionIds.length === 0) {
    return 0;
  }
  ensureMemorySessionTombstones(db);
  db.exec(`CREATE TABLE IF NOT EXISTS memory_entry_tombstones (
    entry_key TEXT NOT NULL, agent_id TEXT NOT NULL, session_id TEXT NOT NULL,
    PRIMARY KEY (entry_key, agent_id, session_id)
  ) STRICT`);
  const reason = params.reason ?? "forgotten";
  const createdAt = params.createdAt ?? Date.now();
  return runSqliteImmediateTransactionSync(db, () => {
    const kysely = getNodeSqliteKysely<MemoryOriginDatabase>(db);
    let recorded = 0;
    for (let start = 0; start < sessionIds.length; start += TOMBSTONE_INSERT_BATCH_SIZE) {
      const result = executeSqliteQuerySync(
        db,
        kysely
          .insertInto("memory_session_tombstones")
          .values(
            sessionIds.slice(start, start + TOMBSTONE_INSERT_BATCH_SIZE).map((sessionId) => ({
              session_id: sessionId,
              agent_id: params.agentId,
              reason,
              created_at: createdAt,
            })),
          )
          .onConflict((conflict) => conflict.column("session_id").doNothing()),
      );
      recorded += Number(result.numAffectedRows ?? 0n);
    }
    let recordedKeys = 0;
    const insertKey = db.prepare("INSERT OR IGNORE INTO memory_entry_tombstones (entry_key, agent_id, session_id) VALUES (?, ?, ?)");
    const selected = new Set(sessionIds);
    for (const origin of params.entryOrigins ?? []) {
      if (selected.has(origin.sessionId)) {
        recordedKeys += Number(insertKey.run(origin.entryKey, params.agentId, origin.sessionId).changes);
      }
    }
    if (params.agentId === "main" && tableExists(db, "memory_legacy_flush_journal")) {
      const journals = readLegacyJournalsInDatabase(db).filter(journal => selected.has(journal.sessionID));
      for (const journal of journals) {
        recordedKeys += Number(insertKey.run(journal.entryID, params.agentId, journal.sessionID).changes);
        db.prepare("UPDATE memory_legacy_flush_journal SET state = 'forgotten' WHERE agent_id = ? AND workspace_key = ? AND entry_key = ?")
          .run(params.agentId, journal.workspaceKey, journal.entryID);
        if (tableExists(db, "memory_legacy_flush_forget_receipts")) {
          db.prepare("DELETE FROM memory_legacy_flush_forget_receipts WHERE agent_id = ? AND workspace_key = ? AND entry_key = ?")
            .run(params.agentId, journal.workspaceKey, journal.entryID);
        }
      }
    }
    if (recorded > 0 || recordedKeys > 0) {
      // A shadow index can have no published chunks yet. Its existing revision
      // fence must still reject a rebuild prepared before this deletion.
      executeSqliteQuerySync(
        db,
        kysely
          .updateTable("memory_index_state")
          .set((expression) => ({ revision: expression("revision", "+", 1) }))
          .where("id", "=", 1),
      );
    }
    return recorded;
  });
}

export function recordMemoryEntryOrigins(params: {
  agentId: string;
  origins: readonly MemoryEntryOrigin[];
  entryKey?: string;
}): MemoryEntryOrigin[] {
  if (params.origins.length === 0) {
    return [];
  }
  const db = openMemoryOriginDatabase(params.agentId);
  return runSqliteImmediateTransactionSync(db, () =>
    recordMemoryEntryOriginsInDatabase(db, params),
  );
}

/** Durable, text-free migration receipts share forget's identity database. */
export function listLegacyFlushJournals(home: string): LegacyFlushJournal[] {
  return readLegacyJournalsInDatabase(openMemoryOriginDatabase("main"), home);
}

export function beginLegacyFlushJournal(home: string, journal: LegacyFlushJournal): LegacyFlushJournal {
  const db = openMemoryOriginDatabase("main");
  return runSqliteImmediateTransactionSync(db, () => {
    if (journal.workspaceKey !== legacyWorkspaceKey(home) || journal.state !== "planned") legacyFail("LEGACY_INVALID_JOURNAL");
    const existing = readLegacyJournalsInDatabase(db, home).find(item => item.entryID === journal.entryID);
    if (existing) {
      if (JSON.stringify({ ...existing, state: "planned" }) !== JSON.stringify(journal)) legacyFail("LEGACY_PLAN_CONFLICT");
      return existing;
    }
    if (memorySessionTombstonesExist(db) && db.prepare("SELECT 1 FROM memory_session_tombstones WHERE agent_id = 'main' AND session_id = ?").get(journal.sessionID) ||
        db.prepare("SELECT 1 FROM memory_entry_tombstones WHERE agent_id = 'main' AND entry_key = ?").get(journal.entryID)) legacyFail("LEGACY_FORGOTTEN");
    db.prepare("INSERT INTO memory_legacy_flush_journal (agent_id, workspace_key, entry_key, session_id, state, plan) VALUES ('main', ?, ?, ?, 'planned', ?)")
      .run(journal.workspaceKey, journal.entryID, journal.sessionID, JSON.stringify(journal));
    db.prepare("UPDATE memory_index_state SET revision = revision + 1 WHERE id = 1").run();
    return readLegacyJournalsInDatabase(db, home).find(item => item.entryID === journal.entryID)!;
  });
}

export function advanceLegacyFlushJournal(home: string, entryID: string, state: "ready" | "completed"): void {
  const db = openMemoryOriginDatabase("main");
  runSqliteImmediateTransactionSync(db, () => {
    const journal = readLegacyJournalsInDatabase(db, home).find(item => item.entryID === entryID);
    if (!journal || journal.state === "forgotten" ||
        memorySessionTombstonesExist(db) && db.prepare("SELECT 1 FROM memory_session_tombstones WHERE agent_id = 'main' AND session_id = ?").get(journal.sessionID) ||
        db.prepare("SELECT 1 FROM memory_entry_tombstones WHERE agent_id = 'main' AND entry_key = ?").get(entryID)) legacyFail("LEGACY_FORGOTTEN");
    if (journal.state !== state && journal.state !== (state === "ready" ? "planned" : "ready")) legacyFail("LEGACY_INVALID_TRANSITION");
    db.prepare("UPDATE memory_legacy_flush_journal SET state = ? WHERE agent_id = 'main' AND workspace_key = ? AND entry_key = ?")
      .run(state, journal.workspaceKey, entryID);
  });
}

/** Release the read fence only after every planned purge succeeds. */
export function settleLegacyFlushForget(home: string, entryIDs: readonly string[]): void {
  if (!entryIDs.length) return;
  const db = openMemoryOriginDatabase("main");
  runSqliteImmediateTransactionSync(db, () => {
    const selected = new Set(entryIDs);
    const journals = readLegacyJournalsInDatabase(db, home).filter(journal => selected.has(journal.entryID));
    if (journals.length !== selected.size || journals.some(journal => journal.state !== "forgotten")) legacyFail("LEGACY_INVALID_TRANSITION");
    for (const journal of journals) db.prepare(`INSERT OR IGNORE INTO memory_legacy_flush_forget_receipts
      (agent_id, workspace_key, entry_key) VALUES ('main', ?, ?)`).run(journal.workspaceKey, journal.entryID);
  });
}

/**
 * UPSTREAM: `forget.mark` (`memory-forget-kernel.ts:32-51`) calls
 * `recordMemorySessionTombstonesInDatabase(db, input)` on a connection its worker
 * owns, then bumps `memory_index_state.revision` through the same handle.
 *
 * mem-plus has no forget worker, so the connection has to be opened here. This is
 * the connection-owning counterpart to the `...InDatabase` function above, and it
 * deliberately reuses `openMemoryOriginDatabase` so the origins schema, the
 * tombstones table and the revision row are all ensured by one guard on one
 * connection. Upstream's two-phase contract is preserved by the caller's ordering,
 * not by this function: the tombstone commits before any file is rewritten, so a
 * later failure leaves the marker durable for a retry
 * (`memory-forget-kernel.ts:53`: "The earlier tombstone commit survives any failure
 * of this separate purge").
 */
export function recordMemorySessionTombstones(params: {
  agentId: string;
  sessionIds: readonly string[];
  reason?: string;
  createdAt?: number;
  entryOrigins?: readonly { entryKey: string; sessionId: string }[];
}): number {
  if (params.sessionIds.length === 0) {
    return 0;
  }
  const db = openMemoryOriginDatabase(params.agentId);
  return recordMemorySessionTombstonesInDatabase(db, params);
}

export function deleteMemoryEntryOrigins(params: {
  agentId: string;
  entryKeys: readonly string[];
  sessionIds?: readonly string[];
}): number {
  if (params.entryKeys.length === 0 || params.sessionIds?.length === 0) {
    return 0;
  }
  const existing = withMemoryOriginDatabaseReadOnly((db) => {
    if (!tableExists(db, "memory_entry_origins")) {
      return false;
    }
    let query = getNodeSqliteKysely<MemoryOriginDatabase>(db)
      .selectFrom("memory_entry_origins")
      .select("entry_key")
      .where("agent_id", "=", params.agentId)
      .where("entry_key", "in", params.entryKeys);
    if (params.sessionIds) {
      query = query.where("session_id", "in", params.sessionIds);
    }
    return executeSqliteQuerySync(db, query.limit(1)).rows.length > 0;
  }, params.agentId);
  if (!existing) {
    return 0;
  }
  return deleteMemoryEntryOriginsInDatabase(openMemoryOriginDatabase(params.agentId), params);
}

/** Minimal identity fence for restore/reindex; no forgotten content is retained. */
export function listForgottenMemoryEntryKeys(agentId: string, sessionIds?: readonly string[]): string[] {
  if (sessionIds?.length === 0) return [];
  const held = memoryOriginDatabases.get(agentId);
  const env = { ...process.env, OPENCLAW_STATE_DIR: resolveStateDir() };
  const pathname = resolveOpenClawAgentSqlitePath({ agentId, env });
  if (!held) {
    try { statSync(pathname); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw error;
    }
  }
  // This fence runs on every runtime short-term read. A read must neither create
  // an agent database nor migrate an older one; unreadable existing data still
  // fails closed instead of being mistaken for an empty tombstone set.
  const db = held ?? new DatabaseSync(pathname, { readOnly: true });
  try {
    if (!tableExists(db, "memory_entry_tombstones")) return [];
    const rows = db.prepare("SELECT entry_key, session_id FROM memory_entry_tombstones WHERE agent_id = ?")
      .all(agentId) as { entry_key: string; session_id: string }[];
    const selected = sessionIds ? new Set(sessionIds) : undefined;
    return [...new Set(rows.filter(row => !selected || selected.has(row.session_id)).map(row => row.entry_key))];
  } finally { if (!held) db.close(); }
}

/** Mutate only the supplied connection; callers retain its admission and lifetime. */
export function deleteMemoryEntryOriginsInDatabase(
  db: DatabaseSync,
  params: { agentId: string; entryKeys: readonly string[]; sessionIds?: readonly string[] },
): number {
  if (
    params.entryKeys.length === 0 ||
    params.sessionIds?.length === 0 ||
    !tableExists(db, "memory_entry_origins")
  ) {
    return 0;
  }
  return runSqliteImmediateTransactionSync(db, () => {
    const kysely = getNodeSqliteKysely<MemoryOriginDatabase>(db);
    let query = kysely
      .deleteFrom("memory_entry_origins")
      .where("agent_id", "=", params.agentId)
      .where("entry_key", "in", params.entryKeys);
    if (params.sessionIds) {
      query = query.where("session_id", "in", params.sessionIds);
    }
    return Number(executeSqliteQuerySync(db, query).numAffectedRows ?? 0n);
  });
}

export function reserveMemoryEntryOrigins(params: {
  agentIds: readonly string[];
  previousMemory: string;
  operations: readonly {
    candidateKey: string;
    action: "added" | "merged" | "superseded";
    priorEntries: readonly string[];
  }[];
}): () => void {
  const previousLines = params.previousMemory.replace(/\r\n/gu, "\n").split("\n");
  const operationParents = params.operations.map((operation) => {
    const parentKeys = new Set([operation.candidateKey]);
    for (const entry of operation.priorEntries) {
      const entryIndex = previousLines.findIndex((line) => line.trim() === entry);
      const marker = previousLines[entryIndex - 1]?.trim();
      const parentKey = /^<!--\s*openclaw-memory-promotion:([^\n]*?)\s*-->$/u
        .exec(marker ?? "")?.[1]
        ?.trim();
      if (parentKey) {
        parentKeys.add(parentKey);
      }
    }
    return { operation, parentKeys };
  });
  const affectedKeys = [...new Set(operationParents.flatMap(({ parentKeys }) => [...parentKeys]))];
  const reservations: Array<Parameters<typeof deleteMemoryEntryOrigins>[0]> = [];
  const rollback = () => {
    for (const reservation of reservations.toReversed()) {
      deleteMemoryEntryOrigins(reservation);
    }
  };
  try {
    for (const agentId of [...new Set(params.agentIds)].toSorted()) {
      const origins = listMemoryEntryOrigins({ agentId, entryKeys: affectedKeys });
      for (const { operation, parentKeys } of operationParents) {
        const added = recordMemoryEntryOrigins({
          agentId,
          origins: origins.filter((origin) => parentKeys.has(origin.entryKey)),
          entryKey: operation.candidateKey,
        });
        if (added.length > 0) {
          reservations.push({
            agentId,
            entryKeys: [operation.candidateKey],
            sessionIds: added.map((origin) => origin.sessionId),
          });
        }
      }
    }
  } catch (error) {
    rollback();
    throw error;
  }
  return rollback;
}

export async function pruneMemoryEntryOrigins(params: {
  workspaceDir: string;
  agentIds: readonly string[];
  entryKeys: Iterable<string>;
  retainedEntryKeys: ReadonlySet<string>;
}): Promise<void> {
  const entryKeys = [...new Set(params.entryKeys)].filter(
    (key) => !params.retainedEntryKeys.has(key),
  );
  if (entryKeys.length === 0) {
    return;
  }
  // Keep diary origins through backup rotation; callers hold the workspace lock.
  const diaries = await Promise.all(
    DREAMS_FILENAMES.map((name) =>
      readDreamsFile(path.join(params.workspaceDir, name), params.workspaceDir),
    ),
  );
  const diaryKeys = new Set(diaries.flatMap(extractPromotionKeys));
  for (const agentId of new Set(params.agentIds)) {
    // A sibling may still index an older shared MEMORY snapshot. Retain its
    // lineage until that agent can identify and purge those derived records.
    const indexed = withMemoryOriginDatabaseReadOnly(
      (db) => {
        // MEM-PLUS DEVIATION: upstream reads promoted memory out of the agent
        // database's `memory_index_chunks`, because in openclaw the index lives
        // beside the lineage it belongs to. In mem-plus it does not: the index is
        // a separate projection in `index.db` (`plugin/src/memory-index.ts`), and
        // this connection is the agent database, which holds no such table --
        // measured, not inferred: the query raises `no such table:
        // memory_index_chunks` against it.
        //
        // The check is skipped rather than answered from `index.db`, and that is
        // not a shortcut around the safety it provides. Upstream retains lineage
        // for "an older shared MEMORY snapshot" a sibling agent might still have
        // indexed. mem-plus never indexes `MEMORY.md` at all -- measured: 0 rows
        // in `index.db` match `MEMORY.md`, and the only rows matching the
        // promotion marker are this repository's own indexed session transcripts,
        // which contain the marker because debugging this code prints it. There is
        // no shared MEMORY snapshot holding a stale reference, so the retention set
        // is empty for the same reason it is unverifiable.
        //
        // Reaching the real answer would mean handing memory-core a handle on the
        // plugin's index, which inverts the layering this tree is built on: the
        // index is a projection of the markdown, and nothing upstream of it reads
        // from it. If a future port ever indexes `MEMORY.md`, this guard is the
        // line that has to change with it.
        if (!tableExists(db, "memory_index_chunks")) return new Set<string>();
        return new Set(
          executeSqliteQuerySync(
            db,
            getNodeSqliteKysely<MemoryOriginDatabase>(db)
              .selectFrom("memory_index_chunks")
              .select("text")
              .where("source", "=", "memory")
              .where("text", "like", "%openclaw-memory-promotion:%"),
          ).rows.flatMap(({ text }) => extractPromotionKeys(text)),
        );
      },
      agentId,
    );
    deleteMemoryEntryOrigins({
      agentId,
      entryKeys: entryKeys.filter((key) => !diaryKeys.has(key) && !indexed.has(key)),
    });
  }
}

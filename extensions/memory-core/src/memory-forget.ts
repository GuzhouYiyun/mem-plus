// UPSTREAM: `extensions/memory-core/src/memory-forget.ts` (openclaw), ported.
//
// WHAT IS PORTED
//   The whole pipeline: session selectors -> lineage identity -> workspace lock ->
//   file scrub -> optimistic write -> plugin-state prune -> index purge. The
//   upstream ordering and conservative lineage selection remain in place.
//   OpenCode adds managed-copy fencing and rejects unsupported selectors. The
//   index layer uses the local storage contract rather than being skipped; see
//   `planMemoryForgetIndex` for its three storage/runtime adaptations and retry rule.
//
// ONE UPSTREAM PIECE STILL ABSENT
//   Upstream also prunes the session corpus (`memory/.dreams/session-corpus`) and
//   the short-term recall store, phase signals, ingestion checkpoints and
//   consolidation backups. mem-plus has no session corpus -- the trim removed
//   `session-ingestion`'s writer -- so its corpus and ingestion counters remain
//   zero. Recall, phase and consolidation copies are live plugin-state keyed
//   stores; the plan below scrubs them and reports their successful removals.
//
// UPSTREAM BLOCKERS NOT PRESENT HERE
//   `memory_entry_origins` (the lineage table forget selects through) is vendored
//   and live: `recordMemoryEntryOrigins` has three call sites and
//   `reserveMemoryEntryOrigins` two, both from promotion. `memory_session_tombstones`
//   is vendored. Neither was reachable from here before this file existed, because
//   forget was the only reader.
// The inventory above describes the original port. The current OpenCode adapter
// also scrubs capture landing rows, preimages and recall/phase state below, using
// OpenClaw's memory-forget.ts backup/short-term plan and durable session fencing.
import path from "node:path";
import { stripMemoryAnnotationCarriers } from "../../../packages/memory-host-sdk/src/host/curated-annotations.js";
import { runSqliteImmediateTransactionSync } from "openclaw/plugin-sdk/sqlite-runtime";
import {
  PROMOTION_MARKER,
  CAPTURE_MARKER,
  readCaptureEntryOrigins,
  referencesSession,
  scrubMemoryContent,
  type MemoryRemovedRange,
} from "./memory-forget-content.js";
import { withMemoryWorkspaceLock } from "./memory-workspace-lock.js";
// Upstream verbatim: this task file has no imports, so it is byte-identical, and the row
// identities it names are the ones the index now actually stores.
import type { ForgetIndexPlan } from "./memory-forget-index-task.js";
import {
  hashMemoryContent,
  commitMemoryContent,
} from "./short-term-promotion-memory-write.js";
import { readMemoryPreimages } from "./dreaming-consolidation-artifacts.js";
import { deleteMemoryCoreWorkspaceEntry, readMemoryCoreWorkspaceEntries,
  writeMemoryCoreWorkspaceEntry, DREAMING_MEMORY_BACKUP_NAMESPACE,
  DREAMING_DAILY_INGESTION_NAMESPACE, SHORT_TERM_RECALL_NAMESPACE, SHORT_TERM_PHASE_SIGNAL_NAMESPACE } from "./dreaming-state.js";
import type { ShortTermRecallEntry, ShortTermPhaseSignalEntry } from "./short-term-promotion-types.js";
import { deleteMemoryEntryOrigins, listForgottenMemoryEntryKeys, listLegacyFlushJournals, settleLegacyFlushForget } from "./memory-entry-origins.js";
import { bindLegacyFlushForForget, hasUnresolvedLegacyFlushReference } from "./legacy-flush-identity.js";
import { listAllCapturePrompts, deleteCapturePrompt } from "./capture/landing.js";
import { readShortTermRecallSourceVersion } from "./short-term-recall-source.js";
import { normalizeSnippet } from "./short-term-promotion-utils.js";

export type MemoryForgetSelector = {
  /** Upstream requires at least one of the three selectors. */
  sessionIds?: readonly string[];
  hookSources?: readonly string[];
  participants?: readonly string[];
  since?: string;
  dryRun?: boolean;
};

export type MemoryForgetArtifacts = {
  memoryFiles: number;
  memoryEntries: number;
  memoryLines: number;
  sessionCorpusFiles: number;
  sessionCorpusLines: number;
  /** Indexed chunk rows dropped by `forget.purge`. Filled from `planMemoryForgetIndex`. */
  indexChunks: number;
  /** Indexed source rows dropped. Filled from `planMemoryForgetIndex`. */
  indexSources: number;
  /** FTS rows dropped. Filled from `planMemoryForgetIndex`. */
  ftsRows: number;
  /** Chunk rows that carried a vector. Filled from `planMemoryForgetIndex`. */
  vectorRows: number;
  /**
   * Rows removed from `memory_embedding_cache`, which the shared schema creates.
   * Upstream clears this content-hash cache on every forget because its entries
   * are not scoped by source identity. OpenCode follows that invalidation rule;
   * current writers normally leave the table empty. See `docs/port-plan.md`.
   */
  embeddingCacheRows: number;
  shortTermEntries: number;
  seenHashScopes: number;
  backups: number;
  capturePrompts?: number;
  originRows: number;
  /**
   * Session tombstones recorded by `forget.mark`. Upstream reports this under
   * `Plugin state`; kept as its own field because it is the step whose commit
   * order matters (marked before the file rewrite, never after).
   */
  tombstones?: number;
};

export type MemoryForgetReport = {
  agentId: string;
  dryRun: boolean;
  sessionIds: string[];
  entryKeys: string[];
  mixedLineageEntryKeys: string[];
  untargetableEntryKeys: string[];
  curatedWrites: { relativePath: string; observedAt: number }[];
  artifacts: MemoryForgetArtifacts;
  refusals: string[];
};

/** The rewrite unit. `remove` deletes the file; otherwise `content` replaces it. */
type MemoryRewrite = {
  absolutePath: string;
  relativePath: string;
  content: string;
  remove: boolean;
  expectedContent: string;
  removedRanges: readonly MemoryRemovedRange[];
  removedEntries: number;
  removedLines: number;
};

/**
 * Upstream's `memoryEntryMatchesPromotionProjectGroup` neighbours are not
 * vendored here; the selector shape below is upstream's `MemoryForgetParams`
 * with `cfg` replaced by an explicit `workspaceDir`, because mem-plus has no
 * openclaw config object. That is the only signature adaptation.
 */
export type MemoryForgetParams = MemoryForgetSelector & {
  agentId: string;
  workspaceDir: string;
  /** Reads one memory file. Injected so the host can enforce its own path rules. */
  readFile: (absolutePath: string) => Promise<string>;
  /** Lists memory markdown files under the memory home, DREAMS.md included. */
  listMemoryFiles: (workspaceDir: string) => Promise<string[]>;
  /** Optional host deletion hook; current rewrites use `commitMemoryContent`. */
  removeFile?: (absolutePath: string) => Promise<void>;
  /** Origin rows for the lineage selection. */
  listOrigins: (agentId: string) => Promise<
    { entryKey: string; sessionId: string }[]
  >;
  /**
   * Upstream's `forget.mark`: records session tombstones and bumps
   * `memory_index_state.revision`.
   *
   * Required, as upstream has it. An earlier revision made this optional "so a caller
   * that cannot reach the agent database still gets the file scrub" -- that weakened
   * upstream's guarantee for a caller that does not exist, since the host adapter
   * always supplies it. Omitting it would skip the tombstone and leave the index
   * revision un-advanced, which is exactly what the revision fence exists to detect.
   */
  markForgotten: (input: { agentId: string; sessionIds: readonly string[];
    entryOrigins: readonly { entryKey: string; sessionId: string }[] }) => number;
  /**
   * mem-plus's index, for `forget.purge`. Upstream reaches its index through a worker
   * that borrows openclaw's agent database; here it is the plugin's own `index.db`.
   *
   * Optional, and the reason is the state of the world rather than the caller's
   * choice: it is absent only when there is no index at all (the retrieval runtime is
   * not registered). An absent index has no rows, so nothing is left holding the
   * forgotten content -- there is no stale row for a later reindex to correct. That
   * makes this upstream's own uninitialized-index path, where
   * `openUninitializedMemoryDatabase` yields an empty database with nothing to purge.
   *
   * NOT the same as omitting it while an index exists: that would leave index rows
   * still carrying the scrubbed content, searchable until the next reindex. The host
   * adapter always passes the database when it has one (`plugin/src/forget.ts`).
   */
  indexDb?: import("node:sqlite").DatabaseSync;
  /** Host publication for a surviving rewrite, after durable forget and index purge, under the workspace lease. */
  reindexSurvivor?: (absolutePath: string) => Promise<void>;
};

/**
 * Upstream resolves participants and hook sources against a live session store
 * before planning. mem-plus has no compatible session-store resolver, so only
 * explicit session IDs pass validation and their resolution is `direct`.
 * Unsupported selectors fail before planning rather than becoming a silent no-op.
 */
type SessionTarget = { sessionId: string; sessionKey?: string; resolution: string };

function resolveTargets(params: MemoryForgetParams): SessionTarget[] {
  const ids = [
    ...(params.sessionIds ?? []),
    ...(params.hookSources ?? []),
    ...(params.participants ?? []),
  ]
    .map((value) => value.trim())
    .filter((value) => value.length > 0);
  return [...new Set(ids)].map((sessionId) => ({
    sessionId,
    resolution: "direct",
  }));
}

/**
 * UPSTREAM: the index-cleanup layer, read side and write side as two files.
 *
 *   read  -- `memory-forget-index-read.ts:36-122` (`readMemoryForgetIndexInWorker`)
 *   write -- `memory-forget-kernel.ts:54-105` (`purgeForgottenMemory`,
 *            `deleteMemoryIndexSources`)
 *   types -- `memory-forget-index-task.ts`, vendored byte-identical, because it has
 *            no imports and the row shapes are the contract this function reports in.
 *
 * These are the only two pieces of the forget subsystem that touch the index, and both
 * now speak upstream's tables directly. That is the whole point: an earlier revision
 * mapped them onto a mem-plus-owned schema (`documents` / `units` / `units_fts` /
 * `vectors`), and when the read side moved to upstream's tables the mapping became
 * silently dead -- the planner selected nothing and purged nothing, with no error.
 *
 * WHAT IS ACTUALLY DIFFERENT, and each is a consequence of something mem-plus does not
 * have rather than a decision:
 *
 *   1. Upstream reads the plan in a read-only worker and deletes on the main
 *      connection. mem-plus plans and purges on one `DatabaseSync`; the destructive
 *      statements run in one immediate transaction after the file rewrites.
 *
 *   2. Upstream's `sessions` corpus (`memory/.dreams/session-corpus`) is indexed with
 *      `source = 'sessions'`, and its filter arm keys on provenance
 *      (`originClass === "system"`, `!isMemorySessionIndexable(...)`) and on
 *      `removedSessionPaths`. mem-plus has no session corpus, so `IndexRoot` is
 *      `"home" | "wiki"` and only `memory` and `wiki` are ever written. That arm is
 *      omitted rather than transcribed: kept as dead code, it would read a table whose
 *      rows cannot exist and call an upstream function this tree does not vendor.
 *
 *   3. Upstream's vectors live in `memory_index_chunks_vec`, a loadable sqlite-vec
 *      extension, which is why it has to probe for the table and prepare an extension
 *      path before the purge. mem-plus dropped sqlite-vec entirely; vectors are the
 *      `embedding` column on the chunk row itself, so `vectorRows` counts chunk rows
 *      with a non-empty embedding among the selected ids and needs no extension. This
 *      is the same substitution already registered for `vectorCount` in
 *      `memory-index.ts`, applied to the purge.
 *
 * `embeddingCacheRows` is NOT "no such table": `memory-index-schema.ts:75` passes
 * `includeEmbeddingCache: true`, so `memory_embedding_cache` is created with the index
 * and upstream empties it on every forget (`memory-forget-kernel.ts:76-78`).
 */
function planMemoryForgetIndex(params: {
  db: import("node:sqlite").DatabaseSync;
  agentId: string;
  entryKeys: ReadonlySet<string>;
  sessionIds: ReadonlySet<string>;
  /** Relative to the memory home, in the same form `memory_index_chunks.path` stores. */
  changedPaths: ReadonlySet<string>;
  /** Relative to the memory home: files this forget deletes outright. */
  removedPaths: ReadonlySet<string>;
  /** Managed files observed while holding the same admission as the purge. */
  presentPaths: ReadonlySet<string>;
  /** Complete files already scrubbed during this plan, before any mutation. */
  memoryContents: ReadonlyMap<string, string>;
}): ForgetIndexPlan {
  const { db } = params;
  const tableExists = (name: string): boolean =>
    (
      db
        .prepare("SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = ?")
        .get(name) as { ok: number } | undefined
    )?.ok === 1;
  // `chunk_rowid` is the chunk table's primary key; `id` is its TEXT identity, and it is
  // the `id` that upstream reports and deletes on.
  const rows = db
    .prepare(
      `SELECT chunk.chunk_rowid AS chunkRowid, chunk.id, chunk.path, chunk.source, chunk.text,
              chunk.hash, source.hash AS sourceHash
         FROM memory_index_chunks AS chunk
         LEFT JOIN memory_index_sources AS source ON source.path = chunk.path AND source.source = chunk.source`,
    )
    .all() as { chunkRowid: number; id: string; path: string; source: string; text: string;
      hash: string; sourceHash: string | null }[];

  // Upstream lines 63-73: another agent may already have scrubbed the shared file, and its
  // remaining indexed snapshot still owns evidence for this purge. So the text test is run
  // over the index, not over the caller's list of rewritten files, and it is restricted to
  // the curated corpus because that is the corpus whose text carries entry keys.
  const changedPaths = new Set(params.changedPaths);
  const currentSources = new Map([...params.memoryContents].map(([file, content]) => [file, {
    hash: hashMemoryContent(content), projection: stripMemoryAnnotationCarriers(content),
  }]));
  for (const row of rows) {
    if (row.source !== "memory" || changedPaths.has(row.path)) continue;
    // The upstream chunker can cut off both a fence and its capture footer. Use
    // the complete-file decision only for this exact indexed generation and an
    // unchanged fragment of its canonical annotation-stripped projection. These
    // hashes establish copy equivalence, never session ownership. Stale/orphaned
    // projections still require the independent text check below.
    const current = currentSources.get(row.path);
    if (current && row.sourceHash === current.hash && row.hash === hashMemoryContent(row.text) &&
      current.projection.includes(row.text)) continue;
    if (
      row.source === "memory" &&
      scrubMemoryContent({
        content: row.text,
        entryKeys: params.entryKeys,
        sessionIds: params.sessionIds,
        corpusSnippets: new Set<string>(),
        agentId: params.agentId,
      }).content !== row.text
    ) {
      changedPaths.add(row.path);
    }
  }

  // Upstream lines 74-83, minus the `sessions` arm (see the note above).
  const chunks = rows.filter(
    (row) => row.source === "memory" &&
      (changedPaths.has(row.path) || referencesSession(row.path, params.agentId, params.sessionIds)),
  );

  // Upstream lines 87-94 select source headers by removed paths. OpenCode also
  // retries after file deletion and an aborted index transaction: the selected
  // chunks retain identity evidence, but no file rewrite remains to report that
  // path as removed. Use the locked managed-file inventory for that retry only;
  // surviving shared files keep their source headers.
  const selectedPaths = new Set(chunks.map((row) => row.path));
  const sources = (
    db.prepare("SELECT path, source FROM memory_index_sources").all() as {
      path: string;
      source: string;
    }[]
  ).filter((row) => row.source === "memory" &&
    (params.removedPaths.has(row.path) ||
      (selectedPaths.has(row.path) && !params.presentPaths.has(row.path))));

  const chunkIds = chunks.map((row) => row.id);
  // Upstream builds the predicate with kysely's `where("id", "in", [...])`, which emits one
  // bound parameter per value. This is the same statement with the same parameter count;
  // SQLite's variable limit is why the id list is chunked rather than concatenated into
  // one literal `IN`.
  const inList = (): string => `id IN (${chunkIds.map(() => "?").join(", ")})`;

  let ftsRows = 0;
  let vectorRows = 0;
  if (chunkIds.length > 0) {
    // Upstream counts the FTS rows through `memory_index_chunks_fts.rowid`, which the
    // upstream schema maps to `chunk_rowid`, not to the TEXT `id`.
    if (tableExists("memory_index_chunks_fts")) {
      ftsRows = (
        db
          .prepare(
            `SELECT COUNT(*) AS c FROM memory_index_chunks_fts
              WHERE rowid IN (SELECT chunk_rowid FROM memory_index_chunks WHERE ${inList()})`,
          )
          .get(...chunkIds) as { c: number }
      ).c;
    }
    // The `embedding` column is `BLOB NOT NULL`, so "no vector" is a zero-length BLOB and
    // `embedding IS NULL` never fires. See the note on `vectorCount` in `memory-index.ts`.
    vectorRows = (
      db
        .prepare(
          `SELECT COUNT(*) AS c FROM memory_index_chunks
            WHERE ${inList()} AND length(embedding) > 0`,
        )
        .get(...chunkIds) as { c: number }
    ).c;
  }

  // Upstream lines 115-122. Present in mem-plus: the schema is built with
  // `includeEmbeddingCache: true`.
  const embeddingCacheRows =
    params.sessionIds.size > 0 && tableExists("memory_embedding_cache")
      ? (db.prepare("SELECT COUNT(*) AS c FROM memory_embedding_cache").get() as { c: number }).c
      : 0;

  // Upstream's `ForgetIndexPlan`, which is why the vendored task file is load-bearing here
  // rather than decorative: the caller reads `.chunks.length` and `.sources.length` off it,
  // exactly as `memory-forget.ts:397-398` does.
  //
  // `hasVectorTable` and `extensionPath` are upstream's sqlite-vec preparation, which mem-plus
  // does without: `memory_index_chunks_vec` is never created and vectors live on the chunk row
  // (see the note above), so the flag is reported as absent rather than probed for.
  return {
    chunks: chunks.map((row) => ({ id: row.id, path: row.path, source: row.source })),
    sources,
    ftsRows,
    vectorRows,
    embeddingCacheRows,
    hasVectorTable: false,
  };
}

/**
 * UPSTREAM: `purgeForgottenMemory` (`memory-forget-kernel.ts:54-80`) plus
 * `deleteMemoryIndexSources` (`memory-forget-kernel.ts:85-105`), same order.
 *
 * Separate from the planner, as upstream has it separate, and that separation is what makes a
 * dry run worth anything: upstream plans the index before it builds the report, so
 * `dryRun` reports the rows it *would* delete (`memory-forget.ts:356` before `:406`). An
 * earlier revision planned and purged in one function placed after the early return, so every
 * dry run reported `indexChunks: 0` -- the one question a dry run exists to answer.
 */
function purgeForgottenMemoryIndex(
  db: import("node:sqlite").DatabaseSync,
  plan: ForgetIndexPlan,
): void {
  const chunkIds = plan.chunks.map((chunk) => chunk.id);
  if (chunkIds.length > 0) {
    // Chunk rows first. Their provenance and recall-metadata rows cascade
    // (`foreign_keys = ON`) and their FTS rows go with the trigger upstream installs
    // (`memory-schema-fts.ts:152-159`), so neither is deleted by name -- which is why this
    // differs from upstream, where `memory_index_chunks_vec` is a loadable extension with no
    // cascade and has to be deleted explicitly.
    db.prepare(
      `DELETE FROM memory_index_chunks WHERE id IN (${chunkIds.map(() => "?").join(", ")})`,
    ).run(...chunkIds);
  }
  // Upstream groups consecutive rows by source and deletes each group with one
  // `path IN (...) AND source = ?`. One statement per row here, because mem-plus keeps no
  // session corpus, so a plan holds one row per removed file and the grouping would collapse
  // to a single statement either way.
  for (const source of plan.sources) {
    db.prepare("DELETE FROM memory_index_sources WHERE path = ? AND source = ?").run(
      source.path,
      source.source,
    );
  }
  // Upstream empties the whole embedding cache on a forget, not a subset of it: the cache is
  // keyed by content hash across every model, so there is no cheap way to know which entries
  // pointed at a deleted chunk. `plan.embeddingCacheRows` is what the report charges for it,
  // and it is 0 in practice -- nothing in this tree writes the table outside a legacy
  // openclaw migration (`memory-schema.ts:549`).
  if (plan.embeddingCacheRows > 0) {
    db.prepare("DELETE FROM memory_embedding_cache").run();
  }
}


export async function forgetMemoryEntries(
  params: MemoryForgetParams,
): Promise<MemoryForgetReport> {
  // OpenCode has no compatible hook/participant session-store resolver. In
  // particular, `since` cannot safely be applied to lineage timestamps while
  // publishing a whole-session tombstone. Reject before any destructive work.
  if (params.since !== undefined || params.hookSources?.length || params.participants?.length) {
    throw new Error("memory forget: since, hookSources and participants are not supported; use explicit sessionIds");
  }
  const selectorCount =
    (params.sessionIds?.length ?? 0) +
    (params.hookSources?.length ?? 0) +
    (params.participants?.length ?? 0);
  if (selectorCount === 0 || resolveTargets(params).length === 0) {
    // Upstream's guard, same wording.
    throw new Error("memory forget requires a session, hook source, or participant selector");
  }

  const run = async (): Promise<MemoryForgetReport> => {
    const targets = resolveTargets(params);
    const sessionIds = new Set(targets.map((target) => target.sessionId));
    const refusals: string[] = [];
    const legacyJournals = listLegacyFlushJournals(params.workspaceDir);
    const selectedJournals = legacyJournals.filter(journal => sessionIds.has(journal.sessionID));
    const legacyInvalidations = selectedJournals.flatMap(journal => journal.invalidations);
    const legacyIngestionPaths = new Set(selectedJournals.flatMap(journal =>
      [journal.canonicalPath, ...journal.files.map(file => file.path)]));
    const relativePath = (absolute: string) => path.relative(params.workspaceDir, absolute).replaceAll("\\", "/");

    // --- lineage selection (upstream `forgetWorkspaceMemory` lines 136-153) ---
    const persistedOrigins = await params.listOrigins(params.agentId);
    const allCapturePrompts = await listAllCapturePrompts();
    const capturePrompts = allCapturePrompts.filter(record => sessionIds.has(record.sessionId));
    const memoryContents: { absolutePath: string; content: string }[] = [];
    for (const absolutePath of await params.listMemoryFiles(params.workspaceDir)) {
      memoryContents.push({ absolutePath, content: await params.readFile(absolutePath) });
    }
    const backups = await readMemoryPreimages(params.workspaceDir);
    // Captures predating the inline session marker still have an exact prompt ID
    // in the landing store. Never infer their owner from a daily file's last writer.
    const allOrigins = [...persistedOrigins, ...legacyJournals.map(journal => ({
      entryKey: journal.entryID, sessionId: journal.sessionID,
    })), ...allCapturePrompts.map(record => ({
      entryKey: record.linkedMemoryId ?? record.id, sessionId: record.sessionId,
    })), ...[...memoryContents, ...backups.map(item => item.value)]
      .flatMap(item => readCaptureEntryOrigins(item.content))];
    const selectedEntryKeys = new Set(listForgottenMemoryEntryKeys(params.agentId, [...sessionIds]));
    for (const origin of allOrigins) {
      if (sessionIds.has(origin.sessionId)) {
        selectedEntryKeys.add(origin.entryKey);
      }
    }
    const entryKeys = new Set(selectedEntryKeys);
    const allOriginKeys = new Set([
      ...entryKeys,
      ...allOrigins.map((origin) => origin.entryKey),
    ]);
    // An entry selected for one session but also produced by another is deleted
    // whole, and reported, because a partial delete would leave the other
    // session's lineage pointing at content that is half gone.
    const mixedLineageEntryKeys = new Set(
      allOrigins
        .filter((origin) => entryKeys.has(origin.entryKey) && !sessionIds.has(origin.sessionId))
        .map((origin) => origin.entryKey),
    );
    const untargetableEntryKeys = new Set<string>();

    // --- memory file scrub (upstream lines 199-237) ---
    const memoryRewrites: MemoryRewrite[] = [];
    const scrub = (content: string, relative?: string, keys = entryKeys) =>
      // No corpus snippets: mem-plus has no `memory/.dreams/session-corpus`,
      // which upstream passes here. Upstream's third argument is empty for the
      // same reason.
      scrubMemoryContent({
        content: bindLegacyFlushForForget(content, relative, selectedJournals),
        entryKeys: keys,
        sessionIds,
        corpusSnippets: new Set<string>(),
        agentId: params.agentId,
      });
    let removedMemoryEntries = 0;
    let removedMemoryLines = 0;

    const planFile = ({ absolutePath, content }: (typeof memoryContents)[number], keys: Set<string>) => {
      for (const line of content.split(/\r?\n/u)) {
        const key = (PROMOTION_MARKER.exec(line) ?? CAPTURE_MARKER.exec(line))?.[1]?.trim();
        if (key && !allOriginKeys.has(key)) {
          // A promotion marker whose lineage row is gone cannot be traced back
          // to a session, so forget will not guess.
          untargetableEntryKeys.add(key);
        }
      }
      const scrubbed = scrub(content, relativePath(absolutePath), keys);
      if (selectedJournals.some(journal => hasUnresolvedLegacyFlushReference(scrubbed.content, relativePath(absolutePath), journal))) {
        refusals.push(`Cannot trace legacy derived text in ${relativePath(absolutePath)}; review it manually.`);
      }
      if (/^## Memory Consolidation History\r?$[\s\S]*^ {2}- `[+-] /mu.test(scrubbed.content)) {
        refusals.push(
          `Cannot trace historical consolidation highlights in ${absolutePath}; review them manually.`,
        );
      }
      if (scrubbed.content !== content) {
        memoryRewrites.push({
          absolutePath,
          relativePath: path
            .relative(params.workspaceDir, absolutePath)
            .replaceAll("\\", "/"),
          content: scrubbed.content,
          remove: scrubbed.content.length === 0,
          expectedContent: content,
          removedRanges: scrubbed.removedRanges,
          removedEntries: scrubbed.removedEntries,
          removedLines: scrubbed.removedLines,
        });
        removedMemoryEntries += scrubbed.removedEntries;
        removedMemoryLines += scrubbed.removedLines;
      }
    };
    // DREAMS.md is review-only and never a recall source. Its derived pairs
    // need the exact recall keys established below from versioned source ranges.
    const reviews = [];
    for (const file of memoryContents) {
      if (/^dreams\.md$/iu.test(relativePath(file.absolutePath))) reviews.push(file);
      else planFile(file, entryKeys);
    }

    // OpenClaw forget also plans its plugin-state copies before a dry-run
    // return. Use the existing keyed namespaces; no second backup store exists.
    const backupRewrites = backups.flatMap(({ key, value }) => {
      const content = scrub(value.content).content;
      if (selectedJournals.some(journal => hasUnresolvedLegacyFlushReference(content, undefined, journal))) {
        refusals.push("Cannot trace legacy consolidation backup; review it manually.");
      }
      return content === value.content ? [] : [{ key, value: {
        ...value, content, contentHash: hashMemoryContent(content),
      } }];
    });
    const shortTerm = await readMemoryCoreWorkspaceEntries<ShortTermRecallEntry>({
      namespace: SHORT_TERM_RECALL_NAMESPACE, workspaceDir: params.workspaceDir,
    });
    const unresolvedRecall = () => Object.assign(new Error("Cannot trace session identity through a recall projection"), {
      code: "MEMORY_RECALL_PROJECTION_UNRESOLVED",
    });
    const rewritesByPath = new Map(memoryRewrites.map(rewrite => [rewrite.relativePath, rewrite]));
    const recallSourceVersions = new Map<string, { hash: string; projection: string }>();
    const versionedRecallRewrites = new Map<(typeof shortTerm)[number], MemoryRewrite>();
    const removedShortTerm = shortTerm.filter(row => {
      const { key, value } = row;
      const selected = legacyInvalidations.some(item => item.namespace === SHORT_TERM_RECALL_NAMESPACE && item.key === key) ||
        entryKeys.has(key) || entryKeys.has(value.key) || referencesSession(value.path, params.agentId, sessionIds);
      const rewrite = rewritesByPath.get(value.path);
      if (!rewrite) return selected;
      const version = readShortTermRecallSourceVersion(value.sourceVersion, value);
      let source = recallSourceVersions.get(value.path);
      if (!source) {
        source = { hash: hashMemoryContent(rewrite.expectedContent),
          projection: normalizeSnippet(stripMemoryAnnotationCarriers(rewrite.expectedContent)) };
        recallSourceVersions.set(value.path, source);
      }
      // Current line positions cannot establish ownership of an old recall.
      // A direct lineage/path selection needs no range evidence; only an exact
      // generation-bound copy can use this complete file's removal ranges.
      if (version?.fileHash === source.hash && source.projection.includes(value.snippet)) {
        versionedRecallRewrites.set(row, rewrite);
      } else if (!selected) throw unresolvedRecall();
      return selected || versionedRecallRewrites.has(row) &&
        (rewrite.remove || rewrite.removedRanges.some(range =>
          value.startLine <= range.endLine && value.endLine >= range.startLine));
    });
    // OpenClaw's recordShortTermRecalls normalizes whitespace and truncates
    // snippets. They cannot supply standalone Markdown ownership. Existing
    // lineage/path/range evidence above can select the copy without parsing
    // its fragment; an otherwise selected fragment must refuse before any
    // tombstone rather than invent an origin from a possibly quoted marker.
    for (const row of shortTerm) {
      if (removedShortTerm.includes(row)) continue;
      // Normalization also folds standalone control comments into one line.
      // A retrieval cap can cut the final carrier's closing delimiter. Complete
      // only that candidate for the refusal check, never to assign an owner or
      // rewrite content; the original fence and source version may be absent.
      if (referencesSession(row.value.snippet, params.agentId, sessionIds) ||
          [...row.value.snippet.matchAll(/<!--[\s\S]*?(?:-->|$)/gu)].some(([carrier]) => {
            const candidate = carrier.endsWith("-->") ? carrier : `${carrier.replace(/\s+-{0,2}$/u, "").trimEnd()} -->`;
            const key = (CAPTURE_MARKER.exec(candidate) ?? PROMOTION_MARKER.exec(candidate))?.[1]?.trim();
            return key !== undefined && entryKeys.has(key) ||
              referencesSession(candidate, params.agentId, sessionIds) || scrub(candidate).content !== candidate;
          })) throw unresolvedRecall();
      let scrubbedSnippet: string;
      try { scrubbedSnippet = scrub(row.value.snippet).content; }
      catch (error) {
        if ((error as { code?: string }).code === "MEMORY_CAPTURE_BOUNDARY_UNRESOLVED") throw unresolvedRecall();
        throw error;
      }
      if (scrubbedSnippet !== row.value.snippet) throw unresolvedRecall();
      if (selectedJournals.some(journal =>
        hasUnresolvedLegacyFlushReference(JSON.stringify(row.value), row.value.path, journal))) {
        refusals.push("Cannot trace legacy derived projection; review it manually.");
      }
    }
    const removedShortTermKeys = new Set([...entryKeys, ...removedShortTerm.flatMap(({ key, value }) => [key, value.key])]);
    for (const review of reviews) planFile(review, removedShortTermKeys);
    const phases = await readMemoryCoreWorkspaceEntries<ShortTermPhaseSignalEntry>({
      namespace: SHORT_TERM_PHASE_SIGNAL_NAMESPACE, workspaceDir: params.workspaceDir,
    });
    const removedPhases = phases.filter(({ key, value }) => removedShortTermKeys.has(key) || removedShortTermKeys.has(value.key) ||
      legacyInvalidations.some(item => item.namespace === SHORT_TERM_PHASE_SIGNAL_NAMESPACE && item.key === key));
    // Checkpoints contain no copied body, but retain the old file generation.
    // Re-read them: a writer may have added one after the migration journal.
    // Journal paths survive file scrub and failed deletion, so retries keep the
    // exact invalidation target without assigning a session to unrelated text.
    const ingestion = await readMemoryCoreWorkspaceEntries<unknown>({
      namespace: DREAMING_DAILY_INGESTION_NAMESPACE, workspaceDir: params.workspaceDir,
    });
    const removedIngestionKeys = new Set([
      ...legacyInvalidations.filter(item => item.namespace === DREAMING_DAILY_INGESTION_NAMESPACE).map(item => item.key),
      ...ingestion.filter(item => legacyIngestionPaths.has(item.key)).map(item => item.key),
    ]);
    const entryOrigins = allOrigins.filter(origin => sessionIds.has(origin.sessionId) && entryKeys.has(origin.entryKey));
    // Recall keys can differ from their source markers. Persist their exact
    // session association before scrub removes the only range-based evidence;
    // otherwise a failed KV deletion becomes untargetable on the next retry.
    for (const sessionId of sessionIds) {
      const singleSession = new Set([sessionId]);
      const singleKeys = new Set([
        ...listForgottenMemoryEntryKeys(params.agentId, [sessionId]),
        ...allOrigins.filter(origin => origin.sessionId === sessionId).map(origin => origin.entryKey),
      ]);
      const scrubSingle = (content: string, relative?: string) => scrubMemoryContent({
        content: bindLegacyFlushForForget(content, relative, selectedJournals.filter(journal => journal.sessionID === sessionId)), entryKeys: singleKeys,
        sessionIds: singleSession, corpusSnippets: new Set<string>(), agentId: params.agentId });
      for (const row of removedShortTerm) {
        const rewrite = versionedRecallRewrites.get(row);
        if (singleKeys.has(row.key) || singleKeys.has(row.value.key) ||
            referencesSession(row.value.path, params.agentId, singleSession) ||
            rewrite !== undefined &&
              scrubSingle(rewrite.expectedContent, rewrite.relativePath).removedRanges.some(range =>
                row.value.startLine <= range.endLine && row.value.endLine >= range.startLine)) {
          for (const entryKey of new Set([row.key, row.value.key])) entryOrigins.push({ entryKey, sessionId });
        }
      }
    }

    // The index plan, taken before the report so the report can carry it. Upstream's order is
    // the same: `planMemoryIndex` at line 356, the report at 371-406, and the dry-run return
    // at 407.
    //
    // Upstream line 356 passes `rewrite.relativePath`, not `absolutePath`. The index stores
    // `path` relative to the memory home with forward slashes (`memoryRelativePath`,
    // `plugin/src/memory-index.ts:80`) and the planner compares the two directly. Absolute
    // paths never match, which is how this purge selected nothing while still reporting
    // success.
    //
    // OpenCode removes empty files and entire selected snapshots. The current
    // inventory also lets an index-purge retry recognize already-deleted files
    // without guessing ownership from an unrelated path or deleting shared files.
    const indexPlan = params.indexDb
      ? planMemoryForgetIndex({
          db: params.indexDb,
          agentId: params.agentId,
          entryKeys,
          sessionIds,
          changedPaths: new Set([...memoryRewrites.map((rewrite) => rewrite.relativePath),
            ...selectedJournals.flatMap(journal => journal.files.map(file => file.path))]),
          removedPaths: new Set(
            memoryRewrites.filter((rewrite) => rewrite.remove).map((rewrite) => rewrite.relativePath),
          ),
          presentPaths: new Set(memoryContents.map(({ absolutePath }) =>
            path.relative(params.workspaceDir, absolutePath).replaceAll("\\", "/"))),
          memoryContents: new Map(memoryContents.map(({ absolutePath, content }) => [relativePath(absolutePath), content])),
        })
      : undefined;

    // --- report (upstream lines 371-406, minus the corpus branch) ---
    // Preview counts come from the plan before file rewrites, as upstream does.
    // Execution starts with those same counts, subtracts failed copy operations,
    // and clears all derived-index counts if its transaction aborts. Partial
    // failures therefore cannot masquerade as a completely successful purge.
    const report: MemoryForgetReport = {
      agentId: params.agentId,
      dryRun: params.dryRun === true,
      sessionIds: [...sessionIds].toSorted(),
      entryKeys: [...entryKeys].toSorted(),
      mixedLineageEntryKeys: [...mixedLineageEntryKeys].toSorted(),
      untargetableEntryKeys: [...untargetableEntryKeys].toSorted(),
      // Upstream derives these from artifact provenance rows; mem-plus vendors
      // `listMemoryArtifactProvenance` but this entry point does not read it, so
      // the list is empty rather than guessed at.
      curatedWrites: [],
      artifacts: {
        memoryFiles: memoryRewrites.length,
        memoryEntries: removedMemoryEntries,
        memoryLines: removedMemoryLines,
        sessionCorpusFiles: 0,
        sessionCorpusLines: 0,
        // Upstream builds the report from the plan it took at line 356, which is why a
        // dry run still reports the index rows it would remove.
        indexChunks: indexPlan?.chunks.length ?? 0,
        indexSources: indexPlan?.sources.length ?? 0,
        ftsRows: indexPlan?.ftsRows ?? 0,
        vectorRows: indexPlan?.vectorRows ?? 0,
        embeddingCacheRows: indexPlan?.embeddingCacheRows ?? 0,
        shortTermEntries: removedShortTerm.length,
        seenHashScopes: 0,
        backups: backupRewrites.length,
        capturePrompts: capturePrompts.length,
        originRows: persistedOrigins.filter((origin) => entryKeys.has(origin.entryKey)).length,
      },
      refusals,
    };

    // Upstream returns before opening any database on a dry run or an empty
    // selection (line 407).
    if (params.dryRun || sessionIds.size === 0) {
      return report;
    }

    // --- commit rewrites (upstream lines 496-507, verbatim shape) ---
    // Upstream marks before it purges (`memory-forget-kernel.ts:53`: "The earlier
    // tombstone commit survives any failure of this separate purge"), so a crash
    // between here and the rewrite leaves the sessions tombstoned and a retry can
    // tell the difference. Same ordering.
    const tombstoned = params.markForgotten
      ? params.markForgotten({ agentId: params.agentId, sessionIds: [...sessionIds],
        entryOrigins })
      : 0;

    report.artifacts.tombstones = tombstoned;
    report.artifacts.capturePrompts = 0;
    report.artifacts.originRows = 0;
    const attempt = async (label: string, task: () => Promise<void>): Promise<boolean> => {
      try { await task(); return true; }
      catch (error) {
        // Report identities and results only; a storage error may contain body
        // text, so do not put arbitrary exception messages into the audit report.
        const code = (error as NodeJS.ErrnoException).code;
        refusals.push(`Could not purge ${label}${code && /^[A-Z_]+$/u.test(code) ? ` (${code})` : ""}; retry memory forget.`);
        return false;
      }
    };
    for (const { key } of removedPhases) {
      await attempt("phase signal", () => deleteMemoryCoreWorkspaceEntry({ namespace: SHORT_TERM_PHASE_SIGNAL_NAMESPACE,
        workspaceDir: params.workspaceDir, key }));
    }
    for (const { key } of removedShortTerm) {
      if (!await attempt("short-term entry", () => deleteMemoryCoreWorkspaceEntry({ namespace: SHORT_TERM_RECALL_NAMESPACE,
        workspaceDir: params.workspaceDir, key }))) report.artifacts.shortTermEntries--;
    }
    for (const key of removedIngestionKeys) {
      await attempt("legacy ingestion checkpoint", () => deleteMemoryCoreWorkspaceEntry({
        namespace: DREAMING_DAILY_INGESTION_NAMESPACE, workspaceDir: params.workspaceDir, key,
      }));
    }
    for (const rewrite of backupRewrites) {
      if (!await attempt("consolidation backup", () => writeMemoryCoreWorkspaceEntry({
        namespace: DREAMING_MEMORY_BACKUP_NAMESPACE, workspaceDir: params.workspaceDir, ...rewrite,
      }))) report.artifacts.backups--;
    }
    const survivingRewrites: MemoryRewrite[] = [];
    for (const rewrite of memoryRewrites) {
      const committed = await attempt(rewrite.relativePath, () =>
        commitMemoryContent({
          workspaceDir: params.workspaceDir,
          filePath: rewrite.absolutePath,
          tempPrefix: `${path.basename(rewrite.absolutePath)}.forget`,
          expectedHash: hashMemoryContent(rewrite.expectedContent),
          expectedContent: rewrite.expectedContent,
          allowInPlaceFallback: true,
          conflictMessage: `${path.basename(rewrite.absolutePath)} changed before the memory forget rewrite could commit`,
          content: rewrite.remove ? null : rewrite.content,
        }));
      if (!committed) {
        report.artifacts.memoryFiles--;
        report.artifacts.memoryEntries -= rewrite.removedEntries;
        report.artifacts.memoryLines -= rewrite.removedLines;
      } else if (!rewrite.remove) {
        survivingRewrites.push(rewrite);
      }
    }

    // The index purge, after the file rewrites. Upstream's order is the same: plan, report,
    // mark, rewrite files, then purge (`memory-forget.ts:356`, `:407`, `:496` onwards).
    //
    // The plan was taken before the rewrites, so it is planned against the pre-scrub snapshot.
    // That is upstream's own order and it is safe for the same reason upstream gives: the plan
    // selects by PATH, and a rewritten file's path is in it whether or not its text has changed
    // yet.
    let indexPurged = false;
    if (indexPlan) {
      indexPurged = await attempt("derived index", async () => {
        runSqliteImmediateTransactionSync(params.indexDb!, () => purgeForgottenMemoryIndex(params.indexDb!, indexPlan));
      });
      if (!indexPurged) {
        report.artifacts.indexChunks = 0;
        report.artifacts.indexSources = 0;
        report.artifacts.ftsRows = 0;
        report.artifacts.vectorRows = 0;
        report.artifacts.embeddingCacheRows = 0;
      }
    } else if (selectedJournals.length) {
      // A migration necessarily published an index before this call. No active
      // handle cannot prove those rows absent; retain its durable read fence.
      refusals.push("Could not purge legacy derived index (unavailable); retry memory forget.");
    }
    // Preserve the exact legacy mapping until every copy has settled, so a
    // failed archive/backup scrub remains targetable on retry. Durable identity
    // tombstones continue to fence restore after the live origins are removed.
    if (refusals.length === 0) {
      for (const record of capturePrompts) {
        if (await attempt("capture prompt", () => deleteCapturePrompt(record))) report.artifacts.capturePrompts!++;
      }
      if (refusals.length === 0) {
        await attempt("entry origins", async () => {
          report.artifacts.originRows = deleteMemoryEntryOrigins({ agentId: params.agentId, entryKeys: [...entryKeys] });
        });
      }
      if (refusals.length === 0) {
        await attempt("legacy forget receipt", async () => {
          settleLegacyFlushForget(params.workspaceDir, selectedJournals.map(journal => journal.entryID));
        });
      }
    }
    // Incomplete purges can still hold unresolved lineage or a legacy read fence.
    // Leave their search availability to the existing repair path.
    if (indexPurged && refusals.length === 0 && params.reindexSurvivor) {
      for (const rewrite of survivingRewrites) {
        try {
          await params.reindexSurvivor(rewrite.absolutePath);
        } catch {
          // Forget has already committed. Report the availability gap separately;
          // ordinary reconciliation will retry publication from disk.
          refusals.push(`Purged ${rewrite.relativePath}, but could not refresh its surviving search index; index sync will retry.`);
        }
      }
    }
    return report;
  };

  // Upstream: `params.dryRun ? run() : withMemoryWorkspaceLock(workspaceDir, run)`.
  return params.dryRun ? run() : withMemoryWorkspaceLock(params.workspaceDir, run, { legacyFlush: "forget" });
}

/** Re-exported so a host can preflight the same predicate the scrub uses. */
export { referencesSession };

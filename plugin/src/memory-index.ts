// The search index: SQLite + FTS5 over the memory markdown.
//
// DERIVED DATA, NOT A SOURCE OF TRUTH
//   Every row here is reconstructible from a file on disk, so the index is
//   disposable by design. That is what makes `memory_reindex` a real repair tool
//   rather than a migration, and it is why this schema can stay small: it stores
//   what search needs and nothing else. If a field is not needed to find,
//   filter or quote something, it does not belong here -- the file has it.
//
// SHARED ACROSS PROJECTS
//   The database lives in the config directory, not the workspace, so one index
//   covers the whole memory home -- every project's captures and snapshots plus
//   the global long-term memory. That is what makes "what did I do about postgres
//   last month, anywhere" a single query. Project identity is carried on
//   `documents.project` for filtering, and `documents.path` is unique because
//   absolute paths are.
//
// FTS5 IS A PLAIN TABLE, NOT CONTENTLESS
//   `content=''` would store nothing and break `snippet()`, which is the whole
//   reason a hit is worth showing rather than just naming. The text is stored
//   twice; markdown measured in kilobytes, the cost is irrelevant and the
//   snippet is not.
import type { SQLInputValue } from "node:sqlite";
import { DatabaseSync } from "node:sqlite";
import { closeSync, fsyncSync, linkSync, lstatSync, mkdirSync, openSync, readFileSync, realpathSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { bm25RankToScore } from "../../extensions/memory-core/src/memory/keyword-query.js";
import {
  mergeHybridResults,
  selectHybridSearchResults,
} from "../../extensions/memory-core/src/memory/hybrid.js";
import { memoryHomeDir, stateRoot } from "./paths.js";
import { visibleCuratedEntries } from "./project-key.js";
import { preferenceCopies, preferenceEntryAllowed } from "./semantic-preference-scope.js";
import { splitCuratedMarkdownEntries } from "../../packages/memory-host-sdk/src/host/markdown-chunks.js";
import { clearSource, writeSourceChunks, type PublicationHooks } from "./memory-index-write.js";
import { CJK_FTS_TABLE, dayOf, ensureMemoryIndexSchema } from "./memory-index-schema.js";
import { searchKeyword } from "./memory-keyword.js";
import { CURATED_SOURCE, sourceOf, WIKI_SOURCE, type IndexRoot, type MemPlusSource } from "./memory-corpus.js";
import type { MemoryEntryProvenance, MemorySearchResult } from "../../packages/memory-host-sdk/src/host/types.js";
import {
  readCuratedMemoryTriggerCandidates,
  readCuratedProjectMemoryCandidates,
  readMemoryRecallMetadata,
} from "../../packages/memory-host-sdk/src/host/memory-recall-metadata.js";
import { truncateUtf16Safe } from "../../packages/normalization-core/src/utf16-slice.js";
import { readLegacyFlushReadFence, scrubForgottenMemoryContent } from "../../extensions/memory-core/src/memory-forget-guards.js";
import { hasUnresolvedLegacyFlushReference } from "../../extensions/memory-core/src/legacy-flush-identity.js";
import { extractKeywords } from "../../packages/memory-host-sdk/src/host/query-expansion.js";
import { createShortTermRecallSourceVersion, type ShortTermRecallSourceVersion } from "../../extensions/memory-core/src/short-term-recall-source.js";
import {
  cosineSimilarity,
  decodeMemoryEmbedding,
  encodeMemoryEmbedding,
} from "../../packages/memory-host-sdk/src/host/embedding-vector.js";
import { requireVector, usableVector } from "./model/vector.js";

/**
 * The path upstream stores, relative to the memory home.
 *
 * Upstream indexes workspace-relative paths -- its curated whitelist is literally
 * `path IN ('MEMORY.md','USER.md')` -- while mem-plus's `documents.path` is absolute and
 * unique because absolute paths are. Search combines the relative path and indexed metadata:
 *
 *   curated tier   -> the path IS `MEMORY.md` or `USER.md`
 *   project scope  -> the slug is the segment under `memory/`
 *   day range      -> message date for snapshots; basename otherwise
 *   corpus         -> the `source` column, not the path
 *
 * TWO REVISIONS OF THIS FUNCTION WERE WRONG, and both only a probe over the real path
 * shapes could have caught.
 *
 * The first sliced everything after the last `memory` segment, which silently dropped the
 * project slug and left `filters.project` with nothing to match.
 *
 * The second kept that slice but had no fallback for files that live at the memory-home
 * ROOT -- which is exactly where `MEMORY.md`, `USER.md` and the wiki pages live, because
 * they have no `memory` segment. Those came out as absolute paths, so upstream's literal
 * curated whitelist `path IN ('MEMORY.md','USER.md')` would never have matched the single
 * most important file in the system. Deriving the base by looking for a `memory` segment
 * was the wrong approach twice: relativise against the memory home, which is known.
 *
 * Exported because `memory-scan.ts` needs the same relativisation to look a discovered
 * absolute path up in `memory_index_sources`. Two copies of this function would be two
 * chances to reintroduce the bug above.
 */
export function memoryRelativePath(file: string, _root?: IndexRoot): string {
  const home = memoryHomeDir().replaceAll("\\", "/").replace(/\/+$/, "");
  const normalized = file.replaceAll("\\", "/");
  if (normalized.startsWith(`${home}/`)) return normalized.slice(home.length + 1);
  // Outside the memory home -- an explicitly configured extra path. Upstream's curated
  // test is a literal path comparison, so a path outside the home is simply not curated.
  return normalized.replace(/^\/+/, "");
}

/**
 * Upstream's per-chunk provenance, which is what the curated gate and the promotion gate
 * both read. A mem-plus document with no classification produces NO provenance row rather
 * than a permissive one: upstream's gate fails closed on an absent row, and a row
 * defaulting to `agent` would silently make unclassified content promotable.
 */
function upstreamProvenance(provenance: DocumentProvenance | undefined): {
  originClass: "owner" | "agent" | "untrusted" | "system";
  sessionKind: "interactive" | "cron" | "heartbeat" | "subagent" | "unknown";
  observedAt: number;
} {
  if (!provenance) return { originClass: "untrusted", sessionKind: "unknown", observedAt: Date.now() };
  return {
    originClass: provenance.originClass as MemoryEntryProvenance["originClass"],
    sessionKind: provenance.sessionKind as MemoryEntryProvenance["sessionKind"],
    observedAt: provenance.observedAt,
  };
}

/** `~/.config/opencode/mem-plus/index.db`. */
export function indexPath(): string {
  return path.join(stateRoot(), "index.db");
}

export type { IndexRoot } from "./memory-corpus.js";

export type SearchMode = "text" | "vector" | "hybrid";

/** Which corpora a search may return. `memory` is the default so existing queries are unchanged. */
export type CorpusFilter = "memory" | "wiki" | "all";

export type SearchFilters = {
  readonly curatedScope?: {
    keys: readonly string[];
    workspaceDir?: string;
    automatic?: boolean;
    preferences?: import("./semantic-preference-scope.js").PreferenceAdmission;
  };
  /** Browser reading scopes exclude raw session snapshots before ranking. */
  readonly library?: "daily" | "longTerm";
  readonly corpus?: CorpusFilter;
  readonly project?: string;
  readonly since?: string;
  readonly until?: string;
  /** Restrict to the project the tool call came from. Omit to search everything. */
  readonly currentProjectOnly?: boolean;
};

/**
 * Upstream's `MemorySearchResult`, plus three things and no more.
 *
 * THE FIFTEEN FIELDS ARE UPSTREAM'S
 *   `MemorySearchResult` (`packages/memory-host-sdk/src/host/types.ts:21`) is the whole
 *   public search shape: `path` / `startLine` / `endLine` / `score` / `vectorScore?` /
 *   `textScore?` / `snippet` / `source` / `importance?` / `triggers?` / `projectKey?` /
 *   `originClass?` (deprecated upstream) / `citation?` / `provenance?`.
 *
 *   This type used to be a strict superset of it, adding eight fields that upstream has
 *   never had -- `heading`, `tags`, `marker`, `entryType`, `ts`, `documentKind`, `text`,
 *   `root`, `project`, `day`, `curatedRoot`. Seven are gone; three survive because they
 *   are *not* search results but facts about a hit this host needs in order to filter.
 *
 *   `heading` and `tags` are gone rather than derived: upstream's chunk text has no
 *   heading structure, and writing a parser to re-extract one would be adding back
 *   something upstream does not have. See `docs/port-plan.md`, "读侧收缩".
 *
 * `startLine` / `endLine` ARE REAL DATA NOW
 *   They used to be hard-coded to 0 by `rowToHit`, because mem-plus's own `units` table
 *   has no line columns and `HIT_COLUMNS` never selected any. Upstream's chunk table has
 *   both, `chunkMarkdown` fills them, and `memory-recall-metadata.ts:219-220` selects both.
 *   So `memory_get` can be cited precisely for the first time, which is what
 *   `trigger-recall.ts:277` (`citations: [{ label: ${entry.path}#L${entry.startLine} }]`)
 *   and `project-memory.ts:119` already assumed.
 *
 * THE THREE ADDITIONS, AND WHY EACH IS NOT A SEARCH RESULT
 *   `chunkId` -- the index row identity, a six-field hash over
 *     `(source, path, startLine, endLine, chunk.hash, model)`. Not model-facing: upstream's
 *     `memory_get` takes `path`, which is why `unitId` was deleted from the tool contract.
 *     Internal joins and de-duplication need it.
 *   `project` -- the on-disk directory slug under `memory/`. This host's layout, not a
 *     search result: it partitions files, it says nothing about openclaw's project identity
 *     (which is the normalised `origin` remote and arrives separately as `projectKey`).
 *     Only used to filter and to count projects in the tool header.
 *   `day` -- snapshot message's local day, otherwise the filename day
 *     (`memory-index-schema.ts`), which reads both `YYYY-MM-DD.md` and the
 *     `YYYY-MM-DD-<topic>.md` shape the capture writer produces. Upstream has no date
 *     on a search result; recency is temporal decay (`halfLifeDays`), which reads file
 *     mtimes for snapshots independently of the message day.
 */
export type SearchHit = MemorySearchResult & {
  /** Partial match from the requested endpoint; not a full-query BM25 hit. */
  readonly boundaryMatch?: true;
  readonly hybridAdmission?: "strict" | "keyword" | "history";
  readonly snapshotRole?: import("./memory-chunking.js").SnapshotRole;
  /** The chunk row id. Never shown to the model; see the note above. */
  readonly chunkId: string;
  /** Directory slug under `memory/`. Not openclaw's project identity. */
  readonly project: string;
  /** `YYYY-MM-DD` from the snapshot message or ordinary filename, or null. Filter/display only. */
  readonly day: string | null;
  /** Indexed generation bound to the returned projection, never session lineage. */
  readonly sourceVersion?: ShortTermRecallSourceVersion;
};

export type IndexStats = {
  /** Rows in `memory_index_sources` -- one per indexed file, per corpus. */
  readonly sources: number;
  /** Rows in `memory_index_chunks`. This is what search returns. */
  readonly chunks: number;
  readonly vectors: number;
  readonly bytes: number;
};

/**
 * Open (creating if needed) the shared index.
 *
 * Returns `null` instead of throwing when the index cannot be opened, so a
 * runtime that cannot provide it still gets snapshots and extraction --
 * retrieval is a feature, not a prerequisite for the plugin loading at all.
 *
 * The cause reaches `log`. It is not always a missing `node:sqlite`: a locked
 * file or a schema this build cannot open both fail here, and a bare catch
 * reported every one of them as a missing runtime.
 */
export function openIndex(options?: { log?: (message: string) => void }): DatabaseSync | null {
  return openIndexAt(indexPath(), options?.log);
}

/**
 * Open (creating if needed) an index at an explicit path, applying the same schema
 * as the shared one.
 *
 * Exists so an evaluation or a repair can run against a scratch database without
 * touching the user's real index. Duplicating the schema here instead would let the
 * two drift, and a test that indexes through a different schema than production is
 * testing the wrong thing.
 *
 * THERE IS NO SCHEMA IN THIS FILE ANY MORE. It used to declare `documents`, `units`,
 * `units_fts` and `vectors` inline, plus a column-migration table and seven indexes.
 * Every one of those is gone and `ensureMemoryIndexSchema` is the only thing that
 * decides what a database contains -- it calls upstream's `buildMemoryIndexStrictSchema`,
 * which is upstream's own DDL. Keeping a second copy of the schema here is exactly the
 * kind of drift this port exists to remove: two sources of truth, and the search layer
 * reading whichever one was written last.
 *
 * A database carrying the old tables opens fine and simply ignores them. They are left
 * on disk rather than dropped: `DROP TABLE` is not something an index open should do to a
 * file it did not create, and the tables are read by nothing.
 */
export function openIndexAt(
  file: string,
  log?: (message: string) => void,
): DatabaseSync | null {
  try {
    return initializeIndex(file, log);
  } catch (error) {
    log?.(`index open failed: ${file}: ${error instanceof Error ? error.message : String(error)}`);
    return null;
  }
}

function initializeIndex(file: string, log?: (message: string) => void): DatabaseSync {
  mkdirSync(path.dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  try {
    // Do not sleep inside DatabaseSync: the lock owner can need this event loop.
    db.exec("PRAGMA busy_timeout = 0");
    // WAL keeps a long search from blocking the writes that follow a capture.
    db.exec("PRAGMA journal_mode = WAL");
    // The declared cascades are what keeps orphaned chunk rows out; SQLite ignores them
    // unless asked. `memory_index_chunks_vec` and the FTS tables are virtual and cannot
    // cascade at all, which is why `clearSource` deletes those rows explicitly.
    db.exec("PRAGMA foreign_keys = ON");
    // Serialize schema inspection with migrations and seed writes, including
    // the check-then-ALTER of the host-specific day column.
    db.exec("BEGIN IMMEDIATE");
    ensureMemoryIndexSchema(db, log);
    db.exec("COMMIT");
    return db;
  } catch (error) {
    // Closing also rolls back uncommitted schema changes before a retry.
    db.close();
    throw error;
  }
}

/** Retry only external SQLite writer contention, before registering tools. */
export async function openStartupIndex(file: string, log: (message: string) => void, budgetMs = 5000): Promise<DatabaseSync | null> {
  const deadline = performance.now() + budgetMs;
  let retries = 0;
  for (;;) {
    try {
      const db = initializeIndex(file, log);
      if (retries) log(`index open recovered after ${retries} busy retries`);
      return db;
    } catch (error) {
      const code = (error as { errcode?: number })?.errcode;
      const remaining = deadline - performance.now();
      // SQLite extended result codes retain their primary code in the low byte.
      if (typeof code !== "number" || (code & 255) !== 5 || remaining <= 0) {
        log(`index open failed: ${file} (${retries} busy retries): ${error instanceof Error ? error.message : String(error)}`);
        return null;
      }
      const backoff = Math.min(250, 20 * 2 ** retries++);
      await delay(Math.min(remaining, backoff + Math.random() * 25));
    }
  }
}

/** What indexing one file did. */
export type DocumentIndex = {
  /** Units actually inserted. */
  readonly written: number;
  /**
   * True when this file is a byte-identical copy of another indexed document
   * and its units were skipped. The document row is still recorded, so pruning
   * still knows the file exists.
   */
  readonly mirrored: boolean;
};

/** The sha256 of a document's text, as lowercase hex. */
function contentHash(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

/**
 * openclaw's per-file classification, as `resolveMemoryPathClassification` returns it.

/**
 * openclaw's per-file classification, as `resolveMemoryPathClassification` returns it.
 * `sessionKind` and `observedAt` come from the write that produced the file; both are
 * absent when the file has no recorded provenance, which leaves the hit ineligible for
 * automatic injection -- the fail-closed default.
 */
export type DocumentProvenance = {
  readonly originClass: string;
  readonly sessionKind: string;
  readonly observedAt: number;
  readonly curatedRoot: boolean;
};

/** Insert or replace one document and its units. */
/**
 * Index one file. This is upstream's write path, whole.
 *
 * WHAT WAS REMOVED, AND WHY IT WAS EVER THERE
 *   This used to write `documents` / `units` / `units_fts` / `vectors` as well, as a dual
 *   write, while the readers still read those tables. Both halves are gone now: the readers
 *   read `memory_index_chunks`, and mem-plus's own tables have no reader left.
 *
 *   Two of the deleted behaviours were mem-plus inventions that the removal restores to
 *   upstream's shape rather than losing:
 *   - `holder` / `mirrored` suppression is gone. mem-plus picked one document to hold a set of
 *     bytes and gave the duplicate none. Upstream stores both and separates the corpora with
 *     the `source` column, which `filtersSql` filters on.
 *   - `marker` is gone. It existed to stop one capture being written twice, enforced by a
 *     unique index. Upstream's `clear(entry.path, source)` before the insert is the same
 *     guarantee, structurally.
 *
 * `contentHash` stays: upstream stores it too, in `memory_index_sources.hash`, and it is what
 * `pruneMissing` compares against to decide a file is unchanged.
 */
export function indexDocument(params: {
  db: DatabaseSync;
  file: string;
  root: IndexRoot;
  /** Unused on the upstream path; kept so callers do not have to change. */
  project?: string;
  text: string;
  bytes: number;
  mtime: number;
  /**
   * Omitted when the caller has no classifier available; the row then stores no
   * provenance and every hit from it reports `undefined`, so nothing it contains can
   * be injected automatically.
   */
  provenance?: DocumentProvenance;
  /**
   * The embedding model whose vectors these chunks may carry. Part of the row identity
   * upstream (`manager-source-index-kernel.ts:72`), so it must be the same string the embed
   * and search passes use. Omitted means `fts-only` (`memory-index-write.ts` NO_MODEL), which
   * is what a keyword-only install uses.
   */
  model?: string;
  publication?: PublicationHooks;
}): DocumentIndex {
  const { db, file, root, bytes, mtime } = params;
  // A reindex can finish an asynchronous read begun before forget. Fence the
  // synchronous publication itself, including restored copies with old keys.
  const text = root === "home" ? scrubForgottenMemoryContent(params.text,
    { home: memoryHomeDir(), relativePath: memoryRelativePath(file, root) }) : params.text;
  const hash = contentHash(text);
  const result = writeSourceChunks({
    db,
    relativePath: memoryRelativePath(file, root),
    source: sourceOf(root),
    content: text,
    hash,
    bytes,
    mtime,
    provenance: upstreamProvenance(params.provenance),
    publication: params.publication,
    ...(params.model ? { model: params.model } : {}),
  });
  return { written: result.written, mirrored: false };
}

/**
 * Drop indexed sources under `root` that are no longer present on disk.
 *
 * Over upstream's tables. The `present` set holds ABSOLUTE paths, because that is what the
 * scanner walks with, while the index stores memory-home-relative paths -- so each candidate
 * is relativised before it is compared. Getting this wrong is silent in one direction and
 * loud in the other: comparing an absolute path against a relative column matches nothing,
 * so every source would be pruned on the first scan.
 *
 * Removal goes through `clearSource`, which is upstream's own `(path, source)` clear and
 * which also deletes the vectors behind the chunks. A plain `DELETE FROM
 * memory_index_sources` would leave `memory_index_chunks` rows behind: the foreign keys are
 * declared, but `memory_index_chunks_vec` is a virtual table and cannot participate in a
 * cascade -- the same reason upstream's own comment notes FTS rows are removed explicitly.
 */
export function pruneMissing(params: {
  db: DatabaseSync;
  root: IndexRoot;
  present: ReadonlySet<string>;
}): string[] {
  const source = sourceOf(params.root);
  const indexed = params.db
    .prepare("SELECT path FROM memory_index_sources WHERE source = ?")
    .all(source) as { path: string }[];
  const presentRelative = new Set<string>();
  for (const absolute of params.present) {
    presentRelative.add(memoryRelativePath(absolute, params.root));
  }
  const removed: string[] = [];
  for (const row of indexed) {
    if (presentRelative.has(row.path)) continue;
    clearSource(params.db, row.path, source);
    removed.push(row.path);
  }
  return removed;
}

// --- FTS query construction ------------------------------------------------

/**
 * FTS5's own query operators, as bare words.
 *
 * Quoting makes them literals, which is the safe behaviour -- an unquoted `OR`
 * would restructure the query -- but it means `postgres OR mysql` asks for
 * documents containing the word "or", and prose is full of that word. The result
 * is a zero-hit search whose cause is invisible, so these are dropped instead.
 * The remaining terms are still ANDed, which the tool description states plainly.
 */
const FTS_OPERATORS = new Set(["and", "or", "not", "near"]);

/**
 * Quote a user query for FTS5.
 *
 * FTS5 is not a search engine: it has no implicit escaping, so a stray quote,
 * `*`, `NEAR(` or bare `-` is a syntax error and the whole query fails. Every
 * term is therefore reduced to alphanumerics and re-quoted, which turns a query
 * like `don't crash` into `don t crash` (an implicit AND, i.e. narrower) and
 * never into an error. CJK is unaffected: unicode61 emits one token per run of
 * ideographs, so a Chinese phrase matches as a phrase.
 */
export function toMatchExpression(query: string): string | null {
  const terms = query
    .replace(/[^\p{L}\p{N}_]+/gu, " ")
    .split(/\s+/)
    .filter((term) => term.length > 0)
    .filter((term) => !FTS_OPERATORS.has(term.toLowerCase()));
  if (terms.length === 0) return null;
  return terms.map((term) => `"${term}"`).join(" AND ");
}

type FilterSql = { readonly clause: string; readonly params: readonly SQLInputValue[] };

/** Use indexed evidence too: an old copy can outlive both its file and a failed purge. */
export function legacyFlushBlockedIndexPaths(db: DatabaseSync): Set<string> {
  const fence = readLegacyFlushReadFence(memoryHomeDir());
  const blocked = new Set(fence.paths);
  // Bound SQL parameters without bounding coverage. Match whole paths before any
  // candidate limit; the citation can live in a different chunk from the hit.
  // Prefilter paths by basename so Windows and JSON-escaped separators cannot
  // exclude a row before the shared full-path reference check below.
  for (let offset = 0; offset < fence.identities.length; offset += 128) {
    const identities = fence.identities.slice(offset, offset + 128);
    const where = identities.map(() => "(instr(text, ?) > 0 OR instr(text, ?) > 0 OR instr(text, ?) > 0)").join(" OR ");
    const rows = db.prepare(`SELECT path, text FROM memory_index_chunks WHERE source = 'memory' AND (${where})`)
      .all(...identities.flatMap(identity => [path.posix.basename(identity.canonicalPath), identity.legacyKey, identity.entryID])) as { path: string; text: string }[];
    for (const row of rows) {
      if (identities.some(identity => hasUnresolvedLegacyFlushReference(row.text, row.path, identity))) blocked.add(row.path);
    }
  }
  return blocked;
}

/**
 * The three filters that survive. `corpus` and `project` read columns upstream's
 * chunk tables actually have; `day` uses the snapshot message day or source day.
 *
 * `kind`, `entryType` and `tag` are gone. They were predicates on mem-plus's own `units`
 * columns; upstream's chunk table has no equivalent, and inventing one would be a
 * self-invented filter over self-invented data. The three that remain are the three
 * upstream's shape *can* express:
 *
 *   corpus   -> the `source` column, which is exactly what upstream's own `sourceFilter`
 *               filters on (`manager-search.ts:230`, `where("chunk.source", "=", "memory")`).
 *   project  -> the directory slug under `memory/`. This host's on-disk layout, not an
 *               upstream concept, so it is a path predicate. The slug is escaped as a LIKE
 *               pattern because a project directory name can contain `_`, which is a LIKE
 *               wildcard -- without the escape, project `a_b` would also match `aXb`.
 *   day      -> For ordinary files the `day` column on `memory_index_sources`, written at index time by
 *               `dayOf` (`memory-index-schema.ts`), which accepts both shapes upstream's
 *               `DAILY_MEMORY_FILENAME_RE` names day files in: `YYYY-MM-DD.md` and
 *               `YYYY-MM-DD-<topic>.md`. ISO dates order lexicographically, so the
 *               comparison is a plain `>=`/`<=` on that column, joined by path and
 *               source. A fixed `substr(path, -13, 10)` could not express the suffixed
 *               shape -- with a topic suffix the date sits at a variable distance from
 *               the end of the path -- and it hid 576 of the 637 indexed chunks from
 *               every date filter on the 0.3.4 install (measured 2026-11-07).
 *
 * EXCLUDING UNDATED FILES IS LOAD-BEARING, AND A PROBE FOUND IT
 *   Without a gate, `substr('MEMORY.md', -13, 10)` is the whole string `MEMORY.md` -- only 9
 *   characters exist -- and `'MEMORY.md' >= '2026-11-01'` is TRUE, because `'M'` (0x4D)
 *   sorts above `'2'` (0x32). So every curated file, the ones with no date at all, passed
 *   every `since` and `until` filter ever asked for. A date filter that silently admits
 *   undated content is worse than no filter: the result looks filtered and is not.
 *
 *   The gate moved but did not go away: `dayOf` returns null for an undated name and the
 *   sources row stores `''`, which sorts below every ISO date. A lower bound rejects
 *   it naturally; an upper bound must explicitly exclude it when used alone.
 *   Snapshots use the chunk's projected local day. Header, unknown time and
 *   old mixed-day chunks stay available only to searches without a date filter.
 *
 * `currentProjectOnly` keeps the old semantics: this project's files plus the global ones
 * at the memory-home root, which are not under `memory/` and so carry no slug.
 */
function curatedHash(db: DatabaseSync): string | null {
  const row = db.prepare("SELECT hash FROM memory_index_sources WHERE source = 'memory' AND path = 'MEMORY.md'").get();
  return typeof row?.hash === "string" ? row.hash : null;
}

// During a rolling rescan an old transcript has no roles. Its indexed first
// line identifies the entire source, including chunks far past the heading.
function legacyTranscript(alias: string) {
  return `EXISTS (SELECT 1 FROM memory_index_chunks header
    WHERE header.path = ${alias}.path AND header.source = 'memory' AND header.start_line = 1
      AND header.text GLOB '<!-- mem-plus-session:* -->*')`;
}

function indexedRole(alias: string) {
  return `COALESCE((SELECT role.value FROM memory_index_meta role WHERE role.key = 'mem-plus-role:' || ${alias}.id),
    CASE WHEN ${alias}.source = 'memory' AND ${alias}.path GLOB 'memory/*/????-??-??-*.md'
      AND ${legacyTranscript(alias)} THEN 'unclassified' ELSE '' END)`;
}

function curatedWindow(db: DatabaseSync, scope: NonNullable<SearchFilters["curatedScope"]>) {
  const rows = db.prepare(`SELECT id, start_line AS startLine, end_line AS endLine
    FROM memory_index_chunks WHERE source = 'memory' AND path = 'MEMORY.md' ORDER BY start_line`).all() as
    { id: string; startLine: number; endLine: number }[];
  const ids = new Set<string>();
  const closed = { ids, hash: null, excluded: rows.length, copies: [] as string[] };
  if (!rows.length && !scope.automatic) return closed;
  let content: string;
  try {
    content = readFileSync(path.join(memoryHomeDir(), "MEMORY.md"), "utf8");
  } catch {
    return closed;
  }
  const hash = contentHash(content);
  if (scope.automatic) closed.copies = preferenceCopies(content);
  if (hash !== curatedHash(db)) return closed;
  // A marker can be several fragments away. Merge adjacent visible entries so
  // even older chunks spanning entries must fit entirely inside a visible run.
  const ranges: { startLine: number; endLine: number }[] = [];
  for (const entry of visibleCuratedEntries(splitCuratedMarkdownEntries(content), scope.keys, scope.workspaceDir)) {
    if (scope.automatic && !preferenceEntryAllowed(entry, hash, scope.preferences)) continue;
    const last = ranges.at(-1);
    if (last && last.endLine + 1 === entry.startLine) last.endLine = entry.endLine;
    else ranges.push({ startLine: entry.startLine, endLine: entry.endLine });
  }
  let index = 0;
  for (const row of rows) {
    while (ranges[index] && ranges[index]!.endLine < row.startLine) index++;
    const range = ranges[index];
    if (range && row.startLine >= range.startLine && row.endLine >= row.startLine && row.endLine <= range.endLine) ids.add(row.id);
  }
  return { ids, hash, excluded: rows.length - ids.size, copies: closed.copies };
}

function filtersSql(
  db: DatabaseSync,
  filters: SearchFilters,
  prefix: string,
  currentProject?: string,
  dailySupplementProject?: string,
): FilterSql {
  const parts: string[] = [];
  const params: SQLInputValue[] = [];

  for (const blocked of legacyFlushBlockedIndexPaths(db)) {
    parts.push(`(${prefix}.source != 'memory' OR ${prefix}.path != ?)`);
    params.push(blocked);
  }

  // Corpus first and unconditionally: it is the one filter that decides which
  // half of the corpus a query may see at all, so it must not be skipped by the
  // project branch below.
  if (filters.corpus === "memory") parts.push(`${prefix}.source = 'memory'`);
  else if (filters.corpus === "wiki") parts.push(`${prefix}.source = '${WIKI_SOURCE}'`);

  if (filters.library === "longTerm") parts.push(`${prefix}.path = 'MEMORY.md'`);
  if (filters.library === "daily") {
    // Trigram FTS5 pushes a bare GLOB into the virtual table even for the
    // UNINDEXED path column. Evaluate the filename pattern as a scalar instead.
    parts.push(`substr(${prefix}.path, 1) GLOB ?`);
    params.push(`memory/${filters.project}/????-??-??.md`);
  }
  if (dailySupplementProject) {
    const projectDir = `memory/${dailySupplementProject}/`;
    // A single-day supplement only admits ordinary dated notes. Discard
    // other basenames before the correlated transcript and metadata checks.
    if (filters.since && filters.since === filters.until) {
      parts.push(`instr(${prefix}.path, ?) = 1`);
      params.push(projectDir + filters.since);
    }
    // Use the indexed basename date (including suffixes), but only for files
    // directly under this project. Exclude transcript sources before FTS ranking:
    // one strict snapshot hit would prevent the broader daily keyword probes.
    parts.push(`${prefix}.source = 'memory'`, `instr(${prefix}.path, ?) = 1`,
      `instr(substr(${prefix}.path, length(?) + 1), '/') = 0`,
      `EXISTS (SELECT 1 FROM memory_index_sources s WHERE s.path = ${prefix}.path AND s.source = ${prefix}.source AND s.day <> '')`,
      `NOT ${legacyTranscript(prefix)}`);
    params.push(projectDir, projectDir);
  }

  if (filters.currentProjectOnly) {
    if (filters.curatedScope) {
      const visible = curatedWindow(db, filters.curatedScope);
      // A heading edit can change scope without changing a child's chunk id.
      parts.push(`(${prefix}.source != 'memory' OR ${prefix}.path != 'MEMORY.md' OR
        (${prefix}.id IN (SELECT value FROM json_each(?)) AND
         EXISTS (SELECT 1 FROM memory_index_sources WHERE source = 'memory' AND path = 'MEMORY.md' AND hash = ?)))`);
      params.push(JSON.stringify([...visible.ids]), visible.hash);
      if (filters.curatedScope.automatic) {
        parts.push(`${indexedRole(prefix)} NOT IN ('tool', 'unclassified')`);
        if (visible.copies?.length) {
          parts.push(`(${prefix}.path = 'MEMORY.md' OR NOT EXISTS (SELECT 1 FROM json_each(?) copy WHERE instr(${prefix}.text, copy.value) > 0))`);
          params.push(JSON.stringify(visible.copies));
        }
      }
    }
    if (currentProject) {
      // The global long-term memory lives at the memory-home root (`MEMORY.md`, `USER.md`,
      // wiki pages) and has no `memory/` segment, so it stays reachable from a
      // project-scoped search -- which is what the old `d.project = ''` half meant.
      parts.push(`(${prefix}.path NOT LIKE 'memory/%' OR ${prefix}.path LIKE ? ESCAPE '\\')`);
      params.push(`${escapeLike(`memory/${currentProject}/`)}%`);
    }
  } else if (filters.project) {
    parts.push(`${prefix}.path LIKE ? ESCAPE '\\'`);
    params.push(`${escapeLike(`memory/${filters.project}/`)}%`);
  }
  if (filters.since || filters.until) {
    // Both FTS tables and the vector scan must apply this before their LIMIT.
    // NULL from an older transcript must not fall back to its creation day.
    const day = `COALESCE(dc.snapshot_day, CASE WHEN ${indexedRole("dc")} = '' THEN ms.day END)`;
    parts.push(`EXISTS (SELECT 1 FROM memory_index_chunks dc JOIN memory_index_sources ms
      ON ms.path = dc.path AND ms.source = dc.source WHERE dc.id = ${prefix}.id
      AND ${day} BETWEEN ? AND ?)`);
    params.push(filters.since ?? "0000-01-01", filters.until ?? "9999-12-31");
  }
  return { clause: parts.length > 0 ? ` AND ${parts.join(" AND ")}` : "", params };
}

/** `_` and `%` are LIKE wildcards; a project slug may legitimately contain either. */
function escapeLike(value: string): string {
  return value.replaceAll("\\", "\\\\").replaceAll("%", "\\%").replaceAll("_", "\\_");
}

/** The directory slug under `memory/`, or "" for anything at the memory-home root. */
function projectOf(relativePath: string): string {
  const match = /^memory\/([^/]+)\//u.exec(relativePath);
  return match?.[1] ?? "";
}

/**
 * Columns only, no FROM. Each query supplies its own FROM/JOIN: an earlier
 * version inlined a constant that ended in `JOIN documents`, then appended a
 * second `FROM units_fts`, producing two FROM clauses. SQLite rejected the
 * statement, and the `catch` around it turned a broken query into "0 results"
 * -- indistinguishable from a genuine miss.
 *
 * These six are upstream's own chunk columns and no more. Upstream's primary keyword
 * loader selects exactly this set -- `manager-search.ts:348`:
 *
 *   SELECT id, path, source, start_line, end_line, text, <rank> AS rank
 *     FROM memory_index_chunks_fts
 *
 * `start_line` and `end_line` are the pair mem-plus never had: `rowToHit` used to
 * hard-code both to 0. They are selected here for the first time.
 *
 * `rank` is supplied by the caller, because FTS supplies it and a non-FTS reader does not.
 *
 * THE PREFIX IS THE TABLE NAME, NOT AN ALIAS, AND IT CANNOT BE AN ALIAS. Measured: with
 * `FROM memory_index_chunks_fts f`, every one of these fails with `no such column: f` --
 *
 *   f.source = 'memory'
 *   EXISTS (SELECT 1 FROM memory_index_chunks c WHERE c.id = f.id)
 *
 * including the trivial column reference in the same SELECT that names `f`. An FTS5 virtual
 * table does not register its alias, so the table name is the only way to qualify its
 * columns. That is why upstream writes `${params.ftsTable}` everywhere in
 * `manager-search.ts` and never binds an alias. This function took an alias on the first
 * attempt and every search returned zero hits while reporting only `text search failed`.
 *
 * The prefix is a parameter because the two lanes read different tables: the keyword lane
 * reads the FTS table, which carries all six columns UNINDEXED, while the vector lane reads
 * the chunk table directly -- a chunk with an embedding has no reason to lack an FTS row,
 * and a `LEFT JOIN` would only make its columns nullable.
 */
const hitColumns = (prefix: string): string => `
  ${prefix}.id AS id,
  ${prefix}.path AS path,
  ${prefix}.source AS source,
  ${prefix}.start_line AS start_line,
  ${prefix}.end_line AS end_line,
  ${prefix}.text AS text
`;

/** Upstream's FTS table name. Never alias it; see {@link hitColumns}. */
const CHUNK_FTS = "memory_index_chunks_fts";
/** Upstream's chunk table name. */
const CHUNKS = "memory_index_chunks";

/**
 * Upstream's `projectMemorySearchRow` plus `formatCitation`, transcribed.
 *
 * `manager-search-shared.ts` and `tools.citations.ts` are NOT vendored into this tree --
 * `extensions/memory-core/src/memory/` holds only `hybrid`, `importance`,
 * `keyword-query`, `manager-cpu-entrypoints`, `mmr`, `project-ranking`, `temporal-decay`
 * and `tokenize`. So these two are written out rather than called, which is the one
 * transcription in this read path and it is kept to the upstream text:
 *
 *   projectMemorySearchRow: { id, path, startLine, endLine, score,
 *                            snippet: truncateUtf16Safe(text, max), source }
 *   formatCitation:        startLine === endLine ? `path#L${start}`
 *                                          : `path#L${start}-L${end}`
 *
 * The recall metadata is NOT projected here. Upstream reads it in a second query --
 * `readMemoryRecallMetadata(db, ids)` -- because the FTS loader selects only six columns,
 * so this calls that rather than inventing a wider SELECT with two LEFT JOINs.
 */
const SNIPPET_MAX_CHARS = 600;

/** Upstream `tools.citations.ts:41`, verbatim. */
function formatCitation(hit: {
  readonly path: string;
  readonly startLine: number;
  readonly endLine: number;
}): string {
  const lineRange =
    hit.startLine === hit.endLine ? `#L${hit.startLine}` : `#L${hit.startLine}-L${hit.endLine}`;
  return `${hit.path}${lineRange}`;
}

type TextSearchParams = {
  db: DatabaseSync;
  query: string;
  filters: SearchFilters;
  limit: number;
  currentProject?: string;
  /** Receives a description when the statement itself fails. */
  onError?: (message: string) => void;
};

/** Ranked text search. */
export function searchText(params: TextSearchParams): SearchHit[] {
  return searchTextFiltered(params);
}

function searchTextFiltered(params: TextSearchParams, dailySupplementProject?: string): SearchHit[] {
  const match = toMatchExpression(params.query);
  if (!match) return [];
  const filter = filtersSql(params.db, params.filters, CHUNK_FTS, params.currentProject, dailySupplementProject);
  // Upstream's `liveChunkClause` (`manager-search.ts:332`) is kept: FTS rows are
  // maintained by triggers, and a row whose chunk has been cleared must not be
  // returned as a live hit.
  const sql = `
    SELECT ${hitColumns(CHUNK_FTS)},
           ${CHUNK_FTS}.rank AS rank
    FROM ${CHUNK_FTS}
    WHERE ${CHUNK_FTS} MATCH ?
      AND ${CHUNK_FTS}.rank MATCH 'bm25()'
      AND EXISTS (SELECT 1 FROM ${CHUNKS} c WHERE c.id = ${CHUNK_FTS}.id)${filter.clause}
    ORDER BY ${CHUNK_FTS}.rank
    LIMIT ?
  `;
  try {
    const rows = params.db.prepare(sql).all(match, ...filter.params, params.limit) as Record<
      string,
      unknown
    >[];
    // bm25() returns a negative number where more negative is better, and
    // openclaw's bm25RankToScore saturates it into [0, 1): r / (1 + r) where
    // r = -rank. That absolute, monotone map is what lets the 0.7 / 0.3 lane
    // weights mean anything -- an earlier version of this file fused by rank
    // (RRF) instead, which threw the magnitudes away and is not what openclaw
    // does.
    //
    // No column weights, deliberately: the old `units_fts` had a `heading` and a `tags`
    // column, and `bm25(units_fts, 0.0, 4.0, 3.0)` gave the body a weight of zero, so
    // only headings and tags scored. Upstream's chunk FTS indexes `text` alone and
    // weights it equally, which is what this statement does.
    return rowsToHits(params.db, rows).filter(hit => matchesDay(hit, params.filters)).map((hit) => ({
      ...hit,
      score: bm25RankToScore(hit.score),
      textScore: bm25RankToScore(hit.score),
    }));
  } catch (error) {
    // Never swallowed. A broken query that reports "no matches" is the worst
    // possible failure mode for a search tool: the model concludes the memory
    // does not exist and stops looking.
    params.onError?.(`text search failed: ${describe(error)}`);
    return [];
  }
}

/**
 * Chain §5 lane 1b: upstream `MemoryKeywordRetrieval.searchKeywordWithFallback`,
 * `resolveKeywordFallbackTerms` and the body-only part of `mergeKeywordSearchHits`.
 * Keep the six-probe cap and the guard that preserves already-matching keyword
 * queries. Use the vendored extractor rather than a host-specific stop-word list.
 *
 * Adapter seam: this index owns a synchronous body-only reader, not upstream's
 * worker/path-result manager. Every probe reuses that reader and its corpus,
 * project, date and live-chunk predicates; merging uses real chunk IDs and the
 * strongest existing BM25 score. This does not port path precedence, lexical
 * boosts or worker lifecycle, and does not replace any existing admission gate.
 * Apply only to standalone text mode: adding these relaxed candidates to the
 * hybrid lane regressed the fixed answer benchmark (8/10 to 7/10 at eight).
 * Hybrid keeps its strict lane until that relevance regression is resolved.
 */
function searchTextWithFallback(params: Parameters<typeof searchText>[0]): SearchHit[] {
  if (params.limit <= 0) return [];
  const strictQuery = toMatchExpression(params.query);
  if (!strictQuery) return [];
  const fullQueryResults = searchText(params);
  if (fullQueryResults.length >= params.limit) return fullQueryResults;

  const normalizedQuery = params.query.trim().toLowerCase();
  const fallbackTerms = extractKeywords(params.query, { ftsTokenizer: "unicode61" })
    .filter((term) => term !== normalizedQuery)
    .slice(0, 6);
  if (fallbackTerms.length === 0) return fullQueryResults;
  if (fullQueryResults.length > 0 &&
    strictQuery.toLowerCase() === toMatchExpression(fallbackTerms.join(" "))?.toLowerCase()) {
    return fullQueryResults;
  }

  const seen = new Map(fullQueryResults.map((hit) => [hit.chunkId, hit]));
  for (const term of fallbackTerms) {
    for (const hit of searchText({ ...params, query: term })) {
      const existing = seen.get(hit.chunkId);
      if (!existing || hit.score > existing.score) seen.set(hit.chunkId, hit);
    }
  }
  return [...seen.values()]
    .sort((left, right) => right.score - left.score ||
      left.path.localeCompare(right.path) || left.startLine - right.startLine ||
      left.chunkId.localeCompare(right.chunkId))
    .slice(0, params.limit);
}

function hasCjkFallback(db: DatabaseSync, query: string): boolean {
  if (!/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u.test(query)) return false;
  const row = db.prepare("SELECT sql FROM sqlite_schema WHERE type = 'table' AND name = ?")
    .get(CJK_FTS_TABLE) as { sql: string } | undefined;
  if (
    !row ||
    !/\bUSING\s+fts5\s*\(/iu.test(row.sql) ||
    !/\btokenize\s*=\s*(['"])trigram case_sensitive 0\1/iu.test(row.sql)
  ) {
    return false;
  }
  const columns = db.prepare("SELECT name FROM pragma_table_info(?) ORDER BY cid")
    .all(CJK_FTS_TABLE) as { name: string }[];
  return columns.map((column) => column.name).join(",") ===
    "text,id,path,source,model,start_line,end_line";
}

/**
 * Chain §5 lane 1b. Upstream searchKeywordWithFallback supplies the six ordered
 * probes, original ranking query, independent score maxima and ID-based merge.
 * Host divergences: an auxiliary trigram body reader repairs CJK whole-token
 * misses without changing canonical unicode61 scores; any successful full AND
 * query keeps its pool, a stronger guard than upstream's unchanged-expression
 * check. Fixed-corpus tests found that broadening an already successful full
 * query displaced correct results. Non-CJK searches retain the existing reader.
 * No path precedence or worker/lifecycle/admission contract is replaced here.
 */
function searchTextWithCjkFallback(params: TextSearchParams, expandHan = false, dailySupplementProject?: string): SearchHit[] {
  if (params.limit <= 0 || !toMatchExpression(params.query)) return [];
  const primary = searchTextFiltered(params, dailySupplementProject);
  if (primary.length > 0) return primary;
  const filter = filtersSql(params.db, params.filters, CJK_FTS_TABLE, params.currentProject, dailySupplementProject);
  const run = (query: string, boostFallbackRanking = false, hanOverlap?: "normal" | "empty") => searchKeyword({
    db: params.db, ftsTable: CJK_FTS_TABLE, query, ftsTokenizer: "trigram",
    limit: params.limit, snippetMaxChars: SNIPPET_MAX_CHARS,
    sourceFilter: { sql: filter.clause, params: filter.params },
    boostFallbackRanking, rankingQuery: params.query, hanOverlap,
  });
  try {
    const strict = run(params.query);
    const seen = new Map(strict.map((hit) => [hit.id, hit]));
    if (strict.length === 0) {
      const normalizedQuery = params.query.trim().toLowerCase();
      const terms = extractKeywords(params.query, { ftsTokenizer: "trigram" })
        .filter((term) => term !== normalizedQuery).slice(0, 6);
      // Each upstream reader consumes SQLite synchronously, including its Unicode
      // predicate. Bound fan-out and finish all probes before projecting metadata.
      // Do not yield between these reads: the current connection has no leased
      // worker generation, so a host-side forget must not interleave with probes.
      const merge = (hits: ReturnType<typeof run>) => {
        for (const hit of hits) {
          const existing = seen.get(hit.id);
          if (!existing) seen.set(hit.id, hit);
          else {
            existing.textScore = Math.max(existing.textScore, hit.textScore);
            existing.score = Math.max(existing.score, hit.score);
            if (hit.snippet.length > existing.snippet.length) existing.snippet = hit.snippet;
          }
        }
      };
      for (const term of terms) merge(run(term, true));
      if (expandHan && terms.some(term => /\p{Script=Han}{3}/u.test(term))) {
        try {
          merge(run(terms.join(" "), false, seen.size ? "normal" : "empty"));
        } catch (error) {
          params.onError?.(`Han overlap search failed: ${describe(error)}`);
        }
      }
    }
    const selected = [...seen.values()].sort((left, right) => right.score - left.score ||
      right.textScore - left.textScore || left.path.localeCompare(right.path) ||
      left.startLine - right.startLine || left.id.localeCompare(right.id)).slice(0, params.limit);
    const hits = rowsToHits(params.db, selected.map((hit) => ({
      id: hit.id, path: hit.path, source: hit.source, start_line: hit.startLine,
      end_line: hit.endLine, text: hit.snippet, rank: hit.score,
    })));
    return hits.map((hit, index) => ({ ...hit, textScore: selected[index]!.textScore }))
      .filter(hit => matchesDay(hit, params.filters));
  } catch (error) {
    params.onError?.(`CJK text search failed: ${describe(error)}`);
    return [];
  }
}

// Metadata binding is a separate read. A simultaneous heading edit can move
// an unchanged continuation to a different day after SQL selected its ID.
function matchesDay(hit: SearchHit, { since, until }: SearchFilters): boolean {
  return (!since && !until) || (!!hit.day && (!since || hit.day >= since) && (!until || hit.day <= until));
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Project one chunk row into a `SearchHit`, with the recall metadata merged in.
 *
 * TWO UPSTREAM CALLS, NOT A WIDER SELECT
 *   Upstream loads the six chunk columns in the keyword query (`manager-search.ts:348`)
 *   and then reads provenance and annotations in a second query keyed by id
 *   (`readMemoryRecallMetadata(db, ids)`, `memory-recall-metadata.ts:71`). That second call
 *   is made here rather than hand-rolled as two `LEFT JOIN`s, because it is already in the
 *   tree and it does three things a join would not: it validates `origin_class` and
 *   `session_kind` against the closed sets and yields `undefined` for anything else
 *   (`decodeChunkProvenance`, line 44), it omits `supersedesKey` when blank, and it
 *   `LEFT JOIN`s, so a chunk with no metadata row still comes back.
 *
 *   That last point is the security-relevant one: `provenance` stays `undefined` for an
 *   unclassified chunk, and `isAutomaticMemoryEntryEligible` fails closed on `undefined`.
 *   An absent row therefore cannot be promoted; a defaulted row could.
 *
 * `bindRecallSourceVersions` replaces the filename day for transcript chunks.
 *
 * ONE CALL FOR THE WHOLE RESULT SET
 *   `readMemoryRecallMetadata` takes the full id list and returns a `Map`, which is how its
 *   one caller uses it. Calling it per row would be a query per hit -- up to 200 for the
 *   hybrid keyword lane, where `topKPerLane` is 200. So the ids are collected first and the
 *   map is built once.
 */
function rowsToHits(db: DatabaseSync, rows: readonly Record<string, unknown>[]): SearchHit[] {
  const base = rows.map((row) => {
    const path = String(row["path"] ?? "");
    return {
      chunkId: String(row["id"] ?? ""),
      path,
      startLine: Number(row["start_line"] ?? 0),
      endLine: Number(row["end_line"] ?? 0),
      score: Number(row["rank"] ?? 0),
      snippet: truncateUtf16Safe(String(row["text"] ?? ""), SNIPPET_MAX_CHARS),
      source: String(row["source"] ?? "memory") as MemorySearchResult["source"],
      project: projectOf(path),
      day: dayOf(path),
    };
  });
  const metadata = readMemoryRecallMetadata(db, base.map((hit) => hit.chunkId));
  return bindRecallSourceVersions(db, base.map((hit) => {
    const row = metadata.get(hit.chunkId);
    return {
      ...hit,
      citation: formatCitation(hit),
      ...(row?.importance != null ? { importance: row.importance } : {}),
      ...(row?.triggers != null ? { triggers: row.triggers } : {}),
      ...(row?.project_key != null ? { projectKey: row.project_key } : {}),
      // Absent for an unclassified chunk, which is the fail-closed direction.
      ...(row?.provenance ? { provenance: row.provenance } : {}),
    };
  }));
}

/** Use existing indexed source/chunk hashes; never substitute today's file. */
function bindRecallSourceVersions(db: DatabaseSync, hits: SearchHit[]): SearchHit[] {
  const ids = [...new Set(hits.filter(hit => hit.source === "memory").map(hit => hit.chunkId))];
  const chunks = new Map<string, { path: string; startLine: number; endLine: number; text: string;
    hash: string; fileHash: string; snapshotDay: string | null; snapshotRole?: SearchHit["snapshotRole"] | "unclassified" }>();
  for (let offset = 0; offset < ids.length; offset += 128) {
    const batch = ids.slice(offset, offset + 128);
    const rows = db.prepare(`SELECT c.id, c.path, c.start_line AS startLine, c.end_line AS endLine,
      c.text, c.hash, s.hash AS fileHash, c.snapshot_day AS snapshotDay, ${indexedRole("c")} AS snapshotRole FROM memory_index_chunks c
      JOIN memory_index_sources s ON s.path = c.path AND s.source = c.source
      WHERE c.source = 'memory' AND c.id IN (${batch.map(() => "?").join(",")})`).all(...batch) as
      { id: string; path: string; startLine: number; endLine: number; text: string; hash: string; fileHash: string; snapshotDay: string | null }[];
    for (const row of rows) chunks.set(row.id, row);
  }
  return hits.map(hit => {
    const chunk = chunks.get(hit.chunkId);
    const role = chunk?.snapshotRole === "unclassified" ? "mixed" : chunk?.snapshotRole;
    const attributed: SearchHit = chunk && (role || chunk.snapshotDay !== null)
      ? { ...hit, snapshotRole: role || "mixed", day: chunk.snapshotDay || null } : hit;
    if (!chunk || chunk.path !== hit.path || chunk.startLine !== hit.startLine || chunk.endLine !== hit.endLine ||
        hit.snippet !== truncateUtf16Safe(chunk.text, SNIPPET_MAX_CHARS) ||
        createHash("sha256").update(chunk.text).digest("hex") !== chunk.hash) return attributed;
    const sourceVersion = createShortTermRecallSourceVersion(hit, chunk.fileHash);
    return sourceVersion ? { ...attributed, sourceVersion } : attributed;
  });
}

// --- trigger candidates ----------------------------------------------------

/**
 * Curated entries that carry trigger phrases -- the unscored half of
 * `resolveTriggerRecall`'s two queries.
 *
 * UPSTREAM: `MemorySearchManager.listTriggerCandidates({ activeProjectKeys })`,
 * called alongside a scored search so an entry that matches nothing lexically is
 * still a candidate when its trigger phrases match. This is that query.
 *
 * WHY THE ELIGIBILITY FILTERS ARE NOT HERE
 *   Upstream filters by `activeProjectKeys` in the manager and again in
 *   `isPromotedTrustedMemoryEntry`, and its provenance gate
 *   (`isAutomaticMemoryEntryEligible`) is part of that second predicate. The selector is
 *   where those checks decide, so they live there; this query only narrows to the memory
 *   source, which is what `sources: ["memory"]` does upstream.
 *
 * WHY THE BASENAME CHECK IS GONE
 *   It stood in for the provenance gate while the index carried no provenance. That gate
 *   is `isAutomaticMemoryEntryEligible`, called from the selector now that every hit
 *   reports `provenance`. The old check keyed on the file being `MEMORY.md`, which was
 *   a structural approximation of "curated tier"; the provenance class is the rule
 *   itself, and it also survives a day file that the parser mis-dispatched.
 *
 * The limit is optional and defaults to 512, clamped to `[1, 512]`, exactly as upstream's
 * `MemoryKeywordRetrieval.listTriggerCandidates` does -- and upstream's `trigger-recall.ts`
 * call site passes only `activeProjectKeys`, so 512 is what upstream actually runs. The
 * per-message candidate budget (`TRIGGER_CANDIDATE_LIMIT`) applies to the *scored* half,
 * which is a different query; this one is the curated tier, and a second cap here would
 * silently drop trigger phrases from entries the block budget would have admitted.
 */
export function listTriggerCandidates(params: {
  curatedScope?: SearchFilters["curatedScope"];
  db: DatabaseSync;
  limit?: number;
  onError?: (message: string) => void;
}): SearchHit[] {
  const limit = Math.max(1, Math.min(512, Math.floor(params.limit ?? 512)));
  try {
    // Upstream `readCuratedMemoryTriggerCandidates` (`memory-recall-metadata.ts:113`).
    // The predicate mem-plus wrote by hand here is upstream's, verbatim:
    //
    //   where("chunk.source", "=", "memory")
    //   where("chunk.path",   "in", ["MEMORY.md", "USER.md"])
    //   where("provenance.origin_class", "in", ["owner", "agent"])
    //   where("metadata.triggers", "is not", null)
    //
    // That third clause is the one mem-plus could not express: it INNER JOINs provenance, so
    // a curated chunk with no classification is not a candidate at all. mem-plus's query
    // selected on `d.root = 'home'`, which admitted unclassified content and relied on the
    // caller to gate it. Upstream puts the gate in the query.
    return readVisibleCuratedCandidates(
      params.db,
      limit,
      readLimit => readCuratedMemoryTriggerCandidates(params.db, readLimit),
      params.curatedScope,
    );
  } catch (error) {
    params.onError?.(describe(error));
    return [];
  }
}

/**
 * Curated entries that carry at least one `<!-- project: ... -->` annotation.
 *
 * UPSTREAM: `MemoryKeywordRetrieval.listCuratedProjectCandidates({ activeProjectKeys,
 * limit })` -- the same reader as {@link listTriggerCandidates} with `projectsOnly: true`,
 * which is what the project-memory bootstrap draws from. Upstream's default limit is 48
 * (clamped `[1, 512]`) and its call site passes 48 explicitly.
 *
 * "Projects only" means *annotated*: upstream's `buildProjectMemoryBootstrap` admits an
 * entry only when its `automaticRecall.projectKeys` is non-empty and every key is active,
 * so an unannotated curated entry is global and never arrives through here. That is why
 * this query requires `project_key IS NOT NULL` rather than filtering in the caller.
 */
export function listCuratedProjectCandidates(params: {
  workspaceDir?: string;
  db: DatabaseSync;
  limit?: number;
  /**
   * Upstream's second argument, and it is required: upstream returns `[]` when the list is
   * empty (`memory-recall-metadata.ts:134`), because an entry annotated with project keys can
   * only be recalled inside a project that is active. mem-plus's version had no such
   * argument and returned every annotated curated chunk, so the database was asked for rows
   * that were then discarded in JS.
   */
  activeProjectKeys: readonly string[];
  onError?: (message: string) => void;
}): SearchHit[] {
  const limit = Math.max(1, Math.min(512, Math.floor(params.limit ?? 48)));
  try {
    // Upstream `readCuratedProjectMemoryCandidates` (`memory-recall-metadata.ts:127`). It
    // returns `[]` when `activeProjectKeys` is empty, which is the fail-closed direction:
    // an entry annotated with project keys can only be recalled inside those projects.
    //
    // The signature change is real: upstream takes `activeProjectKeys` and does the
    // eligibility filtering itself, including keyset batching so foreign rows cannot starve
    // the window. mem-plus's version had no such argument and returned every annotated
    // curated chunk, leaving `buildProjectMemoryBootstrap` to filter in JS -- which it does,
    // but only after the database had already been asked for the wrong rows.
    return readVisibleCuratedCandidates(
      params.db,
      limit,
      readLimit => readCuratedProjectMemoryCandidates(params.db, readLimit, params.activeProjectKeys),
      { keys: params.activeProjectKeys, workspaceDir: params.workspaceDir },
    );
  } catch (error) {
    params.onError?.(describe(error));
    return [];
  }
}

/** Keep the upstream reader and fill its window after excluding fenced curated paths. */
function readVisibleCuratedCandidates(db: DatabaseSync, limit: number,
  read: (limit: number) => ReturnType<typeof readCuratedMemoryTriggerCandidates>,
  scope?: SearchFilters["curatedScope"]): SearchHit[] {
  const blocked = legacyFlushBlockedIndexPaths(db);
  const roots = ["MEMORY.md", "USER.md"].filter(relative => blocked.has(relative));
  // At most every chunk in an excluded root can consume an upstream slot. This
  // upper bound preserves the caller's window without forking upstream keysets.
  const hidden = roots.length ? (db.prepare(`SELECT count(*) AS n FROM memory_index_chunks
    WHERE source = 'memory' AND path IN (${roots.map(() => "?").join(",")})`).get(...roots) as { n: number }).n : 0;
  const visible = scope && curatedWindow(db, scope);
  const hits = curatedRowsToHits(db, read(limit + hidden + (visible?.excluded ?? 0)));
  const current = visible && visible.hash === curatedHash(db);
  return hits.filter(hit => !blocked.has(hit.path) && (!visible || hit.path !== "MEMORY.md" ||
    (current && visible.ids.has(hit.chunkId)))).slice(0, limit);
}

/**
 * Upstream's curated-candidate rows are snake_case and already carry provenance, so they do
 * not go through {@link rowsToHits} -- that path exists for the six-column FTS shape and
 * would re-read the metadata this query just joined.
 */
function curatedRowsToHits(
  db: DatabaseSync,
  rows: readonly {
    id: string;
    path: string;
    source: string;
    start_line: number;
    end_line: number;
    text: string;
    importance: number | null;
    triggers: string | null;
    project_key: string | null;
    origin_class: unknown;
    session_kind: unknown;
    observed_at: unknown;
    supersedes_key: unknown;
  }[],
): SearchHit[] {
  void db;
  return rows.map((row) => {
    const hit = {
      chunkId: row.id,
      path: row.path,
      startLine: row.start_line,
      endLine: row.end_line,
      score: 0,
      snippet: truncateUtf16Safe(row.text, SNIPPET_MAX_CHARS),
      source: row.source as MemorySearchResult["source"],
      project: projectOf(row.path),
      day: dayOf(row.path),
    };
    return {
      ...hit,
      citation: formatCitation(hit),
      ...(row.importance != null ? { importance: row.importance } : {}),
      ...(row.triggers != null ? { triggers: row.triggers } : {}),
      ...(row.project_key != null ? { projectKey: row.project_key } : {}),
      ...(row.origin_class != null && row.session_kind != null && row.observed_at != null
        ? {
            provenance: {
              originClass: row.origin_class as MemoryEntryProvenance["originClass"],
              sessionKind: row.session_kind as MemoryEntryProvenance["sessionKind"],
              observedAt: row.observed_at as number,
              ...(typeof row.supersedes_key === "string" && row.supersedes_key.trim()
                ? { supersedesKey: row.supersedes_key }
                : {}),
            } satisfies MemoryEntryProvenance,
          }
        : {}),
    };
  });
}

// --- vectors ---------------------------------------------------------------

/**
 * Write an embedding onto the chunk row.
 *
 * Upstream stores it in `memory_index_chunks.embedding` (`manager-chunk-writer.ts:48`) and
 * mirrors it into the `memory_index_chunks_vec` virtual table when sqlite-vec is loaded.
 * mem-plus had a `vectors(unit_id, dim, vec)` table of its own; this is that table, gone.
 *
 * A row's identity includes `model` (see `memory-index-write.ts`), so writing here without a
 * model argument would store a vector that the next reindex with a model present re-ids and
 * discards. `model` is therefore required rather than defaulted to "".
 */
export function storeVector(params: {
  db: DatabaseSync;
  chunkId: string;
  model: string;
  vector: readonly number[];
}): void {
  params.db
    .prepare("UPDATE memory_index_chunks SET embedding = ? WHERE id = ? AND model = ?")
    .run(encodeMemoryEmbedding(requireVector(params.vector)), params.chunkId, params.model);
}

/**
 * Chunks with no embedding yet.
 *
 * "No embedding" IS NOT NULL -- upstream declares the column `embedding BLOB NOT NULL` in a
 * `STRICT` table (`memory-schema-base.ts`), so an absent vector is a ZERO-LENGTH BLOB, which
 * is what `encodeMemoryEmbedding([])` returns and what `chunkEmbeddingColumn` writes when the
 * caller has no provider. A `WHERE embedding IS NULL` predicate here would match nothing and
 * silently report the whole index as embedded; that is what the first version of this
 * function did, and it is why the DDL was read rather than assumed.
 *
 * The `model` test is upstream's own, and it is the reliable signal:
 * `manager-sync-base.ts:330` decides whether the index holds semantic chunks with
 * `SELECT 1 FROM memory_index_chunks WHERE model != 'fts-only'`. A row is semantic because it
 * was written by a provider, not because its blob happens to be non-empty.
 */
export function chunksMissingVectors(
  db: DatabaseSync,
  model: string,
  limit: number,
  paths?: readonly string[],
  automatic = false,
  restoredIds?: ReadonlyMap<string, string>,
): { id: string; text: string }[] {
  if (paths && paths.length === 0) return [];
  if (automatic && paths) {
    // The scheduler queues least to most recently written. Give each file
    // one turn before taking a second fragment from a long daily note.
    // Sort keys only; fetch potentially large text after choosing the batch.
    const queued = [...new Set(paths)];
    // A restored ticket covers one chunk only, never older gaps in that file.
    return db.prepare(`WITH queued(path, recency, restored_id) AS (
        VALUES ${queued.map((_, i) => `(?, ${i}, ?)`).join(", ")}
      ), ranked AS (
        SELECT c.chunk_rowid, q.recency, row_number() OVER (
          PARTITION BY c.path ORDER BY c.end_line DESC, c.start_line DESC, c.chunk_rowid DESC
        ) AS turn
        FROM memory_index_chunks c JOIN queued q ON q.path = c.path
        WHERE c.source = ? AND c.model = ? AND length(c.embedding) = 0
          AND (q.restored_id IS NULL OR q.restored_id = c.id)
      ), chosen AS (
        SELECT * FROM ranked ORDER BY turn, recency DESC LIMIT ?
      ) SELECT c.id, c.text FROM chosen JOIN memory_index_chunks c USING (chunk_rowid)
        ORDER BY chosen.turn, chosen.recency DESC`)
      .all(...queued.flatMap(path => [path, restoredIds?.get(path) ?? null]), CURATED_SOURCE, model, limit) as { id: string; text: string }[];
  }
  const pathFilter =
    paths && paths.length > 0
      ? ` AND path IN (${paths.map(() => "?").join(", ")})`
      : "";
  return db
    .prepare(
      `SELECT id, text
         FROM memory_index_chunks
        WHERE length(embedding) = 0 AND model = ?${pathFilter}
        ORDER BY id
        LIMIT ?`,
    )
    .all(model, ...(paths ?? []), limit) as { id: string; text: string }[];
}

/**
 * How many chunks the vector lane could actually score.
 *
 * DIVERGES FROM UPSTREAM'S `hasSemanticChunks`, and the reason is a state upstream cannot be
 * in. Upstream tests `WHERE model != 'fts-only'` (`manager-sync-base.ts:330`): a chunk
 * written by a provider always has its embedding in the same pass, because upstream computes
 * embeddings inside the reindex (`enforceEmbeddingMaxInputTokens(provider, baseChunks, ...)`
 * and `prepareChunks`, `manager-index-preparation.ts:79`), so the two conditions coincide.
 *
 * mem-plus's embedding is a separate budgeted pass (`embedMissing`, one tool call at a time).
 * So a chunk can legitimately carry the provider's `model` while its `embedding` blob is
 * still empty, between a reindex and the embed call. Counting on `model` would report those
 * as vector-searchable, and `describeMissingVectors` -- whose whole job is to tell the model
 * "semantic search is not active yet" -- would stay silent while every `vector` and `hybrid`
 * query returned nothing. Counting the blob is what the question actually is.
 */
export function vectorCount(db: DatabaseSync): number {
  return (
    db
      .prepare("SELECT COUNT(*) AS n FROM memory_index_chunks WHERE length(embedding) > 0")
      .get() as { n: number }
  ).n;
}

/**
 * 行上记的、既不是 `embedderId` 也不是 `fts-only` 的 model 串（去重）。
 *
 * 这些行是 **stale 向量**：它们的 embedding 由另一个推理引擎或模型算出，而
 * 向量 lane 只查 `model = 当前 embedderId`（`searchVector`），所以旧行既
 * 检索不到、也没人会补 —— 只有把它们按当前 embedderId 重写（reindex
 * 的 skip 键含 model，`memory-scan.ts` `unchangedSources`）再嵌入才能回来。
 * 换引擎必出 stale：2026-11-04 实测同一 GGUF 新旧引擎向量 cos 0.93–0.98
 * 不达 ≈1.0，不能当同一批向量用。
 *
 * `fts-only` 不算 stale：那是"本来就没有向量"的合法状态（embed 关闭、
 * 关键字-only 安装），保持手动 reindex 的修复语义。
 *
 * nightly tag 与 vulkan/cuda/cpu 后端不进行身份（2026-11-05 起，实测
 * cos≈1，见 `embedderIdFor`），所以翻 tag/切后端不再产出 stale——旧身份
 * 行由 `rewriteLegacyEmbedderModels` 一次性改写，不走重嵌。
 *
 * Chain: `docs/memory-chain.md` §2（行身份含 model）、§5（向量 lane 的
 * model 过滤）。
 */
export function staleEmbedderModels(db: DatabaseSync, embedderId: string): string[] {
  return (
    db
      .prepare("SELECT DISTINCT model FROM memory_index_chunks WHERE model NOT IN (?, 'fts-only')")
      .all(embedderId) as { model: string }[]
  ).map((row) => row.model);
}

/**
 * 把旧身份行一次性改写成当前身份，免掉"同一批向量白烧全量重嵌"。
 *
 * 只改写 `<当前embedderId>-...` 前缀的行（即同模型同引擎家族、只是带过
 * nightly tag / `-cuda` 后缀的旧串）；裸路径行（旧 node-llama-cpp 家族，
 * cos 0.93–0.98）与 `"unknown"` 行**故意不改**——那些向量真的不是同一批，
 * 该走一次真实重嵌。改写按 `DISTINCT model` 在 JS 里做前缀判断再逐个
 * `UPDATE ... WHERE model = ?`，不用 LIKE：路径里的 `_`（`bge-m3-Q8_0`）
 * 是 LIKE 通配符，会误配别的模型名。
 *
 * FTS 镜像与 revision 由 `memory_index_chunks` 上的触发器同步
 * （`..._fts_after_update`、`..._revision_after_update`），这里只碰主表。
 * 幂等：第二个进程/第二次进来 0 行可改。
 *
 * 时机：index 打开后、buildMemoryTools 与 repair 扫描之前（index.ts 调用
 * 点）——晚于 repair 扫描就来不及了，stale 会先被数出来。
 *
 * Chain: `docs/memory-chain.md` §2（行身份含 model）。
 */
export function rewriteLegacyEmbedderModels(db: DatabaseSync, embedderId: string): number {
  const models = db
    .prepare("SELECT DISTINCT model FROM memory_index_chunks WHERE model <> ? AND model <> 'fts-only'")
    .all(embedderId) as { model: string }[];
  const prefix = `${embedderId}-`;
  const update = db.prepare("UPDATE memory_index_chunks SET model = ? WHERE model = ?");
  let rewritten = 0;
  for (const row of models) {
    if (!row.model.startsWith(prefix)) continue;
    rewritten += (update.run(embedderId, row.model).changes as number) | 0;
  }
  return rewritten;
}

/**
 * `model` 名下还没向量的行数。判定与 `chunksMissingVectors` 同一条：
 * "没有向量" 是零长度 BLOB 而不是 NULL（`embedding BLOB NOT NULL`，
 * 见上面 `chunksMissingVectors` 的注释），所以条件是 `length(embedding) = 0`。
 * repair 用它复检进度，一次 `COUNT(*)` 比拉一窗 id 便宜。
 */
export function missingVectorCount(db: DatabaseSync, model: string): number {
  return (
    db
      .prepare("SELECT COUNT(*) AS n FROM memory_index_chunks WHERE length(embedding) = 0 AND model = ?")
      .get(model) as { n: number }
  ).n;
}

type SearchVectorParams = {
  db: DatabaseSync;
  query: readonly number[];
  filters: SearchFilters;
  limit: number;
  currentProject?: string;
  model: string;
  /** Candidates to consider before ranking; the whole corpus is scanned. */
  candidateLimit?: number;
};

/** Score the vector top-K and complete any requested keyword candidate scores. */
function searchVectorWithCandidates(
  params: SearchVectorParams & { includeChunkIds?: readonly string[] },
): { results: SearchHit[]; candidates: SearchHit[] } {
  if (!usableVector(params.query)) return { results: [], candidates: [] };
  const filter = filtersSql(params.db, params.filters, CHUNKS, params.currentProject);
  // Upstream's `searchChunksByEmbedding` fallback scan, over the same column it reads.
  const sql = `
    SELECT ${hitColumns(CHUNKS)},
           ${CHUNKS}.embedding AS embedding,
           0 AS rank
    FROM ${CHUNKS}
    WHERE length(${CHUNKS}.embedding) > 0
      AND ${CHUNKS}.model = ?${filter.clause}
    LIMIT ?
  `;
  const rows = params.db
    .prepare(sql)
    .all(params.model, ...filter.params, params.candidateLimit ?? 20_000) as Record<
      string,
      unknown
    >[];

  const scoreRows = (sourceRows: Record<string, unknown>[]) =>
    rowsToHits(params.db, sourceRows).map((hit, index) => {
      const stored = decodeMemoryEmbedding(sourceRows[index]!["embedding"] as Uint8Array);
      const score = usableVector(stored, params.query.length)
        ? cosineSimilarity(params.query as number[], stored) : 0;
      return { ...hit, score, vectorScore: score };
    }).filter(hit => matchesDay(hit, params.filters));
  // OpenClaw completes stored cosine scores for keyword-window chunks outside
  // the vector window. Its worker queries IDs directly; the host scan first
  // reuses rows already scored, then reads only missing IDs under the same filters.
  const scored = scoreRows(rows);
  const scoredIds = new Set(scored.map((hit) => hit.chunkId));
  const missingIds = [...new Set(params.includeChunkIds ?? [])].filter((id) => !scoredIds.has(id));
  const completedRows = missingIds.length === 0
    ? []
    : params.db.prepare(`
        SELECT ${hitColumns(CHUNKS)}, ${CHUNKS}.embedding AS embedding, 0 AS rank
        FROM ${CHUNKS}
        WHERE length(${CHUNKS}.embedding) > 0
          AND ${CHUNKS}.model = ?
          AND ${CHUNKS}.id IN (${missingIds.map(() => "?").join(", ")})${filter.clause}
      `).all(params.model, ...missingIds, ...filter.params) as Record<string, unknown>[];
  const completed = scoreRows(completedRows);
  const isRankable = (hit: SearchHit) => Number.isFinite(hit.score) && hit.score > 0;
  const rankedCandidates = scored
    .filter(isRankable)
    .sort((a, b) => b.score - a.score);
  const candidates = rankedCandidates.slice(0, params.limit);
  const candidateIds = new Set(candidates.map((hit) => hit.chunkId));
  const requestedIds = new Set(params.includeChunkIds ?? []);
  const ranked = [...scored, ...completed]
    // Negative cosine is possible for unrelated text; there is nothing to rank
    // against it, so it is dropped rather than shown as a weak match.
    .filter(isRankable)
    .sort((a, b) => b.score - a.score);
  const results = [
    ...candidates,
    ...ranked.filter((hit) => requestedIds.has(hit.chunkId) && !candidateIds.has(hit.chunkId)),
  ];
  return { results, candidates };
}

/**
 * Cosine similarity over `memory_index_chunks.embedding`, honouring the same filters.
 *
 * Scored with upstream's `cosineSimilarity` (`embedding-vector.ts:42`) rather than the
 * hand-written dot-product loop this used to have, so the ranking is upstream's.
 */
export function searchVector(params: SearchVectorParams): SearchHit[] {
  return searchVectorWithCandidates(params).results;
}

/**
 * Ranking constants.
 *
 * These are transcribed, not tuned. `recall-verify.mjs` (the harness in
 * `~/Desktop/training`) pins each one and cites the PLAN.md line it came from --
 * TOP_K_PER_LANE=200 is PLAN:112, the 0.7/0.3 weights are the openclaw hybrid
 * split, HALF_LIFE_DAYS=30 is PLAN:114, MIN_SCORE=0.35 is PLAN:118 and
 * MMR_LAMBDA=0.7 is PLAN:122. Changing a number here means the spec moved.
 */
export const RANKING = {
  /** openclaw hybrid weights. Must sum to 1. */
  vectorWeight: 0.7,
  textWeight: 0.3,
  /** Candidates fetched per lane before fusion. */
  topKPerLane: 200,
  /**
   * Strict-recall floor. A keyword-only hit scores 0.3 * textScore, so a decent
   * one lands near 0.27 and falls under this. A keyword-window candidate can
   * also have a completed vector score below the floor. That is deliberate and is why
   * `selectHybridSearchResults` has the fallback below -- without it, plain text
   * search would return nothing at all.
   */
  minScore: 0.35,
  /** Temporal decay half-life, in days. */
  halfLifeDays: 30,
  /** Carbonell & Goldstein: 1 = pure relevance, 0 = pure diversity. */
  mmrLambda: 0.7,
} as const;

/**
 * Lane shapes for `mergeHybridResults`, inferred from its own signature.
 *
 * `hybrid.ts` does not export `HybridKeywordResult` / `HybridVectorResult`, and
 * re-declaring them here would be a second copy of openclaw's contract that can
 * drift. Deriving them from the function keeps one source of truth.
 */
type MergeParams = Parameters<typeof mergeHybridResults>[0];
type KeywordLane = NonNullable<MergeParams["keyword"]>[number];
type VectorLane = NonNullable<MergeParams["vector"]>[number];

/**
 * Fuse the text and vector lanes into a single ranking.
 *
 * This delegates to openclaw's `mergeHybridResults` + `selectHybridSearchResults`
 * rather than reimplementing fusion, because that pair encodes the whole tuned
 * pipeline in order: weighted hybrid score (0.7 vector / 0.3 text), importance
 * and project weighting for pre-decay eligibility, temporal decay, MMR ranking,
 * then the strict-recall floor with keyword-candidate fallback for spare capacity.
 *
 * Identity, read from the code rather than assumed:
 *
 *   - `mergeHybridResults` keys its lanes on `id` (`hybrid.ts:90`, `:114`) -- the chunk id,
 *     which is exactly what upstream passes. It does NOT key on a range, and an earlier
 *     comment here said it did; that was wrong.
 *   - Preserve chunk identity through selection and publication. Oversized lines can
 *     produce several chunks sharing a citation but carrying different metadata.
 *
 * An earlier version of this file fused by reciprocal rank instead. That was
 * wrong twice over: RRF is not what openclaw does, and by weighting ranks rather
 * than scores it discards exactly the magnitudes the 0.7/0.3 split exists to
 * weigh.
 */
export async function fuseRankings(params: {
  explicitHistory?: boolean;
  text: readonly SearchHit[];
  vector: readonly SearchHit[];
  /** Actual top-K vector window, excluding keyword candidates scored afterward. */
  vectorCandidates?: readonly SearchHit[];
  limit: number;
  /** Canonical repository keys, never the memory directory slug (§5 project scoping). */
  activeProjectKeys?: readonly string[];
  /** Indexed activity for explicitly identified session snapshots in the memory corpus. */
  sessionSourceMtimes?: ReadonlyMap<string, number | undefined>;
  memorySourceMtimes?: ReadonlyMap<string, number | undefined>;
  /**
   * Override for the temporal-decay half-life (companion-plan Phase 3 item 2,
   * `search.halfLifeDays` in config). Absent means upstream's 30 days
   * (`RANKING.halfLifeDays`, itself `memory-search.ts:122`).
   */
  halfLifeDays?: number;
  /** Test hook for the time-dependent decay. */
  nowMs?: number;
}): Promise<SearchHit[]> {
  const byId = new Map<string, SearchHit>();
  const keyword: KeywordLane[] = [];
  const vector: VectorLane[] = [];

  for (const hit of params.text) {
    byId.set(hit.chunkId, hit);
    keyword.push({
      id: hit.chunkId,
      path: hit.path,
      startLine: hit.startLine,
      endLine: hit.endLine,
      source: hit.source,
      snippet: hit.snippet,
      // The chunk's `<!-- project: ... -->` keys, not `hit.project`. `project` is the
      // directory slug -- it partitions `memory/<slug>/` on disk and has nothing to do
      // with openclaw's project identity, which is the repository's normalised `origin`
      // remote. Passing the slug here stamped curated entries with `mem-plus--83e5df`
      // while the injection gate compares against `github.com/...`, so every such entry
      // was annotated-and-never-active: dropped fail-closed, which hides a memory
      // permanently rather than merely scoping it.
      projectKey: hit.projectKey,
      importance: hit.importance,
      triggers: hit.triggers,
      // Chain §5: substring recall has zero BM25 confidence. Upstream's lexical
      // boost ranks candidates separately; it must not become public textScore.
      textScore: hit.textScore ?? hit.score,
      rankingScore: hit.score,
      hasBodyMatch: true,
      ...(hit.provenance ? { provenance: hit.provenance } : {}),
    });
  }
  for (const hit of params.vector) {
    byId.set(hit.chunkId, hit);
    vector.push({
      id: hit.chunkId,
      path: hit.path,
      startLine: hit.startLine,
      endLine: hit.endLine,
      source: hit.source,
      snippet: hit.snippet,
      projectKey: hit.projectKey,
      importance: hit.importance,
      triggers: hit.triggers,
      vectorScore: hit.score,
      ...(hit.provenance ? { provenance: hit.provenance } : {}),
    });
  }
  if (byId.size === 0) return [];

  const merged = await mergeHybridResults({
    preserveChunkId: true,
    vector,
    keyword,
    vectorWeight: RANKING.vectorWeight,
    textWeight: RANKING.textWeight,
    temporalDecay: {
      enabled: true,
      halfLifeDays: params.halfLifeDays ?? RANKING.halfLifeDays,
    },
    mmr: { enabled: true, lambda: RANKING.mmrLambda },
    // The current project ranks above other projects (x1.15) and below nothing
    // (x0.9). Cross-project search stays the default because the index is shared.
    activeProjectKeys: params.activeProjectKeys,
    // Chain §5.1b: dated notes use their filename; other non-evergreen memory
    // artifacts use indexed mtimes. Never resolve relative paths against the repo.
    // Snapshot headers opt into upstream's session-activity rule before daily dates.
    sessionSourceMtimes: params.sessionSourceMtimes,
    memorySourceMtimes: params.memorySourceMtimes,
    nowMs: params.nowMs,
  });
  // Only an explicit search may reserve the last slot for an older result.
  // Require agreement between the vector leader and the unique pre-decay
  // relevance leader. Leave ties, weak matches and single-result queries alone.
  const strict = merged.filter(row => row.eligibilityScore >= RANKING.minScore);
  const strictIds = new Set(strict.map(row => row.chunkId));
  let retainedId: string | undefined;
  if (params.explicitHistory && params.limit > 1 && strict.length > params.limit) {
    const leader = params.vectorCandidates?.[0];
    // The SQLite scan has no tie order. Include keyword-window completions
    // in the uniqueness check even though they cannot reserve a slot.
    const candidate = leader && params.vector.every(hit => hit.chunkId === leader.chunkId || hit.score < leader.score)
      && strict.slice(params.limit).find(row => row.chunkId === leader.chunkId);
    if (candidate && candidate.score < candidate.eligibilityScore &&
        strict.every(row => row === candidate || row.eligibilityScore < candidate.eligibilityScore)) {
      merged.splice(merged.indexOf(candidate), 1);
      merged.splice(merged.indexOf(strict[params.limit - 1]!), 0, candidate);
      retainedId = candidate.chunkId;
    }
  }
  const selected = selectHybridSearchResults({
    merged,
    keyword: params.text.slice(),
    vectorCandidates: (params.vectorCandidates ?? params.vector).slice(),
    maxResults: params.limit,
    minScore: RANKING.minScore,
  });

  return selected.flatMap((entry) => {
    const hit = entry.chunkId === undefined ? undefined : byId.get(entry.chunkId);
    if (!hit) return [];
    const hybridAdmission = hit.chunkId === retainedId ? "history" : strictIds.has(hit.chunkId) ? "strict" : "keyword";
    return [{ ...hit, ...entry, chunkId: hit.chunkId, source: hit.source, hybridAdmission }];
  });
}

/**
 * Chain §5 lane 1b; upstream `MemoryKeywordRetrieval.loadSourceMtimes` and
 * `temporal-decay.extractTimestamp`. Upstream sessions have a separate source;
 * OpenCode's Markdown snapshots share the memory corpus with daily notes. Only
 * the indexed first-line marker from `renderSessionSnapshot` selects session
 * activity. Keep corpus, provenance, filename dates and filters untouched.
 * Read the header independently of the retrieved body chunk, from the indexed
 * source. No filesystem reads, schema writes or reindex are needed.
 */
function readSearchSourceTimes(db: DatabaseSync, hits: readonly SearchHit[]): {
  sessionSourceMtimes: ReadonlyMap<string, number | undefined>;
  memorySourceMtimes: ReadonlyMap<string, number | undefined>;
} {
  const sessionSourceMtimes = new Map<string, number | undefined>();
  const memorySourceMtimes = new Map<string, number | undefined>();
  const paths = [...new Set(hits.filter((hit) => hit.source === "memory").map((hit) => hit.path))];
  if (paths.length === 0) return { sessionSourceMtimes, memorySourceMtimes };
  const rows = db.prepare(`
    SELECT s.path, s.mtime,
           (SELECT substr(c.text, 1, 200) FROM memory_index_chunks c
             WHERE c.path = s.path AND c.source = s.source AND c.start_line = 1
             LIMIT 1) AS header
      FROM memory_index_sources s
     WHERE s.source = 'memory' AND s.path IN (${paths.map(() => "?").join(", ")})
  `).all(...paths) as { path: string; mtime: number; header: string | null }[];
  for (const row of rows) {
    memorySourceMtimes.set(row.path, row.mtime);
    // Same bounded first-line grammar as memory_get's source inspection. A marker
    // quoted later in a note or carried by a wiki source is not a snapshot header.
    const firstLine = (row.header ?? "").split(/\r?\n/u, 1)[0] ?? "";
    if (/^<!-- mem-plus-session:[A-Za-z0-9_-]{1,160} -->$/u.test(firstLine)) {
      sessionSourceMtimes.set(row.path, row.mtime);
    }
  }
  return { sessionSourceMtimes, memorySourceMtimes };
}

// A field repeated verbatim on several days (e.g. successive checklists)
// can suppress the partial keyword lane. For a one-sided manual question,
// look for a unique short label on the requested day. Never displace a hit.
function boundaryNote(params: TextSearchParams, hits: readonly SearchHit[], project: string): SearchHit | undefined {
  const { since, until } = params.filters;
  const day = since ?? until;
  if (!day || (since && until) || hits.length < 2 || hits.length >= params.limit) return;
  const question = params.query.trim();
  const match = /^([a-zA-Z][a-zA-Z0-9_]{2,})[ \t]+(\p{Script=Han}{3,})[?？]$/u.exec(question);
  if (!match || FTS_OPERATORS.has(match[1]!.toLowerCase())) return;
  const field = question.slice(0, -1).toLowerCase();
  if (!hits.every(hit => hit.source === "memory" && hit.project === project && !hit.snapshotRole &&
      hit.day && hit.day !== day && hit.snippet.toLowerCase().includes(field)) ||
      new Set(hits.map(hit => hit.day)).size < 2) return;

  // One bounded unicode61 lookup. Reject topic-only matches and truncated
  // candidate sets: a missing runner-up must not manufacture uniqueness.
  const topic = match[1]!.toLowerCase(), phrase = match[2]!;
  const maxCandidates = 8;
  const notes = searchTextFiltered({ ...params, query: topic, limit: maxCandidates + 1,
    filters: { ...params.filters, since: day, until: day } }, project);
  if (notes.length > maxCandidates) return;
  let candidate: SearchHit | undefined;
  const label = /(?:^|[\s。；;！？!?])([a-zA-Z][a-zA-Z0-9_]*)[ \t]+(\p{Script=Han}{2,})[：:；;][ \t]*(?=[\p{L}\p{N}])/gu;
  for (const hit of notes) {
    if (hit.snapshotRole || hit.day !== day || hit.project !== project) continue;
    // A clipped snippet could hide a second label. UTF-16 truncation may
    // stop one code unit early at a surrogate pair.
    if (hit.snippet.length >= SNIPPET_MAX_CHARS - 1) return;
    for (const pair of hit.snippet.matchAll(label)) {
      if (pair[1]!.toLowerCase() !== topic || pair[2] === phrase || !phrase.startsWith(pair[2]!)) continue;
      if (candidate) return;
      candidate = hit;
    }
  }
  return candidate && { ...candidate, boundaryMatch: true };
}

export function search(params: {
  explicitHistory?: boolean;
  /** Opt in only for manual text retrieval with an explicit date. */
  allowBoundaryNote?: boolean;
  db: DatabaseSync;
  query: string;
  mode: SearchMode;
  filters: SearchFilters;
  limit: number;
  currentProject?: string;
  /** Separate from currentProject, which only selects the on-disk directory. */
  activeProjectKeys?: readonly string[];
  /** Required for `vector` and `hybrid`; omitted for `text`. */
  queryVector?: readonly number[];
  /**
   * The embedding model whose vectors the vector lane may read.
   *
   * Required rather than optional because `model` is part of a chunk's row identity: a
   * vector computed by `bge-m3` is meaningless under a different model, so the vector lane
   * has to be told which model's rows it is allowed to score against. Upstream does the same
   * thing with `buildMemoryModelFilter(column, models)`
   * (`manager-search-shared.ts:31`) and resolves aliases before querying
   * (`manager-search-vector.ts:19`).
   */
  model: string;
  onError?: (message: string) => void;
  /** Forwarded to the fusion's temporal decay; absent keeps upstream's 30 days. */
  halfLifeDays?: number;
  /** Test hook for the time-dependent decay. */
  nowMs?: number;
}): Promise<SearchHit[]> {
  if (params.mode === "text") {
    // Plain text search is already a single lane, so it keeps the caller's limit
    // and is not subject to the hybrid floor: the user asked for text matches,
    // not "the best text match".
    if (!hasCjkFallback(params.db, params.query)) return Promise.resolve(searchTextWithFallback(params));
    const hits = searchTextWithCjkFallback(params, true);
    const { filters } = params;
    const project = filters.currentProjectOnly ? params.currentProject : filters.project;
    const first = hits[0];
    if (params.allowBoundaryNote && project && filters.corpus === "memory" && !filters.library && !filters.curatedScope?.automatic) {
      const note = boundaryNote(params, hits, project);
      if (note) hits.push(note);
    }
    // Transcripts quoting the whole question can make strict AND succeed
    // before fallback even looks for the answer. Tool output can also contain
    // partial copies across chunk boundaries. Preserve the first hit and all
    // existing rows; use one spare slot, never broaden automatic recall.
    if (first?.snapshotRole && project && filters.corpus === "memory" && !filters.library &&
        !filters.curatedScope?.automatic && hits.length < params.limit &&
        params.query.length >= 12 && /[?？]\s*$/u.test(params.query) &&
        hits.every(h => h.snapshotRole && h.source === "memory" && h.project === project)) {
      const echo = params.db.prepare("SELECT 1 FROM memory_index_chunks WHERE id = ? AND instr(text, ?) > 0");
      const question = params.query.trim();
      const quoted = (h: SearchHit) => !!echo.get(h.chunkId, question);
      // Partial tool copies remain sufficient only within one transcript.
      const oneToolTranscript = hits.every(h => h.path === first.path && h.snapshotRole === "tool");
      if (oneToolTranscript ? hits.some(quoted) : hits.every(quoted)) {
        const daily = searchTextWithCjkFallback({ ...params, limit: Math.min(params.limit, 8) }, true, project);
        const originalPaths = new Set(hits.map(h => h.path));
        const alternative = daily.find(h => !h.snapshotRole && !originalPaths.has(h.path));
        if (alternative) hits.splice(1, 0, alternative);
      }
    }
    return Promise.resolve(hits);
  }
  if (!params.queryVector) return Promise.resolve([]);
  if (params.mode === "vector") {
    return Promise.resolve(
      searchVector({ ...params, db: params.db, query: params.queryVector }),
    );
  }
  // TOP_K_PER_LANE: both lanes are fetched wide, because the fusion weights
  // reward depth -- a hit ranked 150th by text can still win on the vector lane.
  const textParams = { ...params, db: params.db, limit: RANKING.topKPerLane };
  // Historical unicode61 fallback above remains text-only. CJK has its own
  // strict-first reader; preserve raw BM25 and private ranking signals in fusion.
  const text = hasCjkFallback(params.db, params.query)
    ? searchTextWithCjkFallback(textParams)
    : searchText(textParams);
  const vectorSearch = searchVectorWithCandidates({
    ...params,
    db: params.db,
    query: params.queryVector,
    limit: RANKING.topKPerLane,
    includeChunkIds: text.map((hit) => hit.chunkId),
  });
  return fuseRankings({
    explicitHistory: params.explicitHistory && !params.filters.curatedScope?.automatic,
    text,
    vector: vectorSearch.results,
    vectorCandidates: vectorSearch.candidates,
    limit: params.limit,
    activeProjectKeys: params.activeProjectKeys,
    ...readSearchSourceTimes(params.db, [...text, ...vectorSearch.results]),
    halfLifeDays: params.halfLifeDays,
    nowMs: params.nowMs,
  }).then(hits => {
    // Fusion yields during temporal decay. Forget or a scoped heading edit can
    // commit while candidates are held outside the database. A heading edit
    // preserves child chunk IDs, so liveness alone cannot authorize publication.
    const blocked = legacyFlushBlockedIndexPaths(params.db);
    const visible = params.filters.currentProjectOnly && params.filters.curatedScope &&
      (params.filters.curatedScope.automatic || hits.some(hit => hit.source === "memory" && hit.path === "MEMORY.md"))
      ? curatedWindow(params.db, params.filters.curatedScope) : undefined;
    const current = visible && visible.hash === curatedHash(params.db);
    const live = params.db.prepare(`SELECT c.text, c.snapshot_day, m.value AS role FROM memory_index_chunks c
      LEFT JOIN memory_index_meta m ON m.key = 'mem-plus-role:' || c.id WHERE c.id = ? AND c.path = ? AND c.source = ?`);
    const stillVisible = (hit: SearchHit) => {
      const row = live.get(hit.chunkId, hit.path, hit.source);
      if (!row) return false;
      if ((params.filters.since || params.filters.until) &&
          (row.snapshot_day !== null || row.role || hit.snapshotRole) && row.snapshot_day !== hit.day) return false;
      if (!params.filters.curatedScope?.automatic || hit.path === "MEMORY.md") return true;
      return (row.role ?? undefined) === hit.snapshotRole && row.role !== "tool" &&
        !visible?.copies.some(copy => String(row.text).includes(copy));
    };
    return hits.filter(hit => (hit.source !== "memory" || !blocked.has(hit.path)) &&
      (!visible || hit.source !== "memory" || hit.path !== "MEMORY.md" || (current && visible.ids.has(hit.chunkId))) &&
      stillVisible(hit));
  });
}


export function indexStats(db: DatabaseSync): IndexStats {
  const count = (sql: string): number => (db.prepare(sql).get() as { n: number }).n;
  let bytes = 0;
  try {
    bytes = statSync(indexPath()).size;
  } catch {
    // The database may not exist yet; a missing file is a size of zero, not an
    // error worth propagating into a tool result.
    bytes = 0;
  }
  return {
    // Upstream's own tables. `documents`/`units`/`vectors` were mem-plus's; they are gone.
    sources: count("SELECT COUNT(*) AS n FROM memory_index_sources"),
    chunks: count("SELECT COUNT(*) AS n FROM memory_index_chunks"),
    vectors: vectorCount(db),
    bytes,
  };
}

/**
 * Retention: keep the index bounded (D4).
 */
/**
 * Retention: keep the index bounded (D4).
 *
 * Real policy beyond the skeleton: episodic daily sources are evicted oldest-first
 * by (importance, mtime), curated files and wiki are never touched, and evicted
 * source files are moved into `memory/archive/` rather than deleted so the
 * "No hidden state / index rebuildable" contract survives (Phase 4 archive).
 *
 * Chain: docs/memory-chain.md §11 #114612 (unbounded index) and companion-plan
 * §4 (archive, not delete).
 */
export function pruneIndexRetention(
  db: DatabaseSync,
  maxChunks: number,
  memoryHome: string = memoryHomeDir(),
  onRefusal?: (relativePath: string, code: string) => void,
): number {
  const total = (db.prepare("SELECT COUNT(*) AS n FROM memory_index_chunks").get() as { n: number }).n;
  if (total <= maxChunks) return 0;

  const curated = new Set(["MEMORY.md", "USER.md", "memory.md", "user.md"]);
  const sources = db
    .prepare(
      `SELECT s.path AS path, s.source AS source, s.mtime AS mtime,
              COUNT(c.id) AS chunks, MAX(m.importance) AS importance
         FROM memory_index_sources s
         LEFT JOIN memory_index_chunks c ON c.path = s.path AND c.source = s.source
         LEFT JOIN memory_index_chunk_recall_metadata m ON m.chunk_id = c.id
        WHERE s.source = 'memory'
        GROUP BY s.path, s.source`,
    )
    .all() as { path: string; source: string; mtime: number; chunks: number; importance: number | null }[];

  const candidates = sources.filter((src) => {
    if (curated.has(src.path)) return false;
    if (src.path.startsWith("archive/")) return false;
    // Only episodic daily sources are eligible: curated roots and DREAMS are
    // already excluded above; anything not under memory/<slug>/ is global core.
    if (!/^memory\/[^/\\:]+\/\d{4}-\d{2}-\d{2}[^/\\:]*\.md$/u.test(src.path)) return false;
    return true;
  });

  // Evict the least valuable first: low importance, then oldest mtime.
  candidates.sort((a, b) => {
    const ia = a.importance ?? 0;
    const ib = b.importance ?? 0;
    if (ia !== ib) return ia - ib;
    return a.mtime - b.mtime;
  });

  let current = total;
  let removed = 0;
  for (const src of candidates) {
    if (current <= maxChunks) break;
    const absolute = path.join(memoryHome, src.path);
    const archivePath = path.join(memoryHome, "archive", src.path);
    try {
      try {
        if (!lstatSync(absolute).isFile()) continue;
      } catch (error) {
        // Missing source file: index-only cleanup is still correct.
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        removed += clearSource(db, src.path, src.source as MemPlusSource);
        current -= src.chunks;
        continue;
      }
      const canonicalHome = realpathSync.native(memoryHome);
      const assertPath = (file: string, allowMissing = false): void => {
        const relative = path.relative(path.resolve(memoryHome), path.resolve(file));
        if (relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
          throw Object.assign(new Error("Unsafe archive path"), { code: "UNSAFE_PATH" });
        }
        // Check every managed ancestor, including aliases that stay inside the
        // home: one project's directory must not redirect into another project.
        let current = canonicalHome;
        for (const part of relative.split(path.sep).filter(Boolean)) {
          current = path.join(current, part);
          try {
            if (lstatSync(current).isSymbolicLink()) {
              throw Object.assign(new Error("Unsafe archive alias"), { code: "UNSAFE_PATH" });
            }
          } catch (error) {
            if (!allowMissing || (error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
          }
        }
      };
      assertPath(absolute);
      // Validate an existing ancestor BEFORE mkdir: a junction must not even
      // create directories outside the memory home.
      assertPath(archivePath, true);
      const sourceInfo = lstatSync(absolute, { bigint: true });
      const before = readFileSync(absolute);
      mkdirSync(path.dirname(archivePath), { recursive: true });
      assertPath(archivePath, true);
      // Tencent deletes expired payloads; this capacity lane deliberately keeps
      // a recoverable copy. Publish a complete, fsynced sibling with an exclusive
      // hard link; rename could replace another archive on some platforms. A
      // crash can leave this managed .md staging file, which forget also scans.
      let staging: string | undefined;
      try {
        try {
          lstatSync(archivePath);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
          staging = path.join(path.dirname(archivePath), `.${path.basename(archivePath)}.${randomUUID()}.staging.md`);
          const fd = openSync(staging, "wx", 0o600);
          try {
            writeFileSync(fd, before);
            fsyncSync(fd);
          } finally { closeSync(fd); }
          try { linkSync(staging, archivePath); }
          catch (error) {
            // A peer may have won publication. Only identical regular content
            // can complete this retry; never overwrite or remove the winner.
            if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
          }
        }
      } finally {
        if (staging) unlinkSync(staging);
      }
      assertPath(absolute);
      assertPath(archivePath);
      if (!lstatSync(archivePath).isFile()) throw Object.assign(new Error("Archive is occupied"), { code: "EEXIST" });
      const hash = (content: Buffer): string => createHash("sha256").update(content).digest("hex");
      if (hash(before) !== hash(readFileSync(archivePath)) || hash(before) !== hash(readFileSync(absolute))) {
        throw Object.assign(new Error("Archive conflict or changed source"), { code: "CONTENT_CONFLICT" });
      }
      const currentInfo = lstatSync(absolute, { bigint: true });
      if (sourceInfo.ino !== currentInfo.ino || sourceInfo.dev !== currentInfo.dev ||
          sourceInfo.mtimeNs !== currentInfo.mtimeNs || sourceInfo.ctimeNs !== currentInfo.ctimeNs) {
        throw Object.assign(new Error("Memory source changed during archival"), { code: "SOURCE_CHANGED" });
      }
      unlinkSync(absolute);
    } catch (error) {
      // If the file cannot be moved, leave it indexed rather than silently
      // dropping rows that the next reconcile pass would just re-add.
      const code = (error as NodeJS.ErrnoException).code;
      onRefusal?.(src.path, code && /^[A-Z_]+$/u.test(code) ? code : "ARCHIVE_FAILED");
      continue;
    }
    removed += clearSource(db, src.path, src.source as MemPlusSource);
    current = (db.prepare("SELECT COUNT(*) AS n FROM memory_index_chunks").get() as { n: number }).n;
  }
  return removed;
}

export const INDEX_RETENTION_MAX_CHUNKS = 50_000;

// Finding memory files and keeping the index in step with them.
//
// WHY SCAN RATHER THAN TRACK
//   Every event that writes memory would have to remember to notify the index,
//   and any one of them forgetting leaves a file invisible to search with no
//   error anywhere -- the worst failure mode for a search tool. Scanning the one
//   known root is a few hundred `readdir` calls on a tree that grows by a file
//   a day, and it is correct regardless of who wrote what. Change detection
//   is by size and mtime, so the common case is a stat rather than a read.
//
// SCOPE IS THE MEMORY HOME
//   Every project's captures and snapshots live under one home
//   (`<state>/workspace`), so the home tree is the whole searchable corpus and
//   one index covers every project on the machine. Project identity comes from
//   the directory the file sits under, so a cross-project question ("what did I
//   do about the postgres migration?") is a single query.
import { readdir, readFile, stat } from "node:fs/promises";
import type { Dirent } from "node:fs";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { homeProjectSlug, memoryFile, MEMORY_DIR_NAME, memoryHomeDir } from "./paths.js";
import { indexDocument, memoryRelativePath, pruneMissing, type DocumentProvenance, type IndexRoot } from "./memory-index.js";
import {
  clearMemoryArtifactProvenance,
  readMemoryArtifactProvenance,
} from "./memory-artifact-provenance.js";
import { resolveMemoryPathClassification } from "./memory-path-provenance.js";
import { sourceOf } from "./memory-corpus.js";
import { chunkingIdentity, chunkingMetadataKey } from "./memory-chunking.js";
import { sha256Hex } from "../../packages/normalization-core/src/node-crypto.js";
import { withMemoryWorkspaceLock } from "../../extensions/memory-core/src/memory-workspace-lock.js";
import { fileVersion, indexFailure, indexLocation, publishInWorker, validateVersion } from "./index-publication.js";
import type { PublicationHooks } from "./memory-index-write.js";
import { createLogger } from "./log.js";
import { supersededSnapshots } from "./snapshot-paths.js";

/** Guard against a pathological tree; a memory directory is never this large. */
const MAX_FILES = 20_000;

export type DiscoveredFile = {
  readonly file: string;
  readonly root: IndexRoot;
  readonly project: string;
  readonly bytes: number;
  readonly mtime: number;
};

async function walk(dir: string, out: string[], depth = 0): Promise<void> {
  if (out.length >= MAX_FILES || depth > 8) return;
  // Spelled as `Dirent[]` rather than inferred from `readdir`: its overloads
  // resolve to `Dirent<Buffer>` without an explicit annotation, and the generic
  // parameter then leaks Buffer into `entry.name`.
  let entries: Dirent[];
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    // A missing directory is the normal state for a project with no memory yet.
    return;
  }
  for (const entry of entries) {
    if (out.length >= MAX_FILES) return;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      // node_modules inside a project would otherwise pull in every README on
      // the machine; a memory directory never contains one.
      if (entry.name === "node_modules" || entry.name.startsWith(".")) continue;
      await walk(full, out, depth + 1);
    } else if (entry.isFile() && entry.name.toLowerCase().endsWith(".md")) {
      out.push(full);
    }
  }
}

/**
 * Every markdown file in the memory home: `MEMORY.md` at the root plus the
 * whole `memory/<project>/` tree. DREAMS.md is deliberately excluded -- it is
 * a human review surface, not a search corpus.
 */
export async function discoverHomeFiles(): Promise<DiscoveredFile[]> {
  const home = memoryHomeDir();
  const files: string[] = [];
  await walk(path.join(home, MEMORY_DIR_NAME), files);
  const longTerm = memoryFile("");
  try {
    await stat(longTerm);
    files.push(longTerm);
  } catch {
    // Promoted long-term memory only exists once something has been promoted.
  }

  const found: DiscoveredFile[] = [];
  for (const file of files) {
    try {
      const info = await stat(file);
      found.push({
        file,
        root: "home",
        // The slug rather than the raw path: it is already a stable, readable,
        // filesystem-safe identity, and a search result is more useful naming a
        // project than naming `C:\Users\...\repos\thing`. Home-root files carry
        // the empty identity, which search treats as "everywhere".
        project: homeProjectSlug(file),
        bytes: info.size,
        mtime: Math.trunc(info.mtimeMs),
      });
    } catch {
      // Raced with a delete.
    }
  }
  return found;
}

/**
 * Every markdown file in the document corpus (the wiki directory).
 *
 * The same walk as the memory home, different root: recursive `.md`, dot
 * directories skipped (which is also what keeps an Obsidian `.obsidian` folder
 * out of the index). Wiki pages carry no project identity -- they are not a
 * record of work in some repository, so they get the global `""` and stay
 * reachable from a project-scoped search.
 */
export async function discoverWikiFiles(dir: string): Promise<DiscoveredFile[]> {
  const files: string[] = [];
  await walk(dir, files);
  const found: DiscoveredFile[] = [];
  for (const file of files) {
    try {
      const info = await stat(file);
      found.push({
        file,
        root: "wiki",
        project: "",
        bytes: info.size,
        mtime: Math.trunc(info.mtimeMs),
      });
    } catch {
      // Raced with a delete.
    }
  }
  return found;
}

export type ReindexReport = {
  readonly scanned: number;
  readonly indexed: number;
  readonly skipped: number;
  readonly pruned: number;
  readonly units: number;
  /**
   * Files skipped because an indexed document already holds their exact bytes.
   * With one tree a non-zero count means a byte-identical duplicate file exists
   * on disk; the earlier-indexed one carries the units and the later one is
   * recorded so pruning knows about it.
   */
  readonly mirrored: number;
};

type IndexedSource = {
  bytes: number; mtime: number; hash: string | null; classified: boolean; model: string | null; mixed: boolean; chunking: string | null;
};

/**
 * Sources whose size and mtime match what was indexed last time, keyed by the
 * memory-home-RELATIVE path the index stores.
 *
 * The keys are relative because `memory_index_sources.path` is, and the caller walks
 * absolute paths -- so `reindexFiles` relativises each discovered file before looking it up.
 * Getting that backwards is silent: an absolute path matches no relative key, every file
 * looks changed, and a `memory_reindex` re-chunks the whole memory home every time.
 *
 * `classified` is now per chunk rather than per document, and the reason for keeping it is
 * unchanged. A missing provenance is not a reason to skip: provenance is classified from the
 * file's PATH, not its bytes, so it stays valid when the content changes -- which is why
 * skipping on bytes+mtime is sound for everything else. But a file indexed before the
 * classifier was reachable has no class at all, and skipping it forever meant its NULL could
 * never be repaired. `isPromotedTrustedMemoryEntry` rejects a NULL class, so every such
 * document stayed invisible to lane 1c no matter what was asked. Measured 2026-10-11: 15 of
 * 15 documents NULL, on an index that `memory_reindex` reported as fully up to date.
 *
 * A source with no chunks at all counts as unclassified, so an empty row is repaired rather
 * than skipped forever.
 *
 * `model` is the other half of the skip test, and it is not cosmetic. A chunk row's
 * identity includes the embedding model it was written under
 * (`manager-source-index-kernel.ts:72`; `docs/memory-chain.md` §2), and `embedMissing`
 * only fills rows whose model already equals the target (`chunksMissingVectors`). So an
 * fts-only source whose bytes and mtime did not change is still not up to date once a
 * model is configured: skipping it would leave a first-time `memory_reindex --embed`
 * with nothing to embed, and no repair short of deleting the index. Mixed models in
 * one source count as changed too, because no single row set matches the requested
 * identity.
 */
function unchangedSources(
  db: DatabaseSync,
  root: IndexRoot,
  relative?: string,
): Map<string, IndexedSource> {
  const rows = db
    .prepare(
      `SELECT s.path AS path, s.size AS size, s.mtime AS mtime, s.hash AS hash,
              MAX(CASE WHEN p.chunk_id IS NOT NULL THEN 1 ELSE 0 END) AS classified,
              COUNT(DISTINCT c.model) AS models,
              MIN(c.model) AS model, m.value AS chunking,
              MAX(CASE WHEN c.source = 'memory' AND c.start_line = 1 AND c.snapshot_day IS NULL
                AND c.text GLOB '<!-- mem-plus-session:* -->*' THEN substr(c.text, 1, 200) END) AS legacyHeader
         FROM memory_index_sources s
         LEFT JOIN memory_index_chunks c
                ON c.path = s.path AND c.source = s.source
         LEFT JOIN memory_index_chunk_provenance p ON p.chunk_id = c.id
         LEFT JOIN memory_index_meta m ON m.key = ? || s.path
        WHERE s.source = ?${relative === undefined ? "" : " AND s.path = ?"}
        GROUP BY s.path, s.size, s.mtime, s.hash`,
    )
    .all(chunkingMetadataKey(sourceOf(root), ""), sourceOf(root), ...(relative === undefined ? [] : [relative])) as {
    path: string;
    size: number;
     mtime: number;
     hash: string | null;
    classified: number;
    models: number;
    model: string | null;
    chunking: string | null;
    legacyHeader: string | null;
  }[];
  return new Map(
    rows.map((row) => [
      row.path,
      {
        bytes: row.size,
        mtime: row.mtime,
        hash: row.hash,
        classified: row.classified === 1,
        model: row.model,
        mixed: row.models > 1,
        // A legacy transcript may have no role markers. Invalidate just its scan
        // result, keeping the actual format marker so publication retains stable rows.
        chunking: /^<!-- mem-plus-session:[A-Za-z0-9_-]{1,160} -->(?:\r?\n|$)/u.test(row.legacyHeader ?? "")
          ? null : row.chunking,
      },
    ]),
  );
}

/**
 * openclaw's per-file classification, with the session facts mem-plus knows.
 *
 * `sessionKind` is not derivable here: upstream reads it off the session that wrote the
 * file, and OpenCode exposes no equivalent for a file that has already been written. The
 * answer is `unknown`, which is one of upstream's own values and is neither owner nor
 * trusted-by-default at any gate that reads it.
 *
 * A file whose content no longer matches its recorded provenance was changed by something
 * other than the writer that recorded it, so the record is dropped here rather than left to
 * vouch for content it no longer describes — upstream's `clearMemoryArtifactProvenance`,
 * applied where the divergence becomes visible instead of at overwrite time.
 */
async function classify(
  memoryHome: string | undefined,
  entry: DiscoveredFile,
  contentHash: string,
): Promise<DocumentProvenance | undefined> {
  if (!memoryHome) return undefined;
  const relativePath = path.relative(memoryHome, entry.file).replaceAll(path.sep, "/");
  try {
    const [classification, recorded] = await Promise.all([
      resolveMemoryPathClassification({
          absolutePath: entry.file,
          // upstream's `MemorySource` is `memory | sessions`; the wiki corpus is
          // neither, and its rule for anything that is not `memory` is `untrusted`.
          // That is the honest answer for imported reference material, and it keeps
          // a wiki page out of automatic injection.
          source: entry.root === "home" ? "memory" : "sessions",
          workspaceDir: memoryHome,
        }),
      readMemoryArtifactProvenance({ workspaceDir: memoryHome, relativePath }),
    ]);
    const stale = recorded !== undefined && recorded.fileHash !== contentHash;
    if (stale && recorded) {
      await clearMemoryArtifactProvenance({
        workspaceDir: memoryHome,
        relativePath,
        contentHash,
      });
    }
    const isUserMd = path.basename(entry.file).toLowerCase() === "user.md";
    return {
      originClass: stale ? (isUserMd ? "owner" : "untrusted") : classification.originClass,
      sessionKind: recorded && !stale ? recorded.sessionKind ?? "interactive" : "unknown",
      observedAt: recorded && !stale ? recorded.observedAt : entry.mtime,
      curatedRoot: classification.curatedRoot,
    };
  } catch {
    // No classification means no provenance, which fails closed at the injection gate.
    return undefined;
  }
}

type IndexLog = (message: string, detail?: unknown) => void;
type FileRequest = Pick<DiscoveredFile, "file" | "root" | "project"> & {
  db: DatabaseSync; model?: string; memoryHome?: string;
  snapshot?: { contentHash: string; stamp: string }; log: IndexLog;
};

function isCurrent(previous: IndexedSource | undefined,
  entry: Pick<DiscoveredFile, "bytes" | "mtime">, model: string, contentHash?: string) {
  if (!previous || previous.bytes !== entry.bytes ||
      (contentHash === undefined ? previous.mtime !== entry.mtime : previous.hash !== contentHash) ||
      previous.chunking !== chunkingIdentity()) return false;
  // Zero bytes cannot produce a chunk or model. Only the committed source and
  // chunking marker can establish completion here. Repair any stale chunks.
  if (entry.bytes === 0) return previous.model === null;
  return previous.classified && !previous.mixed && previous.model === model;
}

// Keep short notes cheap. Replacing a large source with a tiny one can still
// require thousands of FTS deletes, so both generations count towards the cutoff.
const WORKER_BYTES = 128 * 1024;
export function indexFileId(file: string) { return sha256Hex(memoryRelativePath(file)).slice(0, 16); }

async function publishFile(params: FileRequest, origin: "scan" | "immediate") {
  const { file, db, root, model, snapshot, log } = params;
  const relative = memoryRelativePath(file);
  const start = performance.now();
  const id = indexFileId(file);
  const elapsed = () => Math.round(performance.now() - start);
  let stage = "queue", since = 0, bytes = 0, chunks = 0;
  const timings: Record<string, number> = {};
  const phase = (name: string, count?: number) => {
    const now = elapsed();
    timings[`${stage}Ms`] = (timings[`${stage}Ms`] ?? 0) + now - since;
    stage = name;
    since = now;
    if (count !== undefined) chunks = count;
  };
  log("index file start", { id, origin, root });
  const publish = async () => {
    phase("check");
    for (let attempt = 1; ; attempt++) {
      const version = fileVersion(file);
      bytes = version.bytes;
      const previous = unchangedSources(db, root, relative).get(relative);
      // Only the periodic scan decides "unchanged" from size and mtime. The
      // immediate path is called because the host just wrote this file: an equal
      // size inside the same millisecond is a real rewrite, not a no-op, and
      // skipping it would leave the previous generation in the index.
      const snapshotUnchanged = origin === "immediate" && snapshot?.stamp === version.stamp;
      if (origin === "scan" && isCurrent(previous, version, model ?? "fts-only")) return null;
      if (snapshotUnchanged && isCurrent(previous, version, model ?? "fts-only", snapshot.contentHash)) {
        if (previous && previous.mtime !== version.mtime) {
          db.prepare("UPDATE memory_index_sources SET mtime = ? WHERE path = ? AND source = ? AND hash = ? AND size = ?")
            .run(version.mtime, relative, sourceOf(root), snapshot.contentHash, version.bytes);
        }
        return null;
      }
      const location = indexLocation(db);
      const background = Math.max(bytes, previous?.bytes ?? 0) >= WORKER_BYTES;
      const metadata = (hash: string) => classify(params.memoryHome, { file, root, project: params.project, ...version }, hash);
      const onPhase: PublicationHooks["phase"] = (name, count) => {
        phase(name, count);
        if (background && name !== "done") log("index file phase", { id, stage, bytes, chunks, ms: elapsed() });
      };
      phase("prepare");
      try {
        if (background && location) {
          if (db.isTransaction) throw new Error("INDEX_TRANSACTION_ACTIVE");
          return await publishInWorker({ location, file, root, model, home: memoryHomeDir(), ...version }, metadata, onPhase);
        }
        const text = await readFile(file, "utf8");
        // The full-scan path has always classified; this per-turn path did not, which is
        // worse than it looks. Snapshots rewrite their whole file every turn and this is
        // the ONLY path they take, so the document row was rewritten with a NULL
        // provenance on every single turn -- there was no window in which the value was
        // ever right. `isPromotedTrustedMemoryEntry` then rejected every candidate and
        // lane 1c could not fire, no matter what the user asked.
        const provenance = await metadata(sha256Hex(text));
        const validate = () => validateVersion(file, version.stamp);
        validate();
        return indexDocument({ db, file, root, model, text, bytes, mtime: version.mtime, provenance,
          publication: { validate, phase: onPhase } });
      } catch (error) {
        if (indexFailure(error) !== "INDEX_SOURCE_CHANGED" || attempt >= 3) throw error;
        log("index file changed", { id, attempt, stage, ms: elapsed() });
        phase("check");
      }
    }
  };
  try {
    // The read, provenance lookup and publication share forget's admission.
    // A synchronous tombstone check alone cannot exclude another process.
    const result = root === "home" ? await withMemoryWorkspaceLock(params.memoryHome ?? memoryHomeDir(), publish)
      : await publish();
    phase("end");
    log("index file end", { id, origin, bytes, chunks: result?.written ?? 0, skipped: !result, ...timings, ms: elapsed() });
    return result;
  } catch (error) {
    const failedAt = stage;
    phase("end");
    log("index file failed", { id, origin, bytes, chunks, stage: failedAt, reason: indexFailure(error), ...timings, ms: elapsed() });
    return undefined;
  }
}

/**
 * Bring the index in line with what is on disk.
 *
 * Reads each changed file once, parses it, and writes the result in a single
 * transaction per file so a crash mid-reindex cannot leave half a document
 * indexed.
 */
export async function reindexFiles(params: {
  db: DatabaseSync;
  log?: IndexLog;
  files: readonly DiscoveredFile[];
  root: IndexRoot;
  /**
   * The memory home. Provenance is classified relative to it, exactly as upstream
   * classifies relative to the workspace root, so the same rules decide what is
   * curated, what is system-owned and what is merely agent-written.
   */
  memoryHome?: string;
  /**
   * The embedding model to record on every chunk row.
   *
   * `model` is part of a chunk's identity upstream, so it has to be the same string the
   * embed pass uses -- a reindex that wrote a different one would re-id every chunk and
   * orphan every vector already stored. Omitted means upstream's `"fts-only"`, which is
   * what a keyword-only install wants.
   */
  model?: string;
}): Promise<ReindexReport> {
  // `indexDocument` stores `fts-only` when no model is supplied
  // (`memory-index-write.ts` NO_MODEL); comparing against that same literal keeps the
  // no-model path consistent with what was actually written.
  const targetModel = params.model ?? "fts-only";
  const log = params.log ?? createLogger("index");
  const known = unchangedSources(params.db, params.root);
  const older = await supersededSnapshots(params.root === "home" ? params.files : []);
  const seen = new Set<string>();
  let indexed = 0;
  let skipped = 0;
  let units = 0;
  let mirrored = 0;

  // Publish the preferred revisions first. Failed or racing replacements must
  // keep their previous searchable evidence, including on a fresh index.
  const ordered = older.size ? [...params.files.filter(entry => !older.has(entry.file)),
    ...params.files.filter(entry => older.has(entry.file))] : params.files;
  for (const entry of ordered) {
    const pair = older.get(entry.file);
    if (pair) {
      const relative = memoryRelativePath(pair.latest.file);
      const indexed = unchangedSources(params.db, params.root, relative).get(relative);
      try {
        const version = fileVersion(pair.latest.file);
        if (version.stamp === pair.latest.stamp && fileVersion(entry.file).stamp === pair.previous.stamp &&
            isCurrent(indexed, version, targetModel)) {
          skipped++;
          continue;
        }
      } catch {
        // A disappeared or unreadable latest snapshot cannot replace this one.
      }
    }
    seen.add(entry.file);
    // The index keys on the memory-home-relative path; the scanner walks absolute ones.
    // `upstreamRelativePath` is not exported -- `indexDocument` applies it -- so the same
    // relativisation is done here by exporting it from `memory-index.ts`.
    const relative = memoryRelativePath(entry.file);
    const previous = known.get(relative);
    // A chunk's identity includes its model, and `embedMissing` only fills rows
    // already carrying the target model. Skipping an fts-only source because its
    // bytes did not change would make the first embed a no-op; see
    // `unchangedSources`.
    if (isCurrent(previous, entry, targetModel)) {
      skipped += 1;
      continue;
    }
    const result = await publishFile({ ...entry, db: params.db, model: params.model, memoryHome: params.memoryHome, log }, "scan");
    if (result === null) skipped++;
    else if (result) {
      units += result.written;
      if (result.mirrored) mirrored += 1;
      indexed += 1;
    }
    // Unreadable file: leave whatever was indexed before alone.
  }

  // A later file may have yielded to another writer. Revalidate immediately
  // before pruning, under the same lease used to replace session snapshots.
  const prune = () => {
    for (const [file, pair] of older) {
      if (seen.has(file)) continue;
      const relative = memoryRelativePath(pair.latest.file);
      const indexed = unchangedSources(params.db, params.root, relative).get(relative);
      try {
        const version = fileVersion(pair.latest.file);
        if (version.stamp === pair.latest.stamp && fileVersion(file).stamp === pair.previous.stamp &&
            isCurrent(indexed, version, targetModel)) continue;
      } catch {
        // Another pass can decide after the files settle.
      }
      seen.add(file);
    }
    return pruneMissing({ db: params.db, root: params.root, present: seen });
  };
  const pruned = older.size ? await withMemoryWorkspaceLock(params.memoryHome ?? memoryHomeDir(), async () => prune()) : prune();
  return {
    scanned: params.files.length,
    indexed,
    skipped,
    pruned: pruned.length,
    units,
    mirrored,
  };
}

/**
 * Index one file the write path just wrote, replacing whatever the index held for it.
 *
 * Both write shapes come through here: the session snapshot is rewritten in full every
 * turn, and the daily entry file is appended to. Re-reading and re-parsing the whole file
 * is the only correct move for the first (the previous turn's units must go), and
 * upstream's shape for the second (a chunk's identity is a hash over its text and span,
 * so there is no stable way to add only the new fragments).
 *
 * `memoryHome` is what lets `classify` record provenance. Omit it and the document is
 * indexed as `untrusted`, which the promotion gate rejects.
 *
 * `model` is what lets the embed pass find the chunks later. Omit it and they are
 * written as `fts-only`; `chunksMissingVectors` only selects rows carrying the
 * embedding model, so the omission is not repaired by a later `memory_reindex --embed`
 * unless the source is re-indexed as well.
 *
 * Failures are logged and swallowed: the index is derived data, so a failed
 * update is recoverable with `memory_reindex` and must never fail the turn that
 * triggered it.
 */
export async function indexWrittenFile(params: {
  db: DatabaseSync;
  file: string;
  root: IndexRoot;
  project: string;
  memoryHome?: string;
  /**
   * The embedding model to record on every chunk. Must be the same string the embed
   * and search passes use -- it is part of a chunk's row identity, and the embed pass
   * only fills rows whose model matches.
   */
  model?: string;
  /** Snapshot identity created atomically with the just-written source. */
  snapshot?: { contentHash: string; stamp: string };
  log: (message: string, detail?: unknown) => void;
}): Promise<number> {
  return (await publishFile(params, "immediate"))?.written ?? 0;
}

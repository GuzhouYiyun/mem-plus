// Keeping the index in step with files nobody told us about.
//
// UPSTREAM: openclaw's memory manager runs one indexing timer that both reacts to
// watcher events and, every five minutes, "checks for missed file and transcript
// events" -- the recovery pass. It runs even during an active turn and keeps the
// published index available to searches, and a missed native event can therefore
// take that long to be detected.
//
// WHY MEM-PLUS NEEDS IT MORE THAN UPSTREAM DOES
//   mem-plus has no watcher at all. The write path names the documents it wrote
//   (`indexReplaced` / `indexAppended` -> `scheduleAutoEmbed`, index.ts), so
//   anything written by anything else stayed invisible to search until someone ran
//   `memory_reindex`: a hand edit of `MEMORY.md`, a daily file touched in an
//   editor, a wiki page. The failure is silent in the worst direction -- the old
//   text keeps being returned and the new text is simply absent.
//
//   openclaw's chokidar covers those cases live; this pass is the substitute, at
//   upstream's own cadence. It is also why the interval is not configurable here:
//   `resolveSyncConfig` (`src/agents/memory-search.ts:280-294`) returns hardcoded
//   constants and reads no config, and `memory.search.sync.watchDebounceMs` only
//   survives in doctor's retired-path list.
//
// WHAT ONE PASS COSTS WHEN NOTHING CHANGED
//   `reindexFiles` skips a source whose bytes, mtime, provenance class and model
//   all match (`unchangedSources`, memory-scan.ts), so an unchanged tree costs one
//   SQL aggregate plus one `stat` per file and no read. The live home holds a few
//   dozen documents.
//
// Chain: docs/memory-chain.md §2 (chunk identity: the skip key is bytes + mtime +
// model, and an unchanged chunk keeps its vector) and §5 (the vector lane, which
// only sees chunks embedded under the current model).
import type { DatabaseSync } from "node:sqlite";
import { memoryHomeDir } from "./paths.js";
import { discoverHomeFiles, discoverWikiFiles, indexFileId, reindexFiles } from "./memory-scan.js";
import { indexFailure, indexLocation } from "./index-publication.js";
import { chunkingIdentity } from "./memory-chunking.js";
import { resolveGlobalMap } from "../../src/shared/global-singleton.js";
import { randomUUID } from "node:crypto";
import { pruneIndexRetention, INDEX_RETENTION_MAX_CHUNKS } from "./memory-index.js";
import { readWikiConfig } from "./wiki/config.js";
import { withMemoryWorkspaceLock } from "../../extensions/memory-core/src/memory-workspace-lock.js";
import { archiveReadActive } from "./memory-archive.js";

/** Upstream's recovery interval: the indexing timer re-checks sources every 5 min. */
const RECONCILE_INTERVAL_MS = 5 * 60_000;

export type IndexReconcileOptions = {
  db: DatabaseSync;
  /**
   * The embedding model for re-chunked home rows, the same string the embed and
   * search passes use. Omitted means `fts-only`, which is what `runReindex` does
   * for a keyword-only install.
   */
  model?: string;
  /** Merged plugin options, read for `wiki.enabled` / `wiki.dir` exactly as `runReindex` does. */
  options: unknown;
  log: (message: string, detail?: unknown) => void;
  // Vector repair previously shared this timer, including service/power probes.
  // Recovery now synchronizes file/FTS state only. See embedding-scheduling.md:
  // even a warm service is not permission to drain the historical vector backlog.
};

export type IndexReconciler = {
  /** Stop the timer and await the in-flight file/FTS pass before releasing its dependencies. */
  dispose(): Promise<void>;
  /**
   * Run one pass now, without waiting for the interval. The same skip test
   * applies, so calling this on an unchanged index costs one aggregate and a few
   * stats. Exposed so the browser can offer a "sync now" that is the recovery
   * pass rather than the full rebuild `memory_reindex` runs.
   */
  runNow(): Promise<void>;
};

type SharedPass = {
  members: Set<() => Promise<void>>;
  timer: ReturnType<typeof setInterval>;
  inFlight?: Promise<void>;
};
const passes = resolveGlobalMap<string, SharedPass>(Symbol.for("mem-plus.index-reconcile.v1"));

export function createIndexReconciler(options: IndexReconcileOptions): IndexReconciler {
  let disposed = false;
  const wiki = readWikiConfig(options.options);
  const key = JSON.stringify([memoryHomeDir(), indexLocation(options.db) ?? randomUUID(),
    options.model ?? "fts-only", chunkingIdentity(), wiki.enabled ? wiki.dir : null]);
  const shared = passes.get(key) ?? createGroup();
  shared.members.add(runPass);

  function createGroup(): SharedPass {
    const group: SharedPass = { members: new Set(), timer: setInterval(() => { void pass(); }, RECONCILE_INTERVAL_MS) };
    // The timer must not hold the process open on its own: OpenCode exits while the
    // plugin is still loaded, and an interval that keeps the event loop alive turns
    // that into a hang.
    group.timer.unref();
    passes.set(key, group);
    return group;
  }

  function pass(): Promise<void> {
    // Overlapping callers join one pass, so rows are cleared and rewritten once.
    // A timer arriving mid-pass waits; the next interval rechecks the tree, and
    // the bytes/mtime skip key keeps an unchanged index cheap.
    if (shared.inFlight) return shared.inFlight;
    const owner = shared.members.values().next().value;
    if (!owner) return Promise.resolve();
    shared.inFlight = owner().finally(() => { shared.inFlight = undefined; });
    return shared.inFlight;
  }

  async function runPass(): Promise<void> {
    const start = performance.now();
    const run = randomUUID().slice(0, 8);
    options.log("index reconcile start", { run, pid: process.pid });
    try {
      const home = await discoverHomeFiles();
      const homeReport = await reindexFiles({
        db: options.db,
        files: home,
        log: options.log,
        root: "home",
        // Without the home the classifier is never consulted and every document
        // is stored with no provenance at all, which the promotion gate and lane
        // 1c both reject (memory-tools.ts says so at length).
        memoryHome: memoryHomeDir(),
        ...(options.model ? { model: options.model } : {}),
      });
      // Gated on `wiki.enabled`, NOT on the scan finding anything -- the same
      // reason `runReindex` gives: the prune at the end of `reindexFiles` is the
      // only thing that removes a wiki page deleted from disk. No `model`, also
      // as `runReindex` does it, so the corpus stays keyword-only by design and
      // this pass does not quietly start embedding it.
      const wikiReport = wiki.enabled
        ? await reindexFiles({
            db: options.db,
            files: await discoverWikiFiles(wiki.dir),
            log: options.log,
            root: "wiki",
          })
        : null;

      const pruned = homeReport.pruned + (wikiReport?.pruned ?? 0);
      const retained = await withMemoryWorkspaceLock(memoryHomeDir(), async () =>
        await archiveReadActive(memoryHomeDir()) ? 0 :
          pruneIndexRetention(options.db, INDEX_RETENTION_MAX_CHUNKS, memoryHomeDir(), (file, code) =>
            options.log(`index retention refused ${indexFileId(file)} (${code})`)));
      options.log("index reconcile result", { run, home: homeReport, wiki: wikiReport, retained });
      if (homeReport.indexed > 0 || pruned > 0 || retained > 0) {
        options.log(
          `index reconcile: ${homeReport.indexed} memory file(s) re-indexed` +
            (wikiReport ? `, ${wikiReport.indexed} wiki page(s)` : "") +
            (pruned > 0 ? `, ${pruned} document(s) removed from disk` : "") +
            (retained > 0 ? `, ${retained} chunk(s) pruned for retention` : ""),
        );
      }

      // No inference tail. Missed file events repair the text index; missing
      // vectors remain visible to explicit repair without extending GPU work.
    } catch (error) {
      // Derived data: a failed pass is retried in five minutes and never fails a
      // turn, which is the same contract `indexWrittenFile` runs under.
      options.log("index reconcile failed", { run, reason: indexFailure(error) });
    } finally {
      options.log("index reconcile end", { run, ms: Math.round(performance.now() - start) });
    }
  }

  return {
    async dispose(): Promise<void> {
      disposed = true;
      shared.members.delete(runPass);
      if (!shared.members.size && passes.get(key) === shared) {
        clearInterval(shared.timer);
        passes.delete(key);
      }
      await shared.inFlight;
    },
    async runNow(): Promise<void> {
      if (!disposed) await pass();
    },
  };
}

// Host wiring for upstream's `forgetMemoryEntries`.
//
// UPSTREAM: `extensions/memory-core/src/memory-forget.ts` provides the decision layer;
// this file supplies the four things it takes as parameters, because each one is a
// host concern in mem-plus where upstream reads it out of its own config object.
//
//   readFile       -- upstream reads through `readWorkspaceText`, which enforces
//                     openclaw's workspace sandbox. mem-plus's equivalent is the
//                     memory-home walk below, so the path never comes from a request.
//   listMemoryFiles-- upstream `listWorkspaceMemoryFiles` over the workspace.
//                     `discoverHomeFiles` already produces exactly that set for the
//                     memory home, including `MEMORY.md` and the daily files.
//   listOrigins    -- the lineage table forget selects through.
//   markForgotten  -- upstream's `forget.mark`: session tombstones + the
//                     `memory_index_state.revision` bump. mem-plus has no forget
//                     worker, so the connection is opened inside memory-core.
//
// AGENT ID
//   Upstream's forget is per-agent. mem-plus has one agent, `"main"`, the same id
//   `plugin/src/standing-intents.ts` already writes under. It is named here once so
//   the lineage rows a forget selects are the rows promotion wrote.
import fs from "node:fs/promises";
import path from "node:path";
import { listMemoryEntryOrigins, recordMemorySessionTombstones } from "../../extensions/memory-core/src/memory-entry-origins.js";
import { forgetMemoryEntries, type MemoryForgetReport } from "../../extensions/memory-core/src/memory-forget.js";
import { memoryHomeDir } from "./paths.js";
import { discoverHomeFiles, indexWrittenFile } from "./memory-scan.js";
import { MEMORY_AGENT_ID } from "../../extensions/memory-core/src/memory-forget-guards.js";
import { DREAMS_FILENAMES } from "../../extensions/memory-core/src/dreaming-dreams-file.js";
import type { DatabaseSync } from "node:sqlite";

/** The single agent mem-plus runs. Matches `standing-intents.ts`. */
const AGENT_ID = MEMORY_AGENT_ID;

export type ForgetInput = {
  sessionIds?: string[];
  hookSources?: string[];
  participants?: string[];
  since?: string;
  dryRun: boolean;
};

/**
 * `DREAMS.md` is upstream's `DREAMS_FILENAMES`, which `listWorkspaceMemoryFiles`
 * adds on top of the workspace walk. mem-plus's `discoverHomeFiles` deliberately
 * leaves `DREAMS.md` out of the index (it is a review surface, not a promotion
 * source), but forget still has to be able to scrub it: upstream scrubs every
 * memory file it finds, and a session reference inside the diary is still a
 * reference. Added here rather than to the indexer, which must keep excluding it.
 */
const DREAMS_FILENAME = "DREAMS.md";

export async function listForgetableFiles(memoryHome: string): Promise<string[]> {
  // Unlike ordinary discovery, forget must cover cold copies and must fail
  // visibly on unreadable/truncated trees. Never follow a directory junction.
  const files: string[] = [];
  const walk = async (target: string, depth = 0): Promise<void> => {
    let info;
    try { info = await fs.lstat(target); }
    catch (error) {
      // No dream diary yet, which is the normal state for a fresh install.
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
      throw error;
    }
    if (info.isSymbolicLink()) throw new Error("Cannot forget memory through a symbolic link or junction");
    if (depth > 16 || files.length >= 50_000) throw new Error("Memory forget file inventory exceeds its safety limit");
    if (info.isDirectory()) {
      for (const entry of await fs.readdir(target)) await walk(path.join(target, entry), depth + 1);
    } else if (info.isFile() && target.toLowerCase().endsWith(".md")) {
      files.push(target);
    }
  };
  await walk(path.join(memoryHome, "memory"));
  await walk(path.join(memoryHome, "archive"));
  for (const name of new Set(["MEMORY.md", "memory.md", DREAMS_FILENAME, ...DREAMS_FILENAMES])) {
    await walk(path.join(memoryHome, name));
  }
  // Windows aliases upper/lowercase root filenames to the same physical file.
  return [...new Map(files.map(file => [process.platform === "win32" ? file.toLowerCase() : file, file])).values()];
}

export async function readForgetFile(memoryHome: string, file: string): Promise<string> {
  const root = await fs.realpath(memoryHome);
  const canonical = await fs.realpath(file);
  const relative = path.relative(root, canonical);
  if (path.isAbsolute(relative) || relative === ".." || relative.startsWith(`..${path.sep}`)) {
    throw new Error("Memory forget path escapes the memory home");
  }
  const bytes = await fs.readFile(canonical);
  const content = bytes.toString("utf8");
  // Match legacy migration's byte-preserving read. Lossy decoding would let a
  // shared-file rewrite replace unrelated invalid bytes with U+FFFD.
  if (!Buffer.from(content).equals(bytes)) {
    throw Object.assign(new Error("Cannot forget memory from a file with invalid UTF-8"), { code: "MEMORY_FORGET_INVALID_UTF8" });
  }
  return content;
}

export async function forget(
  input: ForgetInput,
  index: DatabaseSync | null,
  options: { model?: string; log?: (message: string, detail?: unknown) => void } = {},
): Promise<MemoryForgetReport> {
  const memoryHome = memoryHomeDir();
  let hotFiles: Map<string, Awaited<ReturnType<typeof discoverHomeFiles>>[number]> | undefined;
  const pathKey = (file: string) => process.platform === "win32" ? file.toLowerCase() : file;
  return forgetMemoryEntries({
    agentId: AGENT_ID,
    workspaceDir: memoryHome,
    ...(input.sessionIds ? { sessionIds: input.sessionIds } : {}),
    ...(input.hookSources ? { hookSources: input.hookSources } : {}),
    ...(input.participants ? { participants: input.participants } : {}),
    ...(input.since !== undefined ? { since: input.since } : {}),
    dryRun: input.dryRun,
    readFile: (absolutePath) => readForgetFile(memoryHome, absolutePath),
    listMemoryFiles: () => listForgetableFiles(memoryHome),
    listOrigins: async (agentId) => listMemoryEntryOrigins({ agentId }),
    markForgotten: (selection) => recordMemorySessionTombstones(selection),
    // Upstream's purge reaches its index through a worker borrowing openclaw's agent
    // database. mem-plus's index is the plugin's own `index.db`, so it is handed over
    // directly. Null when the retrieval runtime is not registered -- the file scrub
    // still runs, and the next reindex converges the index.
    ...(index ? {
      indexDb: index,
      reindexSurvivor: async (file) => {
        const relative = path.relative(memoryHome, file).replaceAll("\\", "/");
        // Discovery is the source of truth for hot indexing. Exclude review and
        // cold paths even when a storage alias could reach the same bytes.
        if (pathKey(relative) !== pathKey("MEMORY.md") && !relative.startsWith("memory/")) return;
        hotFiles ??= new Map((await discoverHomeFiles()).map(entry => [pathKey(entry.file), entry]));
        const entry = hotFiles.get(pathKey(file));
        if (!entry) return;
        const canonicalHome = await fs.realpath(memoryHome);
        if (pathKey(await fs.realpath(entry.file)) !== pathKey(path.join(canonicalHome, path.relative(memoryHome, entry.file)))) {
          throw new Error("INDEX_UNSAFE_PATH");
        }
        let failed = false;
        await indexWrittenFile({ ...entry, db: index, memoryHome, model: options.model, log: (message, detail) => {
          // The ordinary write path logs and swallows errors. A zero chunk count
          // alone is ambiguous (the tombstone guard can suppress all content).
          if (message === "index file failed") failed = true;
          options.log?.(message, detail);
        } });
        if (failed) throw new Error("INDEX_REFRESH_FAILED");
      },
    } : {}),
  });
}

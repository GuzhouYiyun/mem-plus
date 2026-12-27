// Background embedding for memory written after startup.
//
// UPSTREAM: `manager-index-preparation.ts:79` computes embeddings inside the
// reindex, so in openclaw a file change is searchable by meaning as soon as the
// sync finishes. mem-plus's embedding is a separate budgeted call
// (`memory-tools.ts`'s `embedMissing`), so the write path has to schedule it.
// This scheduler is deliberately narrow: it embeds only the documents the write
// path names, not the whole index, so a per-turn session snapshot is not
// re-embedded on every capture.
//
// The debounce coalesces a burst of captures. A full batch used to requeue its
// documents until the backlog drained. That gave the batch limit no resource
// bound; automatic work now stops after one bounded pass. Explicit repair owns
// the remainder. Reference/adaptation: docs/embedding-scheduling.md.
//
// Chain: docs/memory-chain.md §2 (chunk identity, model, embedding BLOB) and §5
// (the vector lane that only sees chunks embedded under the current model).

import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";

export type AutoEmbedScheduler = {
  /** Queue one memory-home-relative document for the next background pass. */
  schedule(file: string): void;
  /** A successful query can wake pending paths, never start an empty pass. */
  notifyModelReady(): void;
  /** Stop the timer, abort embedding and await any active power check or pass. */
  dispose(): Promise<void>;
};

export type AutoEmbedOptions = {
  /** `memory-tools`'s `embedMissing`, already bound to the index/model/service. */
  embedMissing: (
    budget: number,
    signal: AbortSignal,
    paths: readonly string[],
    restoredIds: ReadonlyMap<string, string>,
  ) => Promise<number>;
  log: (message: string, detail?: unknown) => void;
  /** False when the vector lane is off; scheduling then does nothing. */
  enabled: boolean;
  /** Only explicit new-memory writes can create pending work. */
  pending?: { db: DatabaseSync; workspaceDir: string; model: string };
  /**
   * 电池暂停判定（`isBatteryPaused`）。开着时 `run()` 在清队列**之前**退出：
   * `paths` 原地保留，30 s 重臂，插电后的第一臂只放行一批——这就是「电池期
   * 的数据排到什么时候」的答案（见 model/power.ts 的门清单）。
   */
  pausedOnBattery?: () => Promise<boolean>;
  /** Probe only: automatic work may use a loaded model, never cold-start one. */
  serviceReady?: () => Promise<boolean>;
  debounceMs?: number;
  budget?: number;
  maxPaths?: number;
  maxPassMs?: number;
  cooldownMs?: number;
};

const DEFAULT_DEBOUNCE_MS = 30_000;
const DEFAULT_BUDGET = 8;
const DEFAULT_MAX_PATHS = 64;
const DEFAULT_MAX_PASS_MS = 10_000;
const DEFAULT_COOLDOWN_MS = 60_000;
const PENDING_TTL_MS = 24 * 60 * 60 * 1000;
const digest = (text: string) => createHash("sha256").update(text).digest("hex");
const pendingKey = (path: string) => `mem-plus-pending-embed:${digest(path)}`;

// Persist only an opaque reference to a missing chunk, never the path or text.
// clearSource drops the marker with its document. A reloaded workspace starts
// asleep; neither startup nor reconciliation is permission to start inference.
function pendingStore({ db, workspaceDir, model }: NonNullable<AutoEmbedOptions["pending"]>, limit: number) {
  const scope = digest(JSON.stringify([workspaceDir, model]));
  const prefix = "mem-plus-pending-embed:*";
  // Value: writtenAt (ms), scope digest and the 64-character chunk ID.
  const scoped = `*:${scope}:*`;
  const cutoff = () => Date.now() - PENDING_TTL_MS;
  return {
    restore() {
      return db.prepare(`SELECT m.key, m.value, c.path FROM (
          SELECT key,value,rowid AS seq FROM memory_index_meta WHERE key GLOB ?
            AND CAST(value AS INTEGER) > ? AND value GLOB ? ORDER BY rowid DESC LIMIT ?
        ) m JOIN memory_index_chunks c ON c.id = substr(m.value,-64)
        WHERE c.source = 'memory' AND c.model = ? AND length(c.embedding) = 0 ORDER BY m.seq`)
        .all(prefix, cutoff(), scoped, limit, model) as { key: string; value: string; path: string }[];
    },
    remember(path: string) {
      const key = pendingKey(path);
      const row = db.prepare(`INSERT OR REPLACE INTO memory_index_meta(key,value)
        SELECT ?, ? || id FROM memory_index_chunks
        WHERE path = ? AND source = 'memory' AND model = ? AND length(embedding) = 0
        ORDER BY end_line DESC, start_line DESC, chunk_rowid DESC LIMIT 1 RETURNING value`)
        .get(key, `${Date.now()}:${scope}:`, path, model) as {value: string} | undefined;
      if (!row) return;
      db.prepare(`DELETE FROM memory_index_meta WHERE key GLOB ? AND (CAST(value AS INTEGER) <= ? OR key IN (
        SELECT key FROM memory_index_meta WHERE key GLOB ? AND value GLOB ?
        ORDER BY rowid DESC LIMIT -1 OFFSET ?))`).run(prefix, cutoff(), prefix, scoped, limit);
      return row.value;
    },
    // Conditional deletion prevents a second instance consuming the same pass
    // or deleting a newer write to the same document while it was waiting.
    take(path: string, value: string) {
      return db.prepare("DELETE FROM memory_index_meta WHERE key = ? AND value = ?").run(pendingKey(path), value).changes === 1
        && Number.parseInt(value, 10) > cutoff();
    },
  };
}
/** 暂停中的重臂间隔：大于 power.ts 的 20 s TTL，每次重臂都见到新电源状态。 */
const PAUSE_RETRY_MS = 30_000;

// All project instances share one inference service. Automatic admission and
// activity therefore belong to the process, not to one project's timer.
const activityOwners = new Map<symbol, Set<string>>();
let lastActivityAt = 0;
let automaticPass: AbortController | undefined;
let nextAutomaticAt = 0;

export function createEmbeddingActivity(): {
  update(sessionID: string, active: boolean): void;
  dispose(): void;
} {
  const owner = Symbol("embedding activity");
  const sessions = new Set<string>();
  activityOwners.set(owner, sessions);
  return {
    update(sessionID, active) {
      if (!activityOwners.has(owner)) return;
      lastActivityAt = Date.now();
      if (active) { sessions.add(sessionID); automaticPass?.abort(); }
      else sessions.delete(sessionID);
    },
    dispose() { activityOwners.delete(owner); },
  };
}

export function createAutoEmbedScheduler(options: AutoEmbedOptions): AutoEmbedScheduler {
  const debounceMs = options.debounceMs ?? DEFAULT_DEBOUNCE_MS;
  const budget = options.budget ?? DEFAULT_BUDGET;
  const maxPaths = options.maxPaths ?? DEFAULT_MAX_PATHS;
  const maxPassMs = options.maxPassMs ?? DEFAULT_MAX_PASS_MS;
  const cooldownMs = options.cooldownMs ?? DEFAULT_COOLDOWN_MS;
  const controller = new AbortController();
  const paths = new Set<string>();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let pauseTimer: ReturnType<typeof setTimeout> | undefined;
  let pauseLogged = false;
  let inFlight: Promise<void> | undefined;
  let disposed = false;
  let waitingForModel = false;
  const pending = options.enabled && options.pending ? pendingStore(options.pending, maxPaths) : undefined;
  const tickets = new Map<string, string>();
  const restored = new Map<string, string>();
  if (pending) {
    try {
      for (const row of pending.restore()) {
        if (row.key !== pendingKey(row.path)) continue;
        paths.add(row.path);
        tickets.set(row.path, row.value);
        restored.set(row.path, row.value.slice(-64));
      }
      waitingForModel = paths.size > 0;
      if (waitingForModel) options.log(`auto-embed: restored ${paths.size} pending document(s); waiting for write or query`);
    } catch (error) { options.log("auto-embed: pending restore failed", error); }
  }

  function run(): Promise<void> {
    if (disposed || controller.signal.aborted) return Promise.resolve();
    if (inFlight) return inFlight;
    inFlight = runPass().catch((error) => {
      if (!disposed) options.log("auto-embed failed", error);
    }).finally(() => {
      inFlight = undefined;
      if (paths.size > 0 && !waitingForModel && pauseTimer === undefined && !disposed) scheduleAgain();
    });
    return inFlight;
  }

  async function runPass(): Promise<void> {
    if (paths.size === 0) return;
    const quietDelay = Math.max(0, lastActivityAt + debounceMs - Date.now(), nextAutomaticAt - Date.now());
    if (automaticPass || [...activityOwners.values()].some(sessions => sessions.size > 0) || quietDelay > 0) {
      pause(Math.max(quietDelay, PAUSE_RETRY_MS));
      return;
    }
    // 电池暂停：在 `paths.clear()` 之前退出，队列一字不动。每回合只记一次
    // 日志（电池期每次 schedule 都会进来，逐次刷屏没信息量）。
    const paused = await options.pausedOnBattery?.();
    if (disposed || controller.signal.aborted) return;
    if (paused) {
      if (paths.size > 0) {
        if (!pauseLogged) {
          pauseLogged = true;
          options.log(`auto-embed: paused on battery, ${paths.size} document(s) queued`);
        }
        if (pauseTimer === undefined && !disposed) {
          pauseTimer = setTimeout(() => {
            pauseTimer = undefined;
            void run();
          }, PAUSE_RETRY_MS);
        }
      }
      return;
    }
    if (pauseLogged) {
      pauseLogged = false;
      options.log(`auto-embed: power restored, one bounded pass for ${paths.size} queued document(s)`);
    }
    if (options.serviceReady) {
      // Arm before awaiting the probe so a concurrent query or write can
      // invalidate a stale negative result. No timer polls a cold service.
      waitingForModel = true;
      if (!(await options.serviceReady())) {
        if (!disposed) options.log(`auto-embed: model not loaded, ${paths.size} document(s) queued until another write or successful vector query`);
        return;
      }
      waitingForModel = false;
    }
    if (disposed || controller.signal.aborted) return;
    // Recheck after asynchronous probes: another project or a foreground turn
    // may have taken admission while power/service discovery was pending.
    if (automaticPass || [...activityOwners.values()].some(sessions => sessions.size > 0) || Date.now() < nextAutomaticAt || Date.now() < lastActivityAt + debounceMs) {
      pause(PAUSE_RETRY_MS);
      return;
    }
    const queued = [...paths];
    paths.clear();
    const restoredIds = new Map(restored);
    restored.clear();
    const batch = queued.filter(path => {
      const ticket = tickets.get(path);
      tickets.delete(path);
      if (!pending || !ticket) return true;
      try { return pending.take(path, ticket); }
      catch (error) { options.log("auto-embed: pending claim failed", error); return false; }
    });
    if (batch.length === 0) return;
    const passController = new AbortController();
    automaticPass = passController;
    const signal = AbortSignal.any([controller.signal, passController.signal]);
    const deadline = setTimeout(() => passController.abort(), maxPassMs);
    try {
      const embedded = await options.embedMissing(budget, signal, batch, restoredIds);
      if (embedded > 0) options.log(`auto-embed: ${embedded} chunk(s) from new memory`);
      if (embedded >= budget || signal.aborted) options.log("auto-embed: automatic budget ended; remaining chunks stay keyword-searchable until explicit repair");
    } finally {
      clearTimeout(deadline);
      if (automaticPass === passController) automaticPass = undefined;
      nextAutomaticAt = Date.now() + cooldownMs;
    }
  }

  function pause(delayMs: number): void {
    if (pauseTimer !== undefined) clearTimeout(pauseTimer);
    pauseTimer = setTimeout(() => { pauseTimer = undefined; void run(); }, delayMs);
  }

  function scheduleAgain(): void {
    if (!options.enabled || disposed || controller.signal.aborted) return;
    if (timer !== undefined) clearTimeout(timer);
    timer = setTimeout(() => {
      timer = undefined;
      void run();
    }, Math.max(debounceMs, nextAutomaticAt - Date.now()));
  }

  return {
    notifyModelReady() {
      if (!waitingForModel || disposed || !paths.size) return;
      waitingForModel = false;
      if (!inFlight) scheduleAgain();
    },
    schedule(file: string): void {
      if (!options.enabled || disposed || controller.signal.aborted) return;
      if (file) {
        paths.delete(file);
        restored.delete(file);
        tickets.delete(file);
        if (pending) {
          try {
            const ticket = pending.remember(file);
            if (ticket) tickets.set(file, ticket);
          } catch (error) { options.log("auto-embed: pending save failed; using memory queue", error); }
        }
        paths.add(file);
      }
      if (paths.size === 0) return;
      waitingForModel = false;
      // A burst larger than this is a bulk import; leave the remainder to the
      // manual reindex rather than building an unbounded IN list.
      while (paths.size > maxPaths) {
        const oldest = paths.values().next().value;
        if (oldest === undefined) break;
        paths.delete(oldest);
        restored.delete(oldest);
        tickets.delete(oldest);
      }
      if (inFlight) {
        // A timer should not fire into an in-flight pass; the finally block
        // reschedules for anything that arrived while it ran.
        if (timer !== undefined) {
          clearTimeout(timer);
          timer = undefined;
        }
        return;
      }
      if (pauseTimer === undefined) scheduleAgain();
    },
    async dispose(): Promise<void> {
      disposed = true;
      paths.clear();
      tickets.clear();
      restored.clear();
      controller.abort();
      if (timer !== undefined) clearTimeout(timer);
      timer = undefined;
      if (pauseTimer !== undefined) clearTimeout(pauseTimer);
      pauseTimer = undefined;
      await inFlight;
    },
  };
}

// The auto-capture ingestion pipeline, ported from opencode-mem's
// `performAutoCapture` / `capturePrompt` (opencode-mem/src/services/auto-capture.ts).
//
//   landing → claim → slice turn → bounded markdown context → LLM structured
//   extraction → filter type="skip" → render → append memory/YYYY-MM-DD.md
//
// Storage stays openclaw's: the appended file is chunked, embedded, FTS-indexed and
// provenance-tagged by the memory indexer. Only *how text enters* the system changed.
import {
  CAPTURE_CLAIM_TTL_MS,
  CAPTURE_DEFAULT_MAX_CONTEXT_BYTES,
  CAPTURE_DEFAULT_MAX_RETRIES,
  CAPTURE_LATEST_MEMORY_CHARS,
  CAPTURE_RETRY_BASE_DELAY_MS,
} from "./constants.js";
import { getCaptureMarkdownBudget, buildCaptureMarkdownContext } from "./context.js";
import { extractCaptureSummary, resolveCaptureSystemPrompt } from "./extract.js";
import {
  claimCapturePrompt,
  listPendingCapturePrompts,
  markCapturePromptCaptured,
  recordCaptureWriteStarted,
  recordCaptureAttempt,
  reclaimOrphanedCapturePrompts,
  releaseCaptureClaim,
  deleteCapturePrompt,
  withdrawPendingPrompt,
  pauseDeletedSession,
} from "./landing.js";
import { captureEntryKey, captureEntryMarker, renderCaptureEntry } from "./render.js";
import type {
  CaptureDependencies,
  CaptureOutcome,
  CapturePromptRecord,
  CaptureTurn,
} from "./types.js";
import { appendCaptureEntry, readCaptureTargetText, resolveCaptureWriteTarget } from "./write.js";
import { isMemorySessionForgotten } from "../memory-forget-guards.js";
import { isCaptureFragmentForgotten } from "../memory-fragment-guard.js";
import { resolveMemoryCoreWriteWorkspaceDir } from "../dreaming-state.js";
import { isMemoryWorkspaceLockContention, withMemoryWorkspaceLock } from "../memory-workspace-lock.js";

/**
 * Guards against overlapping sweeps, exactly as opencode-mem's module flag does.
 * OpenCode V2 loads this module for multiple workspaces; dropping a concurrent
 * request can leave another session's final turn pending with no later trigger.
 * Queue requests instead, retaining each caller's dependencies and outcomes while
 * keeping the reference's one-sweep concurrency limit.
 */
let captureSweepTail: Promise<void> = Promise.resolve();

// A sweep holds detached records until it releases its claims. Queue behind
// it so a late claim release cannot overwrite a withdrawal.
export function withdrawCapturePrompt(...args: Parameters<typeof withdrawPendingPrompt>) {
  const result = captureSweepTail.then(() => withdrawPendingPrompt(...args));
  captureSweepTail = result.then(() => {}, () => {});
  return result;
}

export function pauseDeletedCaptureSession(workspaceDir: string, sessionId: string) {
  const result = captureSweepTail.then(() => pauseDeletedSession({ workspaceDir, sessionId, maxRetries: CAPTURE_DEFAULT_MAX_RETRIES }));
  captureSweepTail = result.then(() => {}, () => {});
  return result;
}

// Separate from extraction retries. A complete snapshot can still supply the
// exact turn during the normal pending-record retention period.
const MISSING_SOURCE_LIMIT = 3;

export function historyPaused(retry: CapturePromptRecord["historyRetry"]): boolean {
  return retry?.sessionDeleted === true || (retry?.missing?.consecutive ?? 0) >= MISSING_SOURCE_LIMIT;
}

const defaultDelay = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function writeDefaultEntry(params: {
  replyIds?: readonly string[];
  deps: CaptureDependencies;
  record: CapturePromptRecord;
  rendered: string;
  entryKey: string;
  nowMs: number;
}): Promise<{ relativePath: string }> {
  const target = resolveCaptureWriteTarget({
    workspaceDir: params.deps.workspaceDir,
    nowMs: params.nowMs,
    timezone: params.deps.timezone,
  });
  await withMemoryWorkspaceLock(resolveMemoryCoreWriteWorkspaceDir(params.deps.workspaceDir), async () => {
    if (isMemorySessionForgotten(params.record.sessionId) || await isCaptureFragmentForgotten(params.record, params.replyIds)) {
      throw new Error("Memory source was forgotten before capture publication");
    }
    if (params.deps.writeEntry) {
      await params.deps.writeEntry({
        record: params.record,
        day: target.day,
        relativePath: target.relativePath,
        rendered: params.rendered,
        entryKey: params.entryKey,
      });
    } else {
      await appendCaptureEntry({
        absolutePath: target.absolutePath,
        rendered: params.rendered,
        entryKey: params.entryKey,
      });
    }
  });
  return { relativePath: target.relativePath };
}

async function capturePrompt(params: {
  deps: CaptureDependencies;
  record: CapturePromptRecord;
  maxRetries: number;
  nowMs: number;
}): Promise<CaptureOutcome> {
  const { deps, record } = params;
  let replyIds: readonly string[] | undefined;
  const forgotten = async () => isMemorySessionForgotten(record.sessionId) || await isCaptureFragmentForgotten(record, replyIds);
  const promptId = record.id;
  // Tracks the record whose claim must be released when this function unwinds, so a
  // throw between "claimed" and "captured" cannot strand the prompt at state 2.
  const claim: { current: CapturePromptRecord | null } = { current: null };
  let attempt = record.captureAttempts || 0;
  let outcome: CaptureOutcome = { kind: "pending", promptId };

  try {
    if (await forgotten()) {
      await deleteCapturePrompt(record);
      return { kind: "skipped", promptId };
    }
    const first = await claimCapturePrompt(record, params.nowMs);
    if (!first) {
      return { kind: "claimed", promptId };
    }
    claim.current = first;
    let active = first;
    if (active.modelRetryAfter !== undefined) {
      active = { ...active };
      delete active.modelRetryAfter;
      delete active.wakeForModelLookup;
      claim.current = active;
    }

    while (attempt < params.maxRetries) {
      attempt += 1;
      let written: { relativePath: string } | null = null;
      let extracting = false;
      try {
        const entryKey = captureEntryKey(active);
        const target = resolveCaptureWriteTarget({
          workspaceDir: deps.workspaceDir,
          nowMs: active.writeStartedAt ?? params.nowMs,
          timezone: deps.timezone,
        });
        const alreadyWritten = deps.hasEntry
          ? await deps.hasEntry({ record: active, day: target.day, entryKey })
          : !deps.writeEntry && (await readCaptureTargetText(target.absolutePath)).includes(captureEntryMarker(entryKey));
        if (alreadyWritten) {
          written = { relativePath: target.relativePath };
        } else {
          let turn: CaptureTurn | null;
          try {
            const restored = deps.restoredTurn?.(active);
            // A write in doubt still needs the marker check above, even while paused.
            if (!restored && historyPaused(active.historyRetry)) return { kind: "pending", promptId };
            turn = restored ?? await deps.loadTurn(active);
          } catch (error) {
            if (deps.isHistoryFailure?.(error)) {
              // A typed missing session can recur across rapid host restarts.
              // Other history failures retain one immediate recovery opportunity.
              const failures = (active.historyRetry?.failures ?? 0) + 1;
              const source = deps.missingHistorySource?.(error);
              const cap = failures === 1 ? (source === "session" ? 60_000 : 0) : Math.min(6 * 3_600_000, 300_000 * 2 ** (failures - 2));
              const after = params.nowMs + Math.round(cap * (0.5 + Math.random() / 2));
              const previous = active.historyRetry?.missing;
              const missing = source ? {
                source, consecutive: previous?.source === source ? previous.consecutive + 1 : 1,
              } : undefined;
              claim.current = { ...active, historyRetry: { failures, after, missing } };
            }
            throw error;
          }
          if (active.historyRetry) {
            active = { ...active };
            delete active.historyRetry;
            claim.current = active;
          }
          if (!turn || (turn.textResponses.length === 0 && turn.toolCalls.length === 0)) {
            // Nothing to summarise yet: leave the prompt pending for the next sweep.
            return { kind: "pending", promptId };
          }

          const loadedLatest = deps.loadLatestMemory
            ? await deps.loadLatestMemory(active).catch(() => null)
            : null;
          const latestMemory = loadedLatest
            ? loadedLatest.slice(0, CAPTURE_LATEST_MEMORY_CHARS)
            : null;

          replyIds = turn.replyIds;
          if (await forgotten()) {
            await deleteCapturePrompt(active);
            claim.current = null;
            return { kind: "skipped", promptId };
          }

          const context = buildCaptureMarkdownContext({
            userPrompt: active.content,
            textResponses: turn.textResponses,
            toolCalls: turn.toolCalls,
            latestMemory,
            maxContextBytes: getCaptureMarkdownBudget(CAPTURE_DEFAULT_MAX_CONTEXT_BYTES),
          });

          const systemPrompt = resolveCaptureSystemPrompt(active);
          extracting = true;
          const summary = await extractCaptureSummary({
            context,
            record: active,
            systemPrompt,
            completeStructured: deps.completeStructured,
            complete: deps.complete,
          });
          extracting = false;

          if (await forgotten()) {
            await deleteCapturePrompt(active);
            claim.current = null;
            return { kind: "skipped", promptId };
          }
          if (!summary || summary.type === "skip") {
            await deleteCapturePrompt(active);
            claim.current = null;
            return { kind: "skipped", promptId };
          }

          active = await recordCaptureWriteStarted(active, params.nowMs);
          claim.current = active;
          const rendered = renderCaptureEntry({
            summary,
            entryKey,
            nowMs: active.writeStartedAt!,
            projectKey: record.projectKey,
            sessionId: record.sessionId,
          });
          written = await writeDefaultEntry({
            replyIds,
            deps,
            record: active,
            rendered,
            entryKey,
            nowMs: active.writeStartedAt!,
          });
        }

        // The reference updates separate SQL columns; our KV replaces the whole
        // record. Publish the link and completion together, without a stale copy.
        if (await forgotten()) {
          await deleteCapturePrompt(active);
          claim.current = null;
          return { kind: "skipped", promptId };
        }
        await markCapturePromptCaptured({ ...active, linkedMemoryId: entryKey });
        claim.current = null;
        return { kind: "captured", promptId, relativePath: written.relativePath };
      } catch (error) {
        if (await forgotten()) {
          await deleteCapturePrompt(active);
          claim.current = null;
          return { kind: "skipped", promptId };
        }
        const message = describeError(error);
        if (!extracting) {
          // Storage failure is not a failed extraction. A writer may have appended
          // before throwing (for example while recording provenance). A later sweep
          // checks the original marker, even after compaction or midnight, and only
          // skips extraction when the entry really exists.
          // Unlike the reference's broad retry catch, target reads, host access and
          // skip deletion also retain retries: only failed extraction spends them.
          const retry = claim.current?.historyRetry;
          const detail = historyPaused(retry) ? ` historyPaused=${retry?.missing?.source}`
            : retry && retry.after > params.nowMs ? ` retryAfter=${new Date(retry.after).toISOString()}` : "";
          outcome = { kind: "failed", promptId, error: message + detail,
            ...(isMemoryWorkspaceLockContention(error) ? { retryableWorkspaceLock: true } : {}) };
          break;
        }
        // A host lookup can fail during startup before generation even begins.
        // Preserve the last attempt twice, then charge persistent misconfiguration
        // normally, without issuing multiple identical requests in one sweep.
        const lookup = error instanceof Error && "modelNotFound" in error && error.modelNotFound === true;
        const deferred = active.modelLookupDeferrals ?? 0;
        const grace = lookup && deferred < 2;
        const unavailable = error instanceof Error && "statusCode" in error && error.statusCode === 503;
        const refused = error instanceof Error && "connectionRefused" in error && error.connectionRefused === true;
        // RFC 9110 §15.6.4: spread the existing budget across later sweeps.
        // Use the failure time, since a queued sweep can itself take minutes.
        if (grace || (attempt < params.maxRetries && (lookup || unavailable || refused))) {
          const delay = (lookup ? deferred === 0 : attempt === 1) ? 180_000 : 900_000;
          const after = Math.max(Date.now(), params.nowMs) + delay + Math.floor(Math.random() * 30_000);
          const next = { ...active, modelRetryAfter: after, ...(grace || refused ? { wakeForModelLookup: true as const } : {}) };
          claim.current = grace ? { ...next, modelLookupDeferrals: deferred + 1 } : await recordCaptureAttempt(next);
          const reason = lookup ? message : refused ? "ECONNREFUSED" : "HTTP 503";
          outcome = { kind: "failed", promptId, error: `${reason} retryAfter=${new Date(after).toISOString()}` };
          break;
        }
        active = await recordCaptureAttempt(active);
        claim.current = active;

        if (attempt < params.maxRetries) {
          await (deps.delay ?? defaultDelay)(
            CAPTURE_RETRY_BASE_DELAY_MS * Math.pow(2, attempt - 1),
          );
        } else {
          outcome = { kind: "exhausted", promptId, error: message };
          break;
        }
      }
    }
  } catch (error) {
    outcome = { kind: "failed", promptId, error: describeError(error),
      ...(isMemoryWorkspaceLockContention(error) ? { retryableWorkspaceLock: true } : {}) };
  } finally {
    const held = claim.current;
    if (held && held.captured === 2) {
      try {
        await releaseCaptureClaim(held);
        if (held.wakeForModelLookup && held.modelRetryAfter) deps.scheduleModelLookup?.(held.id, held.modelRetryAfter);
      } catch {
        // A stuck claim is recovered by `reclaimOrphanedCapturePrompts` after the TTL.
      }
    }
  }
  return outcome;
}

/**
 * Run one capture sweep: reclaim orphaned claims, then drain pending prompts for
 * `sessionId` (or every session when omitted).
 *
 * The reclaim is namespace-wide, because a claim orphaned by a crash has to be reachable
 * from whichever instance runs next; the drain stays scoped to this workspace, and
 * therefore to the project the capture belongs to. See `reclaimOrphanedCapturePrompts`.
 */
export async function performCapture(params: {
  deps: CaptureDependencies;
  sessionId?: string;
  promptIds?: ReadonlySet<string>;
  maxRetries?: number;
  nowMs?: number;
}): Promise<CaptureOutcome[]> {
  const previous = captureSweepTail;
  let release!: () => void;
  // The tail only resolves, even when the sweep throws, so a failed storage
  // scan cannot poison every later request's admission promise.
  captureSweepTail = new Promise<void>((resolve) => { release = resolve; });
  await previous;
  try {
    const nowMs = params.nowMs ?? Date.now();
    const maxRetries = params.maxRetries ?? CAPTURE_DEFAULT_MAX_RETRIES;
    await reclaimOrphanedCapturePrompts({
      nowMs,
      ttlMs: CAPTURE_CLAIM_TTL_MS,
    });

    const pending = await listPendingCapturePrompts({
      workspaceDir: params.deps.workspaceDir,
      sessionId: params.sessionId,
      maxRetries,
    });
    const prompts = pending.filter(record => {
      if (params.promptIds && !params.promptIds.has(record.id)) return false;
      if (record.modelRetryAfter && record.modelRetryAfter > nowMs) {
        if (isMemorySessionForgotten(record.sessionId)) return true;
        if (record.wakeForModelLookup && !record.historyRetry?.sessionDeleted) params.deps.scheduleModelLookup?.(record.id, record.modelRetryAfter);
        return false;
      }
      return !record.historyRetry || (!historyPaused(record.historyRetry) && record.historyRetry.after <= nowMs) ||
        record.writeStartedAt !== undefined || isMemorySessionForgotten(record.sessionId) || params.deps.restoredTurn?.(record);
    });
    if (prompts.length === 0) {
      return [];
    }

    if (!params.deps.restoredTurn) await params.deps.importFragmentGuards?.(prompts);
    const scoped = params.deps.forSweep?.(prompts) ?? params.deps;
    const deps = {
      ...scoped,
      restoredTurn: params.deps.restoredTurn ?? scoped.restoredTurn,
      scheduleModelLookup: params.deps.scheduleModelLookup ?? scoped.scheduleModelLookup,
    };
    const outcomes: CaptureOutcome[] = [];
    for (const prompt of prompts) {
      outcomes.push(await capturePrompt({ deps, record: prompt, maxRetries, nowMs }));
    }
    return outcomes;
  } finally {
    release();
  }
}

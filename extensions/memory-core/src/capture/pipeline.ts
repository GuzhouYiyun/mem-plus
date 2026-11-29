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
} from "./landing.js";
import { captureEntryKey, captureEntryMarker, renderCaptureEntry } from "./render.js";
import type {
  CaptureDependencies,
  CaptureOutcome,
  CapturePromptRecord,
} from "./types.js";
import { appendCaptureEntry, readCaptureTargetText, resolveCaptureWriteTarget } from "./write.js";

/**
 * Guards against overlapping sweeps, exactly as opencode-mem's module flag does.
 * OpenCode V2 loads this module for multiple workspaces; dropping a concurrent
 * request can leave another session's final turn pending with no later trigger.
 * Queue requests instead, retaining each caller's dependencies and outcomes while
 * keeping the reference's one-sweep concurrency limit.
 */
let captureSweepTail: Promise<void> = Promise.resolve();

const defaultDelay = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function writeDefaultEntry(params: {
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
  return { relativePath: target.relativePath };
}

async function capturePrompt(params: {
  deps: CaptureDependencies;
  record: CapturePromptRecord;
  maxRetries: number;
  nowMs: number;
}): Promise<CaptureOutcome> {
  const { deps, record } = params;
  const promptId = record.id;
  // Tracks the record whose claim must be released when this function unwinds, so a
  // throw between "claimed" and "captured" cannot strand the prompt at state 2.
  const claim: { current: CapturePromptRecord | null } = { current: null };
  let attempt = record.captureAttempts || 0;
  let outcome: CaptureOutcome = { kind: "pending", promptId };

  try {
    const first = await claimCapturePrompt(record, params.nowMs);
    if (!first) {
      return { kind: "claimed", promptId };
    }
    claim.current = first;
    let active = first;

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
          const turn = await deps.loadTurn(active);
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
          });
          written = await writeDefaultEntry({
            deps,
            record: active,
            rendered,
            entryKey,
            nowMs: active.writeStartedAt!,
          });
        }

        // The reference updates separate SQL columns; our KV replaces the whole
        // record. Publish the link and completion together, without a stale copy.
        await markCapturePromptCaptured({ ...active, linkedMemoryId: entryKey });
        claim.current = null;
        return { kind: "captured", promptId, relativePath: written.relativePath };
      } catch (error) {
        const message = describeError(error);
        if (!extracting) {
          // Storage failure is not a failed extraction. A writer may have appended
          // before throwing (for example while recording provenance). A later sweep
          // checks the original marker, even after compaction or midnight, and only
          // skips extraction when the entry really exists.
          // Unlike the reference's broad retry catch, target reads, host access and
          // skip deletion also retain retries: only failed extraction spends them.
          outcome = { kind: "failed", promptId, error: message };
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
    outcome = { kind: "failed", promptId, error: describeError(error) };
  } finally {
    const held = claim.current;
    if (held && held.captured === 2) {
      try {
        await releaseCaptureClaim(held);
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

    const prompts = await listPendingCapturePrompts({
      workspaceDir: params.deps.workspaceDir,
      sessionId: params.sessionId,
      maxRetries,
    });
    if (prompts.length === 0) {
      return [];
    }

    const outcomes: CaptureOutcome[] = [];
    for (const prompt of prompts) {
      outcomes.push(await capturePrompt({ deps: params.deps, record: prompt, maxRetries, nowMs }));
    }
    return outcomes;
  } finally {
    release();
  }
}

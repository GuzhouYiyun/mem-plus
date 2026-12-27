// Pre-compaction memory flush: the admission policy.
//
// WHAT THIS IS
//   openclaw flushes memory before the context is compacted -- a hidden agent
//   turn that writes whatever is worth keeping into `memory/YYYY-MM-DD.md`, so the
//   words a compaction is about to discard are already on disk. Ported from
//   `extensions/memory-core/src/flush-plan.ts` (prompt, thresholds) and
//   `src/auto-reply/reply/memory-flush.ts` (the gate).
//
// WHAT MOVED AND WHY
//   `resolveEffectivePromptTokens` and `estimatePromptTokensForMemoryFlush` are
//   upstream's own estimate of the *next* prompt's cost, used to trigger a flush
//   before the request that would cross the threshold. mem-plus gates on the
//   last observed usage instead: OpenCode reports real token counts per assistant
//   message, so there is nothing left to estimate, and an estimate of a request
//   that has not been sent is a number nobody can check.
//
//   `resolveResponsesServerCompactionThreshold` (Anthropic / OpenAI Responses
//   server-side compaction plans) is not ported: those are provider-internal
//   thresholds, and mem-plus reads OpenCode's own `Model.Info.limit.context`.
//
// WHEN THE GATE RUNS
//   Once per inbound user prompt (`index.ts`'s `prompt` hook), matching upstream's
//   per-user-turn gate in reply preparation (`reply-agent-turn-preparation.ts:568`,
//   openclaw main f38495f7d). Before 2026-11-04 mem-plus ran it from the `context`
//   hook -- once per agent-loop model call -- so a long session paid a full
//   `ctx.session.context()` read on every model request instead of once per turn.
//   The `session.compaction.started` trigger is unchanged: it is the backstop for a
//   compaction the prompt-time gate did not see, not a second gate frequency.
//
// THE THRESHOLD IS A RATIO, NOT A TOKEN COUNT
//   Upstream defaults to `softThresholdTokens = 4000` but caps the reserved
//   compaction space at a quarter of the window, so the flush effectively runs at
//   75% of the window on every model whose window is large enough for the cap to
//   bind, and at `window - 4000` on the small ones. Writing the ratio directly is
//   the same policy with one fewer knob, and `flush.contextRatio` is that 0.75.
//
// NOT PORTED (owner's decision, 2026-11-04): `flush.enabled`
//   Upstream gates the whole mechanism on `agents.defaults.compaction.memoryFlush
//   .enabled` (`memory-flush-plan.ts:36`; `enabled === false` yields no plan and no
//   flush, default on). mem-plus does not expose that switch: pre-compaction flush
//   is the memory organ's own function -- the thing that keeps a compaction from
//   erasing what capture has not written yet -- so an off switch is an off switch
//   for the organ, and the settings page offered exactly one control for it. The
//   behaviour is upstream's default; what differs is that it cannot be turned off.
//   An existing `config.jsonc` key `flush.enabled` parses and is ignored.
//
// NOT PORTED: upstream's `flush.model`
//   Upstream's flush can name its own model. mem-plus reads one model for every
//   hosted turn -- `model.hostedModel`, which the flush already runs on through
//   `captureDeps` -- so a second key would be a second name for one setting. It
//   was read here and then never consumed (`FlushConfig.hostedModel` had zero
//   use sites), which made the settings page offer two identical pickers. The
//   key stays accepted-and-ignored so an existing `config.jsonc` still parses,
//   but nothing reads it.
//
// NOT PORTED: `forceFlushTranscriptBytes`
//   Upstream's second trigger is the transcript's own size (2 MB default), read at
//   gate time from the session entry. OpenCode's compaction event carries
//   `reason`, `recent` and an optional `inputID` and no byte count, and the flush
//   gate reads real token usage off assistant messages, so there is no equivalent
//   number to compare. A knob nothing feeds would be a lie in `config.jsonc`.
import { buildCaptureSystemPrompt } from "../../extensions/memory-core/src/capture/extract.js";
import { detectCaptureLanguage, getCaptureLanguageName } from "../../extensions/memory-core/src/capture/language.js";

/**
 * The occupancy that opens the gate: openclaw's `MAX_COMPACTION_RESERVE_RATIO` is
 * 0.25, so the flush runs at the complement, 0.75. One constant, because it is both
 * the default `flush.contextRatio` and the gate's own fallback -- a second name for
 * the same number is a second place for it to change.
 */
const DEFAULT_CONTEXT_RATIO = 0.75;

export type FlushConfig = {
  /**
   * Context occupancy that triggers a flush, as a fraction of the model's window.
   * Upstream's effective 0.75, stated directly.
   */
  readonly contextRatio: number;
  // Upstream's `flush.model` is deliberately absent: the flush turn runs on
  // `model.hostedModel` like every other hosted turn. See the file header.
  // Upstream's `flush.enabled` is deliberately absent too: pre-compaction flush is
  // always on. See the file header.
};

export function readFlushConfig(options: unknown): FlushConfig {
  const root =
    typeof options === "object" && options !== null ? (options as Record<string, unknown>) : {};
  const nested =
    typeof root["flush"] === "object" && root["flush"] !== null
      ? (root["flush"] as Record<string, unknown>)
      : {};

  const ratio = nested["contextRatio"];
  const contextRatio =
    typeof ratio === "number" && Number.isFinite(ratio) && ratio > 0 && ratio < 1
      ? ratio
      : DEFAULT_CONTEXT_RATIO;

  return {
    contextRatio,
  };
}

/**
 * The window the current model advertises, or 0 when it is unknown.
 *
 * 0 is the honest "cannot compute a ratio" answer, and it makes the gate refuse
 * rather than guess: a session whose model reports no context window is not
 * flushed on occupancy, and the compaction event remains as the only trigger.
 */
export function resolveContextWindow(limit: unknown): number {
  if (typeof limit !== "object" || limit === null) return 0;
  const context = (limit as { context?: unknown }).context;
  return typeof context === "number" && Number.isFinite(context) && context > 0
    ? Math.floor(context)
    : 0;
}

/**
 * The gate, in openclaw's shape: occupancy at or above the ratio.
 *
 * `shouldRunPreflightCompaction` upstream compares projected tokens against
 * `window - reserve`; with the reserve expressed as a ratio, that comparison is
 * `occupancy >= 1 - reserveRatio`.
 */
export function shouldFlushForOccupancy(params: {
  readonly totalTokens: number;
  readonly contextWindowTokens: number;
  readonly contextRatio: number;
}): boolean {
  const used = params.totalTokens;
  const window = params.contextWindowTokens;
  if (!(used > 0) || !(window > 0)) return false;
  const ratio =
    params.contextRatio > 0 && params.contextRatio < 1
      ? params.contextRatio
      : DEFAULT_CONTEXT_RATIO;
  const threshold = Math.floor(window * ratio);
  return threshold > 0 && used >= threshold;
}

// The host writes the file. Capture owns the response schema and skip convention.
export function buildFlushPrompt(dateStamp: string): string {
  return `Pre-compaction memory flush for ${dateStamp}. Extract only new durable facts and decisions from this session.`;
}

export function buildFlushSystemPrompt(conversation: string): string {
  const languageName = getCaptureLanguageName(detectCaptureLanguage(conversation));
  return buildCaptureSystemPrompt(languageName);
}

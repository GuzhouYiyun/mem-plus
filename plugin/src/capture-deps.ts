// The reserved seam: everything OpenCode-specific that the capture pipeline needs.
//
// `CaptureDependencies` was deliberately shaped so this is the only file that has
// to know OpenCode exists. `pipeline.ts` calls `loadTurn` and `complete`; everything
// else (claiming, retrying, rendering, appending) stays in the ported module.
import fs from "node:fs/promises";
import path from "node:path";
import { isSessionNotFoundError, OpenCode } from "@opencode/client";
import { Service } from "@opencode/client/service";
import { CAPTURE_LATEST_MEMORY_CHARS, CAPTURE_MAX_TOOL_INPUT_LENGTH } from "../../extensions/memory-core/src/capture/constants.js";
import { appendCaptureEntry, readCaptureTargetText } from "../../extensions/memory-core/src/capture/write.js";
import { captureEntryMarker } from "../../extensions/memory-core/src/capture/render.js";
import { isMemoryWorkspaceLockContention, withMemoryWorkspaceLock } from "../../extensions/memory-core/src/memory-workspace-lock.js";
import { isMemorySessionForgotten } from "../../extensions/memory-core/src/memory-forget-guards.js";
import { importCaptureFragmentGuards, readFragmentGuard } from "./fragment-guard.js";
import { dailyMemoryFile, homeProjectMemoryDir, memoryFile, memoryHomeDir } from "./paths.js";
import { resolveProjectKey } from "./project-key.js";
import { withMemoryFileLock } from "./memory-file-lock.js";
import { withWriteProvenance } from "./write-provenance.js";
import type { HostedModelRef } from "./model/config.js";
import { completeThroughHost } from "./llm.js";
import { asSessionMessage, type PluginContext, type SessionContentPart, type SessionMessageView } from "./opencode.js";
import type {
  CaptureDependencies,
  CaptureOutcome,
  CapturePromptRecord,
  CaptureTurn,
  CaptureToolCall,
} from "../../extensions/memory-core/src/capture/types.js";

/** `ctx.session.context` result: the same messages, read structurally. */
function readMessages(ctx: PluginContext, sessionID: string): Promise<readonly unknown[]> {
  return ctx.session.context({ sessionID } as Parameters<PluginContext["session"]["context"]>[0]);
}

type DurableMessagePage = {
  readonly data: readonly unknown[];
  readonly cursor?: { readonly next?: string | null };
};

export type DurableMessagePageReader = (
  sessionID: string,
  cursor?: string,
) => Promise<DurableMessagePage>;

let durableMessageClient: ReturnType<typeof OpenCode.make> | undefined;

/**
 * OpenCode V2's plugin context exposes `session.context`, but that endpoint is
 * model context and drops older messages after compaction. Adapt opencode-mem's
 * durable `session.messages` read through OpenCode's official HTTP client instead.
 * Service.discover is read-only and never starts or restarts the user's service.
 */
export const readDurableMessagePage: DurableMessagePageReader = async (sessionID, cursor) => {
  let client = durableMessageClient;
  if (!client) {
    const endpoint = await Service.discover();
    if (!endpoint) throw new Error("OpenCode service is not discoverable");
    client = OpenCode.make({ baseUrl: endpoint.url, headers: Service.headers(endpoint) });
    durableMessageClient = client;
  }
  try {
    return await client.message.list(
      cursor ? { sessionID, cursor } : { sessionID, limit: 100, order: "desc" },
      { signal: AbortSignal.timeout(15_000) },
    );
  } catch (error) {
    durableMessageClient = undefined;
    throw error;
  }
};

type CaptureHistoryErrorCode =
  | "CAPTURE_SESSION_NOT_FOUND"
  | "CAPTURE_PROMPT_NOT_FOUND"
  | "CAPTURE_HISTORY_UNAVAILABLE"
  | "CAPTURE_HISTORY_CURSOR_CYCLE";

class CaptureHistoryError extends Error {
  constructor(readonly code: CaptureHistoryErrorCode, sessionId: string, messageId?: string, cause?: unknown) {
    const detail = code === "CAPTURE_SESSION_NOT_FOUND"
      ? "Host reported missing session; record retained"
      : code === "CAPTURE_PROMPT_NOT_FOUND"
      ? "Prompt anchor absent from the completed durable-history read; record retained"
      : code === "CAPTURE_HISTORY_CURSOR_CYCLE"
        ? "Durable history repeated a pagination cursor; record retained"
        : "Durable history could not be read; record retained";
    super(`[${code}] ${detail} (session=${sessionId}${messageId ? ` message=${messageId}` : ""})`, { cause });
  }
}

type DurableTurn = { messages: readonly unknown[]; terminal: boolean };
type DurableTurnResult = DurableTurn | { error: CaptureHistoryError };
type DurableTurnReader = (record: CapturePromptRecord) => Promise<DurableTurn>;

/** One lazy pass per session and sweep; retain only the requested response slices. */
function createDurableTurnReader(
  records: readonly CapturePromptRecord[],
  readPage: DurableMessagePageReader,
): DurableTurnReader {
  const targets = new Map<string, Set<string>>();
  for (const record of records) {
    let ids = targets.get(record.sessionId);
    if (!ids) targets.set(record.sessionId, ids = new Set());
    ids.add(record.messageId);
  }
  const scans = new Map<string, Promise<Map<string, DurableTurnResult>>>();
  const scan = async (sessionId: string): Promise<Map<string, DurableTurnResult>> => {
    const remaining = new Set(targets.get(sessionId));
    const results = new Map<string, DurableTurnResult>();
    let cursor: string | undefined;
    const seen = new Set<string>();
    let window: unknown[] = [];
    let terminal = false;
    try {
      for (;;) {
        const page = await readPage(sessionId, cursor);
        for (const raw of page.data) {
          const message = asSessionMessage(raw);
          if (message.type === "idle") {
            terminal = true;
            // The first chronological idle ends this response slice. Discard
            // newer content, which cannot belong to the next older user prompt.
            window = [raw];
          } else if (message.type === "user") {
            if (message.id && remaining.delete(message.id)) {
              results.set(message.id, { messages: [raw, ...window.toReversed()], terminal });
              if (remaining.size === 0) return results;
            }
            window = [];
          } else {
            window.push(raw);
          }
        }
        const next = page.cursor?.next;
        if (!next) break;
        if (seen.has(next)) throw new CaptureHistoryError("CAPTURE_HISTORY_CURSOR_CYCLE", sessionId);
        seen.add(next);
        cursor = next;
      }
      for (const id of remaining) {
        results.set(id, { error: new CaptureHistoryError("CAPTURE_PROMPT_NOT_FOUND", sessionId, id) });
      }
    } catch (cause) {
      const code = isSessionNotFoundError(cause) && cause.sessionID === sessionId
        ? "CAPTURE_SESSION_NOT_FOUND" : "CAPTURE_HISTORY_UNAVAILABLE";
      const error = cause instanceof CaptureHistoryError
        ? cause : new CaptureHistoryError(code, sessionId, undefined, cause);
      // An older unreadable page must not discard complete targets already read.
      for (const id of remaining) results.set(id, { error });
    }
    return results;
  };
  return async (record) => {
    let pending = scans.get(record.sessionId);
    if (!pending) {
      pending = scan(record.sessionId);
      scans.set(record.sessionId, pending);
    }
    const result = (await pending).get(record.messageId);
    if (!result) throw new CaptureHistoryError("CAPTURE_PROMPT_NOT_FOUND", record.sessionId, record.messageId);
    if ("error" in result) throw result.error;
    return result;
  };
}

function sliceToolCall(part: SessionContentPart): CaptureToolCall | null {
  const name = part.name;
  if (typeof name !== "string" || name.length === 0) return null;
  const input = part.state?.input;
  let serialized = "";
  if (input !== undefined && input !== null) {
    try {
      serialized = JSON.stringify(input);
    } catch {
      serialized = String(input);
    }
  }
  if (serialized.length > CAPTURE_MAX_TOOL_INPUT_LENGTH) {
    serialized = `${serialized.slice(0, CAPTURE_MAX_TOOL_INPUT_LENGTH)}...`;
  }
  return { name, input: serialized };
}

/**
 * Pull the assistant turn that answers `record`'s prompt.
 *
 * The prompt's landing time alone cannot identify the reply: queued prompts and
 * tool continuations can span multiple assistant messages. Like opencode-mem's
 * getAIMessages / extractAIContent, anchor on the user message ID, then collect all
 * assistant parts before the next user message. For user prompts, OpenCode V2's
 * durable inboxID is already the user message ID recorded on the landing-zone entry.
 *
 * Returning `null` (no anchored assistant turn yet) is what keeps a prompt pending
 * instead of burning a retry -- the sweep runs after `session.execution.succeeded`,
 * so in practice the reply is already durable. A missing anchor, including history
 * hidden by compaction, must not borrow another prompt's later answer by timestamp.
 */
export async function loadAssistantTurn(
  ctx: PluginContext,
  record: CapturePromptRecord,
  readDurablePage?: DurableMessagePageReader,
): Promise<CaptureTurn | null> {
  return resolveAssistantTurn(ctx, record, readDurablePage ? createDurableTurnReader([record], readDurablePage) : undefined);
}

async function resolveAssistantTurn(
  ctx: PluginContext,
  record: CapturePromptRecord,
  readDurableTurn?: DurableTurnReader,
): Promise<CaptureTurn | null> {
  let messages: readonly unknown[];
  try {
    messages = await readMessages(ctx, record.sessionId);
  } catch {
    // Model context can fail independently of the durable transcript API.
    messages = [];
  }

  let promptIndex = messages.findIndex((raw) => {
    const message = asSessionMessage(raw);
    return message.type === "user" && message.id === record.messageId;
  });
  let durableTerminal: boolean | undefined;
  const hasTerminalBoundary = (): boolean => promptIndex >= 0 && (durableTerminal ?? messages
    .slice(promptIndex + 1).some((raw) => asSessionMessage(raw).type === "idle"));
  if ((promptIndex < 0 || !hasTerminalBoundary()) && readDurableTurn) {
    // Keep this prompt and its extraction retries on source failure. The pipeline
    // now reports that failure instead of hiding it as an ordinary pending turn.
    const durableTurn = await readDurableTurn(record);
    messages = durableTurn.messages;
    promptIndex = 0;
    // Keep terminal markers even when another user steers the active turn.
    // OpenCode V2 ends an execution with an `idle` message, not a user input.
    // opencode-mem's user-to-user text slicing remains below; admission still
    // needs the durable terminal boundary (schema/session-message.Idle).
    durableTerminal = durableTurn.terminal;
  }
  // A previous execution's delayed sweep can see the next execution streaming.
  // Missing completion is not a skip or failed extraction: leave the prompt
  // unclaimed for its own terminal sweep, including startup backlog recovery.
  if (promptIndex < 0 || !hasTerminalBoundary()) return null;

  return sliceCompletedTurn(messages, promptIndex + 1);
}

/** Only the successful, unrendered timeline carries both user IDs and idle events. */
export function snapshotTurnReader(workspaceDir: string, sessionId: string, messages: readonly unknown[],
  pending: ReadonlySet<string>): NonNullable<CaptureDependencies["restoredTurn"]> {
  // Detach the reply slices before indexing. The returned reader must not keep
  // the raw transcript and its potentially large tool outputs reachable.
  const turns = new Map<string, CaptureTurn>();
  let terminal = false;
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = asSessionMessage(messages[i]);
    if (message.type === "idle") terminal = true;
    if (!terminal || message.type !== "user" || !message.id || !pending.has(message.id)) continue;
    const turn = sliceCompletedTurn(messages, i + 1);
    if (turn) turns.set(message.id, turn);
    if (turns.size === pending.size) break;
  }
  return record => {
    if (record.workspaceDir !== workspaceDir || record.sessionId !== sessionId) return undefined;
    return turns.get(record.messageId);
  };
}

function sliceCompletedTurn(messages: readonly unknown[], start: number): CaptureTurn | null {
  const replyIds: string[] = [];
  const textResponses: string[] = [];
  const toolCalls: CaptureToolCall[] = [];
  for (let i = start; i < messages.length; i++) {
    const raw = messages[i];
    const message: SessionMessageView = asSessionMessage(raw);
    if (message.type === "user" || message.type === "idle") break;
    if (message.type !== "assistant") continue;
    // Retain an unknown identity so a guarded session cannot silently admit it.
    replyIds.push(message.id ?? "");
    for (const part of message.content ?? []) {
      if (part?.type === "text" && typeof part.text === "string" && part.text.trim().length > 0) {
        textResponses.push(part.text);
      } else if (part?.type === "tool") {
        const call = sliceToolCall(part);
        if (call) toolCalls.push(call);
      }
    }
  }
  return textResponses.length > 0 || toolCalls.length > 0
    ? { textResponses, toolCalls, replyIds }
    : null;
}

async function readTail(filePath: string, maxChars: number): Promise<string | null> {
  const text = await fs.readFile(filePath, "utf-8").catch((error: unknown) => {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  });
  if (text === null || text.length === 0) return null;
  return text.length <= maxChars ? text : text.slice(text.length - maxChars);
}

/**
 * Extraction transport: one prompt in, one completion out.
 *
 * One implementation, `hostedComplete`, and it must throw when the model cannot be reached:
 * openclaw's landing zone treats a rejected extraction as "not done yet", so the record
 * stays pending and is retried rather than being parked or dropped.
 */
export type CaptureCompleteOverride = (params: {
  systemPrompt: string;
  prompt: string;
}) => Promise<string>;

/**
 * Transport via the user's own OpenCode model. This is the only extraction transport:
 * the capture pipeline and the pre-compaction flush both go through it.
 *
 * `model` pins which OpenCode model runs the extraction (`model.hostedModel`).
 * Omitted, `ctx.generate.text` uses OpenCode's own default -- unchanged behavior.
 *
 * The call itself now goes through `completeThroughHost` so capture shares one model
 * entry point (and one log line) with promotion and dreaming. The override contract is
 * unchanged: it must throw on failure, because openclaw's landing zone keeps the record
 * pending and retries it rather than parking a memory forever.
 */
export function hostedComplete(
  ctx: PluginContext,
  model?: HostedModelRef,
  log: (message: string, detail?: unknown) => void = () => {},
): CaptureCompleteOverride {
  return async ({ systemPrompt, prompt }) => {
    const result = await completeThroughHost(
      ctx,
      { purpose: "capture extract", prompt, systemPrompt, ...(model ? { model } : {}) },
      log,
    );
    if (result.text === null) throw Object.assign(new Error(result.reason), {
      statusCode: result.statusCode, modelNotFound: result.modelNotFound, connectionRefused: result.connectionRefused,
    });
    return result.text;
  };
}

/** Log persistence outcomes on both startup recovery and ordinary turn sweeps. */
export function logCaptureOutcomes(
  outcomes: readonly CaptureOutcome[],
  log: (message: string, detail?: unknown) => void,
  source: "startup" | "settle" | "lookup",
): void {
  const label = source === "startup" ? "startup sweep" : source === "lookup" ? "model lookup sweep" : "sweep";
  if (outcomes.length === 0) {
    // performCapture waits for earlier sweeps, then reads eligible prompts.
    // This does not claim the entire landing zone is empty: other sessions,
    // workspaces or exhausted records can still have pending entries.
    log(`${label}: no outcomes (no eligible prompts)`);
    return;
  }
  const counts = new Map<CaptureOutcome["kind"], number>();
  for (const outcome of outcomes) {
    counts.set(outcome.kind, (counts.get(outcome.kind) ?? 0) + 1);
    const message = `${label}: ${outcome.kind} ${outcome.promptId}`;
    if (outcome.kind === "captured") {
      log(`${message} -> ${outcome.relativePath ?? "?"}`);
    } else if (outcome.kind === "failed" || outcome.kind === "exhausted") {
      log(message, outcome.error);
    } else {
      log(message);
    }
  }
  const summary = [...counts].map(([kind, count]) => `${kind}=${count}`).join(", ");
  log(`${label}: processed ${outcomes.length} prompt(s) (${summary})`);
}

export async function waitForLockRetry(signal: AbortSignal, delayMs = 1_000 + Math.floor(Math.random() * 1_000)): Promise<boolean> {
  const { setTimeout } = await import("node:timers/promises");
  try {
    await setTimeout(delayMs, undefined, { signal, ref: false });
  } catch (error) {
    if (!signal.aborted) throw error;
  }
  return !signal.aborted;
}

/** A landing has no durable sweep record yet. Retry only a known lock timeout. */
export async function landCapturePrompt(land: (retry: boolean) => Promise<unknown>, signal: AbortSignal, delayMs?: number): Promise<void> {
  try {
    await land(false);
  } catch (error) {
    if (!isMemoryWorkspaceLockContention(error) || signal.aborted || !(await waitForLockRetry(signal, delayMs))) throw error;
    await land(true);
  }
}

/** Retry once after contention, outside sweep admission. Other failures keep their own policy. */
export async function retryStartupCaptureLocks<T>(params: {
  outcomes: readonly CaptureOutcome[];
  signal: AbortSignal;
  sweep: (promptIds: ReadonlySet<string>) => Promise<T>;
  delayMs?: number;
}): Promise<T | undefined> {
  const ids = new Set(params.outcomes.filter(outcome => outcome.retryableWorkspaceLock).map(outcome => outcome.promptId));
  if (!ids.size || params.signal.aborted) return;
  if (await waitForLockRetry(params.signal, params.delayMs)) return params.sweep(ids);
  return undefined;
}

/**
 * Build the host half of the capture pipeline.
 *
 * `complete` folds the system prompt into a single user prompt on the hosted
 * path, because `ctx.generate.text` has no system parameter:
 * `buildBoundedSummaryPrompt` emits the conversation body only, and
 * `extractCaptureSummary` hands the system prompt back out separately for the
 * host to place. A local runtime gets both separately and templates them itself.
 */
export function createCaptureDependencies(
  ctx: PluginContext,
  complete: CaptureCompleteOverride,
  readDurablePage?: DurableMessagePageReader,
): CaptureDependencies {
  const deps: CaptureDependencies = {
    importFragmentGuards: records => importCaptureFragmentGuards(records, memoryHomeDir()),
    workspaceDir: ctx.location.directory,
    isHistoryFailure: error => error instanceof CaptureHistoryError,
    missingHistorySource(error) {
      if (!(error instanceof CaptureHistoryError)) return;
      if (error.code === "CAPTURE_SESSION_NOT_FOUND") return "session";
      if (error.code === "CAPTURE_PROMPT_NOT_FOUND") return "message";
      return undefined;
    },

    /**
     * openclaw's project identity, resolved once per root and cached process-wide by
     * `resolveProjectKey`. It is what scopes the rendered entry, and therefore what
     * keeps a capture made in one repository out of another repository's recall.
     */
    resolveProjectKey,

    loadTurn: (record) => loadAssistantTurn(ctx, record, readDurablePage),

    complete,

    /**
     * The daily file is written into the memory home, not the project:
     * `<home>/memory/<record's project slug>/<day>.md`. The record's
     * `workspaceDir` is the landing-zone key -- the project the prompt came
     * from -- so a capture processed late still lands under the right project.
     */
    writeEntry: async ({ record, day, rendered, entryKey }) => {
      const base = record.workspaceDir || ctx.location.directory;
      const target = path.join(homeProjectMemoryDir(base), `${day}.md`);
      // openclaw's write-path provenance, taken by the writer. A human edit to the
      // file between two captures downgrades the next append to `untrusted`, which
      // is what keeps curated promotion honest.
      //
      // THE LOCK IS PART OF THE WRITE (2026-11-06, fixes `#131604` on this path).
      // Two sessions of the same project can land a capture for the same day file
      // within milliseconds of each other -- the plugin is loaded once per workspace,
      // and a sweep in one window knows nothing about a sweep in another. Without a
      // lock both read the same tail, both pass the marker check, and both append:
      // the second append is not lost, it is *duplicated*, and upstream's fix for the
      // same race in the promotion path (`short-term-promotion-apply.ts:398`) is a
      // lock plus a conflict-checked commit. The marker alone cannot close it because
      // the marker check happens before either write lands.
      await withMemoryWorkspaceLock(memoryHomeDir(), async () => {
        if (isMemorySessionForgotten(record.sessionId)) throw new Error("Cannot capture a forgotten session");
        if ((await readFragmentGuard(memoryHomeDir(), record.sessionId)).has(record.messageId)) {
          throw new Error("Cannot capture a forgotten message");
        }
        await withWriteProvenance({
        memoryHome: memoryHomeDir(),
        absolutePath: target,
        sessionId: record.sessionId || undefined,
        append: async () => {
          // Inside the lock: the append and the provenance record are one critical
          // section, so a peer cannot slip between "appended" and "recorded who
          // wrote it" either. `withMemoryFileLock` is upstream's own
          // `withFileLock` with upstream's own promotion-path options.
          await withMemoryFileLock(target, async () => {
            await appendCaptureEntry({ absolutePath: target, rendered, entryKey });
          });
        },
        });
      });
      return target;
    },

    /** Same file, same marker, read instead of written. */
    hasEntry: async ({ record, day, entryKey }) => {
      const base = record.workspaceDir || ctx.location.directory;
      const target = path.join(homeProjectMemoryDir(base), `${day}.md`);
      return (await readCaptureTargetText(target)).includes(captureEntryMarker(entryKey));
    },

    loadLatestMemory: async (record) => {
      const base = record.workspaceDir || ctx.location.directory;
      const daily = await readTail(dailyMemoryFile(base, record.createdAt), CAPTURE_LATEST_MEMORY_CHARS);
      if (daily) return daily;
      return await readTail(memoryFile(base), CAPTURE_LATEST_MEMORY_CHARS);
    },
  };
  if (readDurablePage) {
    deps.forSweep = (records) => {
      const readTurn = createDurableTurnReader(records, readDurablePage);
      return { ...deps, loadTurn: record => resolveAssistantTurn(ctx, record, readTurn) };
    };
  }
  return deps;
}

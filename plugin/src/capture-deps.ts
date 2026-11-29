// The reserved seam: everything OpenCode-specific that the capture pipeline needs.
//
// `CaptureDependencies` was deliberately shaped so this is the only file that has
// to know OpenCode exists. `pipeline.ts` calls `loadTurn` and `complete`; everything
// else (claiming, retrying, rendering, appending) stays in the ported module.
import fs from "node:fs/promises";
import path from "node:path";
import { OpenCode } from "@opencode/client";
import { Service } from "@opencode/client/service";
import { CAPTURE_LATEST_MEMORY_CHARS, CAPTURE_MAX_TOOL_INPUT_LENGTH } from "../../extensions/memory-core/src/capture/constants.js";
import { appendCaptureEntry, readCaptureTargetText } from "../../extensions/memory-core/src/capture/write.js";
import { captureEntryMarker } from "../../extensions/memory-core/src/capture/render.js";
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

async function readDurableTurnMessages(
  record: CapturePromptRecord,
  readPage: DurableMessagePageReader,
): Promise<readonly unknown[] | null> {
  let cursor: string | undefined;
  const seen = new Set<string>();
  let window: unknown[] = [];
  for (;;) {
    const page = await readPage(record.sessionId, cursor);
    for (const raw of page.data) {
      const message = asSessionMessage(raw);
      if (message.type === "user") {
        if (message.id === record.messageId) return [raw, ...window.reverse()];
        window = [];
      } else {
        window.push(raw);
      }
    }
    const next = page.cursor?.next;
    if (!next || seen.has(next)) return null;
    seen.add(next);
    cursor = next;
  }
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
  if (promptIndex < 0 && readDurablePage) {
    try {
      const durableTurn = await readDurableTurnMessages(record, readDurablePage);
      if (durableTurn) {
        messages = durableTurn;
        promptIndex = 0;
      }
    } catch {
      // Keep this prompt pending; unavailable history is not an extraction failure.
      return null;
    }
  }
  if (promptIndex < 0) return null;

  const textResponses: string[] = [];
  const toolCalls: CaptureToolCall[] = [];
  for (const raw of messages.slice(promptIndex + 1)) {
    const message: SessionMessageView = asSessionMessage(raw);
    if (message.type === "user") break;
    if (message.type !== "assistant") continue;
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
    ? { textResponses, toolCalls }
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
    if (result.text === null) throw new Error(result.reason);
    return result.text;
  };
}

/** Log persistence outcomes on both startup recovery and ordinary turn sweeps. */
export function logCaptureOutcomes(
  outcomes: readonly CaptureOutcome[],
  log: (message: string, detail?: unknown) => void,
  source: "startup" | "settle",
): void {
  const label = source === "startup" ? "startup sweep" : "sweep";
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
  return {
    workspaceDir: ctx.location.directory,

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
}

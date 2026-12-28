// Session snapshots: `<memory home>/memory/<project>/<YYYY-MM-DD>-<slug>.md`.
//
// WHAT THIS IS
//   openclaw has a `session-memory` hook that renders a session into a standalone
//   markdown file when the session is left (new / reset / daily reset / idle expiry),
//   so the raw conversation stays retrievable even after daily capture entries have
//   been distilled or superseded. OpenCode has no session-leave hook, so the
//   equivalent is re-rendering on every `session.execution.succeeded` -- the file is
//   an upsert of the whole session, which makes the write idempotent and means a
//   plugin crash can never leave a half-written history behind (the next turn
//   rewrites it).
//
//   The file lands in the memory home under the session's own project slug, so
//   one home holds every project's conversations and the project directory is
//   never written.
//
// WHAT IT IS NOT
//   This is not the extraction path. Captured summaries go to
//   `memory/YYYY-MM-DD.md` via the capture pipeline; this file keeps the words
//   themselves. Both are indexed, so `memory_search` can surface either.
import fs from "node:fs/promises";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { readDurableMessagePage, snapshotTurnReader, type DurableMessagePageReader } from "./capture-deps.js";
import { formatMemoryDreamingDay } from "../../extensions/memory-core/src/capture/day.js";
import { listPendingCapturePrompts } from "../../extensions/memory-core/src/capture/landing.js";
import { CAPTURE_DEFAULT_MAX_RETRIES } from "../../extensions/memory-core/src/capture/constants.js";
import { memoryDir, memoryHomeDir, titleSlug } from "./paths.js";
import { withMemoryWorkspaceLock } from "../../extensions/memory-core/src/memory-workspace-lock.js";
import { deleteMemoryCoreWorkspaceEntry, readMemoryCoreWorkspaceEntry, writeMemoryCoreWorkspaceEntry } from "../../extensions/memory-core/src/dreaming-state.js";
import { isPidDefinitelyDead } from "../../src/plugin-sdk/process-runtime.js";
import { isMemorySessionForgotten } from "../../extensions/memory-core/src/memory-forget-guards.js";
import { recordSnapshotArchiveIdentity, withArchiveReadActivity } from "./memory-archive.js";
import { excludeRecalledMemoryTurns, isRecalledMemoryTurn } from "./recall-taint.js";
import { hashText } from "../../packages/memory-host-sdk/src/host/hash.js";
import { fileVersion } from "./index-publication.js";
import { snapshotDestination } from "./snapshot-paths.js";
import { FRAGMENT_MARKER, snapshotFragmentGuard } from "./fragment-guard.js";
import {
  asSessionMessage,
  type PluginContext,
  type SessionContentPart,
  type SessionInfoView,
  type SessionMessageView,
} from "./opencode.js";

/** Marker identifying a file as a mem-plus session snapshot. */
export const SESSION_SNAPSHOT_MARKER_KIND = "mem-plus-session";

/** Tool output is capped so one noisy command cannot swallow the snapshot budget. */
const MAX_TOOL_OUTPUT_CHARS = 2_000;

export function sessionSnapshotMarker(sessionID: string): string {
  return `<!-- ${SESSION_SNAPSHOT_MARKER_KIND}:${sessionID} -->`;
}

function iso(ms: number | undefined): string {
  return typeof ms === "number" && Number.isFinite(ms) ? new Date(ms).toISOString() : "unknown";
}

function block(text: string): string {
  return text.replace(/\n+$/, "");
}

function renderToolPart(part: SessionContentPart, indent: string): string[] {
  const name = part.name ?? "tool";
  const lines: string[] = [`${indent}### tool \`${name}\``, ""];
  const input = part.state?.input;
  if (input !== undefined && input !== null) {
    lines.push(`${indent}\`\`\`json`);
    lines.push(indent + safeJson(input));
    lines.push(`${indent}\`\`\``, "");
  }
  const output = (part.state?.content ?? [])
    .map((piece) => piece.text ?? "")
    .join("")
    .trim();
  if (output.length > 0) {
    const trimmed =
      output.length > MAX_TOOL_OUTPUT_CHARS
        ? `${output.slice(0, MAX_TOOL_OUTPUT_CHARS)}\n[... truncated ...]`
        : output;
    lines.push(`${indent}\`\`\``, indent + block(trimmed), `${indent}\`\`\``, "");
  }
  return lines;
}

/**
 * Inline `data:` URLs -- base64 payloads, above all -- are elided before an
 * attachment is written.
 *
 * A single screenshot is tens of thousands of base64 characters, and none of it is
 * text: it cannot be read, searched or embedded. Left in place, one attached image
 * turns a one-line turn into an ~80k-character unit that overflows the embedding
 * model's context, and any search result quoting it returns an unreadable wall of
 * base64. The image itself is untouched in OpenCode's own storage; only the inline
 * copy inside this snapshot is replaced.
 *
 * The pattern matches on the media type and a payload long enough to be real data,
 * so it covers PNG, JPEG, WebP, PDF and plain text alike rather than one encoding.
 */
const INLINE_DATA_URL = /"data:([^";,\s]+)((?:;[^"]*?)*);base64,([A-Za-z0-9+/=\s]{32,}?)"/g;

/** Replaces an elided payload, naming what was dropped so the loss is visible. */
function elideInlineData(text: string): string {
  return text.replace(INLINE_DATA_URL, (_match, mediaType: string, params: string, payload: string) => {
    const bytes = Math.round((payload.replace(/\s+/g, "").length * 3) / 4);
    const kind = mediaType.split("/")[0] || "binary";
    return `"data:${mediaType}${params};base64,[elided ${kind}, ~${bytes} bytes]"`;
  });
}

function safeJson(value: unknown): string {
  const text = (() => {
    try {
      return JSON.stringify(value, null, 2) ?? String(value);
    } catch {
      return String(value);
    }
  })();
  // Applied to the serialised form rather than the object: the payload is an
  // ordinary string once encoded, so this catches it whichever field held it.
  return elideInlineData(text);
}

/** Render one session into the markdown that lands in `memory/<day>-<slug>.md`. */
export function renderSessionSnapshot(params: {
  guard?: Awaited<ReturnType<typeof snapshotFragmentGuard>>;
  session: SessionInfoView;
  messages: readonly unknown[];
  workspaceDir: string;
}): string {
  const { session, messages, workspaceDir } = params;
  const sessionID = session.id ?? "unknown";
  const lines: string[] = [
    sessionSnapshotMarker(sessionID),
    "",
    `# ${params.guard?.titleForgotten ? FRAGMENT_MARKER : session.title?.trim() || "Untitled session"}`,
    "",
    `- session: \`${sessionID}\``,
    `- project: \`${workspaceDir}\``,
    `- created: ${iso(session.time?.created)}`,
    `- updated: ${iso(session.time?.updated)}`,
    "",
    "---",
    "",
  ];

  for (const { heading, id, body } of snapshotBodies(messages)) {
    if (params.guard?.forgotten.size && (!id || !/^[A-Za-z0-9_-]{1,160}$/u.test(id))) {
      throw new Error("AMBIGUOUS_FRAGMENT_SOURCE");
    }
    lines.push(heading);
    if (typeof id === "string" && /^[A-Za-z0-9_-]{1,160}$/u.test(id)) lines.push(`<!-- mem-plus-message:${id} -->`);
    const visible = id && params.guard ? params.guard.redact(id, body) : body;
    for (const line of visible) lines.push(line);
  }
  lines.push("---", "");
  return `${lines.join("\n")}\n`;
}

// Legacy redactions must be checked against exactly the bodies we will publish.
function* snapshotBodies(messages: readonly unknown[]) {
  // Upstream's `insideRecalledMemoryTurn`, applied here because this is the seam where a
  // transcript becomes durable text: `session-files.ts:781` recomputes the flag on every
  // user message and `:788-794` drops every message while it holds. Keyed by that user
  // message's ID, which is what upstream keys on and what the `prompt` hook already gave
  // the recorder; dropping the turn whole is upstream's granularity -- the assistant's
  // paraphrase of a recall is not a substring of the recall, so a fragment test would miss
  // exactly the text the flag exists to keep out. See `recall-taint.ts`.
  for (const raw of excludeRecalledMemoryTurns(messages, (message) => {
    const view = asSessionMessage(message);
    if (view.type !== "user") return undefined;
    const id = view.id;
    return typeof id === "string" && id.length > 0 ? id : undefined;
  })) {
    const message: SessionMessageView = asSessionMessage(raw);
    const created = iso(message.time?.created);
    if (message.type === "user") {
      const text = (message.text ?? "").trim();
      if (text.length === 0) continue;
      const body = ["", block(text), ""];
      const files = message.files ?? [];
      if (files.length > 0) {
        body.push(`<details><summary>${files.length} attachment(s)</summary>`, "");
        for (const file of files) body.push("- `" + safeJson(file) + "`");
        body.push("", "</details>", "");
      }
      yield { heading: `## ${created} · user`, id: message.id, body };
      continue;
    }
    if (message.type !== "assistant") continue;

    const parts = message.content ?? [];
    const prose = parts
      .filter((part) => part?.type === "text")
      .map((part) => part.text ?? "")
      .filter((text) => text.trim().length > 0);
    const tools = parts.filter((part) => part?.type === "tool");
    if (prose.length === 0 && tools.length === 0) continue;

    const body = [""];
    if (prose.length > 0) body.push(block(prose.join("\n\n")), "");
    for (const tool of tools) body.push(...renderToolPart(tool, ""));
    yield { heading: `## ${created} · assistant`, id: message.id, body };
  }
}

type PublishRename = (rename: () => Promise<void>) => Promise<void>;

async function writeFileAtomicish(filePath: string, content: string, publish: PublishRename): Promise<void> {
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  // Upsert, not append: a snapshot describes the session as of now, so the previous
  // contents are stale by construction. A crash mid-write is repaired by the next
  // `session.execution.succeeded`.
  const temporary = `${filePath}.${randomUUID()}.tmp`;
  try {
    await fs.writeFile(temporary, content, { encoding: "utf-8", flag: "wx" });
    await publish(() => fs.rename(temporary, filePath));
  } finally {
    await fs.rm(temporary, { force: true });
  }
}

/** Read the durable timeline, never the compacted model-context projection. */
async function readSnapshotMessages(sessionID: string, readPage: DurableMessagePageReader): Promise<readonly unknown[]> {
  const messages: unknown[] = [];
  const cursors = new Set<string>();
  const ids = new Set<string>();
  let cursor: string | undefined;
  for (;;) {
    const page = await readPage(sessionID, cursor);
    for (const raw of page.data) {
      const id = asSessionMessage(raw).id;
      if (id && ids.has(id)) continue;
      if (id) ids.add(id);
      messages.push(raw);
    }
    const next = page.cursor?.next;
    if (!next) return messages.reverse();
    if (cursors.has(next)) throw new Error("snapshot transcript pagination repeated a cursor");
    cursors.add(next);
    cursor = next;
  }
}

export type SnapshotResult = {
  path: string;
  bytes: number;
  /** Hash of rendered contents; use with `stamp` to fence concurrent replacement. */
  contentHash: string;
  /** Filesystem identity captured after the atomic write. */
  stamp: string;
  restoredTurn?: ReturnType<typeof snapshotTurnReader>;
};

// Workspace admission orders readers across instances. Keep host I/O outside
// the lock so a hung page cannot block a later snapshot or a forget request.
type Reader = { id: string; pid: number };
async function withSnapshotReader<T>(home: string, sessionID: string,
  run: (publication: { current(): Promise<boolean>; publish: PublishRename }) => Promise<T>,
  retryAdmission?: () => Promise<boolean>,
): Promise<T> {
  const entry = { workspaceDir: home, namespace: "snapshot-readers", key: hashText(sessionID) };
  const id = randomUUID();
  const read = async () => (await readMemoryCoreWorkspaceEntry<Reader[]>(entry)) ?? [];
  const save = (value: Reader[]) => value.length
    ? writeMemoryCoreWorkspaceEntry({ ...entry, value }) : deleteMemoryCoreWorkspaceEntry(entry);
  await withMemoryWorkspaceLock(home, async () => {
    const active = (await read()).filter(reader => !isPidDefinitelyDead(reader.pid));
    await save([...active, { id, pid: process.pid }]);
  }, { retryAdmission });
  let settled = false;
  try {
    // Both callbacks run under the same workspace lock as the atomic rename.
    return await run({
      async current() { return (await read()).some(reader => reader.id === id); },
      async publish(rename) {
        const active = await read();
        const index = active.findIndex(reader => reader.id === id);
        if (index < 0) throw new Error("SNAPSHOT_READER_MISSING");
        // Fence earlier readers before the only operation that changes the file.
        // A failed cleanup or process exit after rename must never revive them.
        if (index > 0) await save(active.slice(index));
        try {
          await rename();
        } catch (error) {
          await save(active.filter(reader => reader.id !== id));
          settled = true;
          throw error;
        }
        await save(active.slice(index + 1));
        settled = true;
      },
    });
  } finally {
    // Failed reads and writes withdraw only themselves. Earlier valid reads
    // remain eligible until a later writer has actually replaced the file.
    if (!settled) await withMemoryWorkspaceLock(home, async () => {
      const active = await read();
      if (active.some(reader => reader.id === id)) await save(active.filter(reader => reader.id !== id));
    }, { retryAdmission });
  }
}

/**
 * Render `sessionID` and upsert the snapshot into the memory home under the
 * session's own project: `<home>/memory/<slug>/<day>-<title>.md`. The project
 * directory itself is never touched. Returns null when the session has nothing
 * worth keeping.
 */
export async function writeSessionSnapshot(
  ctx: PluginContext,
  sessionID: string,
  readPage: DurableMessagePageReader = readDurableMessagePage,
  retryAdmission?: () => Promise<boolean>,
): Promise<SnapshotResult | null> {
  const home = memoryHomeDir();
  return withArchiveReadActivity(home, () => withSnapshotReader(home, sessionID, async publication => {
  if (isMemorySessionForgotten(sessionID)) return null;
  let session: SessionInfoView;
  let messages: readonly unknown[];
  try {
    session = (await ctx.session.get({ sessionID })) as unknown as SessionInfoView;
  } catch {
    return null;
  }
  // Reuse capture's official read-only client. A failed or partial page read
  // must not replace an existing full snapshot with the available context tail.
  messages = await readSnapshotMessages(sessionID, readPage);

  const hasUser = messages.some((raw) => asSessionMessage(raw).type === "user");
  if (!hasUser) return null;

  const workspaceDir = session.location?.directory ?? ctx.location.directory;

  const createdAt = session.time?.created ?? Date.now();
  const day = formatMemoryDreamingDay(createdAt);
  const slug = `${day}-${titleSlug(session.title, sessionID)}`;
  const identity = createHash("sha256").update(sessionID).digest("hex").slice(0, 24);
  const fileName = `${slug}--${identity}.md`;

  const target = path.join(memoryDir(workspaceDir), fileName);
  const legacyTarget = path.join(memoryDir(workspaceDir), `${slug}.md`);
  // A failed queue lookup must not block the snapshot. The sweep will read
  // history normally for any prompt missing from this point-in-time set.
  const pending = session.id === sessionID && workspaceDir === ctx.location.directory
    ? await listPendingCapturePrompts({ workspaceDir, sessionId: sessionID, maxRetries: CAPTURE_DEFAULT_MAX_RETRIES })
        .catch(() => []) : [];
  const ids = new Set(pending.map(record => record.messageId).filter(id => !isRecalledMemoryTurn(id)));
  const restoredTurn = ids.size ? snapshotTurnReader(workspaceDir, sessionID, messages, ids) : undefined;
  // Share forget's admission across processes. Recheck after host reads and once
  // the lock is owned: either this write finishes first or forget blocks it.
  return withMemoryWorkspaceLock(home, async () => {
    if (isMemorySessionForgotten(sessionID) || !(await publication.current())) return null;
    // Retain a legacy path only when its own session marker proves ownership.
    // Matching titles alone cannot authorize replacing another session's file.
    const destination = await snapshotDestination(target, legacyTarget, sessionID);
    const guard = await snapshotFragmentGuard(home, sessionID, destination, snapshotBodies(messages));
    const { forgotten } = guard;
    const content = renderSessionSnapshot({ session, messages, workspaceDir, guard });
    await writeFileAtomicish(destination, content, publication.publish);
    await recordSnapshotArchiveIdentity({ home: memoryHomeDir(), file: destination, text: content,
      sessionId: sessionID, workspaceDir, updatedAt: session.time?.updated ?? Date.now() });
    return { path: destination, bytes: Buffer.byteLength(content, "utf-8"), contentHash: hashText(content),
      stamp: fileVersion(destination).stamp, restoredTurn: !restoredTurn || !forgotten.size ? restoredTurn : record => {
        const turn = restoredTurn(record);
        return forgotten.has(record.messageId) || turn?.replyIds?.some(id => !id || forgotten.has(id)) ? undefined : turn;
      } };
  }, { retryAdmission });
  }, retryAdmission), retryAdmission);
}

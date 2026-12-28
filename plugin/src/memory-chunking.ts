// Upstream's chunking, reached through upstream's chunker.
//
// PORTED: nothing. The chunker is upstream's own `chunkMarkdown`
// (`packages/memory-host-sdk/src/host/markdown-chunks.ts`, 241 lines, vendored and
// byte-identical, previously unreferenced by `plugin/`). This file supplies its one
// argument and does not reimplement it.
// The snapshot projection below is host-specific preprocessing; upstream's
// chunker and line remapper still own the chunk contents and source positions.
//
// WHY THE CHUNKER, AND NOT A PARSER OF OUR OWN
//   This host used to index `MemoryUnit[]`, produced by a mem-plus parser of its own. That
//   parser is deleted: the read side moved to `memory_index_chunks` and nothing reads the
//   other shape. The two were not the same object -- upstream's `MemoryChunk` carries
//   `startLine` / `endLine` / `hash` / `embeddingInput`, which are exactly the columns
//   `memory_index_chunks` stores, so translating `MemoryUnit` into that row shape would have
//   been inventing a mapping upstream does not have.
//
// THE DEFAULTS ARE UPSTREAM'S, READ NOT GUESSED
//   `src/agents/memory-search.ts` resolves `chunking: { tokens: 400, overlap: 80 }`. Those
//   are the numbers the architecture documentation describes as "~400 token target,
//   80-token overlap". `MEMORY_CHUNKING_VERSION` is 5 and is part of index identity: when
//   the chunking rules change the whole index must be rebuilt, which is why both go
//   through this file rather than being passed around.
//
// TWO PIECES OF UPSTREAM SEMANTICS THAT ARE NOT OPTIONAL
//   `manager-index-preparation.ts:68-70` is upstream's only production call site:
//
//     const perEntry = source === "memory" && (normalizedEntryPath === "MEMORY.md" || normalizedEntryPath === "USER.md");
//     const indexingContent = source === "memory" ? stripMemoryAnnotationCarriers(content) : content;
//     const chunkOptions = { ...chunking, perEntry };
//     const baseChunks = chunkMarkdown(indexingContent, chunkOptions)
//
//   - `perEntry` decides the curated tier by SOURCE PLUS PATH, the same test as the
//     auto-injection whitelist at `memory-recall-metadata.ts:231`.
//   - `stripMemoryAnnotationCarriers` removes `<!-- trigger: ... -->` /
//     `<!-- importance: N -->` before indexing. mem-plus keeps those in the indexed text,
//     so today its FTS matches the annotation strings themselves and trigger hits are
//     perturbed by them. Skipping this step is not a stylistic difference: it changes what
//     `memory_search` returns.
import {
  chunkMarkdown,
  MEMORY_CHUNKING_VERSION,
  remapChunkLines,
  type MemoryChunk,
} from "../../packages/memory-host-sdk/src/host/markdown-chunks.js";
import { parse, preprocess } from "micromark";
import { subtokenize } from "micromark-util-subtokenize";
import { formatMemoryDreamingDay } from "../../extensions/memory-core/src/capture/day.js";
import {
  extractCuratedEntryRecallMetadata,
  stripMemoryAnnotationCarriers,
} from "../../packages/memory-host-sdk/src/host/curated-annotations.js";
import { CURATED_SOURCE, type MemPlusSource } from "./memory-corpus.js";

/** A chunk plus the recall annotations upstream reads from the lines it spans. */
export type ChunkWithRecall = MemoryChunk & {
  readonly snapshotRole?: SnapshotRole;
  /** Local message day; null for undated snapshot lines, absent outside snapshots. */
  readonly snapshotDay?: string | null;
  readonly importance: number | null;
  readonly triggers: string | null;
  readonly projectKey: string | null;
};

/** Upstream's resolved defaults, verbatim from `src/agents/memory-search.ts`. */
export const DEFAULT_MEMORY_CHUNKING = { tokens: 400, overlap: 80 } as const;

// Independent of upstream's chunker: changing this Markdown adapter must also
// refresh sources whose bytes, timestamps and embedding model did not change.
const SNAPSHOT_PROJECTION_VERSION = 2;

export type SnapshotRole = "user" | "assistant" | "tool" | "mixed";

// CommonMark §3: block structure precedes inline parsing. Expand document
// chunks into flow tokens once, as in micromark's first postprocess pass.
// Keep containers opaque: quoted headings must never change speaker. Other
// blocks still delimit tool suffixes, even when we don't need their contents.
function snapshotBlocks(content: string) {
  const events = parse().document().write(preprocess()(content, undefined, true));
  subtokenize(events);
  const blocks: { type: string; first: number; last: number }[] = [];
  let depth = 0;
  for (const [kind, token] of events) {
    if (kind === "exit") { depth--; continue; }
    if (depth++ !== 0) continue;
    const type = token.type;
    if (type === "lineEnding" || type === "lineEndingBlank" || type === "linePrefix" || type === "lineSuffix") continue;
    blocks.push({ type, first: token.start.line, last: token.end.line });
  }
  return blocks;
}

// A role describes the rendered transcript, never authority to update a user
// profile. Keep physical line numbers even when a tool spans many FTS chunks.
export function snapshotRoles(content: string) {
  if (!/^<!-- mem-plus-session:[A-Za-z0-9_-]{1,160} -->\r?\n/u.test(content)) return undefined;
  return blockRoles(content.split(/\r?\n/u), snapshotBlocks(content));
}

const MESSAGE_HEADING = /^## (\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z|unknown) · (user|assistant)$/u;

function localMessageDay(timestamp: string): string | null {
  if (timestamp === "unknown") return null;
  const ms = Date.parse(timestamp);
  // The renderer writes toISOString(). Reject normalized dates such as Feb 30.
  if (!Number.isFinite(ms) || new Date(ms).toISOString() !== timestamp) return null;
  return formatMemoryDreamingDay(ms);
}

function blockRoles(lines: string[], nodes: ReturnType<typeof snapshotBlocks>, days?: (string | null)[]) {
  const roles: SnapshotRole[] = [];
  let start = 1;
  let role: SnapshotRole = "mixed";
  let day: string | null = null;
  const fillUntil = (end: number) => {
    while (start < end) {
      if (days) days[start] = day;
      roles[start++] = role;
    }
  };
  for (const node of nodes) {
    if (node.type !== "atxHeading") continue;
    const line = node.first;
    const raw = lines[line - 1]!;
    const message = MESSAGE_HEADING.exec(raw);
    const tool: boolean = role !== "user" && /^### tool `[^`\r\n]+`$/u.test(raw);
    if (!message && !tool) continue;
    fillUntil(line);
    // A retained tool suffix belongs to the enclosing assistant message.
    if (message && days) day = localMessageDay(message[1]!);
    role = tool ? "tool" : message![2] === "user" ? "user" : "assistant";
  }
  fillUntil(lines.length + 1);
  return roles;
}

export function snapshotRangeRole(roles: SnapshotRole[], from: number, to: number): SnapshotRole {
  let role = roles[from] ?? "mixed";
  for (let line = from; line <= to; line++) {
    if (roles[line] === "tool") return "tool";
    if (roles[line] !== role) role = "mixed";
  }
  return role;
}

/** Per-source completion marker; a partial scan must not mark other files current. */
export function chunkingMetadataKey(source: MemPlusSource, relativePath: string): string {
  return `mem-plus-chunking:${source}:${relativePath}`;
}

// Chain §2/§5: upstream manager-reindex-state includes the chunker version and
// options in index identity. This host publishes per file, not via its staging
// manager, so each successful replacement records its own identity atomically.
export function chunkingIdentity(chunking: { readonly tokens: number; readonly overlap: number } = DEFAULT_MEMORY_CHUNKING): string {
  return JSON.stringify([MEMORY_CHUNKING_VERSION, chunking.tokens, chunking.overlap, SNAPSHOT_PROJECTION_VERSION]);
}

/**
 * Chain §2/§5/§8. Upstream session-files.buildSessionEntryFromSource uses only
 * collectRawSessionText(user/assistant), then manager-index-preparation calls
 * remapChunkLines. OpenCode persists Markdown rather than upstream JSONL, so we
 * recognize only the snapshot renderer's fenced tool suffix inside assistant
 * messages. Markdown nodes keep quoted/fenced lookalike headings out of control
 * flow. Ambiguous or broken tool suffixes stay searchable; this is an index
 * projection, never evidence of authorship or permission to promote a chunk.
 * Raw snapshot bytes, source hashes and provenance are untouched. Snapshot header and
 * attachment text remain: this adapter does not reproduce the whole JSONL export.
 */
function projectSnapshotTools(content: string): {
  content: string; lineMap?: number[]; roles?: SnapshotRole[]; days?: (string | null)[];
} {
  const lines = content.replace(/\r\n/gu, "\n").split("\n");
  if (!/^<!-- mem-plus-session:[A-Za-z0-9_-]{1,160} -->$/u.test(lines[0] ?? "")) {
    return { content };
  }
  const nodes = snapshotBlocks(content);
  const days: (string | null)[] = [];
  const roles = blockRoles(lines, nodes, days);
  const rawLine = (index: number) => lines[(nodes[index]?.first ?? 0) - 1] ?? "";
  const messageRole = (index: number) => nodes[index]?.type === "atxHeading"
    ? MESSAGE_HEADING.exec(rawLine(index))?.[2]
    : undefined;
  const isTool = (index: number) => nodes[index]?.type === "atxHeading" &&
    /^### tool `[^`\r\n]+`$/u.test(rawLine(index));
  const removed = new Set<number>();
  for (let start = 0; start < nodes.length; start++) {
    if (messageRole(start) !== "assistant") continue;
    let end = start + 1;
    while (end < nodes.length && !messageRole(end)) end++;
    // The renderer's final separator is not part of a tool. Only the final node
    // can be this separator; a thematic break in a malformed suffix is ambiguous.
    // A validated final suffix also omits its orphaned closing separator.
    let suffixEnd = end;
    if (end === nodes.length && nodes[end - 1]?.type === "thematicBreak") suffixEnd--;
    let toolStart = start + 1;
    while (toolStart < suffixEnd && !isTool(toolStart)) toolStart++;
    if (toolStart === suffixEnd) continue;
    let cursor = toolStart;
    while (cursor < suffixEnd) {
      if (!isTool(cursor++)) break;
      // renderToolPart emits optional JSON input and optional plain output.
      for (const lang of ["json", null]) {
        const node = nodes[cursor];
        if (node?.type !== "codeFenced") continue;
        const first = node.first - 1;
        const last = node.last - 1;
        if (lines[first] !== (lang ? "```json" : "```")) continue;
        if (lines[last] !== "```" || first === last) break;
        cursor++;
      }
      if (cursor < suffixEnd && !isTool(cursor)) break;
    }
    if (cursor !== suffixEnd) continue;
    let firstLine = nodes[toolStart]!.first - 1;
    const headerLine = nodes[start]!.first - 1;
    // collectRawSessionText returns null for tool-only messages upstream. Their
    // renderer headers must not become empty vector candidates in this adapter.
    const hasBody = lines.slice(headerLine + 1, firstLine).some((line, index) =>
      line.trim().length > 0 && !(index === 0 && /^<!-- mem-plus-message:[A-Za-z0-9_-]{1,160} -->$/u.test(line)));
    if (!hasBody) firstLine = headerLine;
    const lastLine = end < nodes.length ? nodes[end]!.first - 1 : lines.length;
    for (let line = firstLine; line < lastLine; line++) removed.add(line);
  }
  if (removed.size === 0) return { content, roles, days };
  const lineMap: number[] = [];
  const kept = lines.filter((_line, index) => {
    if (removed.has(index)) return false;
    lineMap.push(index + 1);
    return true;
  });
  return { content: kept.join("\n"), lineMap, roles, days };
}

/**
 * Chain §2/§8: JSONL export has one source record per message; this Markdown
 * adapter cites physical lines. Do not join prose across omitted tool ranges:
 * their bounding citation would otherwise include material absent from the hit.
 * Keep upstream's chunker and overlap inside each contiguous source range.
 */
function chunkProjectedMarkdown(
  content: string,
  chunking: { tokens: number; overlap: number; perEntry: boolean },
  lineMap: number[] | undefined,
  roles?: SnapshotRole[],
  days?: (string | null)[],
): MemoryChunk[] {
  if (!lineMap && !roles) return chunkMarkdown(content, chunking);
  const lines = content.split("\n");
  const chunks: MemoryChunk[] = [];
  let start = 0;
  for (let end = 1; end <= lines.length; end++) {
    const prev = lineMap?.[end - 1] ?? end;
    const next = lineMap?.[end] ?? end + 1;
    // Never let overlap copy a tool into the following user message, or
    // an assistant paraphrase into a chunk labelled as user speech.
    // Split before applying overlap, including both sides of an unknown date.
    if (end < lines.length && next === prev + 1 && roles?.[next] === roles?.[prev] && days?.[next] === days?.[prev]) continue;
    for (const chunk of chunkMarkdown(lines.slice(start, end).join("\n"), chunking)) {
      chunk.startLine += start;
      chunk.endLine += start;
      if (chunk.entryStartLine !== undefined) chunk.entryStartLine += start;
      if (chunk.entryEndLine !== undefined) chunk.entryEndLine += start;
      chunks.push(chunk);
    }
    start = end;
  }
  return chunks;
}

/** Paths upstream treats as the curated tier, for per-entry chunking and for injection. */
const CURATED_PATHS: ReadonlySet<string> = new Set(["MEMORY.md", "USER.md"]);

/** Upstream's `perEntry` test: the curated corpus AND a curated path. */
function isCuratedPath(source: MemPlusSource, relativePath: string): boolean {
  return source === CURATED_SOURCE && CURATED_PATHS.has(relativePath);
}

/**
 * Upstream's chunking step, in upstream's order.
 *
 * The relative path is the workspace-relative one, because `perEntry` compares it against
 * `MEMORY.md` / `USER.md` literally; mem-plus's old index stored absolute paths, which is
 * recorded as a divergence in `docs/port-plan.md`.
 *
 * The recall metadata is extracted per chunk span, from upstream's
 * `manager-index-preparation.ts:82-97`:
 *
 *   const start = chunk.entryStartLine ?? chunk.startLine;
 *   const end   = chunk.entryEndLine   ?? chunk.endLine;
 *   metadata = extractCuratedEntryRecallMetadata({
 *     curatedRoot:        pathClassification.curatedRoot,
 *     projectScopeEligible: source === "memory" && normalizedEntryPath.toUpperCase() !== "USER.MD",
 *     sourceLines: sourceLines.slice(start - 1, end),
 *   });
 *
 * Three details that are upstream's and are kept:
 *   - `entryStartLine` / `entryEndLine` are preferred over `startLine` / `endLine`. Under
 *     `perEntry` the chunker reports the entry's span rather than the fragment's, which is
 *     what makes an annotation anywhere in the entry reach every fragment of it.
 *   - `sourceLines` is `[]` for any source other than `memory` (`manager-index-preparation.ts:60`),
 *     so a wiki or session chunk never acquires recall metadata.
 *   - `USER.md` is excluded from project scoping (`toUpperCase() !== "USER.MD"`), which is
 *     not a typo in the transcription: it is upstream's rule, and it is why a project key in
 *     `USER.md` does not scope to the project.
 *
 * The per-span cache is upstream's too (`:77`) and is not merely an optimisation here: a long
 * entry produces many fragments that share one span, and parsing the annotations once per
 * fragment is what upstream avoids.
 */
export function chunkMemorySource(params: {
  readonly content: string;
  readonly source: MemPlusSource;
  /** Workspace-relative, POSIX separators. */
  readonly relativePath: string;
  readonly chunking?: { readonly tokens: number; readonly overlap: number };
}): ChunkWithRecall[] {
  const perEntry = isCuratedPath(params.source, params.relativePath);
  const projected = params.source === CURATED_SOURCE ? projectSnapshotTools(params.content) : { content: params.content };
  const indexingContent =
    params.source === CURATED_SOURCE ? stripMemoryAnnotationCarriers(projected.content) : projected.content;
  const baseChunks = chunkProjectedMarkdown(indexingContent, {
    ...(params.chunking ?? DEFAULT_MEMORY_CHUNKING),
    perEntry,
  }, projected.lineMap, projected.roles, projected.days).filter((chunk) => chunk.text.trim().length > 0);
  const sourceLines =
    params.source === CURATED_SOURCE ? projected.content.replace(/\r\n/gu, "\n").split("\n") : [];
  const bySpan = new Map<string, ReturnType<typeof extractCuratedEntryRecallMetadata>>();
  const chunks = baseChunks.map((chunk) => {
    const start = chunk.entryStartLine ?? chunk.startLine;
    const end = chunk.entryEndLine ?? chunk.endLine;
    const span = `${start}:${end}`;
    let metadata = bySpan.get(span);
    if (!metadata) {
      metadata = extractCuratedEntryRecallMetadata({
        curatedRoot: perEntry,
        projectScopeEligible:
          params.source === CURATED_SOURCE && params.relativePath.toUpperCase() !== "USER.MD",
        sourceLines: sourceLines.slice(start - 1, end),
      });
      bySpan.set(span, metadata);
    }
    return Object.assign(chunk, metadata);
  });
  remapChunkLines(chunks, projected.lineMap);
  if (projected.roles) for (const chunk of chunks) {
    Object.assign(chunk, {
      snapshotRole: snapshotRangeRole(projected.roles, chunk.startLine, chunk.endLine),
      snapshotDay: projected.days?.[chunk.startLine] ?? null,
    });
  }
  return chunks;
}

export { MEMORY_CHUNKING_VERSION };

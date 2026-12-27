// Use the upstream filename grammar directly: the session facade also imports
// the host's transcript/agent runtime, which capture admission does not use.
import { parseUsageCountedSessionIdFromFileName } from "../../../src/config/sessions/artifacts.js";
import { escapeRegExp } from "openclaw/plugin-sdk/text-utility-runtime";
import { CAPTURE_ENTRY_MARKER_KIND } from "./capture/constants.js";
import { findCodeRegions } from "../../../src/shared/text/code-regions.js";

export function referencesSession(
  value: string,
  agentId: string,
  sessionIds: ReadonlySet<string>,
): boolean {
  const agent = escapeRegExp(agentId);
  const references = new RegExp(
    `(?:^|[\\s[/:])(?:sessions/${agent}/|${agent}:(?!sessions/))([^\\s\\]#;:/]+)`,
    "gu",
  );
  // Decode archive filenames with the session owner's grammar; a shared prefix
  // or an arbitrary dotted suffix is not the selected session's identity.
  return (
    [...value.matchAll(references)].some(([, reference]) =>
      sessionIds.has(parseUsageCountedSessionIdFromFileName(reference!) ?? reference!),
    ) ||
    [...value.matchAll(/\bSession ID:\s*([^;\s]+)/giu)].some(([, sessionId]) =>
      sessionIds.has(sessionId!),
    ) ||
    [...value.matchAll(/^<!-- mem-plus-(?:capture-)?session:([A-Za-z0-9_-]{1,160}) -->\r?$/gmu)].some(([, sessionId]) =>
      sessionIds.has(sessionId!),
    )
  );
}

export const PROMOTION_MARKER = /^\s*<!--\s*openclaw-memory-promotion:([^\n]*?)\s*-->\s*$/u;
export const CAPTURE_MARKER = new RegExp(`^<!-- ${CAPTURE_ENTRY_MARKER_KIND}:([^\\r\\n]*?) -->\\r?$`, "u");
const LINEAGE_MARKER = /^\s*<!--\s*openclaw-memory-lineage:[^\n]*?-->\s*$/u;

type CaptureBlock = { start: number; end: number; entryKey: string; sessionIds: string[] };

function literalMemoryLines(lines: readonly string[]): boolean[] {
  // Reuse OpenClaw's sanitizer code ownership. OpenCode's rendered capture
  // comments are controls only outside literal examples, including false closers.
  const regions = findCodeRegions(lines.join("\n"));
  let offset = 0;
  let cursor = 0;
  return lines.map(line => {
    const start = offset + Math.max(0, line.search(/\S/u));
    const end = offset + line.trimEnd().length;
    offset += line.length + 1;
    while (cursor < regions.length && regions[cursor]!.end <= start) cursor++;
    const region = regions[cursor];
    return region !== undefined && region.start <= start && start < region.end && end <= region.end;
  });
}

function captureBlocks(lines: readonly string[], literal = literalMemoryLines(lines)): CaptureBlock[] {
  const blocks: CaptureBlock[] = [];
  for (let start = 0; start < lines.length; start++) {
    if (literal[start] || !/^## \S+ · auto-capture · /u.test(lines[start] ?? "")) continue;
    let end = start + 1;
    while (end < lines.length && (literal[end] || !CAPTURE_MARKER.test(lines[end] ?? "") &&
      !/^## \S+ · auto-capture · /u.test(lines[end] ?? ""))) end++;
    const entryKey = CAPTURE_MARKER.exec(lines[end] ?? "")?.[1];
    if (!entryKey) continue;
    const sessionIds = lines.slice(start, end).flatMap((line, index) => {
      if (literal[start + index]) return [];
      const match = /^<!-- mem-plus-capture-session:([A-Za-z0-9_-]{1,160}) -->\r?$/u.exec(line);
      return match ? [match[1]!] : [];
    });
    blocks.push({ start, end, entryKey, sessionIds });
    start = end;
  }
  return blocks;
}

/** Exact rendered identities survive landing-row expiration; body text is never a selector. */
export function readCaptureEntryOrigins(content: string): { entryKey: string; sessionId: string }[] {
  return captureBlocks(content.split("\n")).flatMap(block =>
    block.sessionIds.map(sessionId => ({ entryKey: block.entryKey, sessionId })));
}

export type MemoryRemovedRange = { startLine: number; endLine: number };

export function scrubMemoryContent(params: {
  content: string;
  entryKeys: ReadonlySet<string>;
  sessionIds: ReadonlySet<string>;
  corpusSnippets: ReadonlySet<string>;
  agentId: string;
}): { content: string; removedEntries: number; removedLines: number; removedRanges: MemoryRemovedRange[] } {
  // Preserve surviving line endings so unrelated artifacts do not enter the purge plan.
  const lines = params.content.split("\n");
  // OpenCode snapshots own the entire file; a quoted marker later in a message
  // must never be mistaken for the file's session identity.
  const snapshot = /^<!-- mem-plus-session:([A-Za-z0-9_-]{1,160}) -->\r?$/u.exec(lines[0] ?? "");
  if (snapshot && params.sessionIds.has(snapshot[1]!)) {
    return { content: "", removedEntries: 1, removedLines: lines.length,
      removedRanges: [{ startLine: 1, endLine: lines.length }] };
  }
  const lineNumbers = lines.map((_, index) => index + 1);
  const literal = literalMemoryLines(lines);
  const captures = captureBlocks(lines, literal);
  const closedCaptures = new Map(captures.map(block => [block.start, block.end]));
  // A rendered entry whose footer falls inside an unclosed example has no
  // proven boundary. Refuse targeted ambiguity before purge or read admission;
  // do not treat its hidden footer as ownership or silently report success.
  for (let index = 0; index < lines.length; index++) {
    if (literal[index] || !/^## \S+ · auto-capture · /u.test(lines[index] ?? "")) continue;
    const closed = closedCaptures.get(index);
    if (closed !== undefined) { index = closed; continue; }
    let end = index + 1;
    while (end < lines.length && (literal[end] || !/^## \S+ · auto-capture · /u.test(lines[end] ?? ""))) end++;
    if (lines.slice(index, end).some(line => {
      const key = CAPTURE_MARKER.exec(line)?.[1];
      return key !== undefined && params.entryKeys.has(key) || referencesSession(line, params.agentId, params.sessionIds);
    })) {
      throw Object.assign(new Error("Cannot trace capture identity through an incomplete Markdown entry"), {
        code: "MEMORY_CAPTURE_BOUNDARY_UNRESOLVED",
      });
    }
    index = end - 1;
  }
  const removedRanges: MemoryRemovedRange[] = [];
  const removeLines = (start: number, count: number) => {
    const removed = lineNumbers.splice(start, count);
    lines.splice(start, count);
    literal.splice(start, count);
    if (removed.length) removedRanges.push({ startLine: removed[0]!, endLine: removed.at(-1)! });
  };
  const corpusSnippets = [...params.corpusSnippets];
  let removedEntries = 0;
  let removedLines = 0;
  // Capture markers close an entry. Match its real header, rather than the last
  // arbitrary Markdown heading inside a model-produced summary.
  for (const block of captures.toReversed()) {
    if (params.entryKeys.has(block.entryKey) || block.sessionIds.some(id => params.sessionIds.has(id))) {
      removeLines(block.start, block.end - block.start + 1);
      removedEntries++;
    }
  }
  for (let index = 0; index < lines.length; index += 1) {
    if (literal[index]) continue;
    // L2 review scenes can combine several sources. Forgetting any contributor
    // removes the entire derived scene, even when another source still exists.
    const scene = /^<!-- mem-plus-scene:(.*?) -->\r?$/u.exec(lines[index] ?? "");
    if (scene) {
      let keys: string[];
      try { keys = scene[1]!.split(" ").map(key => decodeURIComponent(key)); }
      catch { keys = []; }
      if (keys.some(key => params.entryKeys.has(key) || referencesSession(key, params.agentId, params.sessionIds))) {
        removeLines(index, 2);
        removedEntries += 1;
        index -= 1;
        continue;
      }
    }
    const markerKey = PROMOTION_MARKER.exec(lines[index] ?? "")?.[1]?.trim();
    if (markerKey && params.entryKeys.has(markerKey)) {
      const start = index > 0 && LINEAGE_MARKER.test(lines[index - 1] ?? "") ? index - 1 : index;
      let end = index + 1;
      if (end < lines.length && !PROMOTION_MARKER.test(lines[end] ?? "")) {
        end += 1;
        while (end < lines.length && /^\s+\S/u.test(lines[end] ?? "")) {
          end += 1;
        }
      }
      removeLines(start, end - start);
      removedEntries += 1;
      index = start - 1;
      continue;
    }
    if (corpusSnippets.some((snippet) => lines[index]?.includes(snippet))) {
      removeLines(index, 1);
      removedLines += 1;
      index -= 1;
      continue;
    }
    if (!referencesSession(lines[index] ?? "", params.agentId, params.sessionIds)) {
      continue;
    }
    const heading = /^(#{1,6})\s/u.exec(lines[index] ?? "");
    const rowIndent = /^(\s*)[-*+]\s/u.exec(lines[index] ?? "")?.[1]?.length;
    if (!heading && !/\bSession ID:/iu.test(lines[index] ?? "")) {
      continue;
    }
    let end = index + 1;
    while (end < lines.length) {
      if (literal[end]) { end += 1; continue; }
      const nextHeading = /^(#{1,6})\s/u.exec(lines[end] ?? "");
      if (
        (rowIndent !== undefined && (lines[end] ?? "").search(/\S/u) <= rowIndent) ||
        (nextHeading && (!heading || nextHeading[1]!.length <= heading[1]!.length)) ||
        /\bSession ID:/iu.test(lines[end] ?? "")
      ) {
        break;
      }
      end += 1;
    }
    removeLines(index, end - index);
    removedEntries += 1;
    index -= 1;
  }
  return { content: lines.join("\n"), removedEntries, removedLines, removedRanges };
}

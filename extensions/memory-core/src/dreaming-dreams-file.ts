// Memory Core helpers for safe managed DREAMS.md updates.
import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { extractErrorCode } from "openclaw/plugin-sdk/error-runtime";
import { replaceManagedMarkdownBlock } from "openclaw/plugin-sdk/memory-host-markdown";
import { readRegularFile, replaceFileAtomic } from "openclaw/plugin-sdk/security-runtime";
import { truncateUtf16Safe } from "openclaw/plugin-sdk/text-utility-runtime";
import { formatMemoryDreamingDay } from "./capture/day.js";
import { getMemoryWorkspaceMaintenance } from "./memory-workspace-files.js";
import { withMemoryWorkspaceLock } from "./memory-workspace-lock.js";
import { readStore } from "./short-term-promotion-store.js";

export const DREAMS_FILENAMES = ["DREAMS.md", "dreams.md"] as const;
const DEEP_START_MARKER = "<!-- openclaw:dreaming:deep:start -->";
const DEEP_END_MARKER = "<!-- openclaw:dreaming:deep:end -->";

export async function resolveDreamsPath(workspaceDir: string): Promise<string> {
  const files = getMemoryWorkspaceMaintenance(workspaceDir);
  if (files) {
    return await files.resolveDreamsPath();
  }
  for (const name of DREAMS_FILENAMES) {
    const target = path.join(workspaceDir, name);
    try {
      await fs.access(target);
      return target;
    } catch (err) {
      if (extractErrorCode(err) !== "ENOENT") {
        throw err;
      }
    }
  }
  return path.join(workspaceDir, DREAMS_FILENAMES[0]);
}

function isEmptyDreamsReadError(err: unknown, code: string | undefined): boolean {
  if (
    code === "ENOENT" ||
    code === "ENOTDIR" ||
    code === "not-found" ||
    code === "not-file" ||
    code === "path-alias" ||
    code === "path-mismatch" ||
    code === "symlink"
  ) {
    return true;
  }
  return err instanceof Error && err.message === "path must be a regular file";
}

export async function readDreamsFile(dreamsPath: string, workspaceDir?: string): Promise<string> {
  const files = workspaceDir ? getMemoryWorkspaceMaintenance(workspaceDir) : undefined;
  if (files) {
    return await files.readDreams(dreamsPath);
  }
  try {
    return (await readRegularFile({ filePath: dreamsPath })).buffer.toString("utf-8");
  } catch (err) {
    if (isEmptyDreamsReadError(err, extractErrorCode(err))) {
      return "";
    }
    throw err;
  }
}

async function assertSafeDreamsPath(dreamsPath: string): Promise<void> {
  const stat = await fs.lstat(dreamsPath).catch((err: unknown) => {
    if (extractErrorCode(err) === "ENOENT") {
      return null;
    }
    throw err;
  });
  if (!stat) {
    return;
  }
  if (stat.isSymbolicLink()) {
    throw new Error("Refusing to write symlinked DREAMS.md");
  }
  if (!stat.isFile()) {
    throw new Error("Refusing to write non-file DREAMS.md");
  }
}

export async function writeDreamsFileAtomic(
  dreamsPath: string,
  content: string,
  workspaceDir?: string,
): Promise<void> {
  const files = workspaceDir ? getMemoryWorkspaceMaintenance(workspaceDir) : undefined;
  if (files) {
    return await files.writeDreams(dreamsPath, content);
  }
  await fs.mkdir(path.dirname(dreamsPath), { recursive: true });
  await assertSafeDreamsPath(dreamsPath);
  await replaceFileAtomic({
    filePath: dreamsPath,
    content,
    mode: 0o600,
    preserveExistingMode: true,
    tempPrefix: `${path.basename(dreamsPath)}.dreams`,
    throwOnCleanupError: true,
  });
}

export async function updateDreamsFile<T>(params: {
  workspaceDir: string;
  updater: (
    existing: string,
    dreamsPath: string,
  ) =>
    | Promise<{ content: string; result: T; shouldWrite?: boolean }>
    | {
        content: string;
        result: T;
        shouldWrite?: boolean;
      };
}): Promise<T> {
  // Read and replace under the purge owner's lock so an awaited diary update
  // cannot write a pre-deletion file snapshot back over the scrubbed contents.
  return await withMemoryWorkspaceLock(params.workspaceDir, async () => {
    const dreamsPath = await resolveDreamsPath(params.workspaceDir);
    const existing = await readDreamsFile(dreamsPath, params.workspaceDir);
    const { content, result, shouldWrite = true } = await params.updater(existing, dreamsPath);
    if (shouldWrite) {
      await writeDreamsFileAtomic(
        dreamsPath,
        content.endsWith("\n") ? content : `${content}\n`,
        params.workspaceDir,
      );
    }
    return result;
  });
}

export async function updateDeepDreamsFile(params: {
  workspaceDir: string;
  bodyLines: string[];
}): Promise<string> {
  const body = params.bodyLines.join("\n");
  return await updateDreamsFile({
    workspaceDir: params.workspaceDir,
    updater: (existing, dreamsPath) => ({
      content: replaceManagedMarkdownBlock({
        original: existing,
        heading: "## Deep Sleep",
        startMarker: DEEP_START_MARKER,
        endMarker: DEEP_END_MARKER,
        body,
      }),
      result: dreamsPath,
      shouldWrite: params.bodyLines.length > 0,
    }),
  });
}

const DIARY_START_MARKER = "<!-- openclaw:dreaming:diary:start -->";
const DIARY_END_MARKER = "<!-- openclaw:dreaming:diary:end -->";
const BACKFILL_ENTRY_MARKER = "openclaw:dreaming:backfill-entry";
const RECENT_DIARY_CONTEXT_LIMIT = 3;
const RECENT_DIARY_CONTEXT_MAX_CHARS = 360;

function ensureDiarySection(existing: string): string {
  if (existing.includes(DIARY_START_MARKER) && existing.includes(DIARY_END_MARKER)) {
    return existing;
  }
  const diarySection = `# Dream Diary\n\n${DIARY_START_MARKER}\n${DIARY_END_MARKER}\n`;
  if (existing.trim().length === 0) {
    return diarySection;
  }
  return diarySection + "\n" + existing;
}

function replaceDiaryContent(existing: string, diaryContent: string): string {
  const ensured = ensureDiarySection(existing);
  const startIdx = ensured.indexOf(DIARY_START_MARKER);
  const endIdx = ensured.indexOf(DIARY_END_MARKER);
  if (startIdx < 0 || endIdx < 0 || endIdx < startIdx) {
    return ensured;
  }
  const before = ensured.slice(0, startIdx + DIARY_START_MARKER.length);
  const after = ensured.slice(endIdx);
  const normalized = diaryContent.trim().length > 0 ? `\n${diaryContent.trim()}\n` : "\n";
  return before + normalized + after;
}

function splitDiaryBlocks(diaryContent: string): string[] {
  return diaryContent
    .split(/\n---\n/)
    .map((block) => block.trim())
    .filter((block) => block.length > 0);
}

export function clampDreamDiaryContextEntry(entry: string): string {
  const normalized = entry.replace(/\s+/g, " ").trim();
  if (normalized.length <= RECENT_DIARY_CONTEXT_MAX_CHARS) {
    return normalized;
  }
  return `${truncateUtf16Safe(normalized, RECENT_DIARY_CONTEXT_MAX_CHARS).trimEnd()}...`;
}

function normalizeDiaryBlockBody(block: string): string {
  const bodyLines: string[] = [];
  for (const line of block.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("<!--") || trimmed.startsWith("#")) {
      continue;
    }
    if (trimmed.startsWith("*") && trimmed.endsWith("*") && trimmed.length > 2) {
      continue;
    }
    bodyLines.push(trimmed);
  }
  return clampDreamDiaryContextEntry(bodyLines.join(" "));
}

function isOptionalDiaryContextReadError(err: unknown): boolean {
  const code = extractErrorCode(err);
  // Optional prompt context may omit unreadable diaries; updates must preserve the failure.
  return code === "EACCES" || code === "EPERM" || isEmptyDreamsReadError(err, code);
}

function readDiaryBlocks(existing: string): string[] | null {
  const startIdx = existing.indexOf(DIARY_START_MARKER);
  const endIdx = existing.indexOf(DIARY_END_MARKER);
  if (startIdx < 0 || endIdx < startIdx) {
    return null;
  }
  return splitDiaryBlocks(existing.slice(startIdx + DIARY_START_MARKER.length, endIdx));
}

function getDiaryContextEntries(existing: string): string[] {
  return (readDiaryBlocks(existing) ?? [])
    .map(normalizeDiaryBlockBody)
    .filter((entry) => entry.length > 0);
}

export async function readRecentDreamDiaryEntries(params: {
  workspaceDir: string;
  limit?: number;
}): Promise<string[]> {
  const limit = Math.max(0, Math.floor(params.limit ?? RECENT_DIARY_CONTEXT_LIMIT));
  if (limit === 0) {
    return [];
  }
  let existing: string;
  try {
    const dreamsPath = await resolveDreamsPath(params.workspaceDir);
    existing = await readDreamsFile(dreamsPath, params.workspaceDir);
  } catch (err) {
    if (isOptionalDiaryContextReadError(err)) {
      return [];
    }
    throw err;
  }
  return getDiaryContextEntries(existing).slice(-limit).toReversed();
}

function normalizeDiaryBlockFingerprint(block: string): string {
  const lines = block
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  let dateLine = "";
  const bodyLines: string[] = [];
  for (const line of lines) {
    if (!dateLine && line.startsWith("*") && line.endsWith("*") && line.length > 2) {
      dateLine = line.slice(1, -1).trim();
      continue;
    }
    if (line.startsWith("<!--") || line.startsWith("#")) {
      continue;
    }
    bodyLines.push(line);
  }
  const normalizedDate = dateLine.replace(/\s+/g, " ").trim();
  const normalizedBody = bodyLines
    .join("\n")
    .replace(/[ \t]+\n/g, "\n")
    .trim();
  return `${normalizedDate}\n${normalizedBody}`;
}

function joinDiaryBlocks(blocks: string[]): string {
  return blocks.map((block) => `---\n\n${block.trim()}\n`).join("\n");
}

function dedupeDiaryBlocks(blocks: string[], seen = new Set<string>()): string[] {
  return blocks.filter((block) => {
    const fingerprint = normalizeDiaryBlockFingerprint(block);
    if (seen.has(fingerprint)) {
      return false;
    }
    seen.add(fingerprint);
    return true;
  });
}

function stripBackfillDiaryBlocks(existing: string): { updated: string; removed: number } {
  const ensured = ensureDiarySection(existing);
  const blocks = readDiaryBlocks(ensured);
  if (!blocks) {
    return { updated: ensured, removed: 0 };
  }
  const kept = blocks.filter((block) => !block.includes(BACKFILL_ENTRY_MARKER));
  return {
    updated: replaceDiaryContent(ensured, joinDiaryBlocks(kept)),
    removed: blocks.length - kept.length,
  };
}

function formatBackfillDiaryDate(isoDay: string): string {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(isoDay);
  if (!match) {
    return isoDay;
  }
  const [, year, month, day] = match;
  return `${year}年${Number(month)}月${Number(day)}日`;
}

function buildBackfillDiaryEntry(params: {
  isoDay: string;
  bodyLines: string[];
  sourcePath?: string;
}): string {
  const dateStr = formatBackfillDiaryDate(params.isoDay);
  const marker = `<!-- ${BACKFILL_ENTRY_MARKER} day=${params.isoDay}${params.sourcePath ? ` source=${params.sourcePath}` : ""} -->`;
  const body = params.bodyLines
    .map((line) => line.trimEnd())
    .join("\n")
    .trim();
  return [`*${dateStr}*`, marker, body].filter((part) => part.length > 0).join("\n\n");
}

export async function writeBackfillDiaryEntries(params: {
  workspaceDir: string;
  entries: Array<{
    isoDay: string;
    bodyLines: string[];
    sourcePath?: string;
  }>;
  preserveExisting?: boolean;
  timezone?: string;
}): Promise<{ dreamsPath: string; written: number; replaced: number }> {
  return await updateDreamsFile({
    workspaceDir: params.workspaceDir,
    updater: (existing, dreamsPath) => {
      const stripped = params.preserveExisting
        ? { updated: existing, removed: 0 }
        : stripBackfillDiaryBlocks(existing);
      const preservedBlocks = readDiaryBlocks(stripped.updated) ?? [];
      const additions = params.entries.map(buildBackfillDiaryEntry);
      const existingFingerprints = new Set(
        preservedBlocks.map((block) => normalizeDiaryBlockFingerprint(block)),
      );
      const appended = params.preserveExisting
        ? dedupeDiaryBlocks(additions, existingFingerprints)
        : additions;
      const nextBlocks = sortDiaryBlocks([...preservedBlocks, ...appended]);
      return {
        content: replaceDiaryContent(stripped.updated, joinDiaryBlocks(nextBlocks)),
        result: {
          dreamsPath,
          written: appended.length,
          replaced: stripped.removed,
        },
      };
    },
  });
}

export async function removeBackfillDiaryEntries(params: {
  workspaceDir: string;
}): Promise<{ dreamsPath: string; removed: number }> {
  return await updateDreamsFile({
    workspaceDir: params.workspaceDir,
    updater: (existing, dreamsPath) => {
      const stripped = stripBackfillDiaryBlocks(existing);
      return {
        content: stripped.updated,
        result: {
          dreamsPath,
          removed: stripped.removed,
        },
        shouldWrite: stripped.removed > 0 || existing.length > 0,
      };
    },
  });
}

export async function dedupeDreamDiaryEntries(params: {
  workspaceDir: string;
}): Promise<{ dreamsPath: string; removed: number; kept: number }> {
  return await updateDreamsFile({
    workspaceDir: params.workspaceDir,
    updater: (existing, dreamsPath) => {
      const ensured = ensureDiarySection(existing);
      const blocks = readDiaryBlocks(ensured);
      if (!blocks) {
        return {
          content: ensured,
          result: { dreamsPath, removed: 0, kept: 0 },
          shouldWrite: false,
        };
      }
      const keptBlocks = sortDiaryBlocks(dedupeDiaryBlocks(blocks));
      const removed = blocks.length - keptBlocks.length;
      return {
        content: replaceDiaryContent(ensured, joinDiaryBlocks(keptBlocks)),
        result: {
          dreamsPath,
          removed,
          kept: keptBlocks.length,
        },
        shouldWrite: removed > 0,
      };
    },
  });
}

/**
 * mem-plus divergence (2026-11-08): one diary entry per local day.
 *
 * Upstream appends a block on every REM run, so two sweeps in one day (two windows
 * crossing the day boundary, a manual trigger after the scheduled one, or a crash
 * mid-sweep) leave two entries for the same night. A diary is one entry per day for
 * a person, and the second run is the more complete one: it reads the same memories
 * later, with more of the day captured. So the block for the day is replaced in
 * place instead of appended, and the newest narrative wins.
 *
 * The match is on the calendar day, not the displayed locale or time format.
 * Backfill and same-day narrative blocks share the same date key, so catch-up can
 * replace a fallback entry instead of creating a duplicate.
 * See `docs/memory-chain.md` §5 and `docs/port-plan.md` 2026-11-08.
 */
function diaryDayOf(dateLine: string): string {
  const text = dateLine.trim();
  const iso = /^(\d{4})-(\d{2})-(\d{2})/.exec(text);
  if (iso) return `${iso[1]}-${iso[2]}-${iso[3]}`;
  const chinese = /^(\d{4})年(\d{1,2})月(\d{1,2})日/.exec(text);
  if (chinese) {
    return `${chinese[1]}-${chinese[2]!.padStart(2, "0")}-${chinese[3]!.padStart(2, "0")}`;
  }
  const englishDate = text.replace(/\s+at\s+.*$/i, "").replace(/\s+GMT.*$/i, "");
  const parsed = Date.parse(englishDate);
  if (!Number.isFinite(parsed)) return "";
  const date = new Date(parsed);
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
}

function sortDiaryBlocks(blocks: string[]): string[] {
  return blocks
    .map((block, index) => {
      const firstLine = block.split("\n").map((line) => line.trim()).find(Boolean) ?? "";
      const dateLine = /^\*([^*]+)\*$/.exec(firstLine)?.[1] ?? "";
      return { block, index, day: diaryDayOf(dateLine) };
    })
    .toSorted((left, right) => {
      if (left.day && right.day) return left.day.localeCompare(right.day) || left.index - right.index;
      if (left.day) return -1;
      if (right.day) return 1;
      return left.index - right.index;
    })
    .map(({ block }) => block);
}

function replaceDiaryBlockForDay(
  blocks: string[],
  dateStr: string,
  narrative: string,
  dayKey: string,
  retryRequired: boolean,
  preserveExisting: boolean,
  retrySourceEntryKeys: readonly string[],
): boolean {
  const day = diaryDayOf(dateStr);
  for (let i = 0; i < blocks.length; i += 1) {
    const firstLine =
      blocks[i]
        ?.split("\n")
        .map((line) => line.trim())
        .find((line) => line.length > 0) ?? "";
    if (!/^\*[^*].*\*$/.test(firstLine)) continue;
    if (diaryDayOf(firstLine.slice(1, -1)) !== (dayKey || day)) continue;
    const markerPattern = /<!-- mem-plus:dream-retry day=[^>]* -->/;
    const existingMarker = markerPattern.exec(blocks[i]!);
    const previousKeysMatch = existingMarker?.[0].match(/\bkeys=([^\s]+)\s+-->/);
    let previousKeys: string[] = [];
    if (previousKeysMatch?.[1]) {
      try {
        const parsed: unknown = JSON.parse(decodeURIComponent(previousKeysMatch[1]));
        if (Array.isArray(parsed)) {
          previousKeys = parsed
            .filter((key): key is string => typeof key === "string" && key.length <= 512)
            .slice(0, 32);
        }
      } catch {
        // An unreadable retry key list does not make the diary unreadable.
      }
    }
    const keys = [...new Set([...previousKeys, ...retrySourceEntryKeys])].slice(0, 32);
    const keyPayload = keys.length > 0 ? ` keys=${encodeURIComponent(JSON.stringify(keys))}` : "";
    const retryMarker = `<!-- mem-plus:dream-retry day=${dayKey || day}${keyPayload} -->`;
    if (preserveExisting) {
      if (retryRequired) {
        const withoutMarker = blocks[i]!.replace(markerPattern, "").trim();
        blocks[i] = `${withoutMarker}\n\n${retryMarker}`;
      }
      return true;
    }
    blocks[i] = `*${dateStr}*\n\n${retryRequired ? `${retryMarker}\n\n` : ""}${narrative.trim()}`;
    return true;
  }
  return false;
}

// Fingerprints are metadata on their own comment line. normalizeDiaryBlockBody
// omits comments, including when a prior day is used for continuity.
const sourceMarker = /^<!-- mem-plus:dream-sources:v1 ([a-f0-9]{64}) ([a-f0-9]{64}) -->$/m;
function digest(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

export type DiaryPublication = {
  expectedRevision: string | null;
  fileRevision?: string;
  sourceDigest?: string;
  validateSources: () => Promise<boolean>;
};

export async function readDiaryFileRevision(workspaceDir: string): Promise<string> {
  return digest(await readDreamsFile(await resolveDreamsPath(workspaceDir), workspaceDir));
}

function diaryState(existing: string) {
  return (readDiaryBlocks(existing) ?? []).flatMap((block) => {
    const firstLine = block.split("\n").map((line) => line.trim()).find(Boolean) ?? "";
    const dateLine = /^\*([^*]+)\*$/.exec(firstLine)?.[1] ?? "";
    const day = diaryDayOf(dateLine);
    const stamp = sourceMarker.exec(block);
    const marker = /<!-- mem-plus:dream-retry day=[^>]* -->/.exec(block)?.[0];
    const body = block.slice(block.indexOf("\n") + 1).replace(sourceMarker, "").replace(marker ?? "", "").trim();
    const edited = !!stamp && digest(body) !== stamp[2];
    const keysMatch = marker?.match(/\bkeys=([^\s]+)\s+-->/);
    let retrySourceEntryKeys: string[] = [];
    if (keysMatch?.[1]) {
      try {
        const parsed: unknown = JSON.parse(decodeURIComponent(keysMatch[1]));
        if (Array.isArray(parsed)) {
          retrySourceEntryKeys = parsed
            .filter((key): key is string => typeof key === "string" && key.length <= 512)
            .slice(0, 32);
        }
      } catch {
        // Ignore malformed optional retry metadata and keep the date retryable.
      }
    }
    return day ? [{ day, retryRequired: !!marker, retrySourceEntryKeys,
      revision: digest(block), sourceDigest: stamp?.[1], edited }] : [];
  });
}

export async function readDreamDiaryState(params: { workspaceDir: string }) {
  const dreamsPath = await resolveDreamsPath(params.workspaceDir);
  return diaryState(await readDreamsFile(dreamsPath, params.workspaceDir));
}

export async function appendNarrativeEntry(params: {
  workspaceDir: string;
  narrative: string;
  nowMs: number;
  timezone?: string;
  sourceEntryKeys?: readonly string[];
  recentDiaryEntries?: readonly string[];
  preserveSameDay?: boolean;
  diaryDay?: string;
  retryRequired?: boolean;
  retrySourceEntryKeys?: readonly string[];
  publication?: DiaryPublication;
}): Promise<string | undefined> {
  const diaryDay = params.diaryDay || formatMemoryDreamingDay(params.nowMs, params.timezone);
  const dateStr = formatBackfillDiaryDate(diaryDay);
  return await updateDreamsFile<string | undefined>({
    workspaceDir: params.workspaceDir,
    updater: async (existing, dreamsPath) => {
      const publication = params.publication;
      if (publication) {
        const matches = diaryState(existing).filter(entry => entry.day === diaryDay);
        if (
          matches.length > 1 ||
          (matches[0]?.revision ?? null) !== publication.expectedRevision ||
          (publication.fileRevision !== undefined && digest(existing) !== publication.fileRevision) ||
          !(await publication.validateSources())
        ) {
          return { content: existing, result: undefined, shouldWrite: false };
        }
      }
      const narrative = publication?.sourceDigest && !params.retryRequired
        ? `${params.narrative.trim()}\n\n<!-- mem-plus:dream-sources:v1 ${publication.sourceDigest} ${digest(params.narrative.trim())} -->`
        : params.narrative;
      const sourceKeys = params.sourceEntryKeys ?? [];
      const currentSources =
        sourceKeys.length > 0
          ? (await readStore(params.workspaceDir, new Date(params.nowMs).toISOString())).entries
          : undefined;
      const currentDiary = new Set(getDiaryContextEntries(existing));
      // The updater holds the purge lock. Model work ran outside it, so both
      // staged inputs and prior diary quotes must survive until this commit.
      if (
        sourceKeys.some((key) => !currentSources?.[key]) ||
        params.recentDiaryEntries?.some((block) => !currentDiary.has(block)) ||
        (publication && await readDreamsFile(dreamsPath, params.workspaceDir) !== existing)
      ) {
        return { content: existing, result: undefined, shouldWrite: false };
      }
      const ensured = ensureDiarySection(existing);
      const dayBlocks = readDiaryBlocks(ensured) ?? [];
      // mem-plus divergence (2026-11-08): one block per local day, kept in date order.
      if (
        replaceDiaryBlockForDay(
          dayBlocks,
          dateStr,
          narrative,
          diaryDay,
          !!params.retryRequired,
          !!params.preserveSameDay,
          params.retrySourceEntryKeys ?? [],
        )
      ) {
        if (params.preserveSameDay) {
          return {
            content: replaceDiaryContent(ensured, joinDiaryBlocks(sortDiaryBlocks(dayBlocks))),
            result: undefined,
            shouldWrite: !!params.retryRequired,
          };
        }
        return {
          content: replaceDiaryContent(ensured, joinDiaryBlocks(sortDiaryBlocks(dayBlocks))),
          result: dreamsPath,
        };
      }
      const retryKeys = [...new Set(params.retrySourceEntryKeys ?? [])].slice(0, 32);
      const keyPayload = retryKeys.length > 0 ? ` keys=${encodeURIComponent(JSON.stringify(retryKeys))}` : "";
      const retryMarker = params.retryRequired
        ? `<!-- mem-plus:dream-retry day=${diaryDay}${keyPayload} -->\n\n`
        : "";
      dayBlocks.push(`*${dateStr}*\n\n${retryMarker}${narrative.trim()}`);
      return {
        content: replaceDiaryContent(ensured, joinDiaryBlocks(sortDiaryBlocks(dayBlocks))),
        result: dreamsPath,
      };
    },
  });
}

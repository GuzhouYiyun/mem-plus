// OpenCode legacy-flush adaptation. Exact host evidence and path-scoped identities,
// not content similarity or a global alias for the old cross-project marker.
import { createHash } from "node:crypto";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { findCodeRegions, stripLinesOutsideCode } from "../../../src/shared/text/code-regions.js";

export const legacyHash = (value: string | Uint8Array): string => createHash("sha256").update(value).digest("hex");
export const LEGACY_DAILY_PATH = /^(?:archive\/)?memory\/([a-z0-9._-]+--[a-f0-9]{6})\/\d{4}-\d{2}-\d{2}\.md$/u;
const LEGACY = /^<!-- openclaw-capture:(flush:(occupancy|compaction):(\d{4}-\d{2}-\d{2})(?::([A-Za-z0-9_-]{1,160}))?) -->\r?$/u;
const CAPTURE = /^<!-- openclaw-capture:[^\r\n]+ -->\r?$/u;
const HEADER = /^## (\S+) · auto-capture · /u;
export type LegacyBlock = {
  legacyKey: string; trigger: "occupancy" | "compaction"; day: string; compactionID?: string;
  createdAt: number; startLine: number; endLine: number; blockHash: string;
};

/** Fences and nested summary headings are not capture-entry boundaries. */
export function readLegacyFlushBlocks(content: string): LegacyBlock[] {
  const lines = content.split("\n");
  const blocks: LegacyBlock[] = [];
  let start: number | undefined;
  let createdAt = NaN;
  // Share OpenClaw's Markdown code ownership with forget admission. A separate
  // line regex missed CRLF openers and could turn quoted examples into sources.
  const regions = findCodeRegions(content);
  let offset = 0;
  let cursor = 0;
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index]!;
    const position = offset + Math.max(0, line.search(/\S/u));
    offset += line.length + 1;
    while (cursor < regions.length && regions[cursor]!.end <= position) cursor++;
    const region = regions[cursor];
    if (region && region.start <= position && position < region.end) continue;
    const header = HEADER.exec(line);
    if (header) { start = index; createdAt = Date.parse(header[1]!); continue; }
    if (!CAPTURE.test(line)) continue;
    const marker = LEGACY.exec(line);
    if (marker && start !== undefined && Number.isFinite(createdAt)) {
      const [, legacyKey, trigger, day, compactionID] = marker;
      const validDay = Number.isFinite(Date.parse(`${day}T00:00:00Z`)) &&
        new Date(`${day}T00:00:00Z`).toISOString().startsWith(day!);
      if (validDay && ((trigger === "occupancy" && !compactionID) || (trigger === "compaction" && compactionID))) {
        blocks.push({ legacyKey: legacyKey!, trigger: trigger as LegacyBlock["trigger"], day: day!,
          ...(compactionID ? { compactionID } : {}), createdAt, startLine: start + 1, endLine: index + 1,
          blockHash: legacyHash(lines.slice(start, index + 1).map(line => line.replace(/\r$/u, "")).join("\n")) });
      }
    }
    start = undefined;
  }
  return blocks;
}

export function legacyEntryID(canonicalPath: string, legacyKey: string, blockHash: string): string {
  return `flush-legacy-${legacyHash(JSON.stringify([canonicalPath, legacyKey, blockHash]))}`;
}

export function rewriteLegacyFlushBlock(content: string, block: LegacyBlock, entryID: string, sessionID: string): string {
  const matches = readLegacyFlushBlocks(content).filter(item => item.legacyKey === block.legacyKey);
  if (matches.length !== 1 || matches[0]!.blockHash !== block.blockHash) legacyFail("LEGACY_BLOCK_CHANGED");
  if (!/^flush-legacy-[a-f0-9]{64}$/u.test(entryID) || !/^[A-Za-z0-9_-]{1,160}$/u.test(sessionID)) legacyFail("LEGACY_INVALID_IDENTITY");
  const current = matches[0]!;
  const lines = content.split("\n");
  const blockContent = lines.slice(current.startLine - 1, current.endLine).join("\n");
  if (stripLinesOutsideCode(blockContent, line => /^<!-- mem-plus-capture-session:/u.test(line)) !== blockContent) {
    legacyFail("LEGACY_EXISTING_SESSION_MARKER");
  }
  const eol = lines[current.startLine - 1]!.endsWith("\r") ? "\r" : "";
  const markerEol = lines[current.endLine - 1]!.endsWith("\r") ? "\r" : "";
  lines[current.endLine - 1] = `<!-- openclaw-capture:${entryID} -->${markerEol}`;
  lines.splice(current.startLine, 0, `<!-- mem-plus-capture-session:${sessionID} -->${eol}`);
  return lines.join("\n");
}

export type LegacyEvidence = { kind: "compaction-message" | "compaction-event"; id: string } |
  { kind: "manual"; confirmationID: string; confirmedAt: string };
export type LegacyFlushJournal = {
  version: 1; workspaceKey: string; canonicalPath: string; legacyKey: string; blockHash: string;
  entryID: string; sessionID: string; evidence: LegacyEvidence;
  state: "planned" | "ready" | "completed" | "forgotten";
  files: { path: string; beforeHash: string; afterHash: string }[];
  invalidations: { namespace: string; key: string; hash: string }[];
  metadata: { namespace: "memory-archive"; key: string; beforeHash: string | null; value: unknown }[];
  provenance: { path: string; before: { fileHash: string; originClass: "agent" | "untrusted"; observedAt: number;
    sessionId?: string; sessionKey?: string; sessionKind?: "interactive" | "unknown" }; afterHash: string }[];
};

/** A reference is a blocker, not proof that its surrounding text belongs to the session. */
export function hasUnresolvedLegacyFlushReference(content: string, relative: string | undefined,
  identity: Pick<LegacyFlushJournal, "canonicalPath" | "legacyKey" | "entryID">): boolean {
  const normalized = relative?.replaceAll("\\", "/");
  if (normalized?.replace(/^archive\//u, "") === identity.canonicalPath) return false;
  // Markdown snapshots can contain native Windows paths or JSON-escaped paths.
  // Normalize separators only for reference admission, never as ownership proof.
  const references = content.replace(/[\\/]+/gu, "/");
  // Distinct daily paths retain independent identities even when old keys collide.
  return content.includes(identity.entryID) || references.includes(identity.canonicalPath) ||
    (!normalized || !LEGACY_DAILY_PATH.test(normalized)) && content.includes(identity.legacyKey);
}

export function legacyWorkspaceKey(home: string): string {
  const normalized = path.resolve(home).replaceAll("\\", "/");
  return legacyHash(process.platform === "win32" ? normalized.toLowerCase() : normalized);
}
export function legacyFail(code: string): never { throw Object.assign(new Error(code), { code }); }

const HASH = /^[a-f0-9]{64}$/u;
const ID = /^[A-Za-z0-9_-]{1,160}$/u;
const record = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value);
const only = (value: object, keys: string[]): boolean => Object.keys(value).every(key => keys.includes(key));

function validJournal(plan: LegacyFlushJournal): boolean {
  if (!record(plan) || !only(plan, ["version", "workspaceKey", "canonicalPath", "legacyKey", "blockHash", "entryID", "sessionID", "evidence",
    "state", "files", "invalidations", "metadata", "provenance"]) || plan.version !== 1 || plan.state !== "planned" ||
      typeof plan.canonicalPath !== "string" || !LEGACY_DAILY_PATH.test(plan.canonicalPath) || plan.canonicalPath.startsWith("archive/") ||
      typeof plan.legacyKey !== "string" || !LEGACY.test(`<!-- openclaw-capture:${plan.legacyKey} -->`) ||
      !HASH.test(plan.workspaceKey) || !HASH.test(plan.blockHash) || !ID.test(plan.sessionID) ||
      plan.entryID !== legacyEntryID(plan.canonicalPath, plan.legacyKey, plan.blockHash)) return false;
  const evidence = plan.evidence;
  if (!record(evidence)) return false;
  if (evidence.kind === "manual") {
    if (!only(evidence, ["kind", "confirmationID", "confirmedAt"]) || !ID.test(evidence.confirmationID) ||
        typeof evidence.confirmedAt !== "string" || !Number.isFinite(Date.parse(evidence.confirmedAt))) return false;
  } else if (!["compaction-message", "compaction-event"].includes(evidence.kind) || !only(evidence, ["kind", "id"]) ||
      !ID.test(evidence.id) || !plan.legacyKey.endsWith(`:${evidence.id}`)) return false;
  if (!Array.isArray(plan.files) || plan.files.length < 1 || plan.files.length > 2 ||
      new Set(plan.files.map(file => file?.path)).size !== plan.files.length || plan.files.some(file => !record(file) ||
        !only(file, ["path", "beforeHash", "afterHash"]) || typeof file.path !== "string" ||
        file.path.replace(/^archive\//u, "") !== plan.canonicalPath || !HASH.test(file.beforeHash) || !HASH.test(file.afterHash))) return false;
  if (!Array.isArray(plan.invalidations) || plan.invalidations.length > 50000 || plan.invalidations.some(item => !record(item) ||
      !only(item, ["namespace", "key", "hash"]) || !["short-term-recall", "short-term-phase-signals", "dreaming-daily-ingestion"].includes(item.namespace) ||
      typeof item.key !== "string" || !item.key.length || item.key.length > 2000 || /[\r\n\0]/u.test(item.key) || !HASH.test(item.hash))) return false;
  if (!Array.isArray(plan.metadata) || plan.metadata.length > 2 || plan.metadata.some(item => {
    if (!record(item) || !only(item, ["namespace", "key", "beforeHash", "value"]) || item.namespace !== "memory-archive" ||
        ![`active:${plan.canonicalPath}`, `archive:${plan.canonicalPath}`].includes(item.key) ||
        item.beforeHash !== null && !HASH.test(item.beforeHash) || !record(item.value)) return true;
    const value = item.value;
    return !only(value, ["version", "path", "project", "layer", "hash", "records", "originClass", "sessionKind", "ingestedHash",
      "restoredUntilDay", "archivedAt", "reason"]) || value.version !== 1 || value.path !== plan.canonicalPath ||
      value.project !== LEGACY_DAILY_PATH.exec(plan.canonicalPath)?.[1] || value.layer !== "L1" || !HASH.test(String(value.hash)) ||
      !["agent", "untrusted"].includes(String(value.originClass)) || !["interactive", "unknown"].includes(String(value.sessionKind)) ||
      value.ingestedHash !== undefined && !HASH.test(String(value.ingestedHash)) ||
      value.restoredUntilDay !== undefined && !/^\d{4}-\d{2}-\d{2}$/u.test(String(value.restoredUntilDay)) ||
      value.archivedAt !== undefined && !Number.isSafeInteger(value.archivedAt) ||
      value.reason !== undefined && !["retention", "capacity"].includes(String(value.reason)) ||
      !Array.isArray(value.records) || !value.records.length || value.records.length > 50000 || value.records.some(item =>
        !record(item) || !only(item, ["id", "sessionId", "time", "hash"]) || !/^[A-Za-z0-9_-]{1,180}$/u.test(String(item.id)) ||
        !ID.test(String(item.sessionId)) || !Number.isSafeInteger(item.time) || !HASH.test(String(item.hash)));
  })) return false;
  return Array.isArray(plan.provenance) && plan.provenance.length <= 1 && plan.provenance.every(item => record(item) &&
    only(item, ["path", "before", "afterHash"]) && item.path === plan.canonicalPath && HASH.test(item.afterHash) && record(item.before) &&
    only(item.before, ["fileHash", "originClass", "observedAt", "sessionId", "sessionKey", "sessionKind"]) && HASH.test(item.before.fileHash) &&
    ["agent", "untrusted"].includes(item.before.originClass) && Number.isSafeInteger(item.before.observedAt) &&
    (item.before.sessionId === undefined || ID.test(item.before.sessionId)) &&
    (item.before.sessionKey === undefined || typeof item.before.sessionKey === "string" && item.before.sessionKey.length <= 2000 && !/[\r\n\0]/u.test(item.before.sessionKey)) &&
    (item.before.sessionKind === undefined || ["interactive", "unknown"].includes(item.before.sessionKind)));
}

/** Journal text is identity metadata only; reject malformed state rather than hiding it. */
export function readLegacyJournalsInDatabase(db: DatabaseSync, home?: string): LegacyFlushJournal[] {
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'memory_legacy_flush_journal'").get()) return [];
  const rows = (home ? db.prepare("SELECT entry_key, session_id, workspace_key, state, plan FROM memory_legacy_flush_journal WHERE agent_id = 'main' AND workspace_key = ?").all(legacyWorkspaceKey(home)) :
    db.prepare("SELECT entry_key, session_id, workspace_key, state, plan FROM memory_legacy_flush_journal WHERE agent_id = 'main'").all()) as
    { entry_key: string; session_id: string; workspace_key: string; state: LegacyFlushJournal["state"]; plan: string }[];
  return rows.map(row => {
    let plan: LegacyFlushJournal;
    try { plan = JSON.parse(row.plan); } catch { return legacyFail("LEGACY_INVALID_JOURNAL"); }
    if (!validJournal(plan) || plan.entryID !== row.entry_key || plan.sessionID !== row.session_id ||
        plan.workspaceKey !== row.workspace_key || !["planned", "ready", "completed", "forgotten"].includes(row.state)) legacyFail("LEGACY_INVALID_JOURNAL");
    return { ...plan, state: row.state };
  });
}

/** Virtual rekey keeps line numbers unchanged while forget selects the exact old block. */
export function bindLegacyFlushForForget(content: string, relative: string | undefined, journals: readonly LegacyFlushJournal[]): string {
  if (!relative) return content;
  const canonical = relative.replaceAll("\\", "/").replace(/^archive\//u, "");
  const lines = content.split("\n");
  for (const journal of journals.filter(item => item.canonicalPath === canonical)) {
    const blocks = readLegacyFlushBlocks(content).filter(block => block.legacyKey === journal.legacyKey);
    if (blocks.some(block => block.blockHash !== journal.blockHash)) legacyFail("LEGACY_BLOCK_CHANGED");
    for (const block of blocks) {
      lines[block.endLine - 1] = `<!-- openclaw-capture:${journal.entryID} -->${lines[block.endLine - 1]!.endsWith("\r") ? "\r" : ""}`;
    }
  }
  return lines.join("\n");
}

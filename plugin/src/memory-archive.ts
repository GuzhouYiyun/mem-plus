// Recoverable TTL lane. Policy and fixed Tencent reference: docs/archive-policy.md.
// The KV journal contains identities/hashes only. Payloads stay in archive/<path>,
// so forget's existing managed-copy inventory also erases crashed publication stages.
import { createHash, randomUUID } from "node:crypto";
import {
  closeSync, fsyncSync, linkSync, lstatSync, mkdirSync, openSync, readFileSync,
  readdirSync, realpathSync, unlinkSync, writeFileSync,
  type Stats,
} from "node:fs";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { readMemoryCoreWorkspaceEntry, readMemoryCoreWorkspaceEntries, writeMemoryCoreWorkspaceEntry,
  deleteMemoryCoreWorkspaceEntry } from "../../extensions/memory-core/src/dreaming-state.js";
import { listAllCapturePrompts } from "../../extensions/memory-core/src/capture/landing.js";
import type { CapturePromptRecord } from "../../extensions/memory-core/src/capture/types.js";
import { readDailyIngestionState } from "../../extensions/memory-core/src/dreaming-ingestion-state.js";
import { isMemorySessionForgotten, scrubForgottenMemoryContent } from "../../extensions/memory-core/src/memory-forget-guards.js";
import { withMemoryWorkspaceLock } from "../../extensions/memory-core/src/memory-workspace-lock.js";
import { projectSlug } from "./paths.js";
import { indexDocument } from "./memory-index.js";
import { clearSource } from "./memory-index-write.js";
import { readMemoryArtifactProvenance, recordMemoryArtifactWriteProvenance, rekeyMemoryArtifactProvenance,
  type MemoryArtifactOriginClass } from "./memory-artifact-provenance.js";
import { archiveCutoff, archiveLocalDay, nextArchiveRun, type ArchiveConfig } from "./archive-config.js";
import { legacyHash, type LegacyBlock, type LegacyFlushJournal } from "../../extensions/memory-core/src/legacy-flush-identity.js";

const NAMESPACE = "memory-archive";
const MAX_BYTES = 4 * 1024 * 1024;
const MANAGED_PATH = /^memory\/([a-z0-9._-]+--[a-f0-9]{6})\/(\d{4}-\d{2}-\d{2})(?:-[^/\\:]+)?\.md$/u;
type LogicalRecord = { id: string; sessionId: string; time: number; hash: string };
export type ArchiveArtifact = {
  version: 1; path: string; project: string; layer: "L0" | "L1";
  hash: string; records: LogicalRecord[]; originClass: MemoryArtifactOriginClass;
  sessionKind: "interactive" | "unknown";
  ingestedHash?: string; restoredUntilDay?: string; archivedAt?: number;
  reason?: "retention" | "capacity";
};
export type ArchiveReport = {
  day: string; status: "disabled" | "already-ran" | "busy" | "completed";
  archivedFiles: number; archivedRecords: number;
  refusals: { path: string; code: string }[];
};
const hash = (value: string | Buffer): string => createHash("sha256").update(value).digest("hex");
function fail(code: string): never { throw Object.assign(new Error(code), { code }); }
function codeOf(error: unknown): string {
  const code = (error as NodeJS.ErrnoException)?.code;
  return code && /^[A-Z_]+$/u.test(code) ? code : "ARCHIVE_FAILED";
}
async function state<T>(home: string, key: string): Promise<T | undefined> {
  return readMemoryCoreWorkspaceEntry<T>({ namespace: NAMESPACE, workspaceDir: home, key });
}
async function put(home: string, key: string, value: unknown): Promise<void> {
  await writeMemoryCoreWorkspaceEntry({ namespace: NAMESPACE, workspaceDir: home, key, value });
}

/** Reject every alias, even one redirecting into another project inside this home. */
export function assertArchivePath(home: string, relative: string, missing = false): string {
  if (relative.includes("\\") || relative.includes("\0") || relative.includes(":") ||
      relative.startsWith("/") || /[\x00-\x1f<>"|?*]/u.test(relative) ||
      relative.split("/").some(part => !part || part === "." || part === ".." || /[. ]$/u.test(part))) fail("UNSAFE_PATH");
  const canonical = realpathSync.native(home);
  let current = canonical;
  for (const segment of relative.split("/")) {
    current = path.join(current, segment);
    try { if (lstatSync(current).isSymbolicLink()) fail("UNSAFE_PATH"); }
    catch (error) { if (!missing || (error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
  }
  return current;
}
function readPayload(home: string, relative: string): { text: string; info: Stats } {
  const file = assertArchivePath(home, relative);
  const info = lstatSync(file);
  if (!info.isFile() || info.size > MAX_BYTES) fail("INVALID_PAYLOAD");
  return { text: readFileSync(file, "utf8"), info };
}
function sameSource(home: string, relative: string, text: string, info: Stats): void {
  const current = readPayload(home, relative);
  if (hash(current.text) !== hash(text) || current.info.ino !== info.ino || current.info.dev !== info.dev ||
      current.info.mtimeMs !== info.mtimeMs || current.info.ctimeMs !== info.ctimeMs) fail("SOURCE_CHANGED");
}

/** Complete, fsynced, exclusive publication. rename must never replace a winner. */
function publish(home: string, relative: string, text: string): void {
  const file = assertArchivePath(home, relative, true);
  mkdirSync(path.dirname(file), { recursive: true });
  assertArchivePath(home, relative, true);
  const stageRelative = `${path.posix.dirname(relative)}/.${path.posix.basename(relative)}.${randomUUID()}.staging.md`;
  const staging = assertArchivePath(home, stageRelative, true);
  const fd = openSync(staging, "wx", 0o600);
  try { writeFileSync(fd, text, "utf8"); fsyncSync(fd); }
  finally { closeSync(fd); }
  try {
    try { linkSync(staging, file); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
    if (hash(readPayload(home, relative).text) !== hash(text)) fail("CONTENT_CONFLICT");
  } finally { unlinkSync(staging); }
}

type CaptureBlock = { id: string; time: number; sessionId?: string; projectKey?: string; hash: string };
function captureBlocks(text: string): CaptureBlock[] | undefined {
  const blocks: CaptureBlock[] = [];
  const re = /## (\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z) · auto-capture · [^\r\n]+\r?\n[\s\S]*?^<!-- openclaw-capture:([A-Za-z0-9_-]{1,180}) -->\r?$/gmu;
  let cursor = 0;
  for (const match of text.matchAll(re)) {
    if (text.slice(cursor, match.index).trim()) return;
    const body = match[0];
    const sessions = [...body.matchAll(/^<!-- mem-plus-capture-session:([A-Za-z0-9_-]{1,160}) -->\r?$/gmu)];
    const projects = [...body.matchAll(/^<!-- project: ([^\r\n<>]+) -->\r?$/gmu)];
    if (sessions.length > 1 || projects.length !== 1 || blocks.some(block => block.id === match[2])) return;
    blocks.push({ id: match[2]!, time: Date.parse(match[1]!), hash: hash(body.trim()),
      sessionId: sessions[0]?.[1], projectKey: projects[0]?.[1] });
    cursor = match.index! + body.length;
  }
  return blocks.length && !text.slice(cursor).trim() ? blocks : undefined;
}
function validateArtifact(meta: ArchiveArtifact): void {
  if (meta?.version !== 1 || !MANAGED_PATH.test(meta.path) || meta.project !== MANAGED_PATH.exec(meta.path)?.[1] ||
      !["L0", "L1"].includes(meta.layer) || !["agent", "untrusted"].includes(meta.originClass) ||
      !["interactive", "unknown"].includes(meta.sessionKind) ||
      !/^[a-f0-9]{64}$/u.test(meta.hash) || !Array.isArray(meta.records) || !meta.records.length ||
      new Set(meta.records.map(record => record.id)).size !== meta.records.length ||
      meta.records.some(record => !/^[A-Za-z0-9_-]{1,180}$/u.test(record.id) ||
        !/^[A-Za-z0-9_-]{1,160}$/u.test(record.sessionId) || !Number.isSafeInteger(record.time) ||
        !/^[a-f0-9]{64}$/u.test(record.hash))) fail("INVALID_METADATA");
}

/** A purge may remove blocks from a shared file. Only unchanged survivors qualify. */
function verifyContent(meta: ArchiveArtifact, text: string, home: string): ArchiveArtifact {
  validateArtifact(meta);
  if (scrubForgottenMemoryContent(text, { home, relativePath: meta.path }) !== text) fail("FORGOTTEN");
  if (meta.layer === "L0") {
    if (meta.records.length !== 1 || isMemorySessionForgotten(meta.records[0]!.sessionId) || hash(text) !== meta.hash) fail("CONTENT_CONFLICT");
    return meta;
  }
  const blocks = captureBlocks(text);
  if (!blocks) fail("CONTENT_CONFLICT");
  const records = blocks.map(block => {
    const record = meta.records.find(record => record.id === block.id);
    if (!record || record.hash !== block.hash || (block.sessionId && block.sessionId !== record.sessionId) ||
        isMemorySessionForgotten(record.sessionId)) fail("CONTENT_CONFLICT");
    return record;
  });
  if (meta.records.some(record => !records.includes(record) && !isMemorySessionForgotten(record.sessionId))) fail("CONTENT_CONFLICT");
  return { ...meta, hash: hash(text), records };
}

// A valid preimage must never authorize arbitrary replacement prose. The scrubber
// replaces entire lines, retaining only existing inline identity annotations.
function checkFragmentEdit(before: string, after: string): void {
  const marker = "<!-- mem-plus-fragment-forgotten -->";
  const carrier = /<!--\s*(?:(?:mem-plus|openclaw|memplus)[\w-]*|project|importance):.*?-->/gu;
  // Avoid allocating two arrays of lines for large snapshots.
  const edited = after.matchAll(/[^\n]*\n|[^\n]+$/gu);
  for (const [raw] of before.matchAll(/[^\n]*\n|[^\n]+$/gu)) {
    const replacement = edited.next().value?.[0];
    if (raw === replacement) continue;
    const suffix = raw.endsWith("\r\n") ? "\r\n" : raw.endsWith("\n") ? "\n" : "";
    const line = raw.slice(0, raw.length - suffix.length);
    const prefix = (line.startsWith("\uFEFF") ? "\uFEFF" : "") + marker;
    if (!line || (replacement !== prefix + suffix &&
        replacement !== prefix + (line.match(carrier) ?? []).map(tag => ` ${tag}`).join("") + suffix)) fail("CONTENT_CONFLICT");
  }
  if (!edited.next().done) fail("CONTENT_CONFLICT");
}

function checkFragmentFile(home: string, relative: string, digest: string): Stats {
  const file = assertArchivePath(home, relative);
  const info = lstatSync(file);
  if (!info.isFile() || info.nlink !== 1 || hash(readFileSync(file)) !== digest) fail("SOURCE_CHANGED");
  return info;
}

/** Plan and finish under the caller's workspace lock, on either side of publication. */
export async function planFragmentArchive(home: string, relative: string, before: string, after: string): Promise<() => Promise<void>> {
  assertArchivePath(home, relative, true);
  const canonical = relative.replace(/^archive\//u, "");
  const noop = async () => {};
  if (!MANAGED_PATH.test(canonical) || before === after) return noop;
  const cold = relative !== canonical;
  const key = `${cold ? "archive" : "active"}:${canonical}`;
  const prior = await state<ArchiveArtifact>(home, key);
  // Capacity moves leave only the active identity. Never update the other
  // lane's journal: a restored hot copy may have evolved independently.
  const fallback = cold && prior === undefined ? await state<ArchiveArtifact>(home, `active:${canonical}`) : undefined;
  const address = { workspaceDir: home, relativePath: canonical };
  const provenance = await readMemoryArtifactProvenance(address);
  const oldHash = hash(before);
  let source = prior === undefined ? fallback : prior;
  if (source === undefined && provenance?.fileHash === oldHash && captureBlocks(before)) {
    source = await identifyCapture(home, canonical, before, await listAllCapturePrompts());
  }
  if (source === undefined) return noop;
  const info = checkFragmentFile(home, relative, oldHash);
  if (source.path !== canonical || source.hash !== oldHash) fail("CONTENT_CONFLICT");
  const verified = verifyContent(source, before, home);
  if (verified.records.length !== source.records.length) fail("CONTENT_CONFLICT");
  checkFragmentEdit(before, after);
  const digest = hash(after);
  let records: LogicalRecord[];
  if (verified.layer === "L0") {
    const record = verified.records[0]!;
    const header = /^\uFEFF?<!-- mem-plus-session:([A-Za-z0-9_-]+) -->(?=\r?\n|$)/u.exec(before);
    if (record.hash !== oldHash || record.id !== record.sessionId ||
        (header && (header[1] !== record.sessionId || !after.startsWith(header[0])))) fail("CONTENT_CONFLICT");
    records = [{ ...record, hash: digest }];
  } else {
    const old = captureBlocks(before)!;
    const blocks = captureBlocks(after);
    if (!blocks || blocks.length !== old.length) fail("CONTENT_CONFLICT");
    records = blocks.map((block, i) => {
      const record = verified.records[i]!;
      if (block.id !== record.id || block.time !== record.time || block.projectKey !== old[i]!.projectKey ||
          block.sessionId !== old[i]!.sessionId) fail("CONTENT_CONFLICT");
      return { ...record, hash: block.hash };
    });
  }
  const next: ArchiveArtifact = { ...verified, hash: digest, records,
    ...(cold && !prior ? { reason: "capacity", archivedAt: Math.trunc(info.mtimeMs) } : {}) };
  delete next.ingestedHash;
  if (provenance?.fileHash !== oldHash || provenance.originClass === "untrusted") next.originClass = "untrusted";
  if (provenance?.fileHash !== oldHash || provenance.sessionKind === "unknown") next.sessionKind = "unknown";
  verifyContent(next, after, home);
  const expected = JSON.stringify(prior);
  const expectedFallback = JSON.stringify(fallback);
  return async () => {
    if (JSON.stringify(await state(home, key)) !== expected ||
        (fallback && JSON.stringify(await state(home, `active:${canonical}`)) !== expectedFallback)) fail("SOURCE_CHANGED");
    checkFragmentFile(home, relative, digest);
    // Provenance is shared by path. A live sibling owns it until its own rewrite.
    if (provenance?.fileHash === oldHash && (!cold || !lstatSync(assertArchivePath(home, canonical, true), { throwIfNoEntry: false }))) {
      await rekeyMemoryArtifactProvenance({ ...address, before: provenance, afterHash: digest });
    }
    await put(home, key, next);
  };
}

/** Reuse archive's parser and metadata contract for identity-only maintenance. */
export async function planLegacyFlushArchiveMetadata(params: {
  home: string; canonicalPath: string; before: string; after: string; archived: boolean;
  block: LegacyBlock; entryID: string; sessionID: string;
}): Promise<LegacyFlushJournal["metadata"]> {
  const changes: LegacyFlushJournal["metadata"] = [];
  for (const lane of ["active", "archive"] as const) {
    const key = `${lane}:${params.canonicalPath}`;
    const prior = await state<ArchiveArtifact>(params.home, key);
    if (!prior && (lane !== "archive" || !params.archived)) continue;
    const blocks = captureBlocks(params.after);
    if (!blocks) fail("LEGACY_ARCHIVE_COPY_UNRESOLVED");
    const provenance = await readMemoryArtifactProvenance({ workspaceDir: params.home, relativePath: params.canonicalPath });
    if (prior && (prior.version !== 1 || prior.layer !== "L1" || prior.path !== params.canonicalPath ||
        prior.hash !== hash(params.before) || !Array.isArray(prior.records) || prior.records.length !== blocks.length)) {
      fail("LEGACY_ARCHIVE_METADATA_CHANGED");
    }
    const records = blocks.map(block => {
      if (block.id === params.entryID) {
        const old = prior?.records.find(record => record.id === params.block.legacyKey);
        const original = params.before.split("\n").slice(params.block.startLine - 1, params.block.endLine).join("\n");
        if (prior && (!old || old.hash !== hash(original.trim()) || old.sessionId !== params.sessionID)) {
          fail("LEGACY_ARCHIVE_SOURCE_CONFLICT");
        }
        return { id: block.id, sessionId: params.sessionID, time: params.block.createdAt, hash: block.hash };
      }
      const old = prior?.records.find(record => record.id === block.id);
      if (!old || old.hash !== block.hash || block.sessionId && old.sessionId !== block.sessionId) fail("LEGACY_ARCHIVE_COPY_UNRESOLVED");
      return old;
    });
    const value: ArchiveArtifact = prior ? { ...prior, hash: hash(params.after), records, ingestedHash: undefined } : {
      version: 1, path: params.canonicalPath, project: MANAGED_PATH.exec(params.canonicalPath)![1]!, layer: "L1",
      hash: hash(params.after), records, originClass: provenance?.fileHash === hash(params.before) ? provenance.originClass : "untrusted",
      sessionKind: provenance?.fileHash === hash(params.before) ? provenance.sessionKind ?? "unknown" : "unknown",
      reason: "capacity",
    };
    validateArtifact(value);
    // Canonical JSON strips absent optional fields, matching the persisted KV value.
    changes.push({ namespace: NAMESPACE, key, beforeHash: prior ? legacyHash(JSON.stringify(prior)) : null,
      value: JSON.parse(JSON.stringify(value)) });
  }
  return changes;
}

/** Independent host identity for new snapshots; legacy body headers are not proof. */
export async function recordSnapshotArchiveIdentity(params: {
  home: string; file: string; text: string; sessionId: string; workspaceDir: string; updatedAt: number;
}): Promise<void> {
  const relative = path.relative(params.home, params.file).replaceAll(path.sep, "/");
  if (!MANAGED_PATH.test(relative) || MANAGED_PATH.exec(relative)?.[1] !== projectSlug(params.workspaceDir) ||
      !Number.isSafeInteger(params.updatedAt) || !/^[A-Za-z0-9_-]{1,160}$/u.test(params.sessionId)) return;
  const provenance = await readMemoryArtifactProvenance({ workspaceDir: params.home, relativePath: relative });
  const originClass = provenance && (provenance.fileHash !== hash(params.text) || provenance.originClass === "untrusted")
    ? "untrusted" : "agent";
  const prior = await state<ArchiveArtifact>(params.home, `active:${relative}`);
  await put(params.home, `active:${relative}`, {
    version: 1, path: relative, project: projectSlug(params.workspaceDir), layer: "L0", hash: hash(params.text),
    records: [{ id: params.sessionId, sessionId: params.sessionId, time: params.updatedAt, hash: hash(params.text) }],
    originClass, sessionKind: provenance ? provenance.sessionKind ?? "interactive" : "unknown",
    ...(prior?.restoredUntilDay ? { restoredUntilDay: prior.restoredUntilDay } : {}),
  } satisfies ArchiveArtifact);
}

async function identifyCapture(home: string, relative: string, text: string, prompts: CapturePromptRecord[]): Promise<ArchiveArtifact | undefined> {
  const blocks = captureBlocks(text);
  const provenance = await readMemoryArtifactProvenance({ workspaceDir: home, relativePath: relative });
  if (!blocks || !provenance || provenance.fileHash !== hash(text)) return;
  const project = MANAGED_PATH.exec(relative)?.[1];
  if (!project) return;
  const records: LogicalRecord[] = [];
  for (const block of blocks) {
    const matching = prompts.filter(prompt => (prompt.id === block.id || prompt.linkedMemoryId === block.id));
    const prompt = matching.length === 1 ? matching[0] : undefined;
    if (!prompt || prompt.captured !== 1 || prompt.writeStartedAt !== block.time ||
        projectSlug(prompt.workspaceDir) !== project || prompt.projectKey !== block.projectKey ||
        (block.sessionId && block.sessionId !== prompt.sessionId)) return;
    records.push({ id: block.id, sessionId: prompt.sessionId, time: block.time, hash: block.hash });
  }
  return { version: 1, path: relative, project, layer: "L1", hash: hash(text), records,
    originClass: provenance.originClass, sessionKind: provenance.sessionKind ?? "interactive" };
}

/** A model-backed integration must not lose evidence while its output is pending. */
export async function withArchiveReadActivity<T>(home: string, action: () => Promise<T>, retryAdmission?: () => Promise<boolean>): Promise<T> {
  const key = `activity:${randomUUID()}`;
  await withMemoryWorkspaceLock(home, () => put(home, key, { pid: process.pid }), { retryAdmission });
  try { return await action(); }
  finally {
    await withMemoryWorkspaceLock(home, () => deleteMemoryCoreWorkspaceEntry({ namespace: NAMESPACE, workspaceDir: home, key }), { retryAdmission });
  }
}
export async function archiveReadActive(home: string): Promise<boolean> {
  const entries = await readMemoryCoreWorkspaceEntries<{ pid: number }>({ namespace: NAMESPACE, workspaceDir: home });
  for (const entry of entries.filter(entry => entry.key.startsWith("activity:"))) {
    try { process.kill(entry.value.pid, 0); return true; }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ESRCH") return true;
      await deleteMemoryCoreWorkspaceEntry({ namespace: NAMESPACE, workspaceDir: home, key: entry.key });
    }
  }
  return false;
}

function managedFiles(home: string, archive = false): string[] {
  const prefix = archive ? "archive/memory" : "memory";
  let projects;
  try { projects = readdirSync(assertArchivePath(home, prefix), { withFileTypes: true }); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return []; throw error; }
  const found: string[] = [];
  for (const project of projects) {
    if (!project.isDirectory() || project.isSymbolicLink() || !/^[a-z0-9._-]+--[a-f0-9]{6}$/u.test(project.name)) continue;
    for (const file of readdirSync(assertArchivePath(home, `${prefix}/${project.name}`), { withFileTypes: true })) {
      const relative = `memory/${project.name}/${file.name}`;
      if (MANAGED_PATH.test(relative) && file.isFile() && !file.isSymbolicLink()) found.push(relative);
      if (found.length > 20000) fail("INVENTORY_LIMIT");
    }
  }
  return found.sort();
}

export async function archiveExpiredMemory(params: {
  home: string; db: DatabaseSync; config: ArchiveConfig; nowMs?: number; scheduled?: boolean;
}): Promise<ArchiveReport> {
  const now = params.nowMs ?? Date.now();
  const day = archiveLocalDay(now);
  const report: ArchiveReport = { day, status: "disabled", archivedFiles: 0, archivedRecords: 0, refusals: [] };
  if (params.config.retentionDays === 0 || params.config.error) return report;
  const cutoff = archiveCutoff(now, params.config.retentionDays);
  return withMemoryWorkspaceLock(params.home, async () => {
    const previous = await state<{ day: string; now: number }>(params.home, "schedule");
    if (previous && (day < previous.day || now < previous.now)) fail("UNTRUSTED_CLOCK");
    if (params.scheduled && previous?.day === day) return { ...report, status: "already-ran" };
    if (await archiveReadActive(params.home)) return { ...report, status: "busy" };
    // Persist the claim before mutation: another process cannot repeat a partial day.
    if (params.scheduled) await put(params.home, "schedule", { day, now });
    report.status = "completed";
    const prompts = await listAllCapturePrompts();
    const pending = new Set(prompts.filter(prompt => prompt.captured !== 1).map(prompt => prompt.sessionId));
    const ingestion = await readDailyIngestionState(params.home);
    const candidates: { meta: ArchiveArtifact; text: string; info: Stats; ready: boolean }[] = [];
    for (const relative of managedFiles(params.home)) {
      try {
        const { text, info } = readPayload(params.home, relative);
        let meta = await state<ArchiveArtifact>(params.home, `active:${relative}`);
        if (!meta) meta = await identifyCapture(params.home, relative, text, prompts);
        if (!meta) fail("SOURCE_UNKNOWN");
        if (meta.path !== relative) fail("PROJECT_MISMATCH");
        try { meta = verifyContent(meta, text, params.home); }
        catch (error) {
          // New host captures can extend a previously inventoried daily file.
          // Re-adopt only through its independent provenance and every landing row.
          const refreshed = meta.layer === "L1" ? await identifyCapture(params.home, relative, text, prompts) : undefined;
          if (!refreshed) throw error;
          meta = verifyContent({ ...refreshed, restoredUntilDay: meta.restoredUntilDay,
            originClass: meta.originClass === "untrusted" ? "untrusted" : refreshed.originClass,
            sessionKind: meta.sessionKind === "unknown" ? "unknown" : refreshed.sessionKind }, text, params.home);
        }
        const provenance = await readMemoryArtifactProvenance({ workspaceDir: params.home, relativePath: relative });
        if (provenance && (provenance.fileHash !== meta.hash || provenance.originClass === "untrusted")) meta.originClass = "untrusted";
        if (!provenance || provenance.fileHash !== meta.hash || provenance.sessionKind === "unknown") meta.sessionKind = "unknown";
        if (meta.records.some(record => record.time <= 0 || record.time > now) || info.mtimeMs > now) fail("UNTRUSTED_TIME");
        const checkpoint = ingestion.files[relative];
        if (checkpoint?.contentHash === meta.hash && checkpoint.mtimeMs === Math.floor(info.mtimeMs) && checkpoint.size === info.size &&
            checkpoint.lastDreamingDayIngested && checkpoint.lastDreamingDayIngested <= day) meta.ingestedHash = meta.hash;
        await put(params.home, `active:${relative}`, meta);
        const ready = meta.ingestedHash === meta.hash && !meta.records.some(record => pending.has(record.sessionId)) &&
          archiveLocalDay(info.mtimeMs) < day && (!meta.restoredUntilDay || day > meta.restoredUntilDay);
        candidates.push({ meta, text, info, ready });
      } catch (error) { report.refusals.push({ path: relative, code: codeOf(error) }); }
    }
    const groups = new Map<string, typeof candidates>();
    for (const candidate of candidates) {
      const key = `${candidate.meta.project}:${candidate.meta.layer}`;
      groups.set(key, [...(groups.get(key) ?? []), candidate]);
    }
    for (const [key, group] of groups) {
      const records = group.flatMap(item => item.meta.records);
      const expired = records.filter(record => record.time < cutoff);
      const minimum = group[0]!.meta.layer === "L0" ? 50 : 20;
      if (new Set(records.map(record => record.id)).size !== records.length) {
        report.refusals.push({ path: key, code: "DUPLICATE_IDENTITY" }); continue;
      }
      // Raw age candidates, before floor/cooldown filtering. Never split the batch
      // to sneak past Tencent's strict >80% gate (exactly 80% remains allowed).
      if (expired.length * 5 > records.length * 4) {
        report.refusals.push({ path: key, code: "EXPIRED_RATIO" }); continue;
      }
      const protectedIds = new Set([...records].sort((a, b) => b.time - a.time || a.id.localeCompare(b.id))
        .slice(0, minimum).map(record => record.id));
      for (const item of group) {
        if (!item.meta.records.some(record => record.time < cutoff)) continue;
        if (!item.ready || item.meta.records.some(record => record.time >= cutoff || protectedIds.has(record.id))) {
          report.refusals.push({ path: item.meta.path, code: item.ready ? "MIXED_OR_MINIMUM" : "PENDING_OR_PROTECTED" }); continue;
        }
        try {
          const archiveRelative = `archive/${item.meta.path}`;
          sameSource(params.home, item.meta.path, item.text, item.info);
          const prior = await state<ArchiveArtifact>(params.home, `archive:${item.meta.path}`);
          if (prior && verifyContent(prior, item.text, params.home).hash !== item.meta.hash) fail("CONTENT_CONFLICT");
          const archived = { ...item.meta, archivedAt: prior?.archivedAt ?? now, reason: "retention" as const };
          // Metadata first. A crash before payload publication leaves a visible,
          // incomplete journal entry and the original hot file, never lost evidence.
          await put(params.home, `archive:${item.meta.path}`, archived);
          publish(params.home, archiveRelative, item.text);
          sameSource(params.home, item.meta.path, item.text, item.info);
          // Clear before unlink. If DB cleanup fails the hot file remains and the
          // already-published identical archive can complete an ordinary retry.
          clearSource(params.db, item.meta.path, "memory");
          unlinkSync(assertArchivePath(params.home, item.meta.path));
          report.archivedFiles++;
          report.archivedRecords += item.meta.records.length;
        } catch (error) { report.refusals.push({ path: item.meta.path, code: codeOf(error) }); }
      }
    }
    await put(params.home, "last-report", report);
    return report;
  });
}

async function archivedArtifact(home: string, relative: string): Promise<{ meta: ArchiveArtifact; text: string }> {
  if (!MANAGED_PATH.test(relative)) fail("UNSAFE_PATH");
  const { text } = readPayload(home, `archive/${relative}`);
  let meta = await state<ArchiveArtifact>(home, `archive:${relative}`);
  if (!meta) {
    // Capacity archives predate this journal. Only independent writer identity
    // plus exact hashes may adopt one; archive body declarations alone never do.
    meta = await state<ArchiveArtifact>(home, `active:${relative}`) ??
      await identifyCapture(home, relative, text, await listAllCapturePrompts());
    if (!meta) fail("SOURCE_UNKNOWN");
    meta = { ...meta, reason: "capacity", archivedAt: Math.trunc(lstatSync(assertArchivePath(home, `archive/${relative}`)).mtimeMs) };
  }
  if (meta.path !== relative) fail("PROJECT_MISMATCH");
  meta = verifyContent(meta, text, home);
  const provenance = await readMemoryArtifactProvenance({ workspaceDir: home, relativePath: relative });
  if (provenance && (provenance.fileHash !== meta.hash || provenance.originClass === "untrusted")) meta.originClass = "untrusted";
  if (!provenance || provenance.fileHash !== meta.hash || provenance.sessionKind === "unknown") meta.sessionKind = "unknown";
  await put(home, `archive:${relative}`, meta);
  return { meta, text };
}

export async function listArchivedMemory(home: string, offset = 0): Promise<{
  items: ArchiveArtifact[]; refusals: { path: string; code: string }[]; total: number;
  offset: number; limit: number; lastReport?: ArchiveReport;
}> {
  if (!Number.isSafeInteger(offset) || offset < 0) fail("INVALID_OFFSET");
  return withMemoryWorkspaceLock(home, async () => {
    const files = managedFiles(home, true);
    const items: ArchiveArtifact[] = [];
    const refusals: { path: string; code: string }[] = [];
    for (const relative of files.slice(offset, offset + 100)) {
      try { items.push((await archivedArtifact(home, relative)).meta); }
      catch (error) { refusals.push({ path: relative, code: codeOf(error) }); }
    }
    return { items, refusals, total: files.length, offset, limit: 100,
      lastReport: await state<ArchiveReport>(home, "last-report") };
  });
}

export async function readArchivedMemory(home: string, relative: string): Promise<{ meta: ArchiveArtifact; text: string }> {
  return withMemoryWorkspaceLock(home, () => archivedArtifact(home, relative));
}

export async function restoreArchivedMemory(params: {
  home: string; db: DatabaseSync; path: string; project: string; hash: string;
  config: ArchiveConfig; nowMs?: number; model?: string;
}): Promise<{ path: string; project: string; restoredUntilDay?: string }> {
  return withMemoryWorkspaceLock(params.home, async () => {
    const { meta, text } = await archivedArtifact(params.home, params.path);
    if (params.hash !== meta.hash || params.project !== meta.project) fail("STALE_ARCHIVE");
    const now = params.nowMs ?? Date.now();
    const day = archiveLocalDay(now);
    if (meta.archivedAt && meta.archivedAt > now) fail("UNTRUSTED_CLOCK");
    // Check target before recording cooldown or provenance. Equal content is an
    // idempotent retry; different content is never merged or overwritten.
    let before = "";
    try { before = readPayload(params.home, meta.path).text; if (hash(before) !== meta.hash) fail("CONTENT_CONFLICT"); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
    if (meta.records.some(record => isMemorySessionForgotten(record.sessionId))) fail("FORGOTTEN");
    const cooldown = new Date(now);
    cooldown.setDate(cooldown.getDate() + Math.max(0, params.config.retentionDays) - 1);
    const prior = await state<ArchiveArtifact>(params.home, `active:${meta.path}`);
    const restoredUntilDay = prior?.hash === meta.hash && prior.restoredUntilDay && prior.restoredUntilDay >= day
      ? prior.restoredUntilDay : params.config.retentionDays > 0 ? archiveLocalDay(cooldown.getTime()) : undefined;
    await put(params.home, `active:${meta.path}`, { ...meta, restoredUntilDay });
    // Compare against the identical archived generation when the hot copy is
    // absent. Passing an empty before-image would wrongly downgrade an intact
    // agent file; the provenance function still retains any previous downgrade.
    await recordMemoryArtifactWriteProvenance({ workspaceDir: params.home, relativePath: meta.path,
      contentBefore: before || text, contentAfter: text, originClass: meta.originClass,
      sessionKind: meta.sessionKind, observedAt: now });
    publish(params.home, meta.path, text);
    const { info } = readPayload(params.home, meta.path);
    const provenance = await readMemoryArtifactProvenance({ workspaceDir: params.home, relativePath: meta.path });
    indexDocument({ db: params.db, file: assertArchivePath(params.home, meta.path), root: "home", project: meta.project,
      text, bytes: info.size, mtime: Math.trunc(info.mtimeMs), ...(params.model ? { model: params.model } : {}),
      provenance: { originClass: provenance?.originClass ?? "untrusted", sessionKind: provenance?.sessionKind ?? meta.sessionKind,
        curatedRoot: false, observedAt: now } });
    return { path: meta.path, project: meta.project, ...(restoredUntilDay ? { restoredUntilDay } : {}) };
  });
}

/** One local timer per instance; persistent claim and shared lock deduplicate peers. */
export function createArchiveScheduler(params: {
  home: string; db: DatabaseSync; config: ArchiveConfig; log: (message: string, detail?: unknown) => void;
}): { dispose(): Promise<void> } {
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let running: Promise<void> | undefined;
  const schedule = () => {
    if (stopped || params.config.retentionDays === 0 || params.config.error) return;
    const now = Date.now();
    timer = setTimeout(() => {
      if (stopped) return;
      running = archiveExpiredMemory({ ...params, scheduled: true }).then(report => {
        params.log(`archive retention: ${report.status}, ${report.archivedFiles} file(s), ${report.archivedRecords} record(s), ${report.refusals.length} refusal(s)`);
      }).catch(error => params.log(`archive retention failed (${codeOf(error)})`)).finally(() => {
        running = undefined; schedule();
      });
    }, nextArchiveRun(now, params.config.runAt) - now);
    timer.unref();
  };
  schedule();
  return { async dispose() { stopped = true; if (timer) clearTimeout(timer); await running; } };
}

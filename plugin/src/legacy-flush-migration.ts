// Maintenance adapter for docs/legacy-flush-origins.md. Reuse OpenClaw's shared
// lock, optimistic file commit, origins and tombstones. No model, guessed source,
// before-image backup or global alias for the collision-prone legacy marker.
import { lstatSync, readFileSync, realpathSync } from "node:fs";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { beginLegacyFlushJournal, advanceLegacyFlushJournal, listLegacyFlushJournals,
  listMemoryEntryOrigins, recordMemoryEntryOrigins } from "../../extensions/memory-core/src/memory-entry-origins.js";
import { isMemoryEntryForgotten, isMemorySessionForgotten } from "../../extensions/memory-core/src/memory-forget-guards.js";
import { LEGACY_DAILY_PATH, legacyEntryID, legacyFail, legacyHash, legacyWorkspaceKey,
  hasUnresolvedLegacyFlushReference, readLegacyFlushBlocks, rewriteLegacyFlushBlock, type LegacyEvidence, type LegacyFlushJournal,
} from "../../extensions/memory-core/src/legacy-flush-identity.js";
import { withMemoryWorkspaceLock } from "../../extensions/memory-core/src/memory-workspace-lock.js";
import { commitMemoryContent } from "../../extensions/memory-core/src/short-term-promotion-memory-write.js";
import { readMemoryCoreWorkspaceEntries, readMemoryCoreWorkspaceEntry, writeMemoryCoreWorkspaceEntry,
  deleteMemoryCoreWorkspaceEntry, DREAMING_MEMORY_BACKUP_NAMESPACE, DREAMING_DAILY_INGESTION_NAMESPACE,
  SHORT_TERM_RECALL_NAMESPACE, SHORT_TERM_PHASE_SIGNAL_NAMESPACE } from "../../extensions/memory-core/src/dreaming-state.js";
import type { ShortTermRecallEntry } from "../../extensions/memory-core/src/short-term-promotion-types.js";
import { listForgetableFiles } from "./forget.js";
import { archiveReadActive, assertArchivePath, planLegacyFlushArchiveMetadata } from "./memory-archive.js";
import { readMemoryArtifactProvenance, rekeyMemoryArtifactProvenance } from "./memory-artifact-provenance.js";
import { resolveLegacyFlushSource } from "./legacy-flush-source.js";
import { indexDocument } from "./memory-index.js";
import { clearSource } from "./memory-index-write.js";
import { memoryHomeDir, projectSlug } from "./paths.js";

export type LegacyFlushRequest = {
  canonicalPath: string; legacyKey: string; blockHash: string; expectedFileHash: string;
  manual?: { sessionID: string; confirmationID: string; confirmedAt: string };
};
type MigrationParams = { home: string; db: DatabaseSync; model?: string;
  /** Test fault injection runs inside the same admission as the real writer. */
  checkpoint?: (stage: string) => void | Promise<void> };

function read(home: string, relative: string): string {
  const file = assertArchivePath(home, relative);
  const info = lstatSync(file);
  if (!info.isFile() || info.nlink !== 1 || info.size > 4 * 1024 * 1024) legacyFail("LEGACY_UNSAFE_FILE");
  const bytes = readFileSync(file);
  const text = bytes.toString("utf8");
  if (!Buffer.from(text).equals(bytes)) legacyFail("LEGACY_INVALID_UTF8");
  return text;
}
function fence(journal: LegacyFlushJournal): void {
  if (journal.state === "forgotten" || isMemorySessionForgotten(journal.sessionID) || isMemoryEntryForgotten(journal.entryID)) {
    legacyFail("LEGACY_FORGOTTEN");
  }
}
function canonicalHome(home: string): string {
  const physical = realpathSync.native(home);
  if (legacyWorkspaceKey(physical) !== legacyWorkspaceKey(home)) legacyFail("LEGACY_HOME_ALIAS");
  if (legacyWorkspaceKey(physical) !== legacyWorkspaceKey(memoryHomeDir())) legacyFail("LEGACY_HOST_STORAGE_HOME");
  return physical;
}

/** Conservative coverage: unresolved derived text blocks the whole entry. */
async function inventory(home: string, canonicalPath: string, legacyKey: string, entryID: string): Promise<Map<string, string>> {
  const files = new Map<string, string>();
  for (const file of await listForgetableFiles(home)) {
    const relative = path.relative(home, file).replaceAll("\\", "/");
    const text = read(home, relative);
    const canonical = relative.replace(/^archive\//u, "");
    if (canonical === canonicalPath) files.set(relative, text);
    else if (hasUnresolvedLegacyFlushReference(text, relative, { canonicalPath, legacyKey, entryID })) {
      // A different original path is a different entry, including equal old keys.
      legacyFail("LEGACY_DERIVED_COPY_UNRESOLVED");
    }
  }
  for (const row of await readMemoryCoreWorkspaceEntries<unknown>({ namespace: DREAMING_MEMORY_BACKUP_NAMESPACE, workspaceDir: home })) {
    const serialized = JSON.stringify(row.value);
    if (hasUnresolvedLegacyFlushReference(serialized, undefined, { canonicalPath, legacyKey, entryID })) {
      legacyFail("LEGACY_PREIMAGE_COPY_UNRESOLVED");
    }
  }
  return files;
}

function verifyOrigins(journal: LegacyFlushJournal, required = false): void {
  const origins = listMemoryEntryOrigins({ agentId: "main", entryKeys: [journal.legacyKey, journal.entryID] });
  if (required && origins.length !== 1 || origins.some(origin => origin.entryKey !== journal.entryID ||
      origin.sessionId !== journal.sessionID || origin.sessionKey !== null ||
      origin.originClass !== (journal.provenance[0]?.before.originClass ?? "untrusted") ||
      journal.provenance[0] && origin.observedAt !== journal.provenance[0].before.observedAt)) legacyFail("LEGACY_EXISTING_ORIGIN");
}

async function verifyProvenance(home: string, journal: LegacyFlushJournal, published: boolean): Promise<void> {
  const current = await readMemoryArtifactProvenance({ workspaceDir: home, relativePath: journal.canonicalPath });
  const item = journal.provenance[0];
  const expected = item ? { ...item.before, fileHash: item.afterHash } : undefined;
  if (JSON.stringify(current) !== JSON.stringify(expected) &&
      (published || JSON.stringify(current) !== JSON.stringify(item?.before))) legacyFail("LEGACY_PROVENANCE_CHANGED");
}

async function projectionInvalidations(home: string, files: ReadonlyMap<string, unknown>,
  identity: Pick<LegacyFlushJournal, "canonicalPath" | "legacyKey" | "entryID">, previous: readonly string[] = []) {
  const invalidations: LegacyFlushJournal["invalidations"] = [];
  const recalls = await readMemoryCoreWorkspaceEntries<ShortTermRecallEntry>({ namespace: SHORT_TERM_RECALL_NAMESPACE, workspaceDir: home });
  for (const row of recalls) {
    // A derived daily-note projection can outlive its file. Direct-path scans
    // alone miss that copied text; no version evidence means no source assignment.
    if (!files.has(row.value.path) && hasUnresolvedLegacyFlushReference(JSON.stringify(row.value), row.value.path, identity)) {
      legacyFail("LEGACY_DERIVED_PROJECTION_UNRESOLVED");
    }
  }
  const selected = recalls.filter(row => files.has(row.value.path));
  const selectedKeys = new Set([...previous, ...selected.flatMap(row => [row.key, row.value.key])]);
  for (const row of selected) {
    // A promoted snippet can have a versionless MEMORY/diary descendant. Do not
    // invent its source just to make the migration finish.
    if (row.value.promotedAt) legacyFail("LEGACY_PROMOTED_COPY_UNRESOLVED");
    invalidations.push({ namespace: SHORT_TERM_RECALL_NAMESPACE, key: row.key, hash: legacyHash(JSON.stringify(row.value)) });
  }
  for (const row of await readMemoryCoreWorkspaceEntries<{ key: string }>({ namespace: SHORT_TERM_PHASE_SIGNAL_NAMESPACE, workspaceDir: home })) {
    if (selectedKeys.has(row.key) || selectedKeys.has(row.value.key)) invalidations.push({ namespace: SHORT_TERM_PHASE_SIGNAL_NAMESPACE,
      key: row.key, hash: legacyHash(JSON.stringify(row.value)) });
  }
  for (const row of await readMemoryCoreWorkspaceEntries<unknown>({ namespace: DREAMING_DAILY_INGESTION_NAMESPACE, workspaceDir: home })) {
    if (files.has(row.key)) invalidations.push({ namespace: DREAMING_DAILY_INGESTION_NAMESPACE, key: row.key,
      hash: legacyHash(JSON.stringify(row.value)) });
  }
  return invalidations;
}

async function verifyPublication(home: string, journal: LegacyFlushJournal): Promise<void> {
  const files = await inventory(home, journal.canonicalPath, journal.legacyKey, journal.entryID);
  if (files.size !== journal.files.length || journal.files.some(file => !files.has(file.path))) legacyFail("LEGACY_INVENTORY_CHANGED");
  for (const file of journal.files) if (legacyHash(files.get(file.path)!) !== file.afterHash) legacyFail("LEGACY_FILE_CHANGED");
  const previous = journal.invalidations.filter(item => item.namespace === SHORT_TERM_RECALL_NAMESPACE).map(item => item.key);
  if ((await projectionInvalidations(home, files, journal, previous)).length) legacyFail("LEGACY_KV_CHANGED");
  for (const item of journal.invalidations) {
    if (await readMemoryCoreWorkspaceEntry({ namespace: item.namespace, workspaceDir: home, key: item.key }) !== undefined) legacyFail("LEGACY_KV_CHANGED");
  }
  for (const item of journal.metadata) {
    const value = await readMemoryCoreWorkspaceEntry({ namespace: item.namespace, workspaceDir: home, key: item.key });
    if (JSON.stringify(value) !== JSON.stringify(item.value)) legacyFail("LEGACY_ARCHIVE_METADATA_CHANGED");
  }
  await verifyProvenance(home, journal, true);
  verifyOrigins(journal, true);
  fence(journal);
}

/** Completed retries tolerate unrelated appends, but still prove this exact block. */
function verifyPublishedBlock(text: string, journal: LegacyFlushJournal): void {
  const marker = `<!-- openclaw-capture:${journal.entryID} -->`;
  if (text.split(marker).length !== 2) legacyFail("LEGACY_BLOCK_CHANGED");
  const originalMarker = `<!-- openclaw-capture:${journal.legacyKey} -->`;
  const lines = text.replace(marker, originalMarker).split("\n");
  const blocks = readLegacyFlushBlocks(lines.join("\n")).filter(block => block.legacyKey === journal.legacyKey);
  const block = blocks[0];
  if (blocks.length !== 1 || !block || lines[block.startLine]?.replace(/\r$/u, "") !==
      `<!-- mem-plus-capture-session:${journal.sessionID} -->`) legacyFail("LEGACY_BLOCK_CHANGED");
  lines.splice(block.startLine, 1);
  if (!readLegacyFlushBlocks(lines.join("\n")).some(item => item.legacyKey === journal.legacyKey && item.blockHash === journal.blockHash)) {
    legacyFail("LEGACY_BLOCK_CHANGED");
  }
}

async function prepare(params: MigrationParams & { request: LegacyFlushRequest; hostDB: DatabaseSync }): Promise<LegacyFlushJournal> {
  const { home, request } = params;
  if (!LEGACY_DAILY_PATH.test(request.canonicalPath) || request.canonicalPath.startsWith("archive/") ||
      !/^[a-f0-9]{64}$/u.test(request.blockHash) || !/^[a-f0-9]{64}$/u.test(request.expectedFileHash)) legacyFail("LEGACY_INVALID_REQUEST");
  const entryID = legacyEntryID(request.canonicalPath, request.legacyKey, request.blockHash);
  const files = await inventory(home, request.canonicalPath, request.legacyKey, entryID);
  const primary = files.get(request.canonicalPath) ?? files.get(`archive/${request.canonicalPath}`);
  if (primary === undefined || legacyHash(primary) !== request.expectedFileHash) legacyFail("LEGACY_FILE_CHANGED");
  const matches = readLegacyFlushBlocks(primary).filter(block => block.legacyKey === request.legacyKey);
  const block = matches[0];
  if (matches.length !== 1 || !block || block.blockHash !== request.blockHash) legacyFail("LEGACY_BLOCK_CHANGED");
  const source = resolveLegacyFlushSource(params.hostDB, block, LEGACY_DAILY_PATH.exec(request.canonicalPath)![1]!);
  let sessionID = source.sessionID;
  let evidence: LegacyEvidence | undefined = source.evidence;
  if (request.manual) {
    const manual = request.manual;
    if (source.status === "conflict" || sessionID && sessionID !== manual.sessionID) legacyFail("LEGACY_SOURCE_CONFLICT");
    if (!/^[A-Za-z0-9_-]{1,160}$/u.test(manual.sessionID) || !/^[A-Za-z0-9_-]{1,160}$/u.test(manual.confirmationID) ||
        !Number.isFinite(Date.parse(manual.confirmedAt))) legacyFail("LEGACY_INVALID_CONFIRMATION");
    const known = params.hostDB.prepare("SELECT directory, time_created FROM session_v2 WHERE id = ?").get(manual.sessionID) as
      { directory: string; time_created: number } | undefined;
    if (known && (projectSlug(known.directory) !== LEGACY_DAILY_PATH.exec(request.canonicalPath)![1] ||
        !Number.isFinite(known.time_created) || known.time_created > block.createdAt)) legacyFail("LEGACY_SOURCE_CONFLICT");
    sessionID = manual.sessionID;
    evidence = { kind: "manual", confirmationID: manual.confirmationID, confirmedAt: manual.confirmedAt };
  }
  if (!request.manual && source.status !== "mapped") legacyFail(source.status === "conflict" ? "LEGACY_SOURCE_CONFLICT" : "LEGACY_SOURCE_UNKNOWN");
  if (!sessionID || !evidence) legacyFail(source.status === "conflict" ? "LEGACY_SOURCE_CONFLICT" : "LEGACY_SOURCE_UNKNOWN");
  if (listMemoryEntryOrigins({ agentId: "main", entryKeys: [request.legacyKey, entryID] }).length) legacyFail("LEGACY_EXISTING_ORIGIN");
  const journal: LegacyFlushJournal = { version: 1, workspaceKey: legacyWorkspaceKey(home), canonicalPath: request.canonicalPath,
    legacyKey: request.legacyKey, blockHash: request.blockHash, entryID, sessionID, evidence, state: "planned",
    files: [], invalidations: [], metadata: [], provenance: [] };
  fence(journal);
  let after = "";
  for (const [relative, text] of files) {
    // Whole-file equality is intentionally stricter than block equality: it also
    // proves every unrelated archive record refers to the same generation.
    if (text !== primary) legacyFail("LEGACY_COPY_VERSION_CONFLICT");
    after = rewriteLegacyFlushBlock(text, block, entryID, sessionID);
    journal.files.push({ path: relative, beforeHash: legacyHash(text), afterHash: legacyHash(after) });
  }
  const prior = await readMemoryArtifactProvenance({ workspaceDir: home, relativePath: request.canonicalPath });
  if (prior) {
    if (prior.fileHash !== legacyHash(primary)) legacyFail("LEGACY_PROVENANCE_CHANGED");
    journal.provenance.push({ path: request.canonicalPath, before: prior, afterHash: legacyHash(after) });
  }
  journal.metadata = await planLegacyFlushArchiveMetadata({ home, canonicalPath: request.canonicalPath, before: primary, after,
    archived: files.has(`archive/${request.canonicalPath}`), block, entryID, sessionID });
  journal.invalidations = await projectionInvalidations(home, files, journal);
  return journal;
}

async function publish(params: MigrationParams, journal: LegacyFlushJournal): Promise<{ entryID: string; state: "completed"; changed: boolean }> {
  fence(journal);
  const { home } = params;
  if (journal.state === "completed") {
    const files = await inventory(home, journal.canonicalPath, journal.legacyKey, journal.entryID);
    if (!files.size) legacyFail("LEGACY_INVENTORY_CHANGED");
    for (const text of files.values()) verifyPublishedBlock(text, journal);
    verifyOrigins(journal, true);
    fence(journal);
    return { entryID: journal.entryID, state: "completed", changed: false };
  }
  verifyOrigins(journal);
  await verifyProvenance(home, journal, false);
  const files = await inventory(home, journal.canonicalPath, journal.legacyKey, journal.entryID);
  if (files.size !== journal.files.length || journal.files.some(file => !files.has(file.path))) legacyFail("LEGACY_INVENTORY_CHANGED");
  const writes: { path: string; before: string; after: string }[] = [];
  for (const file of journal.files) {
    const text = files.get(file.path)!;
    if (legacyHash(text) === file.afterHash) continue;
    if (legacyHash(text) !== file.beforeHash) legacyFail("LEGACY_FILE_CHANGED");
    const block = readLegacyFlushBlocks(text).find(block => block.legacyKey === journal.legacyKey && block.blockHash === journal.blockHash);
    if (!block) legacyFail("LEGACY_BLOCK_CHANGED");
    const after = rewriteLegacyFlushBlock(text, block, journal.entryID, journal.sessionID);
    if (legacyHash(after) !== file.afterHash) legacyFail("LEGACY_PLAN_CONFLICT");
    writes.push({ path: file.path, before: text, after });
  }
  // Validate every pending CAS before the first file mutation, then recheck at
  // each commit. A partially committed retry uses the same durable receipt.
  const currentInvalidations = await projectionInvalidations(home, files, journal,
    journal.invalidations.filter(item => item.namespace === SHORT_TERM_RECALL_NAMESPACE).map(item => item.key));
  if (currentInvalidations.some(current => !journal.invalidations.some(item => item.namespace === current.namespace &&
      item.key === current.key && item.hash === current.hash))) legacyFail("LEGACY_KV_CHANGED");
  for (const item of journal.invalidations) {
    const value = await readMemoryCoreWorkspaceEntry({ namespace: item.namespace, workspaceDir: home, key: item.key });
    if (value !== undefined && legacyHash(JSON.stringify(value)) !== item.hash) legacyFail("LEGACY_KV_CHANGED");
  }
  for (const item of journal.metadata) {
    const value = await readMemoryCoreWorkspaceEntry({ namespace: item.namespace, workspaceDir: home, key: item.key });
    const current = value === undefined ? null : legacyHash(JSON.stringify(value));
    if (current !== item.beforeHash && current !== legacyHash(JSON.stringify(item.value))) legacyFail("LEGACY_ARCHIVE_METADATA_CHANGED");
  }
  for (const write of writes) {
    fence(journal);
    assertArchivePath(home, write.path);
    await commitMemoryContent({ workspaceDir: home, filePath: path.join(home, write.path),
      tempPrefix: `${path.basename(write.path)}.legacy`, expectedHash: legacyHash(write.before), expectedContent: write.before,
      content: write.after, allowInPlaceFallback: false });
    await params.checkpoint?.(`file:${write.path}`);
  }
  fence(journal);
  verifyOrigins(journal);
  await verifyProvenance(home, journal, false);
  fence(journal);
  const priorProvenance = journal.provenance[0]?.before;
  recordMemoryEntryOrigins({ agentId: "main", origins: [{ entryKey: journal.entryID, agentId: "main", sessionId: journal.sessionID,
    sessionKey: null, originClass: priorProvenance?.originClass ?? "untrusted", observedAt: priorProvenance?.observedAt ?? Date.now() }] });
  await params.checkpoint?.("origins");
  for (const item of journal.provenance) await rekeyMemoryArtifactProvenance({ workspaceDir: home, relativePath: item.path,
    before: item.before, afterHash: item.afterHash });
  await params.checkpoint?.("provenance");
  for (const item of journal.metadata) {
    fence(journal);
    const value = await readMemoryCoreWorkspaceEntry({ namespace: item.namespace, workspaceDir: home, key: item.key });
    const current = value === undefined ? null : legacyHash(JSON.stringify(value));
    if (current !== item.beforeHash && current !== legacyHash(JSON.stringify(item.value))) legacyFail("LEGACY_ARCHIVE_METADATA_CHANGED");
    fence(journal);
    await writeMemoryCoreWorkspaceEntry({ namespace: item.namespace, workspaceDir: home, key: item.key, value: item.value });
  }
  await params.checkpoint?.("archive");
  for (const item of journal.invalidations) {
    fence(journal);
    const value = await readMemoryCoreWorkspaceEntry({ namespace: item.namespace, workspaceDir: home, key: item.key });
    if (value !== undefined && legacyHash(JSON.stringify(value)) !== item.hash) legacyFail("LEGACY_KV_CHANGED");
    fence(journal);
    await deleteMemoryCoreWorkspaceEntry({ namespace: item.namespace, workspaceDir: home, key: item.key });
  }
  await params.checkpoint?.("invalidations");
  await verifyPublication(home, journal);
  if (journal.state === "planned") advanceLegacyFlushJournal(home, journal.entryID, "ready");
  await params.checkpoint?.("ready");
  for (const file of journal.files) {
    fence(journal);
    if (file.path.startsWith("archive/")) { clearSource(params.db, file.path, "memory"); continue; }
    const absolute = assertArchivePath(home, file.path);
    const info = lstatSync(absolute);
    const text = read(home, file.path);
    if (legacyHash(text) !== file.afterHash) legacyFail("LEGACY_FILE_CHANGED");
    const provenance = await readMemoryArtifactProvenance({ workspaceDir: home, relativePath: file.path });
    indexDocument({ db: params.db, file: absolute, root: "home", text, bytes: info.size, mtime: Math.trunc(info.mtimeMs),
      ...(params.model ? { model: params.model } : {}), provenance: { originClass: provenance?.originClass ?? "untrusted",
        sessionKind: provenance?.sessionKind ?? "unknown", observedAt: provenance?.observedAt ?? Math.trunc(info.mtimeMs), curatedRoot: false } });
  }
  await params.checkpoint?.("index");
  await verifyPublication(home, journal);
  advanceLegacyFlushJournal(home, journal.entryID, "completed");
  return { entryID: journal.entryID, state: "completed", changed: true };
}

/** Call only from a configured host storage lifetime, with an explicit request. */
export async function migrateLegacyFlush(params: MigrationParams & { request: LegacyFlushRequest; hostDB: DatabaseSync }) {
  const home = canonicalHome(params.home);
  return withMemoryWorkspaceLock(home, async () => {
    if (await archiveReadActive(home)) legacyFail("LEGACY_MEMORY_BUSY");
    const entryID = legacyEntryID(params.request.canonicalPath, params.request.legacyKey, params.request.blockHash);
    const existing = listLegacyFlushJournals(home).find(item => item.entryID === entryID);
    if (existing) {
      if (!existing.files.some(file => file.beforeHash === params.request.expectedFileHash) ||
          params.request.manual && (existing.evidence.kind !== "manual" ||
            existing.sessionID !== params.request.manual.sessionID ||
            existing.evidence.confirmationID !== params.request.manual.confirmationID ||
            existing.evidence.confirmedAt !== params.request.manual.confirmedAt)) legacyFail("LEGACY_PLAN_CONFLICT");
      return publish({ ...params, home }, existing);
    }
    if (listLegacyFlushJournals(home).some(item => item.state === "planned" || item.state === "ready")) legacyFail("LEGACY_FLUSH_MIGRATION_PENDING");
    const journal = beginLegacyFlushJournal(home, await prepare({ ...params, home }));
    await params.checkpoint?.("planned");
    return publish({ ...params, home }, journal);
  }, { legacyFlush: "migrate" });
}

export async function resumeLegacyFlush(params: MigrationParams & { entryID: string }) {
  const home = canonicalHome(params.home);
  return withMemoryWorkspaceLock(home, async () => {
    if (await archiveReadActive(home)) legacyFail("LEGACY_MEMORY_BUSY");
    const journal = listLegacyFlushJournals(home).find(item => item.entryID === params.entryID);
    if (!journal) legacyFail("LEGACY_JOURNAL_MISSING");
    return publish({ ...params, home }, journal);
  }, { legacyFlush: "migrate" });
}

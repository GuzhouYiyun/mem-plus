// bun scripts/probe-memory-retrieval.mts
// Exercises the production writer, both retrieval lanes, fusion, public tools and
// snapshot renderer. Host responses are controlled; no running service is touched.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { configureMemoryCoreDreamingState } from "../extensions/memory-core/src/dreaming-state.js";
import { createStorageOpenKeyedStore } from "../plugin/src/kv.js";
import { recordMemoryArtifactWriteProvenance } from "../plugin/src/memory-artifact-provenance.js";
import { fuseRankings, indexDocument, openIndexAt, search, searchText, searchVector, storeVector } from "../plugin/src/memory-index.js";
import { buildMemoryTools, type MemoryTool, type RetrievalDeps } from "../plugin/src/memory-tools.js";
import { inspectMemorySource, readMemorySourceFile } from "../plugin/src/memory-source.js";
import { memoryHomeDir, projectSlug } from "../plugin/src/paths.js";
import { resolveProjectKey } from "../plugin/src/project-key.js";
import { renderSessionSnapshot } from "../plugin/src/snapshot.js";
import type { PluginContext } from "../plugin/src/opencode.js";

const scratch = process.platform === "win32" ? path.join(tmpdir(), "opencode") : tmpdir();
await mkdir(scratch, { recursive: true });
const root = await mkdtemp(path.join(scratch, "memory-retrieval-"));
const previousXdg = process.env.XDG_CONFIG_HOME;
process.env.XDG_CONFIG_HOME = path.join(root, "config");
const state = new Map<string, unknown>();
configureMemoryCoreDreamingState(createStorageOpenKeyedStore({ storage: {
  get: async (key: string) => state.get(key),
  set: async (key: string, value: unknown) => { state.set(key, value); },
  remove: async (key: string) => { state.delete(key); },
  scan: async ({ prefix }: { prefix: string }) => ({
    entries: [...state].filter(([key]) => key.startsWith(prefix)).map(([key, value]) => ({ key, value })),
  }),
} } as unknown as PluginContext));
const home = memoryHomeDir();
const workspace = path.join(root, "project");
const slug = projectSlug(workspace);
await mkdir(workspace, { recursive: true });
await mkdir(home, { recursive: true });
const key = await resolveProjectKey(workspace);
const nowMs = Date.UTC(2026, 10, 20);
const db = openIndexAt(path.join(root, "index.db"));
assert.ok(db);
let checks = 0;
const check = (name: string, verify: () => void) => { verify(); checks++; console.log(`${name}: passed`); };
async function executeTool(tool: MemoryTool, input: Parameters<MemoryTool["execute"]>[0]) {
  // The SDK brands host IDs; this isolated fixture never asks a live host to use them.
  type ToolContext = Parameters<MemoryTool["execute"]>[1];
  const context: ToolContext = {
    sessionID: "ses_probe" as ToolContext["sessionID"], agent: "probe" as ToolContext["agent"],
    messageID: "msg_probe" as ToolContext["messageID"], id: "call_probe" as ToolContext["id"],
    signal: new AbortController().signal, progress: async () => {},
  };
  const result = await tool.execute(input, context);
  assert.ok(typeof result.content === "string", "memory tools must return rendered text");
  return { ...result, content: result.content };
}
async function put(relative: string, content: string, mtime = nowMs) {
  const file = path.join(home, relative);
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, content);
  indexDocument({ db: db!, file, root: "home", text: content, bytes: Buffer.byteLength(content), mtime,
    model: "probe", provenance: { originClass: "agent", sessionKind: "interactive", observedAt: nowMs, curatedRoot: false } });
  const rows = db!.prepare("SELECT id FROM memory_index_chunks WHERE path = ?").all(relative) as { id: string }[];
  for (const row of rows) storeVector({ db: db!, chunkId: row.id, model: "probe", vector: [1, 0, 0] });
}
const filters = { corpus: "memory" as const, currentProjectOnly: true };
const shared = { db, filters, currentProject: slug, limit: 25 };
const relative = "MEMORY.md";
try {
  await put(relative, `# Retrieval probe\n\n- quartzprobe source evidence <!-- importance: 9 --> <!-- trigger: quartzprobe --> <!-- project: ${key} -->\n`);
  await put("memory/foreign--123456/2026-11-20.md", "# Foreign project\n\nquartzprobe foreign material\n");
  const text = searchText({ ...shared, query: "quartzprobe" });
  const vectorCandidates = searchVector({ ...shared, query: [1, 0, 0], model: "probe" });
  const vector = vectorCandidates.filter(hit => hit.chunkId === text[0]?.chunkId);
  check("real writer and lanes preserve annotations and directory scope", () => {
    assert.equal(text.length, 1); assert.equal(vector.length, 1);
    assert.ok(vectorCandidates.every(hit => hit.path === relative));
    for (const hit of [...text, ...vector]) {
      assert.equal(hit.path, relative); assert.equal(hit.importance, 9);
      assert.ok(hit.triggers?.includes("quartzprobe")); assert.equal(hit.projectKey, key);
      assert.equal(hit.provenance?.originClass, "agent");
    }
    assert.equal(text[0]!.textScore, text[0]!.score);
    assert.equal(vector[0]!.vectorScore, vector[0]!.score);
  });
  const matching = await search({ ...shared, query: "quartzprobe", mode: "hybrid", model: "probe",
    queryVector: [1, 0, 0], activeProjectKeys: [key], nowMs });
  const mismatching = await search({ ...shared, query: "quartzprobe", mode: "hybrid", model: "probe",
    queryVector: [1, 0, 0], activeProjectKeys: ["github.com/example/other"], nowMs });
  check("hybrid carries raw scores and applies canonical project ranking", () => {
    const active = matching.find(hit => hit.chunkId === text[0]!.chunkId)!;
    const other = mismatching.find(hit => hit.chunkId === text[0]!.chunkId)!;
    assert.ok(active && other);
    assert.equal(active.textScore, text[0]!.score);
    assert.equal(active.vectorScore, 1);
    assert.equal(active.importance, 9); assert.equal(active.triggers, text[0]!.triggers);
    assert.ok(active.score > other.score);
    assert.equal(active.provenance?.originClass, "agent");
  });
  const snippet = await fuseRankings({ text: [{ ...text[0]!, snippet: "keyword excerpt" }],
    vector: [{ ...vector[0]!, snippet: "vector excerpt" }], limit: 1, activeProjectKeys: [key], nowMs });
  check("fusion returns the upstream-selected snippet", () => assert.equal(snippet[0]!.snippet, "keyword excerpt"));
  const dailyPath = `memory/${slug}/2026-11-20.md`;
  await put(dailyPath, "# Project note\n\nscopeprobe own directory\n");
  const ownDirectory = searchText({ ...shared, query: "scopeprobe" });
  check("directory slug still admits this project's daily files", () => assert.equal(ownDirectory[0]?.path, dailyPath));
  await put("note.md", "# Root note\n\nmtimeprobe recorded source\n", nowMs - 30 * 86_400_000);
  const aged = await search({ db, filters: { corpus: "memory" }, query: "mtimeprobe", mode: "hybrid",
    model: "probe", queryVector: [1, 0, 0], limit: 25, nowMs });
  const fresh = await search({ db, filters: { corpus: "memory" }, query: "mtimeprobe", mode: "hybrid",
    model: "probe", queryVector: [1, 0, 0], limit: 25, nowMs, halfLifeDays: 1e12 });
  check("non-evergreen root files use indexed mtime", () => {
    const oldHit = aged.find(hit => hit.path === "note.md")!;
    const newHit = fresh.find(hit => hit.path === "note.md")!;
    assert.ok(oldHit && newHit); assert.ok(Math.abs(oldHit.score / newHit.score - 0.5) < 1e-8);
  });

  const sessionCreated = Date.UTC(2026, 8, 1);
  const sessionActivity = nowMs - 10 * 86_400_000;
  const timingProject = "snapshot-timing";
  const timingPath = `memory/${timingProject}/2026-09-01-long-session.md`;
  // Imported text can predate indexed file activity. Keep all three times distinct
  // so neither the snapshot header nor an individual message can pass as its mtime.
  const timingSnapshot = renderSessionSnapshot({
    session: { id: "ses_timing", title: "Snapshot timing", time: { created: sessionCreated, updated: sessionActivity - 5 * 86_400_000 } },
    messages: [
      { id: "msg_timing_old", type: "user", time: { created: sessionCreated }, text: "Start an older session." },
      { id: "msg_timing_new", type: "assistant", time: { created: sessionActivity - 10 * 86_400_000 }, content: [
        { type: "text", text: "timingprobe recent answer in a long-running session.\n".repeat(90) },
      ] },
    ], workspaceDir: workspace,
  });
  await put(timingPath, timingSnapshot, sessionActivity);
  const timingOptions = { db, filters: { corpus: "memory" as const, project: timingProject },
    query: "timingprobe", mode: "hybrid" as const, model: "probe", queryVector: [1, 0, 0], limit: 25, nowMs };
  const timed = await search(timingOptions);
  const untimed = await search({ ...timingOptions, halfLifeDays: 1e12 });
  check("snapshot body chunks use indexed session activity instead of the creation-date filename", () => {
    const hit = timed.find(item => item.path === timingPath && item.startLine > 1)!;
    const control = untimed.find(item => item.chunkId === hit?.chunkId)!;
    assert.ok(hit && control);
    assert.ok(Math.abs(hit.score / control.score - 2 ** (-10 / 30)) < 1e-9);
    assert.equal(hit.source, "memory"); assert.equal(hit.day, "2026-09-01");
    assert.equal(hit.provenance?.originClass, "agent");
  });
  const oldDailyProject = "daily-timing";
  const oldDailyPath = `memory/${oldDailyProject}/2026-09-01.md`;
  await put(oldDailyPath, "# Daily note\n\ntimingprobe ordinary daily record\n", sessionActivity);
  // Isolate the old note so upstream's all-lexical fallback can expose its score
  // below the 0.35 floor; a qualifying snapshot would suppress that fallback.
  const dailyOptions = { ...timingOptions, filters: { corpus: "memory" as const, project: oldDailyProject } };
  const dailyTimed = await search(dailyOptions);
  const dailyUntimed = await search({ ...dailyOptions, halfLifeDays: 1e12 });
  check("ordinary daily notes keep filename decay despite a newer mtime", () => {
    const hit = dailyTimed.find(item => item.path === oldDailyPath)!;
    const control = dailyUntimed.find(item => item.path === oldDailyPath)!;
    assert.ok(hit && control);
    assert.ok(Math.abs(hit.score / control.score - 2 ** (-80 / 30)) < 1e-9);
  });
  const recentDateScope = await search({ ...timingOptions,
    filters: { ...timingOptions.filters, since: "2026-11-01" } });
  const creationDateScope = await search({ ...timingOptions,
    filters: { ...timingOptions.filters, since: "2026-09-01", until: "2026-09-01" } });
  check("snapshot activity changes ranking without changing filename date filters", () => {
    assert.deepEqual(recentDateScope, []);
    assert.ok(creationDateScope.some(hit => hit.path === timingPath && hit.startLine > 1));
    assert.ok(creationDateScope.every(hit => hit.source === "memory" && hit.day === "2026-09-01"));
  });
  await put(timingPath, "# Ordinary replacement\n\n<!-- mem-plus-session:ses_timing -->\n\ntimingprobe quoted session marker\n", sessionActivity);
  const replaced = await search(timingOptions);
  const replacedUntimed = await search({ ...timingOptions, halfLifeDays: 1e12 });
  check("reindexing a note with a quoted marker clears snapshot timing", () => {
    const hit = replaced.find(item => item.path === timingPath)!;
    const control = replacedUntimed.find(item => item.chunkId === hit?.chunkId)!;
    assert.ok(hit && control);
    assert.ok(Math.abs(hit.score / control.score - 2 ** (-80 / 30)) < 1e-9);
  });

  const messages = [
    { id: "msg_user_probe", type: "user", time: { created: nowMs }, text: "Original user question." },
    { id: "msg_assistant_probe", type: "assistant", time: { created: nowMs + 1 }, content: [
      { type: "text", text: "Original assistant answer." },
      { type: "tool", name: "secret-tool", state: { content: [{ text: "TOOL_OUTPUT_MUST_NOT_RETURN" }] } },
    ] },
  ];
  const snapshot = renderSessionSnapshot({ session: { id: "ses_probe", title: "Source probe", time: { created: nowMs } },
    messages, workspaceDir: workspace });
  const snapshotPath = `memory/${slug}/2026-11-20-source.md`;
  await put(snapshotPath, snapshot);
  await recordMemoryArtifactWriteProvenance({ workspaceDir: home, relativePath: snapshotPath,
    contentBefore: "", contentAfter: snapshot, originClass: "agent", observedAt: nowMs, sessionId: "ses_probe" });
  const deps: RetrievalDeps = { db, workspaceDir: workspace, model: "probe", log: () => {},
    service: { embed: async () => [1, 0, 0] } as unknown as RetrievalDeps["service"],
    readSession: async sessionID => { assert.equal(sessionID, "ses_probe"); return messages; } };
  const tools = buildMemoryTools(deps).tools;
  const searchTool = tools.find(tool => tool.name === "memory_search")!;
  const getTool = tools.find(tool => tool.name === "memory_get")!;
  const explained = await executeTool(searchTool, { query: "quartzprobe", mode: "hybrid", explain: true });
  check("public search explains actual scores and starts numbering at one", () => {
    assert.match(explained.content, /### 1\./); assert.doesNotMatch(explained.content, /### 0\./);
    assert.match(explained.content, /Recall evidence: keyword score/);
    assert.match(explained.content, /Individual adjustment deltas are not recorded/);
    const metadata = explained.metadata as any;
    assert.equal(metadata.ranking.vectorWeight, 0.7); assert.equal(metadata.ranking.halfLifeDays, 30);
    const chunk = metadata.chunks.find((hit: any) => hit.path === relative);
    assert.equal(chunk.importance, 9); assert.equal(chunk.projectKey, key);
    assert.equal(chunk.vectorScore, 1); assert.ok(chunk.textScore > 0);
  });
  const plain = await executeTool(searchTool, { query: "quartzprobe" });
  check("explanation defaults off", () => assert.doesNotMatch(plain.content, /Recall evidence:|Hybrid settings:/));
  const conversational = await executeTool(searchTool, { query: "How did quartzprobe behave?", mode: "text" });
  check("public text search recovers conversational keyword evidence", () => {
    const metadata = conversational.metadata as { mode?: string; chunks?: { path: string }[] };
    assert.equal(metadata.mode, "text");
    assert.ok(metadata.chunks?.some(hit => hit.path === relative));
  });
  const original = await executeTool(getTool, { path: snapshotPath, source: true });
  check("new snapshot links real message IDs and file-write hash", () => {
    const source = (original.metadata as any).source;
    assert.equal(source.writer.hashMatches, true); assert.equal(source.writer.scope, "latest-file-write");
    assert.equal(source.snapshot.sessionID, "ses_probe"); assert.equal(source.history.messages.length, 2);
    assert.ok(source.history.messages.every((message: any) => message.matchedBy === "message-id"));
    assert.equal(source.history.messages[1].text, "Original assistant answer.");
    const inspection = original.content.split("## Source inspection")[1]!;
    assert.doesNotMatch(inspection, /TOOL_OUTPUT_MUST_NOT_RETURN/);
  });
  const legacy = snapshot.replace(/^<!-- mem-plus-message:.* -->\n/gm, "");
  await put(snapshotPath, legacy);
  const old = await executeTool(getTool, { path: snapshotPath, source: true });
  check("legacy snapshot requires unique timestamp and role; stale hash is visible", () => {
    const source = (old.metadata as any).source;
    assert.equal(source.writer.hashMatches, false);
    assert.ok(source.history.messages.every((message: any) => message.matchedBy === "timestamp-role"));
  });
  const file = readMemorySourceFile(home, snapshotPath);
  assert.ok(file.ok);
  const inspect = (reader?: RetrievalDeps["readSession"], from = 1, count = file.lines.length, signal?: AbortSignal) =>
    inspectMemorySource({ home, relativePath: snapshotPath, file, from, count, readSession: reader, signal });
  const ambiguous = await inspect(async () => [...messages, messages[0]!]);
  check("ambiguous legacy timestamps never claim a message link", () => {
    assert.equal((ambiguous.metadata.history as any).messages[0].status, "ambiguous");
  });
  const missing = await inspect(async () => []);
  check("deleted or compacted messages are reported missing", () => {
    assert.ok((missing.metadata.history as any).messages.every((message: any) => message.status === "not-found"));
  });
  const denied = await inspect(async () => { throw new Error("denied"); });
  const noHost = await inspect();
  const cancelled = await inspect(async () => new Promise(() => {}), 1, file.lines.length, AbortSignal.abort());
  check("host denial, absent adapter and cancellation degrade to readable snapshot", () => {
    for (const result of [denied, noHost, cancelled]) assert.equal((result.metadata.history as any).status, "unavailable");
  });
  const timeoutStarted = performance.now();
  const timedOut = await inspect(async () => new Promise(() => {}));
  check("host lookup has a hard wait bound", () => {
    assert.equal((timedOut.metadata.history as any).status, "unavailable");
    assert.ok(performance.now() - timeoutStarted < 4_500);
  });
  const empty = await inspect(async () => { throw new Error("must not call"); }, file.lines.length + 1, 0);
  check("empty ranges do not borrow another message", () => assert.equal((empty.metadata.history as any).status, "no-message-in-range"));

  await put("MEMORY.md", `# Memory\n\n<!-- openclaw-memory-promotion:memory:${dailyPath}:1:6 -->\n- Promoted memory. Source: ${dailyPath}#L1-L6\n- Missing source. Source: memory/missing.md#L1-L2\n- Escaping source. Source: ../outside.md#L1-L2\n`);
  const promoted = await executeTool(getTool, { path: "MEMORY.md", source: true });
  check("declared references are deduplicated, bounded and distinguish missing sources", () => {
    const source = (promoted.metadata as any).source;
    assert.equal(source.references.length, 3);
    assert.deepEqual(source.references.map((reference: any) => reference.status), ["available", "missing", "outside"]);
    assert.ok(source.references.every((reference: any) => reference.relation === "file-declared"));
    assert.match(promoted.content, /historical contents unverified/);
    assert.match(promoted.content, /No original message link/);
  });
  await mkdir(path.join(root, "outside"));
  await writeFile(path.join(root, "outside/secret.md"), "OUTSIDE_SECRET");
  await symlink(path.join(root, "outside"), path.join(home, "link"), "junction");
  check("physical path guard rejects junction escape", () => assert.deepEqual(readMemorySourceFile(home, "link/secret.md"), { ok: false, reason: "outside" }));
  await writeFile(path.join(home, "oversized.md"), "x".repeat(4 * 1024 * 1024 + 1));
  check("oversized source files are refused", () => assert.deepEqual(readMemorySourceFile(home, "oversized.md"), { ok: false, reason: "too-large" }));
  const uninspected = await executeTool(getTool, { path: snapshotPath, lines: 2 });
  check("source inspection defaults off", () => assert.equal((uninspected.metadata as any).source, undefined));
  await put("memory/long.md", "line\n".repeat(100));
  await put("MEMORY.md", Array.from({ length: 6 }, (_, index) =>
    `- Source: memory/long.md#L${index + 1}-L100`).join("\n"));
  const boundedReferences = await executeTool(getTool, { path: "MEMORY.md", source: true });
  check("source ranges respect count and line caps", () => {
    const references = (boundedReferences.metadata as any).source.references;
    assert.equal(references.length, 4); assert.ok(references.every((reference: any) => reference.truncated));
  });
  const longMessages = Array.from({ length: 8 }, (_, index) => ({ id: `msg_long_${index}`, type: "user",
    time: { created: nowMs + index }, text: "q".repeat(2_000) }));
  await put(snapshotPath, renderSessionSnapshot({ session: { id: "ses_probe" }, messages: longMessages, workspaceDir: workspace }));
  const boundedTools = buildMemoryTools({ ...deps, readSession: async () => longMessages }).tools;
  const boundedMessages = await executeTool(boundedTools.find(tool => tool.name === "memory_get")!, { path: snapshotPath, source: true });
  check("host evidence respects message count and text caps", () => {
    const history = (boundedMessages.metadata as any).source.history;
    assert.equal(history.messages.length, 6);
    assert.ok(history.messages.every((message: any) => message.text.length === 1_500 && message.truncated));
  });
  console.log(JSON.stringify({ checks, passed: true }));
} finally {
  db.close();
  if (previousXdg === undefined) delete process.env.XDG_CONFIG_HOME;
  else process.env.XDG_CONFIG_HOME = previousXdg;
  await rm(root, { recursive: true, force: true });
}

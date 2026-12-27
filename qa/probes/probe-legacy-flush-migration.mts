// Real file commits, SQLite origins/index, KV projections, archive restore and
// session forget. Child environment keeps every store outside the live install.
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { ShortTermRecallEntry } from "../../extensions/memory-core/src/short-term-promotion-types.js";

if (process.argv[2] !== "--child") {
  const parent = path.join(tmpdir(), "opencode");
  await mkdir(parent, { recursive: true });
  const root = await mkdtemp(path.join(parent, "legacy-flush-write-"));
  try {
    const child = Bun.spawn([process.execPath, import.meta.path, "--child", root], { stdout: "inherit", stderr: "inherit" });
    assert.equal(await child.exited, 0);
  } finally { await rm(root, { recursive: true, force: true }); }
} else {
  const root = process.argv[3]!;
  process.env.OPENCLAW_STATE_DIR = path.join(root, "state");
  process.env.XDG_CONFIG_HOME = path.join(root, "config");
  delete process.env.OPENCODE_CONFIG_DIR;
  const state = await import("../../extensions/memory-core/src/dreaming-state.js");
  const { createStorageOpenKeyedStore } = await import("../../plugin/src/kv.js");
  const { memoryHomeDir, projectSlug } = await import("../../plugin/src/paths.js");
  const home = memoryHomeDir();
  assert.ok(path.resolve(home).startsWith(path.resolve(root) + path.sep));
  await mkdir(home, { recursive: true });
  const store = new Map<string, unknown>();
  let rejectDelete: ((storageKey: string) => boolean) | undefined;
  let nextStorageGet: (() => void | Promise<void>) | undefined;
  state.configureMemoryCoreDreamingState(createStorageOpenKeyedStore({ storage: {
    get: async (key: string) => {
      const checkpoint = nextStorageGet; nextStorageGet = undefined;
      await checkpoint?.(); return store.get(key);
    },
    set: async (key: string, value: unknown) => { store.set(key, value); },
    remove: async (key: string) => {
      if (rejectDelete?.(key)) throw Object.assign(new Error("INJECTED_KV_DELETE_FAILURE"), { code: "INJECTED_KV_DELETE_FAILURE" });
      store.delete(key);
    },
    scan: async ({ prefix }: { prefix: string }) => ({ entries: [...store]
      .filter(([key]) => key.startsWith(prefix)).map(([key, value]) => ({ key, value })) }),
  } } as never), { writeWorkspaceDir: home });
  const { migrateLegacyFlush, resumeLegacyFlush } = await import("../../plugin/src/legacy-flush-migration.js");
  const { legacyHash, legacyEntryID, readLegacyFlushBlocks } = await import("../../extensions/memory-core/src/legacy-flush-identity.js");
  const { listLegacyFlushJournals, listMemoryEntryOrigins, recordMemoryEntryOrigins, deleteMemoryEntryOrigins, recordMemorySessionTombstones, settleLegacyFlushForget } =
    await import("../../extensions/memory-core/src/memory-entry-origins.js");
  const { openIndexAt, indexDocument, search, searchText, searchVector, storeVector, listTriggerCandidates, listCuratedProjectCandidates } =
    await import("../../plugin/src/memory-index.js");
  const { clearSource } = await import("../../plugin/src/memory-index-write.js");
  const { forget } = await import("../../plugin/src/forget.js");
  const { withMemoryWorkspaceLock } = await import("../../extensions/memory-core/src/memory-workspace-lock.js");
  const { pendingLegacyFlushPaths } = await import("../../extensions/memory-core/src/memory-forget-guards.js");
  const { readMemorySourceFile } = await import("../../plugin/src/memory-source.js");
  const { createContextHooks } = await import("../../plugin/src/context-hooks.js");
  const { restoreArchivedMemory, listArchivedMemory } = await import("../../plugin/src/memory-archive.js");
  const { recordMemoryArtifactWriteProvenance, readMemoryArtifactProvenance } = await import("../../plugin/src/memory-artifact-provenance.js");
  const db = openIndexAt(path.join(root, "index.db"));
  assert.ok(db);
  const hostDB = new DatabaseSync(path.join(root, "host.db"));
  hostDB.exec(`CREATE TABLE session_v2 (id TEXT PRIMARY KEY, directory TEXT, title TEXT, time_created INTEGER);
    CREATE TABLE session_message (id TEXT PRIMARY KEY, session_id TEXT, type TEXT);
    CREATE TABLE event (id TEXT PRIMARY KEY, aggregate_id TEXT, type TEXT, data TEXT);`);
  const now = Date.parse("2026-11-30T08:00:00Z");
  let passed = 0;
  let serial = 0;
  const check = async (name: string, run: () => unknown | Promise<unknown>) => {
    await run(); passed++; console.log(`PASS ${name}`);
  };
  const put = async (relative: string, text: string, index = true) => {
    const file = path.join(home, relative);
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, text);
    if (index && !relative.startsWith("archive/")) indexDocument({ db, file, root: "home", text, bytes: Buffer.byteLength(text), mtime: now });
  };
  const get = (relative: string) => readFile(path.join(home, relative), "utf8");
  const hits = (query: string) => searchText({ db, query, filters: { corpus: "memory" }, limit: 100 });
  const kv = (namespace: string, key: string, value: unknown) => state.writeMemoryCoreWorkspaceEntry({ namespace, workspaceDir: home, key, value });
  const readKV = (namespace: string, key: string) => state.readMemoryCoreWorkspaceEntry({ namespace, workspaceDir: home, key });
  const config = { retentionDays: 30, runAt: "03:00" };
  async function contextReader(workspaceDir: string) {
    await mkdir(workspaceDir, { recursive: true });
    await writeFile(path.join(workspaceDir, "AGENTS.md"), "Host project rules.\n");
    await writeFile(path.join(workspaceDir, "USER.md"), "Independent project instruction.\n");
    type ContextEvent = { sessionID: string; system: { type: "text"; text: string }[] };
    let invokeContext: ((event: ContextEvent) => Promise<void>) | undefined;
    await createContextHooks({ workspaceDir, log: () => {}, ctx: { session: {
      hook: async (name: string, callback: typeof invokeContext) => {
        assert.equal(name, "context"); invokeContext = callback;
      },
    } } as never });
    assert.ok(invokeContext);
    return async () => {
      const event: ContextEvent = { sessionID: "ses_context_read_fence", system: [] };
      await invokeContext!(event);
      assert.ok(!event.system.some(part => part.text.includes("Host project rules.")));
      return event.system.map(part => part.text).join("\n");
    };
  }
  await check("bootstrap omits empty preference scaffolding and respects combined file limits", async () => {
    const workspace = path.join(root, "bootstrap-budget");
    const context = await contextReader(workspace);
    const user = path.join(workspace, "USER.md");
    const empty = "# User preferences\n\n<!-- mem-plus:user-preferences begin -->\n- [superseded] old\n<!-- mem-plus:user-preferences end -->\n";
    await writeFile(user, empty);
    await writeFile(path.join(workspace, "SOUL.md"), "   \n");
    assert.equal(await context(), "");
    assert.equal(await readFile(user, "utf8"), empty);
    for (const name of ["SOUL.md", "IDENTITY.md", "USER.md", "BOOTSTRAP.md"]) {
      await writeFile(path.join(workspace, name), "x".repeat(15_999));
    }
    const { loadBootstrapContextFiles, remainingContextBudget } = await import("../../plugin/src/bootstrap-context.js");
    const files = await loadBootstrapContextFiles(workspace);
    assert.equal(files.reduce((total, file) => total + file.content.length, 0), 60_000);
    assert.equal(remainingContextBudget(files), 0);
    await writeFile(path.join(workspace, "BOOTSTRAP.md"), "x".repeat(11_990));
    await put("MEMORY.md", "- complete\n- partial fact must stay out\n", false);
    const visible = await context();
    assert.ok(visible.includes("- complete") && !visible.includes("partial"));
    await rm(path.join(home, "MEMORY.md"));
  });
  const { createShortTermRecallSourceVersion } = await import("../../extensions/memory-core/src/short-term-recall-source.js");
  function recallProjection(item: { relative: string; needle: string; block: { startLine: number; endLine: number } }, key: string, content?: string): ShortTermRecallEntry {
    const line = content?.split("\n").findIndex(text => text.includes(item.needle));
    const projection: ShortTermRecallEntry = { key, path: item.relative,
      startLine: line === undefined ? item.block.startLine : line + 1, endLine: line === undefined ? item.block.endLine : line + 1, source: "memory",
      snippet: item.needle, recallCount: 1, dailyCount: 0, groundedCount: 1, totalScore: 0.9, maxScore: 0.9,
      firstRecalledAt: new Date(now).toISOString(), lastRecalledAt: new Date(now).toISOString(),
      queryHashes: ["legacy-query"], recallDays: ["2026-11-30"], conceptTags: [] };
    if (content !== undefined) projection.sourceVersion = createShortTermRecallSourceVersion(projection, legacyHash(content));
    return projection;
  }
  const sourceSpellings = ["slash", "windows", "json", "mixed"] as const;
  function sourceReference(relative: string, spelling: typeof sourceSpellings[number]): string {
    if (spelling === "slash") return relative;
    if (spelling === "mixed") return relative.replace("/", "\\");
    const windows = relative.replaceAll("/", "\\");
    return spelling === "json" ? JSON.stringify({ source: windows }) : windows;
  }
  async function fixture(options: { occupancy?: boolean; archive?: boolean; shared?: boolean; crlf?: boolean; long?: boolean; existingSession?: boolean;
    quotedCapture?: "backtick" | "tilde" | "long-backtick" } = {}) {
    const n = ++serial;
    const directory = path.join(root, `project-${n}`);
    const sessionID = `ses_legacy_${n}`;
    hostDB.prepare("INSERT INTO session_v2 VALUES (?, ?, ?, ?)").run(sessionID, directory, `Project ${n}`, 0);
    hostDB.prepare("INSERT INTO session_message VALUES (?, ?, ?)").run(`msg_legacy_${n}`, sessionID, "compaction");
    const legacyKey = options.occupancy ? "flush:occupancy:2026-11-29" : `flush:compaction:2026-11-29:msg_legacy_${n}`;
    const relative = `memory/${projectSlug(directory)}/2026-11-29.md`;
    const needle = `legacyneedle${n}`;
    const fence = options.quotedCapture === "tilde" ? "~~~" : options.quotedCapture === "long-backtick" ? "````" : "```";
    const quoted = options.quotedCapture ? `\n${fence}markdown\n${options.quotedCapture === "long-backtick" ? "```\n" : ""}## 2026-11-29T09:00:00.000Z · auto-capture · capture\n<!-- mem-plus-capture-session:ses_quoted_capture_${n} -->\n<!-- openclaw-capture:quoted_capture_${n} -->\n${fence}\n` : "";
    const expanded = options.long ? Array.from({ length: 20 }, (_, index) => `Long capture ${index}. ${"Keep full source boundaries. ".repeat(12)}\n`).join("\n") : "";
    const declared = options.existingSession ? "<!-- mem-plus-capture-session:ses_preexisting_owner -->\n" : "";
    const body = `## 2026-11-29T10:00:00.000Z · auto-capture · capture\n${declared}\n## Outcome\n${needle}\n${quoted}${expanded}\n<!-- project: project${n} -->\n<!-- openclaw-capture:${legacyKey} -->\n`;
    const survivor = `## 2026-11-29T11:00:00.000Z · auto-capture · capture\n<!-- mem-plus-capture-session:ses_survivor_${n} -->\n\nKeep survivor${n}.\n<!-- project: project${n} -->\n<!-- openclaw-capture:prompt_survivor_${n} -->\n`;
    const original = (body + (options.shared ? `\n${survivor}` : "")).replaceAll("\n", options.crlf ? "\r\n" : "\n");
    await put(relative, original);
    if (options.archive) await put(`archive/${relative}`, original, false);
    const block = readLegacyFlushBlocks(original)[0]!;
    const request = { canonicalPath: relative, legacyKey, blockHash: block.blockHash, expectedFileHash: legacyHash(original),
      ...(options.occupancy ? { manual: { sessionID, confirmationID: `confirmed_${n}`, confirmedAt: "2026-11-30T08:00:00Z" } } : {}) };
    const entryID = legacyEntryID(relative, legacyKey, block.blockHash);
    return { relative, original, survivor: survivor.replaceAll("\n", options.crlf ? "\r\n" : "\n"), request,
      block, entryID, sessionID, needle, run: (checkpoint?: (stage: string) => void | Promise<void>) =>
        migrateLegacyFlush({ home, db, hostDB, request, checkpoint }) };
  }
  try {
    const shared = await fixture({ shared: true, crlf: true });
    const previous = { originClass: "untrusted" as const, observedAt: now, sessionKind: "unknown" as const };
    await recordMemoryArtifactWriteProvenance({ workspaceDir: home, relativePath: shared.relative,
      contentBefore: "", contentAfter: shared.original, ...previous });
    await check("exact host source commits a scoped identity and real origin", async () => {
      await shared.run();
      const after = await get(shared.relative);
      assert.ok(after.includes(`<!-- openclaw-capture:${shared.entryID} -->`));
      assert.ok(after.includes(`<!-- mem-plus-capture-session:${shared.sessionID} -->`));
      assert.equal(listMemoryEntryOrigins({ agentId: "main", entryKeys: [shared.entryID] })[0]?.sessionId, shared.sessionID);
      assert.equal(listMemoryEntryOrigins({ agentId: "main", entryKeys: [shared.request.legacyKey] }).length, 0);
    });
    await check("shared CRLF content and recorded trust remain unchanged", async () => {
      assert.ok((await get(shared.relative)).endsWith(shared.survivor));
      const provenance = await readMemoryArtifactProvenance({ workspaceDir: home, relativePath: shared.relative });
      assert.equal(provenance?.originClass, "untrusted"); assert.equal(provenance?.observedAt, now);
      assert.equal(provenance?.fileHash, legacyHash(await get(shared.relative)));
      assert.ok(hits(shared.needle).length);
    });
    await check("completed repeated request is an unchanged no-op", async () => {
      const before = await get(shared.relative);
      assert.equal((await shared.run()).changed, false);
      assert.equal(await get(shared.relative), before);
    });
    await check("session forget removes migrated block and preserves shared survivor", async () => {
      const report = await forget({ sessionIds: [shared.sessionID], dryRun: false }, db);
      assert.deepEqual(report.refusals, []);
      assert.ok((await get(shared.relative)).endsWith(shared.survivor));
      assert.ok(!(await get(shared.relative)).includes(shared.needle));
      assert.equal(hits(shared.needle).length, 0);
      await assert.rejects(shared.run(), /LEGACY_FORGOTTEN/u);
    });
    await check("restored raw marker cannot re-enter index or source reads", async () => {
      await put(shared.relative, shared.original, false);
      indexDocument({ db, file: path.join(home, shared.relative), root: "home", text: shared.original,
        bytes: Buffer.byteLength(shared.original), mtime: now });
      assert.equal(hits(shared.needle).length, 0);
      assert.equal(readMemorySourceFile(home, shared.relative).ok, false);
      await forget({ sessionIds: [shared.sessionID], dryRun: false }, db);
    });
    await check("versionless raw copy cannot re-enter a different managed file", async () => {
      await put("MEMORY.md", shared.original, false);
      assert.throws(() => indexDocument({ db, file: path.join(home, "MEMORY.md"), root: "home", text: shared.original,
        bytes: Buffer.byteLength(shared.original), mtime: now }), /LEGACY_FLUSH_STALE_COPY/u);
      assert.equal(readMemorySourceFile(home, "MEMORY.md").ok, false);
      await rm(path.join(home, "MEMORY.md"));
    });
    for (const quotedCapture of ["backtick", "tilde", "long-backtick"] as const) {
      for (const stage of ["planned", "completed"] as const) {
        await check(`${quotedCapture} examples cannot hide a ${stage} legacy block from forget`, async () => {
          const item = await fixture({ quotedCapture, shared: true, crlf: quotedCapture === "long-backtick" });
          if (stage === "planned") {
            await assert.rejects(item.run(checkpoint => { if (checkpoint === "planned") throw new Error("PAUSE_QUOTED_CAPTURE"); }), /PAUSE_QUOTED_CAPTURE/u);
          } else await item.run();
          const report = await forget({ sessionIds: [item.sessionID], dryRun: false }, db);
          assert.deepEqual(report.refusals, []);
          const content = await get(item.relative);
          assert.equal(content.includes(item.needle), false, "selected body must not survive a successful forget");
          assert.ok(content.endsWith(item.survivor), "unrelated shared entry retains its exact bytes");
          const visible = readMemorySourceFile(home, item.relative);
          if (visible.ok) assert.equal(JSON.stringify(visible).includes(item.needle), false);
          assert.equal(hits(item.needle).length, 0);
          await put(item.relative, item.original, false);
          assert.equal(readMemorySourceFile(home, item.relative).ok, false, "restored pre-migration text stays fenced");
          indexDocument({ db, file: path.join(home, item.relative), root: "home", text: item.original,
            bytes: Buffer.byteLength(item.original), mtime: now });
          assert.equal(hits(item.needle).length, 0);
          assert.deepEqual((await forget({ sessionIds: [item.sessionID], dryRun: false }, db)).refusals, []);
          assert.ok((await get(item.relative)).endsWith(item.survivor));
        });
      }
    }
    await check("a real pre-existing session marker still refuses migration before writes", async () => {
      const item = await fixture({ existingSession: true });
      await assert.rejects(item.run(), /LEGACY_EXISTING_SESSION_MARKER/u);
      assert.equal(await get(item.relative), item.original);
      assert.deepEqual(listMemoryEntryOrigins({ agentId: "main", entryKeys: [item.entryID] }), []);
    });
    await check("a migrated capture split across index chunks retains complete-source forget admission", async () => {
      const item = await fixture({ shared: true, long: true });
      await item.run();
      assert.ok((db.prepare("SELECT COUNT(*) AS count FROM memory_index_chunks WHERE path = ?").get(item.relative) as { count: number }).count > 1);
      const report = await forget({ sessionIds: [item.sessionID], dryRun: false }, db);
      assert.deepEqual(report.refusals, []);
      assert.equal((await get(item.relative)).includes(item.needle), false);
      assert.ok((await get(item.relative)).endsWith(item.survivor));
      assert.equal(hits(item.needle).length, 0);
    });
    for (const spelling of sourceSpellings) await check(`derived ${spelling} index references stay fenced through migration and a settled forget`, async () => {
      const item = await fixture();
      const relatives = ["MEMORY.md", "memory/2026-11-18.md"];
      const provenance = { originClass: "agent" as const, sessionKind: "interactive" as const, observedAt: now };
      const independent = "- derivedreadneedle independent preference. <!-- trigger: derivedreadneedle --> <!-- project: legacy-read-project --> <!-- importance: 1 -->\n" +
        `Source: ${sourceReference("memory/independent--000000/2026-11-29.md", spelling)}\n`;
      await put("USER.md", independent, false);
      indexDocument({ db, file: path.join(home, "USER.md"), root: "home", text: independent,
        bytes: Buffer.byteLength(independent), mtime: now, provenance: { ...provenance, curatedRoot: true } });
      const content = `# Historical derived note\n\n- derivedreadneedle 旧副本读取屏障。 <!-- trigger: derivedreadneedle --> <!-- project: legacy-read-project --> <!-- importance: 10 -->\n\n` +
        Array.from({ length: 40 }, (_, index) => `Independent context ${index}. ${"Keep context available. ".repeat(12)}\n`).join("\n") +
        `\nSource: ${sourceReference(item.relative, spelling)}:1:8\n`;
      for (const relative of relatives) {
        await put(relative, content, false);
        indexDocument({ db, file: path.join(home, relative), root: "home", text: content,
          bytes: Buffer.byteLength(content), mtime: now, model: "legacy-reference-test",
          provenance: { ...provenance, curatedRoot: relative === "MEMORY.md" } });
        const rows = db.prepare("SELECT id FROM memory_index_chunks WHERE path = ?").all(relative) as { id: string }[];
        assert.ok(rows.length > 1);
        for (const row of rows) storeVector({ db, chunkId: row.id, model: "legacy-reference-test", vector: [1, 0] });
      }
      const candidates = async () => ({
        text: hits("derivedreadneedle").filter(hit => relatives.includes(hit.path)).length,
        cjk: (await search({ db, query: "副本读取", mode: "text", filters: { corpus: "memory" }, limit: 100, model: "legacy-reference-test" }))
          .filter(hit => relatives.includes(hit.path)).length,
        vector: searchVector({ db, query: [1, 0], filters: { corpus: "memory" }, limit: 100, model: "legacy-reference-test" })
          .filter(hit => relatives.includes(hit.path)).length,
        hybrid: (await search({ db, query: "derivedreadneedle", mode: "hybrid", queryVector: [1, 0],
          filters: { corpus: "memory" }, limit: 100, model: "legacy-reference-test", activeProjectKeys: ["legacy-read-project"], nowMs: now }))
          .filter(hit => relatives.includes(hit.path)).length,
        triggers: listTriggerCandidates({ db }).filter(hit => hit.path === "MEMORY.md").length,
        projects: listCuratedProjectCandidates({ db, activeProjectKeys: ["legacy-read-project"] })
          .filter(hit => hit.path === "MEMORY.md").length,
      });
      const before = await candidates();
      assert.ok(Object.values(before).every(count => count > 0), JSON.stringify(before));
      for (const relative of relatives) await rm(path.join(home, relative));
      assert.deepEqual(await candidates(), { ...before, projects: 0 });
      await assert.rejects(item.run(stage => { if (stage === "planned") throw new Error("INJECTED_CRASH"); }));
      try {
        for (const stage of ["planned", "completed", "forgotten"]) {
          if (stage === "completed") await resumeLegacyFlush({ home, db, entryID: item.entryID });
          if (stage === "forgotten") {
            assert.deepEqual((await forget({ sessionIds: [item.sessionID], dryRun: false }, db)).refusals, []);
            assert.ok(!pendingLegacyFlushPaths(home).includes(item.relative));
          }
          assert.deepEqual(await candidates(), { text: 0, cjk: 0, vector: 0, hybrid: 0, triggers: 0, projects: 0 }, stage);
          assert.equal(listTriggerCandidates({ db, limit: 1 })[0]?.path, "USER.md");
          assert.deepEqual(listCuratedProjectCandidates({ db, limit: 1, activeProjectKeys: ["legacy-read-project"] }), []);
          assert.ok(db.prepare("SELECT 1 FROM memory_index_chunks WHERE path = ?").get("MEMORY.md"));
        }
      } finally {
        for (const relative of [...relatives, "USER.md"]) {
          await put(relative, "Independent replacement.\n");
          await rm(path.join(home, relative));
        }
        assert.deepEqual((await forget({ sessionIds: [item.sessionID], dryRun: false }, db)).refusals, []);
      }
    });
    for (const reference of ["canonicalPath", "legacyKey", "entryID"] as const) {
      await check(`derived ${reference} fences source reads and reindex in every journal state`, async () => {
        for (const stage of ["planned", "ready", "completed", "forgotten"]) {
          const item = await fixture();
          if (stage === "planned" || stage === "ready") {
            await assert.rejects(item.run(current => { if (current === stage) throw new Error("INJECTED_CRASH"); }));
          } else {
            await item.run();
            if (stage === "forgotten") assert.deepEqual((await forget({ sessionIds: [item.sessionID], dryRun: false }, db)).refusals, []);
          }
          const relative = "USER.md";
          const identity = { canonicalPath: item.relative, legacyKey: item.request.legacyKey, entryID: item.entryID };
          const content = `# Independent preference\nKeep unrelated wording. Source: ${identity[reference]}\n`;
          await put(relative, content, false);
          try {
            assert.equal(readMemorySourceFile(home, relative).ok, false, stage);
            assert.throws(() => indexDocument({ db, file: path.join(home, relative), root: "home", text: content,
              bytes: Buffer.byteLength(content), mtime: now }), /LEGACY_DERIVED_COPY_UNRESOLVED/u);
            assert.equal(await get(relative), content);
          } finally {
            await rm(path.join(home, relative));
            assert.deepEqual((await forget({ sessionIds: [item.sessionID], dryRun: false }, db)).refusals, []);
          }
        }
      });
    }
    await check("unversioned derived references remain unreadable after a refused forget", async () => {
      const item = await fixture({ shared: true });
      const relative = "memory/2026-11-18.md";
      const content = `## Independent note\nKeep unrelated text. Source: ${item.relative}:1:8\n`;
      await assert.rejects(item.run(async stage => {
        if (stage === "origins") await put(relative, content, false);
      }), /LEGACY_DERIVED_COPY_UNRESOLVED/u);
      const report = await forget({ sessionIds: [item.sessionID], dryRun: false }, db);
      try {
        assert.ok(report.refusals.some(refusal => refusal.includes("legacy derived text")));
        assert.equal(await get(relative), content);
        assert.equal(readMemorySourceFile(home, relative).ok, false);
      } finally {
        await rm(path.join(home, relative));
        assert.deepEqual((await forget({ sessionIds: [item.sessionID], dryRun: false }, db)).refusals, []);
      }
    });
    for (const spelling of sourceSpellings) await check(`context hook fences ${spelling} derived memory before project and budget filtering`, async () => {
      const context = await contextReader(path.join(root, "context-project"));
      for (const stage of ["planned", "ready", "completed", "forgotten"]) {
        const item = await fixture();
        const content = `# Derived memory\n\nbootstrapderivedneedle.\n\n${"Independent context.\n".repeat(700)}\nSource: ${sourceReference(item.relative, spelling)}:1:8\n`;
        await put("MEMORY.md", content, false);
        assert.ok((await context()).includes("bootstrapderivedneedle"), `${stage}: unfenced control`);
        await rm(path.join(home, "MEMORY.md"));
        if (stage === "planned" || stage === "ready") {
          await assert.rejects(item.run(current => { if (current === stage) throw new Error("INJECTED_CRASH"); }));
        } else {
          await item.run();
          if (stage === "forgotten") assert.deepEqual((await forget({ sessionIds: [item.sessionID], dryRun: false }, db)).refusals, []);
        }
        await put("MEMORY.md", content, false);
        try {
          for (let read = 0; read < 2; read++) {
            const injected = await context();
            assert.ok(injected.includes("Independent project instruction."));
            assert.ok(!injected.includes("bootstrapderivedneedle"), `${stage}: derived memory injected`);
          }
          await put("MEMORY.md", "# Independent memory\n\nbootstrapindependentneedle.\n", false);
          assert.ok((await context()).includes("bootstrapindependentneedle"), stage);
        } finally {
          await rm(path.join(home, "MEMORY.md"));
          assert.deepEqual((await forget({ sessionIds: [item.sessionID], dryRun: false }, db)).refusals, []);
        }
      }
    });
    await check("cached bootstrap bytes honor tombstones recorded during classification", async () => {
      const context = await contextReader(path.join(root, "cached-context-project"));
      const sessionID = "ses_cached_context_forget";
      const content = "## 2026-11-29T10:00:00.000Z · auto-capture · capture\n" +
        `<!-- mem-plus-capture-session:${sessionID} -->\n\ncachedforgottenneedle.\n<!-- openclaw-capture:cached-context-entry -->\n\n` +
        "## Independent memory\n\ncachedsurvivorneedle.\n";
      await put("MEMORY.md", content, false);
      try {
        assert.ok((await context()).includes("cachedforgottenneedle"));
        nextStorageGet = () => {
          recordMemorySessionTombstones({ agentId: "main", sessionIds: [sessionID], createdAt: now });
        };
        for (let read = 0; read < 2; read++) {
          const injected = await context();
          assert.equal(nextStorageGet, undefined);
          assert.ok(!injected.includes("cachedforgottenneedle"));
          assert.ok(injected.includes("cachedsurvivorneedle"));
          assert.ok(injected.includes("Independent project instruction."));
          assert.equal(await get("MEMORY.md"), content);
        }
      } finally {
        nextStorageGet = undefined;
        await rm(path.join(home, "MEMORY.md"));
      }
    });
    await check("hybrid publication rechecks a tombstone committed during fusion", async () => {
      for (const stage of ["tombstone", "receipt"]) {
        const item = await fixture({ shared: true });
        await item.run();
        const rows = db.prepare("SELECT id FROM memory_index_chunks WHERE path = ?").all(item.relative) as { id: string }[];
        for (const row of rows) storeVector({ db, chunkId: row.id, model: "legacy-fusion-test", vector: [1, 0] });
        const request = { db, query: item.needle, mode: "hybrid" as const, queryVector: [1, 0],
          filters: { corpus: "memory" as const }, limit: 100, model: "legacy-fusion-test", nowMs: now };
        assert.ok((await search(request)).some(hit => hit.path === item.relative));
        try {
          const pending = search(request);
          recordMemorySessionTombstones({ agentId: "main", sessionIds: [item.sessionID], createdAt: now });
          if (stage === "receipt") {
            // Exercise the other worker's completed purge before fusion resumes.
            writeFileSync(path.join(home, item.relative), item.survivor);
            clearSource(db, item.relative, "memory");
            indexDocument({ db, file: path.join(home, item.relative), root: "home", text: item.survivor,
              bytes: Buffer.byteLength(item.survivor), mtime: now });
            deleteMemoryEntryOrigins({ agentId: "main", entryKeys: [item.entryID] });
            settleLegacyFlushForget(home, [item.entryID]);
            assert.ok(!pendingLegacyFlushPaths(home).includes(item.relative));
          }
          assert.ok(!(await pending).some(hit => hit.path === item.relative && hit.snippet.includes(item.needle)), stage);
        } finally {
          assert.deepEqual((await forget({ sessionIds: [item.sessionID], dryRun: false }, db)).refusals, []);
        }
        assert.ok((await get(item.relative)).endsWith(item.survivor));
      }
    });
    const a = await fixture({ occupancy: true });
    const b = await fixture({ occupancy: true });
    await check("unknown occupancy is refused before any file or journal mutation", async () => {
      await assert.rejects(migrateLegacyFlush({ home, db, hostDB, request: { ...a.request, manual: undefined } }), /LEGACY_SOURCE_UNKNOWN/u);
      assert.equal(await get(a.relative), a.original);
      assert.ok(!listLegacyFlushJournals(home).some(row => row.entryID === a.entryID));
    });
    await check("manual mapping remains distinct evidence and isolates collided keys", async () => {
      await a.run();
      assert.equal(listLegacyFlushJournals(home).find(row => row.entryID === a.entryID)?.evidence.kind, "manual");
      await forget({ sessionIds: [a.sessionID], dryRun: false }, db);
      assert.equal(await get(b.relative), b.original); assert.ok(hits(b.needle).length);
    });
    await check("known project conflict cannot be overridden by manual evidence", async () => {
      await assert.rejects(migrateLegacyFlush({ home, db, hostDB, request: { ...b.request,
        manual: { ...b.request.manual!, sessionID: a.sessionID } } }), /LEGACY_SOURCE_CONFLICT/u);
    });
    await check("equal legacy blocks in distinct projects retain independent ownership", async () => {
      const first = await fixture({ occupancy: true });
      const other = await fixture({ occupancy: true });
      await put(other.relative, first.original);
      await first.run();
      await forget({ sessionIds: [first.sessionID], dryRun: false }, db);
      assert.equal(await get(other.relative), first.original);
      await put(other.relative, first.original);
      assert.ok(hits(first.needle).some(hit => hit.path === other.relative));
      assert.equal(readMemorySourceFile(home, other.relative).ok, true);
    });
    await check("missing session metadata stays unknown and cannot change exact host owner", async () => {
      const item = await fixture();
      hostDB.prepare("DELETE FROM session_v2 WHERE id = ?").run(item.sessionID);
      await assert.rejects(item.run(), /LEGACY_SOURCE_UNKNOWN/u);
      await assert.rejects(migrateLegacyFlush({ home, db, hostDB, request: { ...item.request,
        manual: { sessionID: b.sessionID, confirmationID: "wrong_owner", confirmedAt: "2026-11-30T08:00:00Z" } } }), /LEGACY_SOURCE_CONFLICT/u);
      assert.equal(await get(item.relative), item.original);
    });
    await check("repeated request cannot replace recorded manual evidence", async () => {
      const item = await fixture({ occupancy: true });
      await item.run();
      await assert.rejects(migrateLegacyFlush({ home, db, hostDB, request: { ...item.request,
        manual: { ...item.request.manual!, confirmationID: "different_confirmation" } } }), /LEGACY_PLAN_CONFLICT/u);
    });
    const archived = await fixture({ archive: true });
    await check("hot/archive copies settle with valid integrity metadata", async () => {
      await archived.run();
      assert.equal(await get(archived.relative), await get(`archive/${archived.relative}`));
      const listing = await listArchivedMemory(home);
      assert.ok(listing.items.some(item => item.path === archived.relative));
      assert.deepEqual(listing.refusals, []);
    });
    await check("migrated archive restores through the formal restore path", async () => {
      const text = await get(archived.relative);
      await rm(path.join(home, archived.relative));
      await restoreArchivedMemory({ home, db, path: archived.relative, project: archived.relative.split("/")[1]!,
        hash: legacyHash(text), config, nowMs: now });
      assert.equal(await get(archived.relative), text);
    });
    await check("forget erases both migrated managed copies and blocks raw archive restore", async () => {
      const report = await forget({ sessionIds: [archived.sessionID], dryRun: false }, db);
      assert.deepEqual(report.refusals, []);
      assert.ok(!(await get(`archive/${archived.relative}`).catch(() => "")).includes(archived.needle));
      await put(`archive/${archived.relative}`, archived.original, false);
      await assert.rejects(restoreArchivedMemory({ home, db, path: archived.relative,
        project: archived.relative.split("/")[1]!, hash: legacyHash(archived.original), config, nowMs: now }));
      await forget({ sessionIds: [archived.sessionID], dryRun: false }, db);
    });
    const kvCase = await fixture();
    const recall = recallProjection(kvCase, "recall_projection");
    await kv(state.SHORT_TERM_RECALL_NAMESPACE, recall.key, recall);
    await kv(state.SHORT_TERM_PHASE_SIGNAL_NAMESPACE, recall.key, { key: recall.key, lightHits: 1, remHits: 0 });
    await kv(state.DREAMING_DAILY_INGESTION_NAMESPACE, kvCase.relative, { contentHash: legacyHash(kvCase.original) });
    await check("range-based recall, phase and ingestion projections invalidate together", async () => {
      await kvCase.run();
      for (const [namespace, key] of [[state.SHORT_TERM_RECALL_NAMESPACE, recall.key],
        [state.SHORT_TERM_PHASE_SIGNAL_NAMESPACE, recall.key], [state.DREAMING_DAILY_INGESTION_NAMESPACE, kvCase.relative]]) {
        assert.equal(await readKV(namespace!, key!), undefined);
      }
    });
    for (const stage of ["planned", "file", "archive-file", "origins", "provenance", "archive", "invalidations", "ready", "index"]) {
      const item = await fixture({ archive: true });
      await check(`interrupted ${stage} publication resumes idempotently`, async () => {
        await assert.rejects(item.run(current => { if (current === stage || stage === "file" && current.startsWith("file:") ||
          stage === "archive-file" && current.startsWith("file:archive/")) throw new Error("INJECTED_CRASH"); }), /INJECTED_CRASH/u);
        assert.equal(hits(item.needle).length, 0);
        await assert.rejects(withMemoryWorkspaceLock(home, async () => {}), /LEGACY_FLUSH_MIGRATION_PENDING/u);
        await assert.rejects(listArchivedMemory(home), /LEGACY_FLUSH_MIGRATION_PENDING/u);
        await resumeLegacyFlush({ home, db, entryID: item.entryID });
        assert.equal(listLegacyFlushJournals(home).find(row => row.entryID === item.entryID)?.state, "completed");
        assert.ok(hits(item.needle).length);
      });
    }
    for (const stage of ["planned", "file", "archive-file", "origins", "provenance", "archive", "invalidations", "ready", "index"]) {
      const item = await fixture({ archive: true });
      await check(`forget wins after interrupted ${stage} publication`, async () => {
        await assert.rejects(item.run(current => { if (current === stage || stage === "file" && current.startsWith("file:") ||
          stage === "archive-file" && current.startsWith("file:archive/")) throw new Error("INJECTED_CRASH"); }));
        const report = await forget({ sessionIds: [item.sessionID], dryRun: false }, db);
        assert.deepEqual(report.refusals, []);
        for (const file of [item.relative, `archive/${item.relative}`]) assert.ok(!(await get(file).catch(() => "")).includes(item.needle));
        assert.equal(hits(item.needle).length, 0);
        await assert.rejects(resumeLegacyFlush({ home, db, entryID: item.entryID }), /LEGACY_FORGOTTEN/u);
      });
    }
    await check("concurrent append blocks recovery without rolling back unrelated content", async () => {
      const item = await fixture();
      const appended = `${item.original}\nExternal append stays.\n`;
      await assert.rejects(item.run(async stage => { if (stage === "planned") await put(item.relative, appended, false); }), /LEGACY_FILE_CHANGED/u);
      await assert.rejects(resumeLegacyFlush({ home, db, entryID: item.entryID }), /LEGACY_FILE_CHANGED/u);
      assert.equal(await get(item.relative), appended);
      await forget({ sessionIds: [item.sessionID], dryRun: false }, db);
      assert.ok((await get(item.relative)).includes("External append stays."));
    });
    await check("projection drift after file publication is preserved and reported", async () => {
      const item = await fixture();
      const value = recallProjection(item, "drift_projection");
      await kv(state.SHORT_TERM_RECALL_NAMESPACE, value.key, value);
      const changed = { ...value, recallCount: 2 };
      await assert.rejects(item.run(async stage => { if (stage === "origins") await kv(state.SHORT_TERM_RECALL_NAMESPACE, value.key, changed); }), /LEGACY_KV_CHANGED/u);
      assert.deepEqual(await readKV(state.SHORT_TERM_RECALL_NAMESPACE, value.key), changed);
      await forget({ sessionIds: [item.sessionID], dryRun: false }, db);
    });
    for (const stage of ["origins", "index"]) {
      await check(`new archive copy at ${stage} cannot escape final inventory`, async () => {
        const item = await fixture();
        await assert.rejects(item.run(async current => {
          if (current === stage) await put(`archive/${item.relative}`, item.original, false);
        }), /LEGACY_INVENTORY_CHANGED/u);
        assert.notEqual(listLegacyFlushJournals(home).find(row => row.entryID === item.entryID)?.state, "completed");
        assert.equal(hits(item.needle).length, 0);
        assert.deepEqual((await forget({ sessionIds: [item.sessionID], dryRun: false }, db)).refusals, []);
        assert.ok(!(await get(`archive/${item.relative}`).catch(() => "")).includes(item.needle));
      });
      await check(`new recall, phase and ingestion projections at ${stage} are forgotten after blocked publication`, async () => {
        const item = await fixture({ shared: true });
        const value = recallProjection(item, `new_projection_${stage}`);
        await assert.rejects(item.run(async current => {
          if (current === stage) {
            Object.assign(value, recallProjection(item, value.key, await get(item.relative)));
            await kv(state.SHORT_TERM_RECALL_NAMESPACE, value.key, value);
            await kv(state.SHORT_TERM_PHASE_SIGNAL_NAMESPACE, `phase_${stage}`, { key: value.key, lightHits: 1, remHits: 0 });
            await kv(state.DREAMING_DAILY_INGESTION_NAMESPACE, item.relative,
              { mtimeMs: now, size: Buffer.byteLength(await get(item.relative)), contentHash: legacyHash(await get(item.relative)) });
          }
        }), /LEGACY_KV_CHANGED/u);
        assert.deepEqual(await readKV(state.SHORT_TERM_RECALL_NAMESPACE, value.key), value);
        assert.equal(hits(item.needle).length, 0);
        assert.deepEqual((await forget({ sessionIds: [item.sessionID], dryRun: false }, db)).refusals, []);
        assert.equal(await readKV(state.SHORT_TERM_RECALL_NAMESPACE, value.key), undefined);
        assert.equal(await readKV(state.SHORT_TERM_PHASE_SIGNAL_NAMESPACE, `phase_${stage}`), undefined);
        assert.equal(await readKV(state.DREAMING_DAILY_INGESTION_NAMESPACE, item.relative), undefined);
        assert.ok((await get(item.relative)).endsWith(item.survivor));
      });
    }
    for (const namespace of [state.SHORT_TERM_RECALL_NAMESPACE, state.SHORT_TERM_PHASE_SIGNAL_NAMESPACE, state.DREAMING_DAILY_INGESTION_NAMESPACE]) {
      await check(`new ${namespace} deletion failure remains targetable on forget retry`, async () => {
        const item = await fixture({ shared: true });
        const value = recallProjection(item, `retry_projection_${namespace}`);
        await assert.rejects(item.run(async stage => {
          if (stage === "index") {
            Object.assign(value, recallProjection(item, value.key, await get(item.relative)));
            await kv(state.SHORT_TERM_RECALL_NAMESPACE, value.key, value);
            await kv(state.SHORT_TERM_PHASE_SIGNAL_NAMESPACE, value.key, { key: value.key, lightHits: 1, remHits: 0 });
            await kv(state.DREAMING_DAILY_INGESTION_NAMESPACE, item.relative,
              { mtimeMs: now, size: Buffer.byteLength(await get(item.relative)), contentHash: legacyHash(await get(item.relative)) });
          }
        }), /LEGACY_KV_CHANGED/u);
        const key = namespace === state.DREAMING_DAILY_INGESTION_NAMESPACE ? item.relative : value.key;
        rejectDelete = storageKey => storageKey.startsWith(`mem-plus/${namespace}/`);
        try {
          const report = await forget({ sessionIds: [item.sessionID], dryRun: false }, db);
          assert.ok(report.refusals.some(refusal => refusal.includes("INJECTED_KV_DELETE_FAILURE")));
          assert.notEqual(await readKV(namespace, key), undefined);
          assert.ok(!(await get(item.relative)).includes(item.needle));
          assert.equal(hits(item.needle).length, 0);
        } finally { rejectDelete = undefined; }
        assert.deepEqual((await forget({ sessionIds: [item.sessionID], dryRun: false }, db)).refusals, []);
        for (const [ns, logicalKey] of [[state.SHORT_TERM_RECALL_NAMESPACE, value.key],
          [state.SHORT_TERM_PHASE_SIGNAL_NAMESPACE, value.key], [state.DREAMING_DAILY_INGESTION_NAMESPACE, item.relative]]) {
          assert.equal(await readKV(ns!, logicalKey!), undefined);
        }
        assert.ok((await get(item.relative)).endsWith(item.survivor));
      });
    }
    await check("unversioned cross-file recall projection blocks migration before journaling", async () => {
      const item = await fixture();
      const value = { ...recallProjection(item, "unversioned_derived_projection"), path: "memory/2026-11-18.md",
        snippet: `Historical excerpt. Source: ${item.relative}:1:8` };
      await kv(state.SHORT_TERM_RECALL_NAMESPACE, value.key, value);
      try {
        await assert.rejects(item.run(), /LEGACY_DERIVED_PROJECTION_UNRESOLVED/u);
        assert.equal(await get(item.relative), item.original);
        assert.ok(!listLegacyFlushJournals(home).some(row => row.entryID === item.entryID));
        assert.deepEqual(await readKV(state.SHORT_TERM_RECALL_NAMESPACE, value.key), value);
      } finally {
        await state.deleteMemoryCoreWorkspaceEntry({ namespace: state.SHORT_TERM_RECALL_NAMESPACE, workspaceDir: home, key: value.key });
      }
    });
    for (const stage of ["origins", "index"]) {
      await check(`unversioned cross-file projection at ${stage} blocks completion and forget receipt`, async () => {
        const item = await fixture({ shared: true });
        const value = { ...recallProjection(item, `unversioned_derived_${stage}`), path: "memory/2026-11-18.md",
          snippet: `Historical excerpt. Source: ${item.relative}:1:8` };
        await assert.rejects(item.run(async current => {
          if (current === stage) await kv(state.SHORT_TERM_RECALL_NAMESPACE, value.key, value);
        }), /LEGACY_DERIVED_PROJECTION_UNRESOLVED/u);
        const report = await forget({ sessionIds: [item.sessionID], dryRun: false }, db);
        assert.ok(report.refusals.some(refusal => refusal.includes("legacy derived projection")));
        assert.deepEqual(await readKV(state.SHORT_TERM_RECALL_NAMESPACE, value.key), value);
        assert.ok(pendingLegacyFlushPaths(home).includes(item.relative));
        assert.ok((await get(item.relative)).endsWith(item.survivor));
        assert.ok(!(await get(item.relative)).includes(item.needle));
        await state.deleteMemoryCoreWorkspaceEntry({ namespace: state.SHORT_TERM_RECALL_NAMESPACE, workspaceDir: home, key: value.key });
        assert.deepEqual((await forget({ sessionIds: [item.sessionID], dryRun: false }, db)).refusals, []);
        assert.ok(!pendingLegacyFlushPaths(home).includes(item.relative));
      });
    }
    await check("malformed recall records cannot publish or change source data", async () => {
      for (const shape of ["null", "missing-path", "invalid-path"]) {
        const item = await fixture();
        const key = `malformed_projection_${shape}`;
        const value = shape === "null" ? null : {
          key, snippet: `Unresolved excerpt. Source: ${item.relative}:1:8`,
          ...(shape === "invalid-path" ? { path: 7 } : {}),
        };
        await kv(state.SHORT_TERM_RECALL_NAMESPACE, key, value);
        try {
          await assert.rejects(item.run());
          assert.equal(await get(item.relative), item.original);
          assert.ok(!listLegacyFlushJournals(home).some(row => row.entryID === item.entryID));
          assert.deepEqual(await readKV(state.SHORT_TERM_RECALL_NAMESPACE, key), value);
        } finally {
          await state.deleteMemoryCoreWorkspaceEntry({ namespace: state.SHORT_TERM_RECALL_NAMESPACE, workspaceDir: home, key });
        }
      }
    });
    await check("collided old keys in another daily recall retain independent ownership", async () => {
      const item = await fixture({ occupancy: true });
      const other = await fixture({ occupancy: true });
      const value = { ...recallProjection(other, "collided_other_daily_projection"), snippet: other.original };
      await kv(state.SHORT_TERM_RECALL_NAMESPACE, value.key, value);
      try {
        await item.run();
        assert.deepEqual((await forget({ sessionIds: [item.sessionID], dryRun: false }, db)).refusals, []);
        assert.equal(await get(other.relative), other.original);
        assert.deepEqual(await readKV(state.SHORT_TERM_RECALL_NAMESPACE, value.key), value);
      } finally {
        await state.deleteMemoryCoreWorkspaceEntry({ namespace: state.SHORT_TERM_RECALL_NAMESPACE, workspaceDir: home, key: value.key });
      }
    });
    for (const kind of ["file", "preimage"]) {
      await check(`unversioned derived ${kind} blocks forget receipt without deleting unrelated content`, async () => {
        const item = await fixture({ shared: true });
        const relative = "memory/2026-11-18.md";
        const content = `## Independent note\nKeep unrelated text. Source: ${item.relative}:1:8\n`;
        const key = `unversioned_backup_${kind}`;
        const value = { createdAt: new Date(now).toISOString(), content, contentHash: legacyHash(content) };
        await assert.rejects(item.run(async stage => {
          if (stage === "origins") {
            if (kind === "file") await put(relative, content, false);
            else await kv(state.DREAMING_MEMORY_BACKUP_NAMESPACE, key, value);
          }
        }), kind === "file" ? /LEGACY_DERIVED_COPY_UNRESOLVED/u : /LEGACY_PREIMAGE_COPY_UNRESOLVED/u);
        const report = await forget({ sessionIds: [item.sessionID], dryRun: false }, db);
        assert.ok(report.refusals.some(refusal => refusal.includes(kind === "file" ? "legacy derived text" : "legacy consolidation backup")));
        assert.ok(pendingLegacyFlushPaths(home).includes(item.relative));
        assert.ok((await get(item.relative)).endsWith(item.survivor));
        assert.ok(!(await get(item.relative)).includes(item.needle));
        if (kind === "file") {
          assert.equal(await get(relative), content);
          await rm(path.join(home, relative));
        } else {
          assert.deepEqual(await readKV(state.DREAMING_MEMORY_BACKUP_NAMESPACE, key), value);
          await state.deleteMemoryCoreWorkspaceEntry({ namespace: state.DREAMING_MEMORY_BACKUP_NAMESPACE, workspaceDir: home, key });
        }
        assert.deepEqual((await forget({ sessionIds: [item.sessionID], dryRun: false }, db)).refusals, []);
        assert.ok(!pendingLegacyFlushPaths(home).includes(item.relative));
      });
    }
    await check("new preimage during publication blocks completion", async () => {
      const item = await fixture();
      await assert.rejects(item.run(async stage => {
        if (stage === "origins") await kv(state.DREAMING_MEMORY_BACKUP_NAMESPACE, "new_preimage", { content: item.original });
      }), /LEGACY_PREIMAGE_COPY_UNRESOLVED/u);
      await state.deleteMemoryCoreWorkspaceEntry({ namespace: state.DREAMING_MEMORY_BACKUP_NAMESPACE, workspaceDir: home, key: "new_preimage" });
      await forget({ sessionIds: [item.sessionID], dryRun: false }, db);
    });
    await check("archive metadata drift after publication remains visible and preserved", async () => {
      const item = await fixture({ archive: true });
      let changed: unknown;
      const key = `archive:${item.relative}`;
      await assert.rejects(item.run(async stage => {
        if (stage === "archive") {
          changed = { ...await readKV("memory-archive", key) as object, restoredUntilDay: "2026-12-01" };
          await kv("memory-archive", key, changed);
        }
      }), /LEGACY_ARCHIVE_METADATA_CHANGED/u);
      assert.deepEqual(await readKV("memory-archive", key), changed);
      await forget({ sessionIds: [item.sessionID], dryRun: false }, db);
    });
    await check("conflicting origin on recovery cannot be silently adopted", async () => {
      const item = await fixture();
      await assert.rejects(item.run(stage => { if (stage === "planned") throw new Error("INJECTED_CRASH"); }));
      recordMemoryEntryOrigins({ agentId: "main", origins: [{ entryKey: item.entryID, agentId: "main", sessionId: item.sessionID,
        sessionKey: null, originClass: "owner", observedAt: now }] });
      await assert.rejects(resumeLegacyFlush({ home, db, entryID: item.entryID }), /LEGACY_EXISTING_ORIGIN/u);
      assert.equal(await get(item.relative), item.original);
      deleteMemoryEntryOrigins({ agentId: "main", entryKeys: [item.entryID] });
      await forget({ sessionIds: [item.sessionID], dryRun: false }, db);
    });
    await check("new file provenance cannot upgrade migration trust", async () => {
      const item = await fixture();
      await assert.rejects(item.run(async stage => {
        if (stage === "origins") await recordMemoryArtifactWriteProvenance({ workspaceDir: home, relativePath: item.relative,
          contentBefore: "", contentAfter: await get(item.relative), originClass: "agent", sessionKind: "interactive", observedAt: now });
      }), /LEGACY_PROVENANCE_CHANGED/u);
      assert.equal(hits(item.needle).length, 0);
      await forget({ sessionIds: [item.sessionID], dryRun: false }, db);
    });
    await check("completed retry proves target block while allowing unrelated append", async () => {
      const item = await fixture();
      await item.run();
      const after = await get(item.relative);
      await put(item.relative, `${after}\nUnrelated later append.\n`, false);
      assert.equal((await item.run()).changed, false);
      await put(item.relative, after.replace(item.needle, "changed target content"), false);
      await assert.rejects(item.run(), /LEGACY_BLOCK_CHANGED/u);
      await forget({ sessionIds: [item.sessionID], dryRun: false }, db);
    });
    await check("home path alias cannot select a different storage lifetime", async () => {
      const item = await fixture();
      const alias = path.join(root, "home-alias");
      await symlink(home, alias, process.platform === "win32" ? "junction" : "dir");
      try {
        await assert.rejects(migrateLegacyFlush({ home: alias, db, hostDB, request: item.request }), /LEGACY_HOME_ALIAS/u);
        assert.equal(await get(item.relative), item.original);
      } finally { await rm(alias); }
    });
    await check("nested ordinary maintenance cannot bypass pending publication", async () => {
      const item = await fixture();
      await item.run(async stage => {
        if (stage === "planned") await assert.rejects(withMemoryWorkspaceLock(home, async () => {}), /LEGACY_FLUSH_MIGRATION_PENDING/u);
      });
    });
    await check("pending migration fences the real vector search lane", async () => {
      const item = await fixture();
      indexDocument({ db, file: path.join(home, item.relative), root: "home", text: item.original,
        bytes: Buffer.byteLength(item.original), mtime: now, model: "legacy-test" });
      const rows = db.prepare("SELECT id FROM memory_index_chunks WHERE path = ?").all(item.relative) as { id: string }[];
      for (const row of rows) storeVector({ db, chunkId: row.id, model: "legacy-test", vector: [1, 0] });
      const vectors = () => searchVector({ db, query: [1, 0], filters: { corpus: "memory" }, limit: 100, model: "legacy-test" });
      assert.ok(vectors().some(hit => hit.path === item.relative));
      await assert.rejects(item.run(stage => { if (stage === "planned") throw new Error("INJECTED_CRASH"); }));
      assert.ok(!vectors().some(hit => hit.path === item.relative));
      await resumeLegacyFlush({ home, db, entryID: item.entryID, model: "legacy-test" });
    });
    await check("failed index purge remains invisible until successful forget retry", async () => {
      const item = await fixture({ shared: true });
      await item.run();
      db.exec(`CREATE TRIGGER reject_migration_forget BEFORE DELETE ON memory_index_chunks
        WHEN old.path = '${item.relative}' BEGIN SELECT RAISE(ABORT, 'INJECTED_INDEX_FAILURE'); END`);
      try {
        const report = await forget({ sessionIds: [item.sessionID], dryRun: false }, db);
        assert.ok(report.refusals.some(refusal => refusal.includes("derived index")));
        assert.ok(db.prepare("SELECT 1 FROM memory_index_chunks WHERE path = ?").get(item.relative));
        assert.equal(hits(item.needle).length, 0);
      } finally { db.exec("DROP TRIGGER reject_migration_forget"); }
      assert.deepEqual((await forget({ sessionIds: [item.sessionID], dryRun: false }, db)).refusals, []);
      await put(item.relative, await get(item.relative));
      assert.ok(hits(/Keep (survivor\d+)/u.exec(item.survivor)![1]!).length);
      assert.equal(hits(item.needle).length, 0);
    });
    await check("unavailable index cannot settle a legacy forget receipt", async () => {
      const item = await fixture({ shared: true });
      await item.run();
      const report = await forget({ sessionIds: [item.sessionID], dryRun: false }, null);
      assert.ok(report.refusals.some(refusal => refusal.includes("derived index (unavailable)")));
      assert.ok(db.prepare("SELECT 1 FROM memory_index_chunks WHERE path = ?").get(item.relative));
      assert.equal(hits(item.needle).length, 0);
      assert.ok(!(await get(item.relative)).includes(item.needle));
      assert.deepEqual((await forget({ sessionIds: [item.sessionID], dryRun: false }, db)).refusals, []);
      await put(item.relative, await get(item.relative));
      assert.ok(hits(/Keep (survivor\d+)/u.exec(item.survivor)![1]!).length);
    });
    await check("ambiguous preimage stops the entire entry before writing", async () => {
      const item = await fixture();
      await kv(state.DREAMING_MEMORY_BACKUP_NAMESPACE, "ambiguous", { content: item.original });
      await assert.rejects(item.run(), /LEGACY_PREIMAGE_COPY_UNRESOLVED/u);
      assert.equal(await get(item.relative), item.original);
      await state.deleteMemoryCoreWorkspaceEntry({ namespace: state.DREAMING_MEMORY_BACKUP_NAMESPACE, workspaceDir: home, key: "ambiguous" });
    });
    await check("versionless promoted text stops the entire entry before writing", async () => {
      const item = await fixture();
      await put("MEMORY.md", `<!-- openclaw-memory-promotion:memory:${item.relative}:1:8 -->\n- Historical summary.\n`, false);
      await assert.rejects(item.run(), /LEGACY_DERIVED_COPY_UNRESOLVED/u);
      assert.equal(await get(item.relative), item.original);
      await rm(path.join(home, "MEMORY.md"));
    });
    await check("different archive generation never gets silently adopted", async () => {
      const item = await fixture({ archive: true });
      await put(`archive/${item.relative}`, item.original + "Changed externally.\n", false);
      await assert.rejects(item.run(), /LEGACY_COPY_VERSION_CONFLICT/u);
      assert.equal(await get(item.relative), item.original);
    });
    await check("file hash drift and duplicate old blocks stop before journaling", async () => {
      const item = await fixture();
      await put(item.relative, item.original + item.original, false);
      await assert.rejects(item.run(), /LEGACY_FILE_CHANGED/u);
      await assert.rejects(migrateLegacyFlush({ home, db, hostDB, request: { ...item.request,
        expectedFileHash: legacyHash(item.original + item.original) } }), /LEGACY_BLOCK_CHANGED/u);
    });
    await check("two concurrent requests share durable identity and complete once", async () => {
      const item = await fixture();
      const results = await Promise.all([item.run(), item.run()]);
      assert.equal(results.filter(result => result.changed).length, 1);
      assert.equal(listMemoryEntryOrigins({ agentId: "main", entryKeys: [item.entryID] }).length, 1);
    });
    await check("pre-existing session tombstone rejects initial migration", async () => {
      const item = await fixture();
      recordMemorySessionTombstones({ agentId: "main", sessionIds: [item.sessionID] });
      await assert.rejects(item.run(), /LEGACY_FORGOTTEN/u);
      assert.equal(await get(item.relative), item.original);
    });
    for (const spelling of sourceSpellings.slice(1)) {
      for (const kind of ["file", "projection", "preimage"] as const) {
        const namespace = kind === "projection" ? state.SHORT_TERM_RECALL_NAMESPACE : state.DREAMING_MEMORY_BACKUP_NAMESPACE;
        const expected = kind === "file" ? /LEGACY_DERIVED_COPY_UNRESOLVED/u : kind === "projection" ?
          /LEGACY_DERIVED_PROJECTION_UNRESOLVED/u : /LEGACY_PREIMAGE_COPY_UNRESOLVED/u;
        for (const stage of ["before", "origins"] as const) {
          await check(`${spelling} derived ${kind} at ${stage} cannot bypass migration or forget evidence`, async () => {
            const item = await fixture({ shared: true });
            const relative = "memory/2026-11-18.md";
            const content = `## Independent note\nKeep unrelated text. Source: ${sourceReference(item.relative, spelling)}:1:8\n`;
            const key = `path_spelling_${spelling}_${kind}_${stage}`;
            const value = kind === "projection" ? { ...recallProjection(item, key), path: relative, snippet: content } :
              { createdAt: new Date(now).toISOString(), content, contentHash: legacyHash(content) };
            const install = () => kind === "file" ? put(relative, content, false) : kv(namespace, key, value);
            const cleanup = () => kind === "file" ? rm(path.join(home, relative), { force: true }) :
              state.deleteMemoryCoreWorkspaceEntry({ namespace, workspaceDir: home, key });
            try {
              if (stage === "before") await install();
              await assert.rejects(item.run(async current => { if (stage === "origins" && current === stage) await install(); }), expected);
              if (stage === "before") {
                assert.equal(await get(item.relative), item.original);
                assert.ok(!listLegacyFlushJournals(home).some(row => row.entryID === item.entryID));
              } else {
                const report = await forget({ sessionIds: [item.sessionID], dryRun: false }, db);
                assert.ok(report.refusals.some(refusal => refusal.includes(kind === "file" ? "legacy derived text" :
                  kind === "projection" ? "legacy derived projection" : "legacy consolidation backup")));
                assert.ok(pendingLegacyFlushPaths(home).includes(item.relative));
                assert.ok((await get(item.relative)).endsWith(item.survivor));
                assert.ok(!(await get(item.relative)).includes(item.needle));
                if (kind === "file") assert.equal(readMemorySourceFile(home, relative).ok, false);
              }
              if (kind === "file") assert.equal(await get(relative), content);
              else assert.deepEqual(await readKV(namespace, key), value);
            } finally {
              await cleanup();
              if (listLegacyFlushJournals(home).some(row => row.entryID === item.entryID)) {
                assert.deepEqual((await forget({ sessionIds: [item.sessionID], dryRun: false }, db)).refusals, []);
              }
            }
          });
        }
      }
    }
    await check("journal contains only identities, hashes and archive metadata", () => {
      const serialized = JSON.stringify(listLegacyFlushJournals(home));
      assert.ok(!serialized.includes("legacyneedle")); assert.ok(!serialized.includes("## Outcome"));
      assert.ok(!serialized.includes("Historical summary"));
    });
    console.log(`${passed}/${passed} PASS`);
  } finally { hostDB.close(); db.close(); }
}

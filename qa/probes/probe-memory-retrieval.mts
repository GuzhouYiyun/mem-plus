// bun qa/probes/probe-memory-retrieval.mts
// Exercises the production writer, both retrieval lanes, fusion, public tools and
// snapshot renderer. Host responses are controlled; no running service is touched.
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import path from "node:path";
import type { MemoryTool, RetrievalDeps } from "../../plugin/src/memory-tools.js";
import type { PluginContext } from "../../plugin/src/opencode.js";

const scratch = process.platform === "win32" ? path.join(tmpdir(), "opencode") : tmpdir();
await mkdir(scratch, { recursive: true });
// State workers can reopen SQLite during shutdown. Keep the isolated environment
// for the child's entire lifetime; only the parent removes the fixture.
if (process.argv[2] !== "--child") {
  const temp = await mkdtemp(path.join(scratch, "memory-retrieval-"));
  const config = path.join(temp, "config");
  const state = path.join(config, "opencode", "mem-plus");
  try {
    const child = Bun.spawn([process.execPath, import.meta.path, "--child", temp], {
      stdout: "inherit", stderr: "inherit",
      env: {
        ...process.env, HOME: temp, USERPROFILE: temp,
        XDG_CONFIG_HOME: config, OPENCODE_CONFIG_DIR: path.join(config, "opencode"),
        OPENCLAW_HOME: temp, OPENCLAW_STATE_DIR: state,
        OPENCLAW_CONFIG_PATH: path.join(state, "openclaw.json"),
      },
    });
    assert.equal(await child.exited, 0);
  } finally {
    await rm(temp, { recursive: true, force: true, maxRetries: 5 });
  }
  process.exit(0);
}

const root = path.resolve(process.argv[3]!);
assert.equal(path.dirname(root), scratch);
assert.match(path.basename(root), /^memory-retrieval-\w+$/);
const stateDir = path.join(root, "config", "opencode", "mem-plus");
assert.equal(process.env.OPENCLAW_STATE_DIR, stateDir);
assert.equal(process.env.OPENCLAW_HOME, root);
const { resolveStateLifecycleRuntimeDirectory } = await import("../../src/infra/state-database-coordinator.js");
if (process.platform === "win32") assert.ok(resolveStateLifecycleRuntimeDirectory().startsWith(root + path.sep));
const { resolveOpenClawStateSqlitePath } = await import("../../src/state/openclaw-state-db.paths.js");
const { resolveOpenClawAgentSqlitePath } = await import("../../src/state/openclaw-agent-db.paths.js");
const { memoryHomeDir, projectSlug } = await import("../../plugin/src/paths.js");
assert.equal(resolveOpenClawStateSqlitePath(), path.join(stateDir, "state", "openclaw.sqlite"));
assert.ok(resolveOpenClawAgentSqlitePath({ agentId: "main" }).startsWith(stateDir + path.sep));
assert.equal(memoryHomeDir(), path.join(stateDir, "workspace"));
const { closeOpenClawAgentDatabasesAsync } = await import("../../src/state/openclaw-agent-db.js");
const { closeOpenClawStateDatabaseAsync } = await import("../../src/state/openclaw-state-db.js");
const { configureMemoryCoreDreamingState } = await import("../../extensions/memory-core/src/dreaming-state.js");
const { createStorageOpenKeyedStore } = await import("../../plugin/src/kv.js");
const { recordMemoryArtifactWriteProvenance } = await import("../../plugin/src/memory-artifact-provenance.js");
const { fuseRankings, indexDocument, listTriggerCandidates, openIndexAt: openIndex, search, searchText, searchVector, storeVector } = await import("../../plugin/src/memory-index.js");
const openIndexAt = (file: string) => {
  assert.equal(path.dirname(path.resolve(file)), root, "index must stay in the probe directory");
  return openIndex(file);
};
const { buildMemoryTools, embedMissing } = await import("../../plugin/src/memory-tools.js");
const { createIndexReconciler } = await import("../../plugin/src/index-reconcile.js");
const { createAutoEmbedScheduler } = await import("../../plugin/src/auto-embed.js");
const { clearSource } = await import("../../plugin/src/memory-index-write.js");
const { startEmbedderRepair, startEmbedderRepairOnce } = await import("../../plugin/src/embedder-repair.js");
const { createRecallIntentGate } = await import("../../plugin/src/recall-intent-embed.js");
const { inspectMemorySource, readMemorySourceFile } = await import("../../plugin/src/memory-source.js");
const { resolveProjectKey } = await import("../../plugin/src/project-key.js");
const { renderSessionSnapshot } = await import("../../plugin/src/snapshot.js");
const { chunkingIdentity, chunkingMetadataKey } = await import("../../plugin/src/memory-chunking.js");
const { reindexFiles } = await import("../../plugin/src/memory-scan.js");
const state = new Map<string, unknown>();
let nextStorageGet: (() => Promise<void>) | undefined;
configureMemoryCoreDreamingState(createStorageOpenKeyedStore({ storage: {
  get: async (key: string) => {
    const checkpoint = nextStorageGet; nextStorageGet = undefined;
    await checkpoint?.(); return state.get(key);
  },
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
const completionDb = openIndexAt(path.join(root, "vector-completion.db"));
assert.ok(completionDb);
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
  const reconcileFile = path.join(home, "memory", "reconcile-shutdown.md");
  await mkdir(path.dirname(reconcileFile), { recursive: true });
  await writeFile(reconcileFile, "# Reconcile shutdown\n\nshutdownreconcileneedle must finish before storage release.\n");
  const lifecycleFailures: string[] = [];
  for (const stage of ["classification"]) {
    const lifecycleDb = openIndexAt(path.join(root, `reconcile-${stage}.db`));
    assert.ok(lifecycleDb);
    const entered = Promise.withResolvers<void>();
    const gate = Promise.withResolvers<void>();
    const hold = async () => { entered.resolve(); await gate.promise; };
    const logs: string[] = [];
    const reconcile = createIndexReconciler({
      db: lifecycleDb, model: "probe", options: { wiki: { enabled: false } },
      log: (message) => { logs.push(message); },
    });
    if (stage === "classification") nextStorageGet = hold;
    const running = reconcile.runNow();
    let stopping: Promise<void> | undefined;
    let stopped = false;
    const deadline = setTimeout(() => entered.reject(new Error(`reconcile ${stage} did not reach gate`)), 5_000);
    try {
      await entered.promise;
      stopping = Promise.resolve(reconcile.dispose()).then(() => { stopped = true; });
      await new Promise<void>(resolve => setImmediate(resolve));
      assert.equal(stopped, false, `${stage}: cleanup returned before pending work finished`);
      gate.resolve();
      await Promise.all([running, stopping, Promise.resolve(reconcile.dispose())]);
      await reconcile.runNow();
      assert.ok(!logs.some(message => message.includes("failed")));
      assert.ok(lifecycleDb.prepare("SELECT COUNT(*) AS n FROM memory_index_chunks").get());
      check(`reconcile shutdown drains ${stage} before storage release`, () => assert.equal(stopped, true));
    } catch (error) {
      lifecycleFailures.push(String(error));
    } finally {
      clearTimeout(deadline);
      nextStorageGet = undefined;
      gate.resolve();
      await Promise.all([running, stopping, Promise.resolve(reconcile.dispose())]);
      lifecycleDb.close();
    }
  }
  assert.deepEqual(lifecycleFailures, []);
  const backgroundFailures: string[] = [];
  const lifecycleText = await readFile(reconcileFile, "utf8");
  {
    const coldDb = openIndexAt(path.join(root, "cold-query.db"));
    assert.ok(coldDb);
    for (const file of [reconcileFile, path.join(home, "memory", "unrelated.md")]) {
      indexDocument({ db: coldDb, file, root: "home", text: lifecycleText,
        bytes: Buffer.byteLength(lifecycleText), mtime: nowMs, model: "probe" });
    }
    let ready = false, notifications = 0;
    const cold = Promise.withResolvers<void>();
    const written = Promise.withResolvers<number>();
    const tools = buildMemoryTools({ db: coldDb, workspaceDir: workspace, model: "probe", log: () => {},
      onQueryEmbedded: () => { notifications++; auto.notifyModelReady(); },
      service: { embed: async (_text: string, _signal: AbortSignal, opts?: { autostart: boolean }) => {
        if (!ready) throw new Error("controlled unavailable model");
        if (opts) assert.equal(opts.autostart, false);
        return [1, 0, 0];
      } } as unknown as RetrievalDeps["service"] });
    const auto = createAutoEmbedScheduler({ enabled: true, debounceMs: 0, cooldownMs: 0, log: () => {},
      serviceReady: async () => { cold.resolve(); return ready; },
      embedMissing: async (budget, signal, paths) => {
        const count = await tools.embedMissing(budget, signal, paths, { autostart: false });
        written.resolve(count); return count;
      } });
    const timeout = setTimeout(() => written.reject(new Error("missing query wakeup")), 5000);
    try {
      auto.schedule("memory/reconcile-shutdown.md"); await cold.promise;
      const tool = tools.tools.find(t => t.name === "memory_search")!;
      await executeTool(tool, { query: "probe", mode: "text" });
      await executeTool(tool, { query: "probe", mode: "hybrid" });
      assert.equal(notifications, 0);
      ready = true;
      await executeTool(tool, { query: "probe", mode: "hybrid" });
      assert.equal(await written.promise, 1);
      check("successful hybrid query wakes only queued new memory", () => {
        assert.equal(notifications, 1);
        assert.deepEqual(coldDb.prepare("SELECT path FROM memory_index_chunks WHERE length(embedding)>0").all()
          .map(row => row.path), ["memory/reconcile-shutdown.md"]);
      });
    } finally { clearTimeout(timeout); await auto.dispose(); coldDb.close(); }
  }
  {
    // Reopen the same index with a fresh workspace scheduler. Only the explicit
    // write can be restored; never manufacture a queue from the full backlog.
    const dbPath = path.join(root, "cold-reload.db");
    const before = openIndexAt(dbPath)!;
    const waiting = Promise.withResolvers<void>();
    const first = createAutoEmbedScheduler({ enabled: true, debounceMs: 0, cooldownMs: 0,
      pending: { db: before, workspaceDir: workspace, model: "probe" },
      serviceReady: async () => false, embedMissing: async () => assert.fail("cold inference"),
      log: message => { if (message.includes("queued until")) waiting.resolve(); } });
    const deadline = setTimeout(() => waiting.reject(new Error("cold queue not reached")), 5000);
    try {
      indexDocument({ db: before, file: reconcileFile, root: "home", text: lifecycleText,
        bytes: Buffer.byteLength(lifecycleText), mtime: nowMs, model: "probe" });
      first.schedule("memory/reconcile-shutdown.md");
      await waiting.promise;
    } finally { clearTimeout(deadline); await first.dispose(); before.close(); }
    const after = openIndexAt(dbPath)!;
    let wakes = 0, passes = 0;
    const done = Promise.withResolvers<readonly string[]>();
    const second = createAutoEmbedScheduler({ enabled: true, debounceMs: 0, cooldownMs: 0,
      pending: { db: after, workspaceDir: workspace, model: "probe" },
      serviceReady: async () => true, log: () => {}, embedMissing: async (_, __, paths) => { passes++; done.resolve(paths); return 0; } });
    const timeout = setTimeout(() => done.reject(new Error("reload lost queued document")), 3000);
    try {
      const tools = buildMemoryTools({ db: after, workspaceDir: workspace, model: "probe", log: () => {},
        service: { embed: async () => [1, 0, 0] } as unknown as RetrievalDeps["service"],
        onQueryEmbedded: () => { wakes++; second.notifyModelReady(); } });
      const search = tools.tools.find(t => t.name === "memory_search")!;
      await executeTool(search, { query: "probe", mode: "vector" });
      assert.deepEqual(await done.promise, ["memory/reconcile-shutdown.md"]);
      check("reload preserves FTS and query wakes the saved document exactly once", () => {
        assert.equal(wakes, 1); assert.equal(passes, 1);
        assert.equal(after.prepare("SELECT 1 FROM memory_index_meta WHERE key GLOB 'mem-plus-pending-embed:*'").get(), undefined);
        assert.ok(after.prepare("SELECT 1 FROM memory_index_chunks WHERE length(embedding)=0").get());
        assert.ok(searchText({ db: after, query: "shutdownreconcileneedle", filters: {}, limit: 8 }).length);
      });
    } finally { clearTimeout(timeout); await second.dispose(); after.close(); }
  }
  {
    const pendingDb = openIndexAt(path.join(root, "bounded-pending.db"))!;
    const logs: string[] = [], sent: string[] = [];
    const make = (workspaceDir = workspace, model = "probe") => createAutoEmbedScheduler({
      enabled: true, maxPaths: 2, debounceMs: 5, cooldownMs: 0, log: m => logs.push(m),
      pending: { db: pendingDb, workspaceDir, model }, serviceReady: async () => true,
      embedMissing: (budget, signal, paths, restored) => embedMissing({ db: pendingDb, workspaceDir, model,
        log: m => logs.push(m), service: { embed: async (text: string) => { sent.push(text); return [1,0]; } } as unknown as RetrievalDeps["service"] },
        budget, signal, paths, { autostart: false }, restored),
    });
    const write = make();
    const markers = () => pendingDb.prepare("SELECT key,value FROM memory_index_meta WHERE key GLOB 'mem-plus-pending-embed:*'").all();
    try {
      for (const name of ["old", "drop", "keep"]) {
        const text = `previous ${name} content\n`.repeat(600) + `\nlatest ${name} fragment`;
        indexDocument({ db: pendingDb, file: path.join(home, `memory/${name}.md`), root: "home", text,
          bytes: text.length, mtime: nowMs, model: "probe" });
        write.schedule(`memory/${name}.md`);
      }
      await write.dispose();
      check("pending metadata is bounded and contains no source text or paths", () => {
        assert.equal(markers().length, 2);
        assert.doesNotMatch(JSON.stringify(markers()), /memory\/|latest|previous|\.md/);
      });
      await make(workspace + "-foreign").dispose();
      await make(workspace, "different").dispose();
      check("another project or model cannot restore the ticket", () => assert.ok(!logs.some(m => m.includes("restored"))));
      const a = make(), b = make();
      try {
        clearSource(pendingDb, "memory/drop.md", "memory");
        assert.equal(markers().length, 1);
        a.notifyModelReady(); b.notifyModelReady();
        await Bun.sleep(60);
        check("two reloads claim only one current fragment; deleted and older fragments stay out", () => {
          assert.equal(markers().length, 0);
          assert.equal(sent.length, 1, JSON.stringify(logs));
          assert.match(sent[0], /latest keep fragment/);
          assert.ok(pendingDb.prepare("SELECT 1 FROM memory_index_chunks WHERE path='memory/keep.md' AND length(embedding)=0").get());
        });
      } finally { await a.dispose(); await b.dispose(); }
      const stale = make();
      stale.schedule("memory/old.md");
      await stale.dispose();
      assert.equal(markers().length, 1);
      pendingDb.exec("UPDATE memory_index_meta SET value='1'||substr(value,instr(value,':')) WHERE key GLOB 'mem-plus-pending-embed:*'");
      logs.length = 0;
      await make().dispose();
      check("expired pending work stays asleep", () => assert.deepEqual(logs, []));
    } finally { await write.dispose(); pendingDb.close(); }
  }
  for (const stage of ["power", "paused-power", "embedding"]) {
    const lifecycleDb = openIndexAt(path.join(root, `auto-embed-${stage}.db`));
    assert.ok(lifecycleDb);
    indexDocument({ db: lifecycleDb, file: reconcileFile, root: "home", text: lifecycleText,
      bytes: Buffer.byteLength(lifecycleText), mtime: nowMs, model: "probe" });
    const entered = Promise.withResolvers<void>();
    const gate = Promise.withResolvers<void>();
    const tasks: Promise<number>[] = [];
    let calls = 0;
    let embedSignal: AbortSignal | undefined;
    const auto = createAutoEmbedScheduler({ enabled: true, debounceMs: 0, cooldownMs: 0, log: () => {},
      pausedOnBattery: async () => {
        if (stage !== "embedding") { entered.resolve(); await gate.promise; }
        return stage === "paused-power";
      },
      embedMissing: (budget, signal, paths) => {
        calls++;
        const pending = embedMissing({ db: lifecycleDb, workspaceDir: workspace, model: "probe", log: () => {},
          service: { embed: async (_text: string, passedSignal?: AbortSignal) => {
            embedSignal = passedSignal; entered.resolve(); await gate.promise; return [1, 0, 0];
          } } as unknown as RetrievalDeps["service"] }, budget, signal, paths);
        tasks.push(pending);
        return pending;
      },
    });
    const deadline = setTimeout(() => entered.reject(new Error(`auto-embed ${stage} did not reach gate`)), 5_000);
    let stopping: Promise<void> | undefined;
    let stopped = false;
    try {
      auto.schedule("memory/reconcile-shutdown.md");
      await entered.promise;
      stopping = Promise.resolve(auto.dispose()).then(() => { stopped = true; });
      await new Promise<void>(resolve => setImmediate(resolve));
      assert.equal(stopped, false, `${stage}: auto-embed cleanup returned before pending work finished`);
      if (stage === "embedding") assert.equal(embedSignal?.aborted, true);
      gate.resolve();
      await Promise.all([stopping, Promise.resolve(auto.dispose())]);
      auto.schedule("memory/reconcile-shutdown.md");
      await new Promise<void>(resolve => setImmediate(resolve));
      assert.equal(calls, stage === "embedding" ? 1 : 0, "closed auto-embed must not start another batch");
      check(`auto-embed shutdown drains ${stage}`, () => assert.equal(stopped, true));
    } catch (error) { backgroundFailures.push(String(error)); }
    finally {
      clearTimeout(deadline); gate.resolve();
      await Promise.resolve(auto.dispose());
      await Promise.all(tasks);
      await stopping;
      lifecycleDb.close();
    }
  }
  for (const stage of ["once", "service-ready", "classification", "embedding"]) {
    const lifecycleDb = openIndexAt(path.join(root, `repair-${stage}.db`));
    assert.ok(lifecycleDb);
    indexDocument({ db: lifecycleDb, file: reconcileFile, root: "home", text: lifecycleText,
      bytes: Buffer.byteLength(lifecycleText), mtime: nowMs, model: "old-probe" });
    const entered = Promise.withResolvers<void>();
    const gate = Promise.withResolvers<void>();
    const controller = new AbortController();
    const hold = async () => { entered.resolve(); await gate.promise; };
    let calls = 0;
    let embedSignal: AbortSignal | undefined;
    const retrieval = buildMemoryTools({ db: lifecycleDb, workspaceDir: workspace, model: "probe",
      options: { wiki: { enabled: false } }, log: () => {},
      service: { embed: async (_text: string, passedSignal?: AbortSignal) => {
        calls++; embedSignal = passedSignal;
        if (stage === "once" || stage === "embedding") {
          await hold();
          if (passedSignal?.aborted) throw passedSignal.reason;
        }
        return [1, 0, 0];
      } } as unknown as RetrievalDeps["service"] });
    const params = { db: lifecycleDb, retrieval, embedderId: "probe", signal: controller.signal,
      serviceReady: async () => { if (stage === "service-ready") await hold(); return true; }, log: () => {} };
    if (stage === "classification") nextStorageGet = hold;
    const once = stage === "once" ? startEmbedderRepairOnce(params) : undefined;
    const pending = startEmbedderRepair(params);
    const outcome = pending.then(value => ({ value, error: undefined }), error => ({ value: undefined, error }));
    const deadline = setTimeout(() => entered.reject(new Error(`repair ${stage} did not reach gate`)), 5_000);
    try {
      await entered.promise;
      assert.equal(startEmbedderRepair(params), pending, "repair callers must join the active task");
      if (stage === "once") assert.ok(once, "automatic repair must expose its completion to cleanup");
      controller.abort();
      if (embedSignal) assert.equal(embedSignal.aborted, true, "repair must pass its owner's cancellation to embedding");
      let stopped = false;
      void outcome.then(() => { stopped = true; });
      await new Promise<void>(resolve => setImmediate(resolve));
      assert.equal(stopped, false, "repair must finish pending work before storage release");
      gate.resolve();
      const result = await outcome;
      if (result.error !== undefined) assert.equal(result.error, controller.signal.reason);
      else assert.equal(result.value?.status, "stalled", "canceled repair must not enter another round");
      assert.equal(calls, stage === "once" || stage === "embedding" ? 1 : 0,
        "canceled repair must not enter another embedding request");
      check(`repair shutdown drains ${stage} and stops further work`, () =>
        assert.ok(result.error === controller.signal.reason || result.value?.status === "stalled"));
    } catch (error) { backgroundFailures.push(String(error)); }
    finally {
      clearTimeout(deadline); nextStorageGet = undefined; gate.resolve();
      await outcome;
      lifecycleDb.close();
    }
  }
  {
    const lifecycleDb = openIndexAt(path.join(root, "auto-embed-power-single-flight.db"));
    assert.ok(lifecycleDb);
    const secondFile = path.join(home, "memory", "auto-second.md");
    await writeFile(secondFile, "# Second auto-embed document\n\nautosingleflightneedle\n");
    for (const file of [reconcileFile, secondFile]) {
      const text = await readFile(file, "utf8");
      indexDocument({ db: lifecycleDb, file, root: "home", text, bytes: Buffer.byteLength(text), mtime: nowMs, model: "probe" });
    }
    const entered = Promise.withResolvers<void>();
    const gate = Promise.withResolvers<void>();
    const embedded = Promise.withResolvers<void>();
    let powerChecks = 0;
    let calls = 0;
    const auto = createAutoEmbedScheduler({ enabled: true, debounceMs: 0, cooldownMs: 0, log: () => {},
      pausedOnBattery: async () => { powerChecks++; entered.resolve(); await gate.promise; return false; },
      embedMissing: (budget, signal, paths) => embedMissing({ db: lifecycleDb, workspaceDir: workspace,
        model: "probe", log: () => {}, service: { embed: async () => {
          if (++calls === 2) embedded.resolve();
          return [1, 0, 0];
        } } as unknown as RetrievalDeps["service"] }, budget, signal, paths),
    });
    const deadline = setTimeout(() => { entered.reject(new Error("power preflight did not start"));
      embedded.reject(new Error("queued auto-embed documents were not drained")); }, 5_000);
    try {
      auto.schedule("memory/reconcile-shutdown.md");
      await entered.promise;
      auto.schedule("memory/auto-second.md");
      await Bun.sleep(5);
      assert.equal(powerChecks, 1, "power preflight must belong to the single-flight pass");
      gate.resolve(); await embedded.promise;
      await Bun.sleep(5);
      assert.equal(powerChecks, 1, "the pass must not rescan paths already captured after preflight");
      await auto.dispose();
      assert.equal(calls, 2);
      check("auto-embed preserves documents queued during its single-flight power check", () =>
        assert.equal((lifecycleDb.prepare("SELECT COUNT(*) AS n FROM memory_index_chunks WHERE length(embedding) > 0").get() as { n: number }).n, 2));
    } finally {
      clearTimeout(deadline); gate.resolve(); await auto.dispose();
      lifecycleDb.close(); await rm(secondFile);
    }
  }
  {
    const lifecycleDb = openIndexAt(path.join(root, "repair-owner.db"));
    assert.ok(lifecycleDb);
    indexDocument({ db: lifecycleDb, file: reconcileFile, root: "home", text: lifecycleText,
      bytes: Buffer.byteLength(lifecycleText), mtime: nowMs, model: "old-probe" });
    const entered = Promise.withResolvers<void>();
    const gate = Promise.withResolvers<void>();
    const owner = new AbortController();
    const joiner = new AbortController();
    let passedSignal: AbortSignal | undefined;
    const retrieval = buildMemoryTools({ db: lifecycleDb, workspaceDir: workspace, model: "probe",
      options: { wiki: { enabled: false } }, log: () => {}, service: { embed: async (_text: string, signal?: AbortSignal) => {
        passedSignal = signal; entered.resolve(); await gate.promise; return [1, 0, 0];
      } } as unknown as RetrievalDeps["service"] });
    const params = { db: lifecycleDb, retrieval, embedderId: "probe", signal: owner.signal,
      serviceReady: async () => true, log: () => {} };
    const pending = startEmbedderRepair(params);
    assert.ok(pending, "repair must expose its completion to cleanup");
    const deadline = setTimeout(() => entered.reject(new Error("owned repair did not reach embedding")), 5_000);
    try {
      await entered.promise;
      const joined = startEmbedderRepair({ ...params, signal: joiner.signal });
      assert.equal(joined, pending);
      joiner.abort();
      assert.equal(passedSignal, owner.signal);
      assert.equal(passedSignal?.aborted, false, "joining window cannot cancel another owner's repair");
      gate.resolve();
      const result = await joined;
      check("repair preserves its owner across joining-window shutdown and finishes normally", () => assert.equal(result.status, "done"));
      const next = await startEmbedderRepair(params);
      check("settled repair releases process single-flight for the next clean pass", () => assert.equal(next.status, "clean"));
      lifecycleDb.prepare("UPDATE memory_index_chunks SET embedding = x''").run();
      const failure = new Error("controlled repair service unavailable");
      const failing = buildMemoryTools({ db: lifecycleDb, workspaceDir: workspace, model: "probe",
        options: { wiki: { enabled: false } }, log: () => {},
        service: { embed: async () => { throw failure; } } as unknown as RetrievalDeps["service"] });
      const failedRepair = await startEmbedderRepair({ ...params, retrieval: failing });
      assert.equal((lifecycleDb.prepare("SELECT COUNT(*) AS n FROM memory_index_chunks WHERE length(embedding) = 0").get() as { n: number }).n, 1);
      const recovered = await startEmbedderRepair(params);
      check("repair preserves service failures and releases single-flight after failure", () => {
        assert.equal(failedRepair.status, "stalled"); assert.equal(recovered.status, "done");
      });
    } finally {
      clearTimeout(deadline); gate.resolve(); await pending.catch(() => {}); lifecycleDb.close();
    }
  }
  {
    const lifecycleDb = openIndexAt(path.join(root, "repair-joined-owner.db"));
    assert.ok(lifecycleDb);
    indexDocument({ db: lifecycleDb, file: reconcileFile, root: "home", text: lifecycleText,
      bytes: Buffer.byteLength(lifecycleText), mtime: nowMs, model: "old-probe" });
    const entered = Promise.withResolvers<void>();
    const gate = Promise.withResolvers<void>();
    const owner = new AbortController();
    const joiner = new AbortController();
    const retrieval = buildMemoryTools({ db: lifecycleDb, workspaceDir: workspace, model: "probe",
      options: { wiki: { enabled: false } }, log: () => {}, service: { embed: async () => {
        entered.resolve(); await gate.promise; return [1, 0, 0];
      } } as unknown as RetrievalDeps["service"] });
    const params = { db: lifecycleDb, retrieval, embedderId: "probe", signal: owner.signal,
      serviceReady: async () => true, log: () => {} };
    const pending = startEmbedderRepair(params);
    const joined = startEmbedderRepairOnce({ ...params, signal: joiner.signal });
    assert.equal(joined, pending);
    const deadline = setTimeout(() => entered.reject(new Error("joined repair did not reach embedding")), 5_000);
    try {
      await entered.promise;
      joiner.abort(); gate.resolve();
      assert.equal((await pending).status, "done");
      check("joining auto-repair cancellation does not release the active automatic-start guard", () =>
        assert.equal(startEmbedderRepairOnce(params), undefined));
    } finally {
      clearTimeout(deadline); gate.resolve(); await pending.catch(() => {}); lifecycleDb.close();
    }
  }
  {
    const entered = Promise.withResolvers<void>();
    const disconnected = Promise.withResolvers<void>();
    let requests = 0;
    const server = createServer((request, response) => {
      if (request.url === "/health") {
        response.setHeader("content-type", "application/json");
        response.end(JSON.stringify({ ok: true, service: "mem-plus", loaded: { embed: true } }));
        return;
      }
      requests++;
      entered.resolve();
      response.on("close", () => disconnected.resolve());
    });
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", resolve);
    });
    const address = server.address();
    assert.ok(address && typeof address === "object");
    const gate = createRecallIntentGate({
      service: { url: `http://127.0.0.1:${address.port}`, pauseOnBattery: false } as never,
      embedModelPath: "probe-model.gguf",
      log: () => {},
      preparation: { debounceMs: 0, cooldownMs: 0 },
    });
    try {
      const warming = gate.prepare();
      await entered.promise;
      await gate.dispose();
      await disconnected.promise;
      assert.equal(await warming, false);
      assert.equal(await gate.prepare(), false);
      assert.equal(await gate.evaluate("recall probe"), false);
      check("recall-intent disposal aborts and drains exemplar embedding", () => assert.equal(requests, 1));
    } finally {
      await gate.dispose();
      server.closeAllConnections();
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  }
  await rm(reconcileFile);
  assert.deepEqual(backgroundFailures, []);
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
  {
    const chunkId = text[0]!.chunkId;
    const readBlob = () => (db.prepare("SELECT embedding FROM memory_index_chunks WHERE id = ?")
      .get(chunkId) as { embedding: Uint8Array }).embedding;
    const original = Buffer.from(readBlob());
    const replace = db.prepare("UPDATE memory_index_chunks SET embedding = ? WHERE id = ?");
    const failures: string[] = [];
    const verify = (name: string, test: () => void) => {
      try { check(name, test); } catch (error) { failures.push(`${name}: ${error}`); }
    };
    try {
      verify("storeVector rejects zero vectors without overwriting a valid embedding", () => {
        assert.throws(() => storeVector({ db, chunkId, model: "probe", vector: [0, 0, 0] }));
        assert.deepEqual(Buffer.from(readBlob()), original);
      });
      const nonfinite = Buffer.from(original);
      nonfinite.writeDoubleLE(NaN, 8);
      for (const [name, blob] of [
        ["truncated", original.subarray(0, -1)], ["nonfinite", nonfinite], ["zero", Buffer.alloc(original.length)],
        ["shorter", original.subarray(0, -8)], ["longer", Buffer.concat([original, Buffer.alloc(8)])],
      ] as const) {
        replace.run(blob, chunkId);
        verify(`${name} BLOB cannot produce a vector hit`, () => {
          const hits = searchVector({ ...shared, query: [1, 0, 0], model: "probe" });
          assert.ok(!hits.some(hit => hit.chunkId === chunkId));
        });
      }
    } finally { replace.run(original, chunkId); }
    for (const queryVector of [[0, 0, 0], [1, NaN, 0], []]) {
      let calls = 0, wakes = 0;
      const tools = buildMemoryTools({ db, workspaceDir: workspace, model: "probe", log: () => {},
        service: { embed: async () => { calls++; return queryVector; } } as unknown as RetrievalDeps["service"],
        onQueryEmbedded: () => { wakes++; } });
      const tool = tools.tools.find(t => t.name === "memory_search")!;
      const result = await executeTool(tool, { query: "quartzprobe", mode: "hybrid" });
      verify(`invalid query [${queryVector}] falls back to text without waking auto-embed`, () => {
        assert.ok(calls > 0);
        assert.equal(wakes, 0);
        assert.equal((result.metadata as { mode?: string }).mode, "text");
        assert.match(result.content, /quartzprobe source evidence/);
      });
    }
    assert.deepEqual(failures, []);
  }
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
  const calibrationText = { ...text[0]!, chunkId: "calibration-valid", path: "calibration-valid.md",
    score: 0.4, textScore: 0.4, projectKey: key };
  const calibrationVector = { ...vector[0]!, chunkId: "calibration-valid", path: "calibration-valid.md", score: 0.5 };
  const calibratedWithoutInvalid = await fuseRankings({
    text: [calibrationText], vector: [calibrationVector], limit: 8, activeProjectKeys: [key], nowMs,
  });
  const calibratedWithInvalid = await fuseRankings({
    text: [calibrationText, { ...calibrationText, chunkId: "calibration-invalid", path: "calibration-invalid.md",
      score: 0.99, textScore: 0.99, projectKey: "!invalid-project-annotation" }],
    vector: [calibrationVector], limit: 8, activeProjectKeys: [key], nowMs,
  });
  check("invalid project annotations cannot change query-level keyword calibration", () => {
    assert.equal(calibratedWithInvalid.find(hit => hit.path === "calibration-valid.md")?.score,
      calibratedWithoutInvalid.find(hit => hit.path === "calibration-valid.md")?.score);
    assert.ok(calibratedWithInvalid.every(hit => hit.path !== "calibration-invalid.md"));
  });
  const completionTarget = `memory/${slug}/2026-11-20-vector-completion-target.md`;
  const completionText = "# Completion target\n\nneedlecompletion is the uniquely relevant source.\n";
  for (let index = 0; index < 201; index++) {
    const target = index === 200;
    const relativePath = target
      ? completionTarget
      : `memory/${slug}/2026-11-20-vector-competitor-${String(index).padStart(3, "0")}.md`;
    const text = target ? completionText : `# Competitor ${index}\n\nUnrelated passage ${index} for vector ranking.\n`;
    const file = path.join(home, relativePath);
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, text);
    indexDocument({ db: completionDb, file, root: "home", text, bytes: Buffer.byteLength(text),
      mtime: nowMs, model: "probe" });
    const chunk = completionDb.prepare("SELECT id FROM memory_index_chunks WHERE path = ?").get(relativePath) as { id: string };
    const similarity = target ? 0.49 : 0.6 + index * 0.0005;
    storeVector({ db: completionDb, chunkId: chunk.id, model: "probe",
      vector: [similarity, Math.sqrt(1 - similarity * similarity), 0] });
  }
  const completed = await search({ db: completionDb, filters, currentProject: slug, query: "needlecompletion",
    mode: "hybrid", model: "probe", queryVector: [1, 0, 0], limit: 8, activeProjectKeys: [key], nowMs });
  check("hybrid completes keyword candidates outside vector top-K without losing real source lines", () => {
    const hit = completed.find(candidate => candidate.path === completionTarget);
    assert.ok(hit);
    assert.equal(hit.vectorScore, 0.49);
    assert.ok(hit.textScore! > 0);
    assert.ok(hit.startLine > 0 && hit.endLine >= hit.startLine);
    const sourceLines = completionText.split("\n");
    assert.ok(sourceLines.slice(hit.startLine - 1, hit.endLine).join("\n").includes("needlecompletion"));
  });
  const snippet = await fuseRankings({ text: [{ ...text[0]!, snippet: "keyword excerpt" }],
    vector: [{ ...vector[0]!, snippet: "vector excerpt" }], limit: 1, activeProjectKeys: [key], nowMs });
  check("fusion returns the upstream-selected snippet", () => assert.equal(snippet[0]!.snippet, "keyword excerpt"));
  const fragments = ["first", "second"].map((id, i) => ({ ...vector[0]!, chunkId: id,
    snippet: id, score: 0.95 - i * 0.1, vectorScore: 0.95 - i * 0.1 }));
  const sameLine = await fuseRankings({ text: [], vector: fragments, limit: 2, nowMs });
  check("same-line fragments keep their own chunk identity through fusion", () => {
    assert.deepEqual(sameLine.map(h => [h.snippet, h.chunkId]), [["first", "first"], ["second", "second"]]);
  });
  const lexicalFragment = await fuseRankings({ text: [{ ...fragments[0]!, textScore: 0.1, score: 0.1 }],
    vector: [{ ...fragments[1]!, score: 0.2, vectorScore: 0.2 }], limit: 2, nowMs });
  check("a sibling on the same line cannot borrow keyword fallback", () => {
    assert.deepEqual(lexicalFragment.map(h => h.chunkId), ["first"]);
  });
  const historyFile = `memory/${slug}/2020-08-01.md`;
  const historical = "Historical evaluation fixture and annotations";
  indexDocument({ db: completionDb, file: path.join(home, historyFile), root: "home", text: historical,
    bytes: historical.length, mtime: nowMs, model: "probe" });
  const historyId = completionDb.prepare("SELECT id FROM memory_index_chunks WHERE path=?").get(historyFile) as { id: string };
  storeVector({ db: completionDb, chunkId: historyId.id, model: "probe", vector: [1, 0, 0] });
  const historyQuery = { db: completionDb, filters, currentProject: slug, query: "semanticparaphrase",
    mode: "hybrid" as const, model: "probe", queryVector: [1, 0, 0], limit: 5, nowMs };
  const ordinary = await search(historyQuery);
  const explicitHistory = await search({ ...historyQuery, explicitHistory: true });
  check("explicit hybrid search retains a strong older semantic match without changing automatic ranking", () => {
    assert.equal(ordinary.length, 5);
    assert.ok(!ordinary.some(h => h.path === historyFile));
    assert.deepEqual(explicitHistory.slice(0, 4), ordinary.slice(0, 4));
    assert.equal(explicitHistory[4]?.chunkId, historyId.id);
    assert.ok(explicitHistory[4]!.score < 0.35);
  });
  const oneHistory = await search({ ...historyQuery, explicitHistory: true, limit: 1 });
  check("one result preserves the original winner", () => assert.deepEqual(oneHistory, ordinary.slice(0, 1)));
  const completedBackfill = await fuseRankings({
    text: [{ ...text[0]!, chunkId: "completed-backfill", path: "completed-backfill.md", score: 0.3,
      textScore: 0.3, snippet: "unrelated rare keyword" }],
    vector: [
      { ...vector[0]!, chunkId: "vector-window", path: "vector-window.md", score: 0.9 },
      { ...text[0]!, chunkId: "completed-backfill", path: "completed-backfill.md", score: 0.01 },
    ],
    vectorCandidates: [{ ...vector[0]!, chunkId: "vector-window", path: "vector-window.md", score: 0.9 }],
    limit: 2, activeProjectKeys: [key], nowMs,
  });
  check("completed vector scores retain lexical spare-capacity eligibility", () => {
    assert.ok(completedBackfill.some(hit => hit.path === "completed-backfill.md"));
  });
  const zeroScoreBackfill = await fuseRankings({
    text: [{ ...text[0]!, chunkId: "zero-score-backfill", path: "zero-score-backfill.md", score: 0.3,
      textScore: 0.3, snippet: "unrelated rare keyword" }],
    vector: [
      { ...vector[0]!, chunkId: "strict-vector-window", path: "strict-vector-window.md", score: 0.9 },
      { ...vector[0]!, chunkId: "zero-score-backfill", path: "zero-score-backfill.md", score: 0 },
    ],
    limit: 2, activeProjectKeys: [key], nowMs,
  });
  check("zero-similarity vector hits retain upstream lexical fallback eligibility", () => {
    assert.ok(zeroScoreBackfill.some(hit => hit.path === "zero-score-backfill.md"));
  });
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
  const { formatMemoryDreamingDay } = await import("../../extensions/memory-core/src/capture/day.js");
  const sessionActivity = nowMs - 10 * 86_400_000;
  const answerDay = formatMemoryDreamingDay(sessionActivity - 10 * 86_400_000);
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
    assert.equal(hit.source, "memory"); assert.equal(hit.day, answerDay);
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
    assert.ok(hit.score < 0.35, "pre-decay eligibility must retain the aged lexical candidate");
  });
  const recentDateScope = await search({ ...timingOptions,
    filters: { ...timingOptions.filters, since: "2026-11-01" } });
  const creationDateScope = await search({ ...timingOptions,
    filters: { ...timingOptions.filters, since: "2026-09-01", until: "2026-09-01" } });
  const answerDateScope = await search({ ...timingOptions,
    filters: { ...timingOptions.filters, since: answerDay, until: answerDay } });
  check("snapshot activity controls decay but date filters follow message time, not the filename", () => {
    assert.deepEqual(recentDateScope, []);
    assert.ok(!creationDateScope.some(hit => hit.snippet.includes("timingprobe")));
    assert.ok(answerDateScope.some(hit => hit.path === timingPath && hit.snippet.includes("timingprobe")));
    assert.ok(answerDateScope.every(hit => hit.source === "memory" && hit.day === answerDay));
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
  const toolText = await search({ ...shared, query: "TOOL_OUTPUT_MUST_NOT_RETURN", mode: "text", model: "probe" });
  check("snapshot tool output stays in the file but never enters keyword retrieval", () => {
    assert.ok(snapshot.includes("TOOL_OUTPUT_MUST_NOT_RETURN"));
    assert.deepEqual(toolText, []);
    const rows = db.prepare("SELECT text FROM memory_index_chunks WHERE path = ?").all(snapshotPath) as { text: string }[];
    assert.ok(rows.every(row => !row.text.includes("TOOL_OUTPUT_MUST_NOT_RETURN")));
  });
  const projectionProject = "snapshot-projection";
  const projectionPath = `memory/${projectionProject}/2026-09-01-tools.md`;
  const projectionMessages = [
    { id: "msg_projection_user", type: "user", time: { created: nowMs },
      text: "userprose Keep the original question.\n\n### tool `user-example`\n\n```\nuserexample remains prose\n```",
      files: [{ name: "attachmentprobe.txt", mime: "text/plain" }] },
    { id: "msg_projection_tools", type: "assistant", time: { created: nowMs + 1 }, content: [
      { type: "text", text: "Before the command.\n\n~~~~markdown\n### tool `quoted-example`\n\n## 2026-11-20T00:00:00.000Z · user\n\n```\nquotedexample remains prose\n```\n~~~~\n\n```ts\nconst assistantcodeprobe = 512;\n```\n\n> ### tool `quote-example`\n>\n> ```\n> blockquoteprobe remains prose\n> ```\n\n- Example:\n  ### tool `list-example`\n\n  ```\n  listprobe remains prose\n  ```" },
      { type: "tool", name: "probe", state: { input: { query: "toolinputprobe", note: "<!-- importance: 10 -->" },
        content: [{ text: "tooloutputprobe llama-server 512 token log\n".repeat(80) }] } },
      { type: "tool", name: "empty-tool", state: {} },
    ] },
    { id: "msg_projection_toolonly", type: "assistant", time: { created: nowMs + 2 }, content: [
      { type: "tool", name: "probe", state: { input: { query: "toolonlyinputprobe" },
        content: [{ text: "toolonlyoutputprobe" }] } },
    ] },
    { id: "msg_projection_answer", type: "assistant", time: { created: nowMs + 2 }, content: [
      { type: "text", text: "projectionanswer llama-server uses a 512 token limit.\n".repeat(70) },
    ] },
    { id: "msg_projection_finaltool", type: "assistant", time: { created: nowMs + 3 }, content: [
      { type: "tool", name: "empty-final-tool", state: {} },
    ] },
  ];
  const projectionSnapshot = renderSessionSnapshot({ session: { id: "ses_projection", title: "Projection", time: { created: sessionCreated } },
    messages: projectionMessages, workspaceDir: workspace });
  await put(projectionPath, projectionSnapshot, sessionActivity);
  const projectionOptions = { db, filters: { corpus: "memory" as const, project: projectionProject },
    model: "probe", queryVector: [1, 0, 0], limit: 25, nowMs };
  const projected = await search({ ...projectionOptions, query: "projectionanswer", mode: "hybrid" });
  const projectedVector = await search({ ...projectionOptions, query: "tooloutputprobe", mode: "vector" });
  check("projection excludes tool input and output from both lanes while preserving source spans", () => {
    assert.ok(projected.length > 0 && projectedVector.length > 0);
    assert.ok(projected.some(hit => hit.snippet.length === 600), "Exercise the production snippet cutoff");
    const sourceLines = projectionSnapshot.split("\n");
    for (const hit of [...projected, ...projectedVector]) {
      assert.doesNotMatch(hit.snippet, /toolinputprobe|tooloutputprobe|importance: 10/);
      assert.equal(hit.importance, undefined);
      assert.equal(hit.provenance?.originClass, "agent");
      assert.equal(hit.source, "memory"); assert.equal(hit.day, hit.startLine === 1 ? null : formatMemoryDreamingDay(nowMs));
      assert.ok(sourceLines.slice(hit.startLine - 1, hit.endLine).join("\n").includes(hit.snippet),
        `Projected snippet must occur inside its original source span: ${hit.startLine}-${hit.endLine}`);
    }
    assert.ok(projected.some(hit => hit.startLine > sourceLines.indexOf("tooloutputprobe llama-server 512 token log")));
  });
  check("projected chunks never stitch prose across an omitted tool range", () => {
    const firstToolLine = projectionSnapshot.split("\n").indexOf("### tool `probe`") + 1;
    const rows = db.prepare("SELECT start_line,end_line FROM memory_index_chunks WHERE source='memory' AND path=?")
      .all(projectionPath) as { start_line: number; end_line: number }[];
    assert.ok(rows.every(row => row.end_line < firstToolLine || row.start_line > firstToolLine));
  });
  check("tool-only messages leave no empty message headers or separator-only candidates", () => {
    const rows = db.prepare("SELECT text FROM memory_index_chunks WHERE source='memory' AND path=?")
      .all(projectionPath) as { text: string }[];
    assert.ok(rows.every(row => !/msg_projection_toolonly|msg_projection_finaltool|toolonlyinputprobe|toolonlyoutputprobe/.test(row.text)));
    assert.ok(rows.every(row => row.text.trim() !== "---"));
    assert.ok(projectionSnapshot.includes("msg_projection_toolonly"));
  });
  const projectedUntimed = await search({ ...projectionOptions, query: "projectionanswer", mode: "hybrid", halfLifeDays: 1e12 });
  check("projected snapshot keeps source hash, activity time and retained message evidence", () => {
    const stored = db.prepare("SELECT hash, size, mtime FROM memory_index_sources WHERE path = ? AND source = 'memory'").get(projectionPath) as any;
    assert.equal(stored.hash, createHash("sha256").update(projectionSnapshot).digest("hex"));
    assert.equal(stored.size, Buffer.byteLength(projectionSnapshot)); assert.equal(stored.mtime, sessionActivity);
    const hit = projected.find(item => item.startLine > 1)!;
    const control = projectedUntimed.find(item => item.chunkId === hit.chunkId)!;
    assert.ok(Math.abs(hit.score / control.score - 2 ** (-10 / 30)) < 1e-9);
    for (const query of ["userprose", "userexample", "quotedexample", "assistantcodeprobe", "blockquoteprobe", "listprobe", "attachmentprobe", "projectionanswer"]) {
      assert.ok(searchText({ ...projectionOptions, query }).length > 0, query);
    }
  });
  assert.equal(await readFile(path.join(home, projectionPath), "utf8"), projectionSnapshot);
  await recordMemoryArtifactWriteProvenance({ workspaceDir: home, relativePath: projectionPath,
    contentBefore: "", contentAfter: projectionSnapshot, originClass: "agent", observedAt: nowMs, sessionId: "ses_projection" });
  const projectedFile = readMemorySourceFile(home, projectionPath);
  assert.ok(projectedFile.ok);
  const answerLine = projectedFile.lines.findIndex(line => line.startsWith("projectionanswer")) + 1;
  const answerHit = projected.find(hit => hit.startLine <= answerLine && hit.endLine >= answerLine)!;
  assert.ok(answerHit);
  const sourceInspection = await inspectMemorySource({ home, relativePath: projectionPath, file: projectedFile,
    from: answerLine, count: 1, readSession: async sessionID => {
      assert.equal(sessionID, "ses_projection"); return projectionMessages;
    } });
  check("a projected answer still resolves to the original file and real host message", () => {
    const source = sourceInspection.metadata as any;
    assert.equal(source.writer.hashMatches, true);
    assert.equal(source.history.messages.length, 1);
    assert.equal(source.history.messages[0].messageID, "msg_projection_answer");
    assert.equal(source.history.messages[0].matchedBy, "message-id");
    assert.match(source.history.messages[0].text, /^projectionanswer/);
  });
  const projectionFile = path.join(home, projectionPath);
  const projectionInfo = await stat(projectionFile);
  const scanFiles = [{ file: projectionFile, root: "home" as const, project: projectionProject,
    bytes: projectionInfo.size, mtime: Math.trunc(projectionInfo.mtimeMs) }];
  // Use a separate DB: reindexFiles prunes sources absent from its complete inventory.
  let refreshDb = openIndexAt(path.join(root, "refresh.db"))!;
  try {
    const scan = () => reindexFiles({ db: refreshDb, files: scanFiles, root: "home", model: "probe" });
    await scan();
    const beforeRefresh = refreshDb.prepare("SELECT id FROM memory_index_chunks ORDER BY id").all();
    const vectorId = (beforeRefresh[0] as { id: string }).id;
    storeVector({ db: refreshDb, chunkId: vectorId, model: "probe", vector: [1, 0, 0] });
    refreshDb.prepare("UPDATE memory_index_meta SET value = 'old-version' WHERE key = ?")
      .run(chunkingMetadataKey("memory", projectionPath));
    const refreshed = await scan();
    const skipped = await scan();
    check("unchanged files rebuild once for a stale projection identity and retain unchanged vectors", () => {
      assert.equal(refreshed.indexed, 1); assert.equal(skipped.skipped, 1);
      assert.deepEqual(refreshDb.prepare("SELECT id FROM memory_index_chunks ORDER BY id").all(), beforeRefresh);
      assert.equal((refreshDb.prepare("SELECT length(embedding) AS n FROM memory_index_chunks WHERE id = ?").get(vectorId) as any).n, 24);
      assert.equal((refreshDb.prepare("SELECT value FROM memory_index_meta WHERE key = ?")
        .get(chunkingMetadataKey("memory", projectionPath)) as any).value, chunkingIdentity());
    });
    refreshDb.prepare("UPDATE memory_index_meta SET value = 'stale-before-failure' WHERE key = ?")
      .run(chunkingMetadataKey("memory", projectionPath));
    const beforeFailure = refreshDb.prepare("SELECT * FROM memory_index_chunks ORDER BY id").all();
    const sourceBeforeFailure = refreshDb.prepare("SELECT * FROM memory_index_sources ORDER BY id").all();
    refreshDb.exec("CREATE TRIGGER fail_projection_insert BEFORE INSERT ON memory_index_chunks WHEN NEW.start_line > 1 BEGIN SELECT RAISE(ABORT, 'probe rejection'); END");
    check("failed replacement keeps the previous chunks and projection identity", () => {
      assert.throws(() => indexDocument({ db: refreshDb, file: projectionFile, root: "home", text: `${projectionSnapshot}\nchanged`,
        bytes: projectionInfo.size + 8, mtime: nowMs, model: "probe" }), /probe rejection/);
      assert.deepEqual(refreshDb.prepare("SELECT * FROM memory_index_chunks ORDER BY id").all(), beforeFailure);
      assert.deepEqual(refreshDb.prepare("SELECT * FROM memory_index_sources ORDER BY id").all(), sourceBeforeFailure);
      assert.equal((refreshDb.prepare("SELECT value FROM memory_index_meta WHERE key = ?")
        .get(chunkingMetadataKey("memory", projectionPath)) as any).value, "stale-before-failure");
    });
    const failedScan = await scan();
    assert.equal(failedScan.indexed, 0); assert.equal(failedScan.skipped, 0);
    refreshDb.exec("DROP TRIGGER fail_projection_insert");
    const retriedScan = await scan();
    const currentScan = await scan();
    check("a failed projection refresh remains retryable and becomes skippable only after success", () => {
      assert.equal(retriedScan.indexed, 1); assert.equal(currentScan.skipped, 1);
      assert.equal((refreshDb.prepare("SELECT value FROM memory_index_meta WHERE key = ?")
        .get(chunkingMetadataKey("memory", projectionPath)) as any).value, chunkingIdentity());
    });
    const ordinaryPath = `memory/${projectionProject}/2026-09-02.md`;
    const ordinaryFile = path.join(home, ordinaryPath);
    const ordinaryText = "# Daily note\n\nordinaryrefreshprobe\n";
    await writeFile(ordinaryFile, ordinaryText);
    const ordinaryInfo = await stat(ordinaryFile);
    const allFiles = [...scanFiles, { file: ordinaryFile, root: "home" as const, project: projectionProject,
      bytes: ordinaryInfo.size, mtime: Math.trunc(ordinaryInfo.mtimeMs) }];
    const scanOrdinary = () => reindexFiles({ db: refreshDb, files: allFiles, root: "home", model: "probe" });
    await scanOrdinary();
    indexDocument({ db: refreshDb, file: projectionFile, root: "wiki", text: projectionSnapshot,
      bytes: projectionInfo.size, mtime: Math.trunc(projectionInfo.mtimeMs), model: "probe" });
    const wikiBefore = refreshDb.prepare("SELECT * FROM memory_index_chunks WHERE source='wiki' ORDER BY id").all();
    const ordinaryRows = () => refreshDb.prepare("SELECT id,path,source,start_line,end_line,hash,model,text,embedding,updated_at FROM memory_index_chunks WHERE source='memory' AND path=? ORDER BY id").all(ordinaryPath);
    const ordinaryBefore = ordinaryRows();
    refreshDb.prepare("DELETE FROM memory_index_meta WHERE key = ?").run(chunkingMetadataKey("memory", ordinaryPath));
    const ordinaryRefresh = await scanOrdinary();
    const afterOrdinaryRefresh = await scanOrdinary();
    check("a missing identity refreshes ordinary notes without pruning or projecting the wiki corpus", () => {
      assert.equal(ordinaryRefresh.indexed, 1); assert.equal(ordinaryRefresh.skipped, 1);
      assert.equal(afterOrdinaryRefresh.skipped, 2);
      assert.deepEqual(refreshDb.prepare("SELECT * FROM memory_index_chunks WHERE source='wiki' ORDER BY id").all(), wikiBefore);
      assert.deepEqual(ordinaryRows(), ordinaryBefore);
      assert.ok(searchText({ db: refreshDb, query: "tooloutputprobe", filters: { corpus: "wiki" }, limit: 25 }).length > 0);
    });
    // Reopen the previous schema with role markers but no snapshot_day. The
    // filename is not a safe substitute, even between startup and the first scan.
    refreshDb.exec("ALTER TABLE memory_index_chunks DROP COLUMN snapshot_day");
    refreshDb.close();
    refreshDb = openIndexAt(path.join(root, "refresh.db"))!;
    const datedProjection = (day?: string) => searchText({ ...projectionOptions, db: refreshDb, query: "projectionanswer",
      filters: { ...projectionOptions.filters, ...(day ? { since: day, until: day } : {}) } });
    check("legacy snapshots remain searchable without inventing a message day", () => {
      assert.ok(datedProjection().length > 0);
      assert.ok(datedProjection().every(hit => hit.day === null));
      assert.deepEqual(datedProjection("2026-09-01"), []);
      assert.deepEqual(datedProjection(formatMemoryDreamingDay(nowMs)), []);
    });
    refreshDb.exec("DELETE FROM memory_index_meta WHERE key GLOB 'mem-plus-role:*'");
    check("pre-role snapshot headers exclude the whole legacy transcript under a date bound", () => {
      assert.ok(datedProjection().some(hit => hit.snapshotRole === "mixed" && hit.day === null));
      assert.deepEqual(datedProjection("2026-09-01"), []);
    });
    const dayRefresh = await scanOrdinary();
    const daySkipped = await scanOrdinary();
    check("message-day upgrade refreshes only snapshots once and preserves unchanged vectors", () => {
      assert.equal(dayRefresh.indexed, 1); assert.equal(dayRefresh.skipped, 1);
      assert.equal(daySkipped.skipped, 2);
      assert.ok(datedProjection(formatMemoryDreamingDay(nowMs)).length > 0);
      assert.deepEqual(datedProjection("2026-09-01"), []);
      assert.equal(refreshDb.prepare("SELECT length(embedding) AS n FROM memory_index_chunks WHERE id = ?").get(vectorId)?.n, 24);
      assert.deepEqual(ordinaryRows(), ordinaryBefore);
      assert.deepEqual(refreshDb.prepare("SELECT * FROM memory_index_chunks WHERE source='wiki' ORDER BY id").all(), wikiBefore);
    });
    const prunedScan = await reindexFiles({ db: refreshDb, files: [], root: "home", model: "probe" });
    check("source pruning removes its projection identity while retaining the other corpus", () => {
      assert.equal(prunedScan.pruned, 2);
      assert.equal(refreshDb.prepare("SELECT value FROM memory_index_meta WHERE key=?").get(chunkingMetadataKey("memory", projectionPath)), undefined);
      assert.ok(refreshDb.prepare("SELECT value FROM memory_index_meta WHERE key=?").get(chunkingMetadataKey("wiki", projectionPath)));
    });
  } finally { refreshDb.close(); }
  await put(projectionPath, projectionSnapshot.replace(/^<!-- mem-plus-message:.* -->\n/gm, ""), sessionActivity);
  check("legacy snapshots without message IDs receive the same tool projection", () => {
    assert.deepEqual(searchText({ ...projectionOptions, query: "tooloutputprobe" }), []);
    assert.ok(searchText({ ...projectionOptions, query: "projectionanswer" }).length > 0);
  });
  await put(projectionPath, projectionSnapshot.replace(/\n/g, "\r\n"), sessionActivity);
  check("CRLF snapshots retain original line numbers after projection", () => {
    const rows = searchText({ ...projectionOptions, query: "projectionanswer" });
    assert.ok(rows.some(hit => hit.startLine <= answerLine && hit.endLine >= answerLine));
    assert.deepEqual(searchText({ ...projectionOptions, query: "tooloutputprobe" }), []);
  });
  const ambiguousSnapshot = renderSessionSnapshot({ session: { id: "ses_ambiguous" }, workspaceDir: workspace,
    messages: [{ type: "assistant", content: [{ type: "text", text: "### tool `explanation`\n\nambiguousprose stays searchable." },
      { type: "tool", name: "broken", state: { content: [{ text: "brokenoutputprobe\n```\n\nBeyond the broken fence." }] } }] }] });
  await put(projectionPath, ambiguousSnapshot, sessionActivity);
  check("ambiguous tool-shaped prose and broken renderer fences remain searchable", () => {
    for (const query of ["ambiguousprose", "brokenoutputprobe"]) assert.ok(searchText({ ...projectionOptions, query }).length > 0, query);
  });
  await put(projectionPath, `# Ordinary note\n\n${projectionSnapshot}`, sessionActivity);
  check("ordinary notes with quoted snapshot markers retain tool-shaped text", () => {
    assert.ok(searchText({ ...projectionOptions, query: "tooloutputprobe" }).length > 0);
  });
  await recordMemoryArtifactWriteProvenance({ workspaceDir: home, relativePath: snapshotPath,
    contentBefore: "", contentAfter: snapshot, originClass: "agent", observedAt: nowMs, sessionId: "ses_probe" });
  const deps: RetrievalDeps = { db, workspaceDir: workspace, model: "probe", log: () => {},
    service: { embed: async () => [1, 0, 0] } as unknown as RetrievalDeps["service"],
    readSession: async sessionID => { assert.equal(sessionID, "ses_probe"); return messages; } };
  const tools = buildMemoryTools(deps).tools;
  const historyTool = (automaticRecall: boolean) => buildMemoryTools({ ...deps, db: completionDb, automaticRecall })
    .tools.find(tool => tool.name === "memory_search")!;
  const historyInput = { query: historyQuery.query, mode: "hybrid", maxResults: 5, explain: true };
  const publicHistory = await executeTool(historyTool(false), historyInput);
  const automaticHistory = await executeTool(historyTool(true), historyInput);
  const floorHistory = await executeTool(historyTool(false), { ...historyInput, minScore: 0.01 });
  check("public search explains retained evidence; automatic and caller-scored windows stay unchanged", () => {
    assert.ok(publicHistory.content.includes(historyFile));
    assert.match(publicHistory.content, /retained strongest semantic match before time decay/);
    assert.equal((publicHistory.metadata as any).chunks[4].hybridAdmission, "history");
    assert.ok(!automaticHistory.content.includes(historyFile));
    assert.ok(!floorHistory.content.includes(historyFile));
  });
  const searchTool = tools.find(tool => tool.name === "memory_search")!;
  const getTool = tools.find(tool => tool.name === "memory_get")!;
  {
    const question = "上次 helioqueue 超时后，采用了什么修复措施？";
    const quoted = `memory/${slug}/2026-10-01-quoted.md`;
    const evidence = `memory/${slug}/2026-10-01.md`;
    const stamp = new Date(2026, 9, 1, 12).toISOString();
    await put(quoted, `<!-- mem-plus-session:ses_echo -->\n\n## ${stamp} · user\n\n${question}\n`);
    await put(evidence, "# 记录\n\nhelioqueue 改为分批等待，确认通过。\n");
    const response = await executeTool(searchTool, { query: question, since: "2026-10-01", until: "2026-10-01", maxResults: 2 });
    const rows = (response.metadata as any).chunks;
    check("public text search retains a quoted question and adds daily evidence", () => {
      assert.deepEqual(rows.map((h: any) => h.path), [quoted, evidence]);
    });
    const original = await executeTool(getTool, { path: rows[1].path, from: rows[1].startLine, lines: rows[1].endLine - rows[1].startLine + 1 });
    check("supplementary daily citation reads back the decision", () => assert.match(original.content, /分批等待/));
  }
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
  const foreignDir = path.join(root, "other", "project");
  const foreignKey = await resolveProjectKey(foreignDir);
  const scopedFile = ["# Memory", "- globalneedle", "## project 工作区 · 2026-12-15",
    `- See \`${foreignDir}\``, "### More", "- foreignneedle <!-- trigger: foreignneedle -->",
    `## Explicit <!-- project: ${foreignKey} -->`, "- scopedchildneedle", "## Shared", "- sharedneedle",
    `- projectneedle <!-- project: ${key} -->`, "## unknown 工作区", "- ambiguousneedle"].join("\n");
  await put(relative, scopedFile);
  const automatic = buildMemoryTools({ ...deps, automaticRecall: true }).tools;
  const autoGet = automatic.find(tool => tool.name === "memory_get")!;
  const autoSearch = automatic.find(tool => tool.name === "memory_search")!;
  const restricted = await executeTool(autoGet, { path: relative, source: true });
  const otherGet = buildMemoryTools({ ...deps, workspaceDir: foreignDir, automaticRecall: true }).tools.find(tool => tool.name === "memory_get")!;
  const otherRead = await executeTool(otherGet, { path: relative });
  const hidden = /foreignneedle|scopedchildneedle|ambiguousneedle/u;
  check("automatic reads respect nested headings and exact workspace paths", () => {
    assert.doesNotMatch(restricted.content, hidden);
    for (const term of ["globalneedle", "sharedneedle", "projectneedle"]) assert.ok(restricted.content.includes(term));
    assert.match(otherRead.content, /foreignneedle/u);
    assert.match(otherRead.content, /scopedchildneedle/u);
    assert.doesNotMatch(otherRead.content, /projectneedle|ambiguousneedle/u);
  });
  for (const mode of ["text", "vector", "hybrid"]) {
    const result = await executeTool(searchTool, { query: "foreignneedle", mode, maxResults: 25 });
    check(`${mode} excludes foreign curated rows before ranking`, () => {
      assert.doesNotMatch(result.content, hidden);
      assert.doesNotMatch(result.content, /degraded|unavailable/iu);
    });
  }
  const explicit = await executeTool(searchTool, { query: "foreignneedle", scope: "all" });
  const forced = await executeTool(autoSearch, { query: "foreignneedle", scope: "all" });
  check("explicit cross-project search remains available only to the public tool", () => {
    assert.match(explicit.content, /foreignneedle/u);
    assert.doesNotMatch(forced.content, hidden);
  });
  const fragmented = ["## Private", "fragmentneedle " + "a".repeat(4500),
    `<!-- project: ${foreignKey} -->`, "- childfragmentneedle 分块隔离验证 <!-- trigger: childfragmentneedle -->",
    "## Shared", "- sharedfragmentneedle"].join("\n");
  await put(relative, fragmented);
  const triggerVisible = (projectKey: string) => listTriggerCandidates({ db, curatedScope: { keys: [projectKey] } })
    .some(hit => hit.path === relative && hit.snippet.includes("childfragmentneedle"));
  check("trigger recall inherits the enclosing section across fragments", () => {
    assert.equal(triggerVisible(foreignKey), true);
    assert.equal(triggerVisible(key), false);
  });
  check("scoping preserves all eight indexed fragments and full-text rows", () => {
    for (const table of ["memory_index_chunks", "memory_index_chunks_fts"]) {
      assert.equal((db.prepare(`SELECT count(*) AS n FROM ${table} WHERE path = ?`).get(relative) as { n: number }).n, 8);
    }
  });
  const ownerSearch = buildMemoryTools({ ...deps, workspaceDir: foreignDir }).tools.find(tool => tool.name === "memory_search")!;
  for (const mode of ["text", "vector", "hybrid"]) {
    for (const query of ["fragmentneedle", "childfragmentneedle", "分块隔离验证"]) {
      const outside = await executeTool(searchTool, { query, mode, maxResults: 25 });
      const inside = await executeTool(ownerSearch, { query, mode, maxResults: 25 });
      check(`${mode} follows the complete source section for ${query}`, () => {
        assert.ok(inside.content.includes(query));
        assert.doesNotMatch(outside.content, /\b(?:fragmentneedle|childfragmentneedle)\b|分块隔离验证/u);
        assert.doesNotMatch(outside.content + inside.content, /degraded|unavailable/iu);
      });
    }
  }
  const afterSection = await executeTool(searchTool, { query: "sharedfragmentneedle" });
  check("a sibling section reopens global scope", () => assert.match(afterSection.content, /sharedfragmentneedle/u));
  await writeFile(path.join(home, relative), fragmented.replace("## Shared", `## Shared <!-- project: ${foreignKey} -->`));
  const stale = await executeTool(autoSearch, { query: "sharedfragmentneedle" });
  check("a changed source cannot authorize stale indexed lines", () => assert.doesNotMatch(stale.content, /sharedfragmentneedle/u));
  const raceSource = "## Shared\n- scopefusionneedle <!-- trigger: scopefusionneedle -->\n## Public\n- fusionsurvivorneedle\n";
  const foreignSource = raceSource.replace("## Shared", `## Shared <!-- project: ${foreignKey} -->`);
  const fusionRequest = { db, query: "scopefusionneedle", mode: "hybrid" as const, model: "probe", nowMs,
    queryVector: [1, 0, 0], limit: 25,
    filters: { corpus: "memory" as const, library: "longTerm" as const, currentProjectOnly: true,
      curatedScope: { keys: [key], workspaceDir: workspace } } };
  const writer = openIndexAt(path.join(root, "index.db"))!;
  try {
    for (const reindex of [false, true]) {
      await put(relative, raceSource);
      assert.ok((await search(fusionRequest)).some(hit => hit.snippet.includes("scopefusionneedle")));
      const childId = () => (db.prepare("SELECT id FROM memory_index_chunks WHERE path = ? AND text LIKE '%scopefusionneedle%'")
        .get(relative) as { id: string }).id;
      const before = childId();
      const pending = search(fusionRequest);
      writeFileSync(path.join(home, relative), foreignSource);
      if (reindex) indexDocument({ db: writer, file: path.join(home, relative), root: "home", text: foreignSource,
        bytes: Buffer.byteLength(foreignSource), mtime: nowMs, model: "probe" });
      const published = await pending;
      check(`hybrid publication rechecks a heading edit ${reindex ? "after another writer commits" : "before reindex"}`, () => {
        assert.equal(childId(), before, "heading edits can leave the child chunk id unchanged");
        assert.ok(!published.some(hit => hit.snippet.includes("scopefusionneedle")));
        if (reindex) assert.ok(published.some(hit => hit.snippet.includes("fusionsurvivorneedle")));
      });
    }
  } finally { writer.close(); }
  const refreshedOwner = await executeTool(ownerSearch, { query: "scopefusionneedle" });
  const refreshedOther = await executeTool(searchTool, { query: "scopefusionneedle" });
  check("the committed heading scope preserves owner access and shared survivors", () => {
    assert.match(refreshedOwner.content, /scopefusionneedle/u);
    assert.doesNotMatch(refreshedOther.content, /scopefusionneedle/u);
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
  completionDb.close();
  db.close();
  await closeOpenClawAgentDatabasesAsync();
  await closeOpenClawStateDatabaseAsync();
}

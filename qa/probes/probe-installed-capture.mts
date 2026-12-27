// bun qa/probes/probe-installed-capture.mts <installed-package> <isolated-test-root>
// Drive the installed entrypoint and hooks with a SQLite-backed host adapter.
// The model is controlled; separate processes verify restart recovery and the
// production writer, provenance, source lines and index run from the installed tree.
import assert from "node:assert/strict";
import { mkdir, readFile, stat, unlink, utimes, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { createServer } from "node:http";
import { mock } from "bun:test";

if (process.argv[2] !== "--child") {
  assert.ok(process.argv[2] && process.argv[3], "Supply an installed package and isolated test root");
  const packageRoot = resolve(process.argv[2]!);
  const root = resolve(process.argv[3]!);
  const runtimeFile = join(packageRoot, "plugin", "serve", "runtime.json");
  const runtimeBefore = await readFile(runtimeFile, "utf8");
  await mkdir(root, { recursive: true });
  const modes = ["fail-confirmation", "recover", "events", "shutdown", "shutdown-flush", "shutdown-occupancy", "embedding-idle", "inflight-next-turn", "stale-workspace", "history-gap", "contention", "snapshot-lock"];
  modes.push("lookup-retry", "refused-retry", "embedding-chain");
  for (const mode of modes) {
    const childRoot = ["shutdown-flush", "shutdown-occupancy", "embedding-idle", "embedding-chain", "inflight-next-turn", "stale-workspace", "history-gap", "contention", "snapshot-lock", "lookup-retry", "refused-retry"].includes(mode) ? join(root, mode) : root;
    await mkdir(childRoot, { recursive: true });
    const child = Bun.spawn([process.execPath, import.meta.path, "--child", packageRoot, childRoot, mode], {
      stdout: "inherit", stderr: "inherit",
    });
    assert.equal(await child.exited, 0, mode);
    assert.equal(await readFile(runtimeFile, "utf8"), runtimeBefore, "capture probe must not align the runtime");
  }
  console.log(`installed capture: ${modes.length}/${modes.length} lifecycle scenarios passed (controlled model, SQLite host adapter)`);
} else {
  const packageRoot = process.argv[3]!;
  const root = process.argv[4]!;
  const mode = process.argv[5]!;
  process.env.XDG_CONFIG_HOME = join(root, "config");
  process.env.XDG_STATE_HOME = join(root, "state");
  delete process.env.OPENCODE_CONFIG_DIR;
  process.env.OPENCLAW_STATE_DIR = join(root, "config", "opencode", "mem-plus");
  const embeddingIdle = mode === "embedding-idle";
  const chain = mode === "embedding-chain";
  const withEmbedding = embeddingIdle || chain;
  let loaded = !chain;
  const requests: { priority: string; input: string }[] = [];
  const started = performance.now();
  let embeddingCalls = 0;
  const inference = withEmbedding ? createServer(async (req, res) => {
    res.setHeader("content-type", "application/json");
    if (req.url === "/health") res.end(JSON.stringify({ ok: true, service: "mem-plus", loaded: { embed: loaded } }));
    else if (chain && req.url === "/embed") {
      let body = "";
      for await (const chunk of req) body += chunk;
      const request = JSON.parse(body);
      requests.push(request);
      if (request.priority === "query") loaded = true;
      res.end(JSON.stringify({ vector: [1, 0, 0] }));
    }
    else { embeddingCalls++; req.resume(); res.end(JSON.stringify({ vector: [1, 0, 0] })); }
  }) : undefined;
  if (inference) await new Promise<void>(resolve => inference.listen(0, "127.0.0.1", resolve));
  const inferenceAddress = inference?.address();
  const inferenceUrl = inferenceAddress && typeof inferenceAddress === "object" ? `http://127.0.0.1:${inferenceAddress.port}` : undefined;
  const probeModel = join(root, "probe-model.gguf");
  if (withEmbedding) await writeFile(probeModel, "isolated model availability sentinel; never loaded");
  const options = { model: { embed: withEmbedding, ...(withEmbedding ? { embedPath: probeModel } : {}) },
    service: { autostart: false, autoPrepareRuntime: false, pauseOnBattery: false,
      ...(inferenceUrl ? { url: inferenceUrl } : {}) },
    web: { port: 0, host: "127.0.0.1" }, wiki: { enabled: false } };
  const timedRetry = mode === "lookup-retry" || mode === "refused-retry";
  if (timedRetry) {
    Object.assign(options.model, { hostedModel: "probe/pinned" });
    const schedule = globalThis.setTimeout;
    const now = Date.now;
    let offset = 0;
    Date.now = () => now() + offset;
    globalThis.setTimeout = ((fn: () => void, ms: number, ...args: unknown[]) => {
      if (ms >= 175_000 && ms <= 210_000) return schedule(() => { offset += ms; fn(); }, 250);
      return schedule(fn, ms, ...args);
    }) as typeof setTimeout;
  }
  // The on-disk file outranks ctx.options, including the first-run template.
  // Seed the isolated file before setup so no default can enable real services.
  await mkdir(process.env.OPENCLAW_STATE_DIR, { recursive: true });
  await writeFile(join(process.env.OPENCLAW_STATE_DIR, "config.jsonc"), JSON.stringify(options));
  // Snapshot reads now use durable messages, not model context. Keep that host
  // transport synthetic too, including when importing an installed dependency
  // tree; do not let Service.discover reach the user's actual shared service.
  let readHostHistory: (() => Promise<unknown[]>) | undefined;
  const parent = join(packageRoot, "plugin/src");
  const clientModule = Bun.resolveSync("@opencode/client", parent);
  const serviceModule = Bun.resolveSync("@opencode/client/service", parent);
  const actualClient = await import(pathToFileURL(clientModule).href);
  const actualService = await import(pathToFileURL(serviceModule).href);
  mock.module(clientModule, () => ({ ...actualClient, OpenCode: { ...actualClient.OpenCode,
    make: () => ({ message: { list: async () => {
      assert.ok(readHostHistory, "host transcript adapter was not initialized");
      return { data: (await readHostHistory()).toReversed(), cursor: {} };
    } } }),
  } }));
  mock.module(serviceModule, () => ({ ...actualService, Service: { ...actualService.Service,
    discover: async () => ({ url: "http://fixture.invalid" }), headers: () => ({}),
  } }));
  const load = (relative: string) => import(pathToFileURL(join(packageRoot, relative)).href);
  const { default: plugin } = await load("index.ts");
  const { configureMemoryCoreDreamingState } = await load("extensions/memory-core/src/dreaming-state.ts");
  const { createStorageOpenKeyedStore } = await load("plugin/src/kv.ts");
  const { createMemoryCapture, captureEntryKey, captureEntryMarker } = await load("extensions/memory-core/src/capture/index.ts");
  const { createCaptureDependencies } = await load("plugin/src/capture-deps.ts");
  const { dailyMemoryFile, dreamingMarker, logFile, projectSlug, memoryHomeDir } = await load("plugin/src/paths.ts");
  const { formatMemoryDreamingDay } = await load("extensions/memory-core/src/capture/day.ts");
  const { openIndexAt, indexDocument, searchText, indexPath, memoryRelativePath } = await load("plugin/src/memory-index.ts");
  const workspaceDir = join(root, "project");
  await mkdir(workspaceDir, { recursive: true });
  if (withEmbedding) {
    const file = join(memoryHomeDir(), "memory", "old-history.md");
    const text = "# Old history\n\nHISTORICALVECTORBACKLOG remains searchable without inference.\n";
    await mkdir(dirname(file), { recursive: true }); await writeFile(file, text);
    const index = openIndexAt(indexPath()); assert.ok(index);
    try { indexDocument({ db: index, file, root: "home", text, bytes: Buffer.byteLength(text), mtime: 1, model: "stale-probe-model" }); }
    finally { index.close(); }
  }
  const state = new DatabaseSync(join(root, "host-storage.db"));
  state.exec("CREATE TABLE IF NOT EXISTS kv (key TEXT PRIMARY KEY, value TEXT NOT NULL)");
  type RecordView = { id: string; messageId: string; captured: number; captureAttempts: number; withdrawn?: string;
    createdAt: number; writeStartedAt?: number; linkedMemoryId?: string | null; historyRetry?: { sessionDeleted?: boolean } };
  const allValues = () => (state.prepare("SELECT key, value FROM kv ORDER BY key").all() as { key: string; value: string }[])
    .map(row => ({ key: row.key, value: JSON.parse(row.value) }));
  const records = (): RecordView[] => allValues().filter(row => row.key.startsWith("mem-plus/capture-prompts/"))
    .map(row => row.value.v.value);
  const recordFor = (messageId: string) => records().find(record => record.messageId === messageId);
  let failures = 0;
  let modelCalls = 0;
  let snapshotStarted = false;
  let releaseSnapshot = () => {};
  const snapshotGate = new Promise<void>(resolve => { releaseSnapshot = resolve; });
  let extractionStarted = false;
  let releaseExtraction = () => {};
  const extractionGate = new Promise<void>(resolve => { releaseExtraction = resolve; });
  let wake: (() => void) | undefined;
  const events: unknown[] = [];
  const pushEvent = (type: string, data: Record<string, unknown>) => {
    events.push({ type, data, directory: workspaceDir });
    wake?.();
  };
  const fromEvents = ["events", "shutdown", "inflight-next-turn", "contention", "snapshot-lock"].includes(mode);
  const flushLifecycle = mode === "shutdown-flush" || mode === "shutdown-occupancy";
  const sessionId = fromEvents || flushLifecycle ? `installed-${mode}-session` : "installed-recovery-session";
  const messageId = fromEvents || flushLifecycle ? `installed-${mode}-user` : "installed-recovery-user";
  const token = fromEvents || flushLifecycle ? `INSTALLEDCAPTURE${mode.toUpperCase()}` : "INSTALLEDCAPTUREFINAL";
  const messages = [
    { id: messageId, type: "user", text: "Fix installed capture persistence." },
    { id: `${messageId}-reply`, type: "assistant", content: [{ type: "text", text: token }],
      ...(flushLifecycle ? { model: { id: "probe", providerID: "probe" }, tokens: { input: 950 }, time: { created: Date.now() } } : {}) },
    { id: `${messageId}-idle`, type: "idle" },
  ];
  let restoredHistory: unknown[] | undefined;
  const missingMessageId = `${messageId}-missing-source`;
  const tools: { name: string }[] = [];
  const hooks: string[] = [];
  const promptHooks: ((event: { sessionID: string }) => Promise<unknown>)[] = [];
  const ctx = {
    location: { directory: workspaceDir },
    options,
    storage: {
      get: async (key: string) => {
        const row = state.prepare("SELECT value FROM kv WHERE key = ?").get(key) as { value: string } | undefined;
        return row ? JSON.parse(row.value) : undefined;
      },
      set: async (key: string, value: unknown) => {
        const record = (value as { v?: { value?: RecordView } })?.v?.value;
        if (mode === "fail-confirmation" && record?.captured === 1 && failures === 0) {
          failures++;
          throw new Error("Installed probe: confirmation unavailable");
        }
        state.prepare("INSERT INTO kv VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
          .run(key, JSON.stringify(value));
      },
      remove: async (key: string) => { state.prepare("DELETE FROM kv WHERE key = ?").run(key); },
      scan: async ({ prefix, after, limit = 500 }: { prefix: string; after?: string; limit?: number }) => {
        const rows = allValues().filter(row => row.key.startsWith(prefix) && (!after || row.key > after));
        const entries = rows.slice(0, limit);
        return { entries, ...(rows.length > limit ? { next: entries.at(-1)!.key } : {}) };
      },
    },
    session: {
      context: async () => {
        assert.notEqual(mode, "recover", "recovery cannot load the missing original transcript");
        if (mode === "shutdown" || mode === "shutdown-occupancy") {
          snapshotStarted = true;
          await snapshotGate;
        }
        return messages;
      },
      get: async () => ({ id: sessionId, title: "Installed capture probe", location: { directory: workspaceDir },
        time: { created: Date.now(), updated: Date.now() } }),
      hook: async (name: string, handler: typeof promptHooks[number]) => {
        hooks.push(name);
        if (name === "prompt") promptHooks.push(handler);
        return { dispose: async () => {} };
      },
    },
    model: { default: async () => ({ data: undefined }), list: async () => ({ data: flushLifecycle
      ? [{ providerID: "probe", modelID: "probe", limit: { context: 1000 } }] : [] }) },
    generate: { text: async ({ prompt }: { prompt: string }) => {
      modelCalls++;
      if (mode === "lookup-retry" && modelCalls === 1) throw new Error("Model not found: probe/pinned");
      if (mode === "refused-retry" && modelCalls === 1) throw new Error("ECONNREFUSED: Unable to connect. Is the computer able to access the url?");
      assert.notEqual(mode, "recover", "recovery must not call the model again");
      assert.ok(prompt.includes('"required":["summary","type","tags"]'));
      assert.ok(prompt.includes(token));
      if (mode === "inflight-next-turn" && prompt.includes("SECOND_REQUEST")) {
        assert.ok(prompt.includes("SECOND_FINAL"), "capture cannot extract a streaming second answer");
      }
      if (mode === "history-gap" && prompt.includes("MISSING_SOURCE_REQUEST")) {
        assert.ok(prompt.includes("RESTORED_SOURCE_FINAL"), "a missing anchor cannot borrow the next prompt's answer");
      }
      if (mode === "shutdown-flush") { extractionStarted = true; await extractionGate; }
      return { text: JSON.stringify({ summary: `## Request\nFix installed capture persistence.\n\n## Outcome\n${prompt.includes("SECOND_FINAL") ? "SECOND_FINAL" : token}`,
        type: "bug-fix", tags: ["capture", "installation"] }) };
    } },
    tool: { transform: async (edit: (editor: { add: (tool: { name: string }) => void }) => void) =>
      edit({ add: tool => { tools.push(tool); } }) },
    event: { subscribe: async function* ({ signal }: { signal: AbortSignal }) {
      const resume = () => wake?.();
      signal.addEventListener("abort", resume, { once: true });
      try {
        while (!signal.aborted) {
          if (events.length) yield events.shift();
          else await new Promise<void>(resolve => { wake = resolve; });
        }
      } finally { signal.removeEventListener("abort", resume); }
    } },
  };
  let pageReads = 0;
  const sidecar = join(memoryHomeDir(), ".mem-plus-workspace.lock");
  readHostHistory = async () => {
    if (mode === "snapshot-lock" && ++pageReads === 1) {
      await writeFile(sidecar, JSON.stringify({ pid: process.pid, createdAt: new Date().toISOString() }), { flag: "wx" });
    }
    return restoredHistory ?? ctx.session.context();
  };
  const until = async (predicate: () => boolean | Promise<boolean>) => {
    const deadline = performance.now() + (mode === "snapshot-lock" || chain ? 40_000 : 15_000);
    while (!(await predicate())) {
      assert.ok(performance.now() < deadline, `Timed out in ${mode}`);
      await Bun.sleep(25);
    }
  };
  const log = () => readFile(logFile(), "utf8").catch(() => "");
  const logOffset = (await log()).length;
  const currentLog = async () => (await log()).slice(logOffset);
  configureMemoryCoreDreamingState(createStorageOpenKeyedStore(ctx));
  let leaveRetiredWorkspaceLock: (() => Promise<void>) | undefined;
  if (mode === "stale-workspace") {
    const retired = Bun.spawn([process.execPath, "-e", "process.exit(0)"], { stdout: "ignore", stderr: "ignore" });
    assert.equal(await retired.exited, 0);
    const { isPidDefinitelyDead } = await load("src/plugin-sdk/process-runtime.ts");
    assert.equal(isPidDefinitelyDead(retired.pid), true);
    const { openMemoryCoreStateStore, memoryCoreWorkspaceStateKey, SHORT_TERM_LOCK_NAMESPACE,
      SHORT_TERM_LOCK_MAX_ENTRIES } = await load("extensions/memory-core/src/dreaming-state.ts");
    const home = memoryHomeDir();
    configureMemoryCoreDreamingState(createStorageOpenKeyedStore(ctx), { writeWorkspaceDir: home });
    leaveRetiredWorkspaceLock = async () => {
      await mkdir(home, { recursive: true });
      await writeFile(join(home, ".mem-plus-workspace.lock"), JSON.stringify({ pid: retired.pid,
        createdAt: new Date().toISOString() }));
      await openMemoryCoreStateStore({ namespace: SHORT_TERM_LOCK_NAMESPACE, maxEntries: SHORT_TERM_LOCK_MAX_ENTRIES })
        .register(memoryCoreWorkspaceStateKey(home), { owner: `${retired.pid}:retired-installed-writer`,
          acquiredAt: Date.now() });
    };
    await leaveRetiredWorkspaceLock();
  }
  if (mode === "fail-confirmation" || mode === "stale-workspace" || mode === "history-gap" || timedRetry || chain) {
    const capture = createMemoryCapture(createCaptureDependencies(ctx, async () => { throw new Error("Unused transport"); }));
    if (mode === "history-gap") {
      await capture.onUserPrompt({ sessionId, messageId: missingMessageId,
        content: "MISSING_SOURCE_REQUEST: retain this prompt until its own history is available.", nowMs: Date.now() - 1 });
    }
    await capture.onUserPrompt({ sessionId, messageId, content: messages[0]!.text, nowMs: Date.now() });
  }
  // Exercise both landing and the next process's startup sweep behind dead locks.
  await leaveRetiredWorkspaceLock?.();
  const marker = dreamingMarker();
  await mkdir(dirname(marker), { recursive: true });
  await writeFile(marker, formatMemoryDreamingDay(Date.now()));
  const setup = async () => {
    if (mode !== "contention") return plugin.setup(ctx);
    const writer = openIndexAt(indexPath());
    assert.ok(writer);
    writer.exec("BEGIN IMMEDIATE");
    const release = setTimeout(() => writer.exec("COMMIT"), 800);
    try {
      return await plugin.setup(ctx);
    } finally {
      clearTimeout(release);
      writer.close();
    }
  };
  let dispose = await setup();
  try {
    assert.equal(plugin.id, "mem-plus");
    assert.ok(tools.some(tool => tool.name === "memory_search"));
    assert.ok(hooks.includes("prompt") && hooks.includes("context"));
    const setupLog = await currentLog();
    if (mode === "contention") assert.match(setupLog, /index open recovered after [1-9]\d* busy retries/);
    assert.equal(setupLog.includes("vector search off (model.embed = false)"), !withEmbedding);
    assert.ok(setupLog.includes("wiki corpus disabled"));
    assert.ok(!setupLog.includes("runtime align started"));
    await until(async () => (await currentLog()).includes("startup sweep:"));
    if (fromEvents) {
      let release: (() => Promise<void>) | undefined;
      if (mode === "contention") {
        const { openMemoryCoreStateStore, memoryCoreWorkspaceStateKey, SHORT_TERM_LOCK_NAMESPACE,
          SHORT_TERM_LOCK_MAX_ENTRIES } = await load("extensions/memory-core/src/dreaming-state.ts");
        const locks = openMemoryCoreStateStore({ namespace: SHORT_TERM_LOCK_NAMESPACE, maxEntries: SHORT_TERM_LOCK_MAX_ENTRIES });
        const key = memoryCoreWorkspaceStateKey(memoryHomeDir());
        const entry = { owner: `${process.pid}:live-fixture`, acquiredAt: Date.now() };
        await locks.register(key, entry);
        release = async () => {
          assert.deepEqual(await locks.lookup(key), entry);
          assert.equal(recordFor(messageId), undefined);
          await locks.consume(key);
        };
      }
      const inbox = (id: string, type: string) => ({ sessionID: sessionId, inboxID: id,
        item: { type, payload: { text: messages[0]!.text }, delivery: "queue" } });
      pushEvent("session.inbox.enqueued.1", inbox("installed-synthetic", "synthetic"));
      if (mode === "events") {
        const deleted = { sessionID: "deleted-session" };
        for (const id of ["deleted-a", "deleted-b"]) pushEvent("session.inbox.enqueued.1", { ...inbox(id, "user"), ...deleted });
        pushEvent("session.deleted.2", deleted);
        pushEvent("session.deleted.2", deleted);
        await until(() => ["deleted-a", "deleted-b"].every(id => recordFor(id)?.historyRetry?.sessionDeleted));
        assert.equal(recordFor("deleted-a")?.captureAttempts, 0);
        assert.equal(recordFor("deleted-b")?.captured, 0);
        for (const id of ["reverted", "cancelled"]) {
          pushEvent("session.inbox.enqueued.1", inbox(id, "user"));
          if (id === "reverted") pushEvent("session.revert.committed.1", { sessionID: sessionId, to: id });
          else pushEvent("session.inbox.cancelled.1", { sessionID: sessionId, inboxID: id });
          pushEvent("session.inbox.enqueued.1", inbox(id, "user"));
        }
        await until(() => !!recordFor("cancelled") && !!recordFor("reverted"));
        await until(() => recordFor("reverted")?.withdrawn === "reverted" && recordFor("cancelled")?.withdrawn === "cancelled");
        for (const id of ["reverted", "cancelled"]) {
          assert.equal(recordFor(id)?.captureAttempts, 0);
          assert.equal(recordFor(id)?.captured, 0);
        }
      }
      pushEvent("session.inbox.enqueued.1", inbox(messageId, "user"));
      if (mode === "events") {
        pushEvent("session.revert.staged.1", { sessionID: sessionId, revert: { messageID: messageId } });
        pushEvent("session.revert.cleared.1", { sessionID: sessionId });
        pushEvent("session.revert.committed.1", { sessionID: "another-session", to: messageId });
      }
      if (release) {
        pushEvent("session.execution.succeeded.1", { sessionID: sessionId });
        await until(async () => (await currentLog()).includes("landing: retrying workspace lock"));
        await release();
      } else {
        await until(() => !!recordFor(messageId));
        pushEvent("session.execution.succeeded.1", { sessionID: sessionId });
      }
      assert.equal(recordFor("installed-synthetic"), undefined);
      if (mode === "snapshot-lock") {
        await until(() => pageReads > 0);
        const start = Date.now();
        await until(async () => (await currentLog()).includes("snapshot: retrying workspace lock") || Date.now() - start > 27_000);
        await unlink(sidecar);
        await until(async () => /snapshot (written|failed)/.test(await currentLog()));
        const trace = await currentLog();
        assert.doesNotMatch(trace, /snapshot failed/);
        assert.equal(trace.split("snapshot: retrying workspace lock").length - 1, 1);
        assert.equal(trace.split("snapshot written").length - 1, 1);
        assert.equal(pageReads, 1);
      }
    }
    if (mode === "history-gap") {
      await until(async () => (await currentLog()).includes("startup sweep: processed 2 prompt(s)"));
      assert.equal(recordFor(missingMessageId)?.captured, 0);
      assert.equal(recordFor(missingMessageId)?.captureAttempts, 0);
      assert.equal(recordFor(messageId)?.captured, 1);
      assert.equal(modelCalls, 1);
      assert.ok((await currentLog()).includes("CAPTURE_PROMPT_NOT_FOUND"));
      restoredHistory = [
        { id: missingMessageId, type: "user", text: "MISSING_SOURCE_REQUEST" },
        { id: `${missingMessageId}-reply`, type: "assistant", content: [{ type: "text", text: `${token} RESTORED_SOURCE_FINAL` }] },
        { id: `${missingMessageId}-idle`, type: "idle" }, ...messages,
      ];
      pushEvent("session.execution.succeeded.1", { sessionID: sessionId });
      await until(() => recordFor(missingMessageId)?.captured === 1);
      assert.equal(modelCalls, 2);
      const text = await readFile(dailyMemoryFile(workspaceDir, Date.now()), "utf8");
      for (const id of [messageId, missingMessageId]) {
        assert.equal(text.split(captureEntryMarker(captureEntryKey(recordFor(id)!))).length - 1, 1);
      }
      console.log("history-gap: source failure is visible and retry-free; a valid prompt proceeds and restored history captures once");
    } else if (mode === "inflight-next-turn") {
      const secondID = `${messageId}-second`;
      messages.push({ id: secondID, type: "user", text: "SECOND_REQUEST: complete another task." },
        { id: `${secondID}-reply`, type: "assistant", content: [{ type: "text", text: "SECOND_PARTIAL" }] });
      pushEvent("session.inbox.enqueued.1", { sessionID: sessionId, inboxID: secondID,
        item: { type: "user", payload: { text: "SECOND_REQUEST: complete another task." }, delivery: "queue" } });
      pushEvent("session.execution.started.1", { sessionID: sessionId });
      await until(() => !!recordFor(secondID));
      await until(() => recordFor(messageId)?.captured === 1);
      await until(async () => (await currentLog()).includes("sweep: processed"));
      assert.equal(recordFor(secondID)?.captured, 0);
      assert.equal(recordFor(secondID)?.captureAttempts, 0);
      assert.equal(modelCalls, 1);
      messages[messages.length - 1] = { id: `${secondID}-reply`, type: "assistant", content: [{ type: "text", text: "SECOND_FINAL" }] };
      messages.push({ id: `${secondID}-idle`, type: "idle" });
      pushEvent("session.execution.succeeded.1", { sessionID: sessionId });
      await until(() => recordFor(secondID)?.captured === 1);
      assert.equal(modelCalls, 2);
      const text = await readFile(dailyMemoryFile(workspaceDir, Date.now()), "utf8");
      assert.ok(text.includes("SECOND_FINAL")); assert.ok(!text.includes("SECOND_PARTIAL"));
      console.log("inflight-next-turn: production event/timer wiring defers the streaming reply and captures its final answer once");
    } else if (embeddingIdle) {
      const { createIndexReconciler } = await load("plugin/src/index-reconcile.ts");
      const index = openIndexAt(indexPath()); assert.ok(index);
      const reconcile = createIndexReconciler({ db: index, model: `${probeModel}@llamacpp`, options,
        log: (message: string) => { assert.ok(!message.includes("failed"), message); } });
      try {
        await reconcile.runNow();
        await reconcile.runNow();
        await Bun.sleep(80);
        const missing = index.prepare("SELECT COUNT(*) AS n FROM memory_index_chunks WHERE length(embedding) = 0").get();
        assert.ok(missing.n > 0, "historical rows must remain pending for explicit repair");
        assert.ok(searchText({ db: index, query: "HISTORICALVECTORBACKLOG", limit: 8, filters: { corpus: "memory" } }).length > 0);
        assert.equal(embeddingCalls, 0, "startup and repeated reconciliation cannot request inference");
        assert.equal(modelCalls, 0);
        console.log("embedding-idle: installed startup and repeated reconciliation preserve backlog with zero inference requests");

        const { writeSessionSnapshot } = await load("plugin/src/snapshot.ts");
        const { readDailyIngestionState, writeDailyIngestionState } = await load("extensions/memory-core/src/dreaming-ingestion-state.ts");
        const { archiveExpiredMemory, listArchivedMemory } = await load("plugin/src/memory-archive.ts");
        const { AUTH_HEADER, getOrCreateAuthToken } = await load("plugin/src/web/auth-token.ts");
        const home = memoryHomeDir();
        const checkpoints = await readDailyIngestionState(home);
        const now = Date.now();
        // Real snapshot identities and accepted ingestion hashes exercise restore
        // through the installed HTTP route, including the L0 retention floor.
        for (let n = 0; n < 51; n++) {
          const sid = `installed-restore-${n}`;
          const time = now - (n === 0 ? 5 : 1) * 86400000 + n;
          const snapshot = await writeSessionSnapshot({ location: { directory: workspaceDir }, session: {
            get: async () => ({ id: sid, title: sid, time: { created: time, updated: time }, location: { directory: workspaceDir } }),
            context: async () => [{ id: `${sid}-user`, type: "user", text: `RESTOREDVECTORBACKLOG ${sid}`, time: { created: time } }],
          } } as never, sid, async () => ({ data: [{ id: `${sid}-user`, type: "user", text: `RESTOREDVECTORBACKLOG ${sid}`, time: { created: time } }] }));
          assert.ok(snapshot);
          await utimes(snapshot.path, time / 1000, time / 1000);
          const info = await stat(snapshot.path);
          checkpoints.files[memoryRelativePath(snapshot.path)] = { mtimeMs: Math.floor(info.mtimeMs), size: info.size,
            lastDreamingDayIngested: formatMemoryDreamingDay(now),
            contentHash: createHash("sha256").update(await readFile(snapshot.path)).digest("hex") };
        }
        await writeDailyIngestionState(home, checkpoints);
        assert.equal((await archiveExpiredMemory({ home, db: index, config: { retentionDays: 3, runAt: "03:00" } })).archivedFiles, 1);
        const archived = (await listArchivedMemory(home)).items[0]; assert.ok(archived);
        await until(async () => /memory browser at http:\/\/127\.0\.0\.1:\d+/.test(await currentLog()));
        const browser = /memory browser at (http:\/\/127\.0\.0\.1:\d+)/.exec(await currentLog())![1];
        const nativeTimeout = globalThis.setTimeout;
        // Compress only the automatic quiet timer created during restore. The
        // earlier exemplar preparation keeps its original timer and cannot mask
        // this route's inference calls.
        globalThis.setTimeout = ((handler, delay, ...args) =>
          nativeTimeout(handler, delay === 30_000 ? 1 : delay, ...args)) as typeof setTimeout;
        try {
          const restored = await fetch(`${browser}/api/archive/restore`, { method: "POST",
            headers: { [AUTH_HEADER]: getOrCreateAuthToken(), "content-type": "application/json" },
            body: JSON.stringify({ path: archived.path, project: archived.project, hash: archived.hash }) });
          assert.equal(restored.status, 200, await restored.text());
          await Bun.sleep(200);
          assert.ok(searchText({ db: index, query: "RESTOREDVECTORBACKLOG", limit: 8, filters: { corpus: "memory" } }).length > 0);
          assert.equal(embeddingCalls, 0, "restoring a raw snapshot must not schedule automatic inference");
          console.log("embedding-idle: installed HTTP snapshot restore remains keyword-searchable with zero inference requests");
        } finally { globalThis.setTimeout = nativeTimeout; }
      } finally { await reconcile.dispose(); index.close(); }
    } else if (flushLifecycle) {
      // The final prompt registration is the production occupancy hook; recall
      // injection registers its own earlier prompt hook during setup.
      await promptHooks.at(-1)!({ sessionID: sessionId });
      await until(() => mode === "shutdown-flush" ? extractionStarted : snapshotStarted);
      let stopped = false;
      const stopping = dispose().then(() => { stopped = true; });
      try {
        await Bun.sleep(25);
        assert.equal(stopped, false, "cleanup must wait for the started occupancy hook");
      } finally { releaseSnapshot(); releaseExtraction(); }
      await stopping;
      assert.equal(modelCalls, mode === "shutdown-flush" ? 1 : 0,
        "shutdown cannot start extraction after a pending occupancy read");
      if (mode === "shutdown-flush") {
        const text = await readFile(dailyMemoryFile(workspaceDir, Date.now()), "utf8");
        assert.ok(text.includes(token));
        assert.ok(text.includes(`<!-- mem-plus-capture-session:${sessionId} -->`));
        assert.ok((await currentLog()).includes("flush occupancy: appended"));
      }
      console.log(`${mode}: cleanup waits for occupancy work before host storage release`);
    } else if (mode === "shutdown") {
      await until(() => snapshotStarted);
      let stopped = false;
      const stopping = dispose().then(() => { stopped = true; });
      try {
        await Bun.sleep(25);
        assert.equal(stopped, false, "cleanup must wait for the started snapshot");
      } finally { releaseSnapshot(); }
      await stopping;
      assert.equal(recordFor(messageId)?.captured, 0, "shutdown must leave the unswept prompt recoverable");
      assert.equal(modelCalls, 0, "shutdown must not start extraction after the snapshot");
      console.log("shutdown: cleanup waits for in-flight snapshot; pending capture remains recoverable");
    } else {
      await until(async () => (await currentLog()).includes(`${fromEvents ? "sweep" : "startup sweep"}: processed 1 prompt(s)`));
      if (timedRetry) {
        assert.match(await currentLog(), mode === "refused-retry" ? /ECONNREFUSED retryAfter=/ : /Model not found: probe\/pinned retryAfter=/);
        await until(() => recordFor(messageId)?.captured === 1);
      }
      const stored = recordFor(messageId)!;
      assert.ok(stored);
      assert.equal(stored.captureAttempts, mode === "refused-retry" ? 1 : 0);
      assert.equal(stored.modelRetryAfter, undefined);
      assert.equal(stored.wakeForModelLookup, undefined);
      assert.ok(stored.writeStartedAt);
      assert.equal(stored.captured, mode === "fail-confirmation" ? 0 : 1);
      assert.equal(modelCalls, mode === "recover" ? 0 : timedRetry ? 2 : 1);
      assert.equal(failures, mode === "fail-confirmation" ? 1 : 0);
      const file = dailyMemoryFile(workspaceDir, stored.writeStartedAt);
      const content = await readFile(file, "utf8");
      assert.equal(content.split(captureEntryMarker(captureEntryKey(stored))).length - 1, 1);
      if (mode !== "fail-confirmation") {
        assert.equal(stored.linkedMemoryId, captureEntryKey(stored));
        const index = openIndexAt(indexPath());
        assert.ok(index);
        try {
          const tokenLine = content.split(/\r?\n/).findIndex(line => line.includes(token)) + 1;
          const query = () => searchText({ db: index, query: token, limit: 8,
            currentProject: projectSlug(workspaceDir), filters: { currentProjectOnly: true } });
          await until(() => query().some((hit: { path: string; provenance?: { originClass: string };
            startLine: number; endLine: number }) => hit.path === memoryRelativePath(file) &&
            hit.provenance?.originClass === "agent" && hit.startLine > 0 &&
            hit.startLine <= tokenLine && hit.endLine >= tokenLine));
          if (chain) {
            const call = (name: string, args: object) => (tools.find(t => t.name === name) as import("../../plugin/src/memory-tools.js").MemoryTool)
              .execute(args, { signal: new AbortController().signal } as never);
            const vectors = () => index.prepare("SELECT path,model FROM memory_index_chunks WHERE length(embedding)>0").all();
            await until(async () => (await currentLog()).includes("model not loaded, 1 document(s) queued"));
            assert.equal(requests.length, 0);
            assert.equal(vectors().length, 0);
            await dispose();
            tools.length = 0;
            dispose = await setup();
            assert.match(await currentLog(), /restored 1 pending document/);
            assert.equal(requests.length, 0, "reload must not trigger inference");
            const args = { query: "unrelatedsemanticneedle", mode: "vector" };
            assert.equal(searchText({ db: index, query: args.query, filters: {}, limit: 8 }).length, 0);
            await call("memory_search", args);
            assert.equal(loaded, true, "explicit vector search must reach the controlled endpoint");
            await until(() => vectors().length > 0);
            const rows = vectors();
            assert.ok(rows.every(row => row.path === memoryRelativePath(file) && row.model === `${probeModel}@llamacpp`), JSON.stringify(rows));
            assert.ok(index.prepare("SELECT 1 FROM memory_index_chunks WHERE path='memory/old-history.md' AND length(embedding)=0").get());
            const search = await call("memory_search", args);
            const hits = search.metadata.chunks as { path: string; startLine: number; endLine: number; vectorScore: number }[];
            const hit = hits.find(h => h.path === memoryRelativePath(file) && h.startLine <= tokenLine && h.endLine >= tokenLine);
            assert.ok(hit && hit.vectorScore > 0.99, JSON.stringify(search.metadata));
            const excerpt = await call("memory_get", { path: hit.path, from: hit.startLine, lines: hit.endLine - hit.startLine + 1 });
            assert.ok(excerpt.content.includes(token));
            assert.deepEqual(requests.map(r => r.priority), ["query", ...rows.map(() => "background"), "query"]);
            assert.ok(requests.some(r => r.priority === "background" && r.input.includes(token)));
            console.log("embedding-chain", JSON.stringify({ pending: 1, embedded: rows.length, line: tokenLine, model: rows[0].model.split(/[\\/]/).pop(), ms: Math.round(performance.now() - started) }));
          }
        } finally { index.close(); }
      }
      assert.ok((await currentLog()).includes(`ready in ${workspaceDir}`));
      if (mode === "stale-workspace") {
        // The indexed row is visible before the startup writer releases its
        // own lease. Join the writer before checking both forms of ownership.
        await dispose();
        assert.equal((await currentLog()).includes("file lock stale"), false);
        await assert.rejects(stat(join(memoryHomeDir(), ".mem-plus-workspace.lock")), { code: "ENOENT" });
        assert.equal(allValues().some(row => row.key.startsWith("mem-plus/short-term-locks/")), false);
      }
      console.log(`${mode}: installed setup, hooks, capture state, real file and index passed`);
    }
  } finally {
    releaseSnapshot();
    releaseExtraction();
    await dispose();
    state.close();
    if (inference) {
      inference.closeAllConnections();
      await new Promise<void>(resolve => inference.close(() => resolve()));
    }
  }
}

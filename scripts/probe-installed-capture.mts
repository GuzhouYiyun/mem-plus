// bun scripts/probe-installed-capture.mts <installed-package> <isolated-test-root>
// Drive the installed entrypoint and hooks with a SQLite-backed host adapter.
// The model is controlled; separate processes verify restart recovery and the
// production writer, provenance, source lines and index run from the installed tree.
import assert from "node:assert/strict";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { DatabaseSync } from "node:sqlite";

if (process.argv[2] !== "--child") {
  assert.ok(process.argv[2] && process.argv[3], "Supply an installed package and isolated test root");
  const packageRoot = resolve(process.argv[2]!);
  const root = resolve(process.argv[3]!);
  const runtimeFile = join(packageRoot, "plugin", "serve", "runtime.json");
  const runtimeBefore = await readFile(runtimeFile, "utf8");
  await mkdir(root, { recursive: true });
  for (const mode of ["fail-confirmation", "recover", "events"]) {
    const child = Bun.spawn([process.execPath, import.meta.path, "--child", packageRoot, root, mode], {
      stdout: "inherit", stderr: "inherit",
    });
    assert.equal(await child.exited, 0, mode);
    assert.equal(await readFile(runtimeFile, "utf8"), runtimeBefore, "capture probe must not align the runtime");
  }
  console.log("installed capture: 3/3 lifecycle scenarios passed (controlled model, SQLite host adapter)");
} else {
  const packageRoot = process.argv[3]!;
  const root = process.argv[4]!;
  const mode = process.argv[5]!;
  process.env.XDG_CONFIG_HOME = join(root, "config");
  process.env.XDG_STATE_HOME = join(root, "state");
  delete process.env.OPENCODE_CONFIG_DIR;
  process.env.OPENCLAW_STATE_DIR = join(root, "config", "opencode", "mem-plus");
  const options = { model: { embed: false }, service: { autostart: false, autoPrepareRuntime: false },
    web: { enabled: false }, wiki: { enabled: false } };
  // The on-disk file outranks ctx.options, including the first-run template.
  // Seed the isolated file before setup so no default can enable real services.
  await mkdir(process.env.OPENCLAW_STATE_DIR, { recursive: true });
  await writeFile(join(process.env.OPENCLAW_STATE_DIR, "config.jsonc"), JSON.stringify(options));
  const load = (relative: string) => import(pathToFileURL(join(packageRoot, relative)).href);
  const { default: plugin } = await load("index.ts");
  const { configureMemoryCoreDreamingState } = await load("extensions/memory-core/src/dreaming-state.ts");
  const { createStorageOpenKeyedStore } = await load("plugin/src/kv.ts");
  const { createMemoryCapture, captureEntryKey, captureEntryMarker } = await load("extensions/memory-core/src/capture/index.ts");
  const { createCaptureDependencies } = await load("plugin/src/capture-deps.ts");
  const { dailyMemoryFile, dreamingMarker, logFile, projectSlug } = await load("plugin/src/paths.ts");
  const { formatMemoryDreamingDay } = await load("extensions/memory-core/src/capture/day.ts");
  const { openIndexAt, searchText, indexPath, memoryRelativePath } = await load("plugin/src/memory-index.ts");
  const workspaceDir = join(root, "project");
  await mkdir(workspaceDir, { recursive: true });
  const state = new DatabaseSync(join(root, "host-storage.db"));
  state.exec("CREATE TABLE IF NOT EXISTS kv (key TEXT PRIMARY KEY, value TEXT NOT NULL)");
  type RecordView = { id: string; messageId: string; captured: number; captureAttempts: number;
    createdAt: number; writeStartedAt?: number; linkedMemoryId?: string | null };
  const allValues = () => (state.prepare("SELECT key, value FROM kv ORDER BY key").all() as { key: string; value: string }[])
    .map(row => ({ key: row.key, value: JSON.parse(row.value) }));
  const records = (): RecordView[] => allValues().filter(row => row.key.startsWith("mem-plus/capture-prompts/"))
    .map(row => row.value.v.value);
  const recordFor = (messageId: string) => records().find(record => record.messageId === messageId);
  let failures = 0;
  let modelCalls = 0;
  let wake: (() => void) | undefined;
  const events: unknown[] = [];
  const pushEvent = (type: string, data: Record<string, unknown>) => {
    events.push({ type, data, directory: workspaceDir });
    wake?.();
  };
  const sessionId = mode === "events" ? "installed-event-session" : "installed-recovery-session";
  const messageId = mode === "events" ? "installed-event-user" : "installed-recovery-user";
  const token = mode === "events" ? "INSTALLEDCAPTUREEVENT" : "INSTALLEDCAPTUREFINAL";
  const messages = [
    { id: messageId, type: "user", text: "Fix installed capture persistence." },
    { id: `${messageId}-reply`, type: "assistant", content: [{ type: "text", text: token }] },
  ];
  const tools: { name: string }[] = [];
  const hooks: string[] = [];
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
        return messages;
      },
      get: async () => ({ id: sessionId, title: "Installed capture probe", location: { directory: workspaceDir },
        time: { created: Date.now(), updated: Date.now() } }),
      hook: async (name: string) => { hooks.push(name); return { dispose: async () => {} }; },
    },
    model: { default: async () => ({ data: undefined }), list: async () => ({ data: [] }) },
    generate: { text: async ({ prompt }: { prompt: string }) => {
      modelCalls++;
      assert.notEqual(mode, "recover", "recovery must not call the model again");
      assert.ok(prompt.includes('"required":["summary","type","tags"]'));
      assert.ok(prompt.includes(token));
      return { text: JSON.stringify({ summary: `## Request\nFix installed capture persistence.\n\n## Outcome\n${token}`,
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
  const until = async (predicate: () => boolean | Promise<boolean>) => {
    const deadline = Date.now() + 15_000;
    while (!(await predicate())) {
      assert.ok(Date.now() < deadline, `Timed out in ${mode}`);
      await Bun.sleep(25);
    }
  };
  const log = () => readFile(logFile(), "utf8").catch(() => "");
  const logOffset = (await log()).length;
  const currentLog = async () => (await log()).slice(logOffset);
  configureMemoryCoreDreamingState(createStorageOpenKeyedStore(ctx));
  if (mode === "fail-confirmation") {
    const capture = createMemoryCapture(createCaptureDependencies(ctx, async () => { throw new Error("Unused transport"); }));
    await capture.onUserPrompt({ sessionId, messageId, content: messages[0]!.text, nowMs: Date.now() });
  }
  const marker = dreamingMarker();
  await mkdir(dirname(marker), { recursive: true });
  await writeFile(marker, formatMemoryDreamingDay(Date.now()));
  const dispose = await plugin.setup(ctx);
  try {
    assert.equal(plugin.id, "mem-plus");
    assert.ok(tools.some(tool => tool.name === "memory_search"));
    assert.ok(hooks.includes("prompt") && hooks.includes("context"));
    const setupLog = await currentLog();
    assert.ok(setupLog.includes("vector search off (model.embed = false)"));
    assert.ok(setupLog.includes("wiki corpus disabled"));
    assert.ok(!setupLog.includes("runtime align started"));
    await until(async () => (await currentLog()).includes("startup sweep:"));
    if (mode === "events") {
      const inbox = (id: string, type: string) => ({ sessionID: sessionId, inboxID: id,
        item: { type, payload: { text: messages[0]!.text }, delivery: "queue" } });
      pushEvent("session.inbox.enqueued.1", inbox("installed-synthetic", "synthetic"));
      pushEvent("session.inbox.enqueued.1", inbox(messageId, "user"));
      await until(() => !!recordFor(messageId));
      assert.equal(recordFor("installed-synthetic"), undefined);
      pushEvent("session.execution.succeeded.1", { sessionID: sessionId });
    }
    await until(async () => (await currentLog()).includes(`${mode === "events" ? "sweep" : "startup sweep"}: processed 1 prompt(s)`));
    const stored = recordFor(messageId)!;
    assert.ok(stored);
    assert.equal(stored.captureAttempts, 0);
    assert.ok(stored.writeStartedAt);
    assert.equal(stored.captured, mode === "fail-confirmation" ? 0 : 1);
    assert.equal(modelCalls, mode === "recover" ? 0 : 1);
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
      } finally { index.close(); }
    }
    assert.ok((await currentLog()).includes(`ready in ${workspaceDir}`));
    console.log(`${mode}: installed setup, hooks, capture state, real file and index passed`);
  } finally {
    dispose();
    state.close();
  }
}

// bun qa/probes/probe-memory-flush.mts
// Exercise the production flush hooks/writer, forget fence and shared-file index.
// Host messages, model and KV are controlled; parent cleanup follows child exit
// so Windows has released every cached SQLite handle before removing fixtures.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

if (process.argv[2] !== "--child") {
  const scratch = path.join(tmpdir(), "opencode");
  await mkdir(scratch, { recursive: true });
  const root = await mkdtemp(path.join(scratch, "memory-flush-"));
  try {
    const child = Bun.spawn([process.execPath, import.meta.path, "--child", root], {
      stdout: "inherit", stderr: "inherit",
    });
    assert.equal(await child.exited, 0);
  } finally { await rm(root, { recursive: true, force: true }); }
} else {
  const root = process.argv[3]!;
  process.env.OPENCLAW_STATE_DIR = path.join(root, "state");
  process.env.XDG_CONFIG_HOME = path.join(root, "config");
  delete process.env.OPENCODE_CONFIG_DIR;
  const { configureMemoryCoreDreamingState } = await import("../../extensions/memory-core/src/dreaming-state.js");
  const { createStorageOpenKeyedStore } = await import("../../plugin/src/kv.js");
  const { createCaptureDependencies } = await import("../../plugin/src/capture-deps.js");
  const { createFlushHooks } = await import("../../plugin/src/flush-hooks.js");
  const { runFlush, flushEntryKey } = await import("../../plugin/src/flush-run.js");
  const { memoryHomeDir, dailyMemoryFile } = await import("../../plugin/src/paths.js");
  const { readMemoryArtifactProvenance } = await import("../../plugin/src/memory-artifact-provenance.js");
  const { forget } = await import("../../plugin/src/forget.js");
  const { isMemorySessionForgotten } = await import("../../extensions/memory-core/src/memory-forget-guards.js");
  const { openIndexAt, indexDocument, searchText } = await import("../../plugin/src/memory-index.js");
  const values = new Map<string, unknown>();
  configureMemoryCoreDreamingState(createStorageOpenKeyedStore({ storage: {
    get: async (key: string) => values.get(key),
    set: async (key: string, value: unknown) => { values.set(key, value); },
    remove: async (key: string) => { values.delete(key); },
    scan: async ({ prefix }: { prefix: string }) => ({ entries: [...values]
      .filter(([key]) => key.startsWith(prefix)).map(([key, value]) => ({ key, value })) }),
  } } as never), { writeWorkspaceDir: memoryHomeDir() });
  const home = memoryHomeDir();
  await mkdir(home, { recursive: true });
  const db = openIndexAt(path.join(root, "index.db"));
  assert.ok(db);
  const now = Date.now();
  let passed = 0;
  let failed = 0;
  async function check(name: string, action: () => Promise<void> | void) {
    try { await action(); passed++; console.log(`PASS ${name}`); }
    catch (error) { failed++; console.error(`FAIL ${name}: ${error instanceof Error ? error.stack : error}`); }
  }
  function deferred() {
    let resolve!: () => void;
    const promise = new Promise<void>(done => { resolve = done; });
    return { promise, resolve };
  }
  const hosts = new Map<string, Awaited<ReturnType<typeof host>>>();
  async function host(name: string) {
    const workspaceDir = path.join(root, name);
    await mkdir(workspaceDir, { recursive: true });
    const messages = new Map<string, unknown[]>();
    const hooks: ((event: { sessionID: string }) => Promise<unknown>)[] = [];
    const tasks = new Set<Promise<unknown>>();
    const errors: unknown[] = [];
    let calls = 0;
    let blockModel: Promise<void> | undefined;
    let enteredModel: (() => void) | undefined;
    const ctx = {
      location: { directory: workspaceDir },
      session: {
        context: async ({ sessionID }: { sessionID: string }) => messages.get(sessionID) ?? [],
        hook: async (_name: string, handler: typeof hooks[number]) => {
          hooks.push(handler);
          return { dispose: async () => {} };
        },
      },
      model: { list: async () => ({ data: [{ providerID: "probe", modelID: "probe", limit: { context: 1000 } }] }) },
    };
    const deps = createCaptureDependencies(ctx as never, async ({ prompt, systemPrompt }) => {
      calls++;
      enteredModel?.();
      await blockModel;
      assert.doesNotMatch(systemPrompt + prompt, /NO_REPLY|APPEND new content|create memory\//u);
      assert.equal((systemPrompt + prompt).split('{"summary":"","type":"skip","tags":[]}').length, 2);
      const response = /^## AI Response\n---\n([\s\S]*?)\n---(?:\n|$)/mu.exec(prompt)?.[1];
      const token = /FLUSH[A-Z0-9]+NEEDLE/u.exec(response ?? "")?.[0];
      assert.ok(token, "Model receives the selected real session context");
      return JSON.stringify({ type: "decision", summary: token, tags: [] });
    });
    const runBackground = (task: Promise<unknown>) => {
      const tracked = task.catch(error => { errors.push(error); }).finally(() => tasks.delete(tracked));
      tasks.add(tracked);
    };
    const params = { ctx: ctx as never, options: {}, isClosed: () => false, captureDeps: deps,
      indexAppended: async (file: string) => {
        const text = await readFile(file, "utf8");
        indexDocument({ db: db!, file, root: "home", text, bytes: Buffer.byteLength(text), mtime: Date.now() });
      }, runBackground, log: () => {} };
    const flush = await createFlushHooks(params);
    const set = (sid: string, token: string, cycleID?: string, status = "completed") => {
      messages.set(sid, [
        ...(cycleID ? [{ type: "compaction", status, id: cycleID }] : []),
        { type: "assistant", id: `msg_${sid}`, time: { created: now }, model: { id: "probe", providerID: "probe" },
          tokens: { input: 950 }, content: [{ type: "text", text: token }] },
      ]);
    };
    const prompt = async (sid: string) => {
      await hooks.at(-1)!({ sessionID: sid });
      while (tasks.size) await Promise.all([...tasks]);
      assert.deepEqual(errors, []);
    };
    return { ...flush, deps, params, hooks, set, prompt, calls: () => calls,
      text: () => readFile(dailyMemoryFile(workspaceDir, now), "utf8"),
      block: (promise: Promise<void>, entered: () => void) => { blockModel = promise; enteredModel = entered; } };
  }
  async function use(name: string) {
    const existing = hosts.get(name);
    if (existing) return existing;
    const result = await host(name);
    hosts.set(name, result);
    return result;
  }

  await check("same project saves independent sessions with real source markers", async () => {
    const h = await use("sessions");
    h.set("ses_flush_a", "FLUSHFIRSTNEEDLE");
    h.set("ses_flush_b", "FLUSHSECONDNEEDLE");
    await h.prompt("ses_flush_a");
    await h.prompt("ses_flush_b");
    const text = await h.text();
    assert.ok(text.includes("FLUSHFIRSTNEEDLE") && text.includes("FLUSHSECONDNEEDLE"));
    assert.ok(text.includes("<!-- mem-plus-capture-session:ses_flush_a -->"));
    assert.ok(text.includes("<!-- mem-plus-capture-session:ses_flush_b -->"));
    assert.equal(h.calls(), 2);
  });
  await check("host provenance records the real session identity", async () => {
    const h = await use("provenance");
    h.set("ses_flush_provenance", "FLUSHPROVENANCENEEDLE");
    await h.prompt("ses_flush_provenance");
    const relativePath = path.relative(home, dailyMemoryFile(h.params.ctx.location.directory, now)).replaceAll("\\", "/");
    assert.equal((await readMemoryArtifactProvenance({ workspaceDir: home, relativePath }))?.sessionId, "ses_flush_provenance");
  });
  await check("same session and cycle deduplicate across repeated prompts and hook recreation", async () => {
    const h = await use("dedup");
    h.set("ses_flush_dedup", "FLUSHDEDUPNEEDLE");
    await h.prompt("ses_flush_dedup");
    await h.prompt("ses_flush_dedup");
    await createFlushHooks(h.params);
    await h.prompt("ses_flush_dedup");
    assert.equal(h.calls(), 1);
  });
  await check("completed compaction opens a new same-day occupancy cycle", async () => {
    const h = await use("cycles");
    h.set("ses_flush_cycle", "FLUSHBEFORECYCLENEEDLE");
    await h.prompt("ses_flush_cycle");
    h.set("ses_flush_cycle", "FLUSHAFTERCYCLENEEDLE", "cmp_completed_1");
    await h.prompt("ses_flush_cycle");
    await h.prompt("ses_flush_cycle");
    assert.equal(h.calls(), 2);
    assert.ok((await h.text()).includes("FLUSHAFTERCYCLENEEDLE"));
  });
  await check("running and failed compactions do not advance occupancy cycle", async () => {
    const h = await use("incomplete-cycles");
    h.set("ses_flush_incomplete", "FLUSHINITIALCYCLENEEDLE");
    await h.prompt("ses_flush_incomplete");
    for (const status of ["running", "failed"]) {
      h.set("ses_flush_incomplete", "FLUSHINCOMPLETECYCLENEEDLE", `cmp_${status}`, status);
      await h.prompt("ses_flush_incomplete");
    }
    assert.equal(h.calls(), 1);
  });
  await check("overlapping sessions both finish while repeated same-cycle flushes share work", async () => {
    const h = await use("concurrent");
    h.set("ses_flush_concurrent_a", "FLUSHCONCURRENTANEEDLE");
    h.set("ses_flush_concurrent_b", "FLUSHCONCURRENTBNEEDLE");
    const entered = deferred();
    const release = deferred();
    h.block(release.promise, entered.resolve);
    const first = h.maybeFlush("ses_flush_concurrent_a", "occupancy");
    await entered.promise;
    const repeated = h.maybeFlush("ses_flush_concurrent_a", "occupancy");
    const second = h.maybeFlush("ses_flush_concurrent_b", "occupancy");
    release.resolve();
    await Promise.all([first, repeated, second]);
    assert.equal(h.calls(), 2);
    assert.ok((await h.text()).includes("FLUSHCONCURRENTBNEEDLE"));
  });
  await check("compaction event retries deduplicate and distinct event IDs both save", async () => {
    const h = await use("compaction-events");
    h.set("ses_flush_events", "FLUSHEVENTONENEEDLE");
    await h.maybeFlush("ses_flush_events", "compaction", { compactionID: "event_1" });
    await h.maybeFlush("ses_flush_events", "compaction", { compactionID: "event_1" });
    h.set("ses_flush_events", "FLUSHEVENTTWONEEDLE");
    await h.maybeFlush("ses_flush_events", "compaction", { compactionID: "event_2" });
    assert.equal(h.calls(), 2);
    assert.ok((await h.text()).includes("FLUSHEVENTTWONEEDLE"));
  });
  await check("flush keys safely encode session and cycle without accepting old project-wide markers", () => {
    const base = { trigger: "occupancy" as const, nowMs: now, sessionID: "ses_key_a" };
    const first = flushEntryKey(base);
    assert.match(first, /^[A-Za-z0-9_-]{1,180}$/u);
    assert.notEqual(first, flushEntryKey({ ...base, sessionID: "ses_key_b" }));
    assert.notEqual(first, flushEntryKey({ ...base, cycleID: "cmp_2" }));
  });
  await check("forget scrubs selected flush from hot, archive and index while retaining shared content", async () => {
    const h = await use("sessions");
    const relative = path.relative(home, dailyMemoryFile(h.params.ctx.location.directory, now));
    const archived = path.join(home, "archive", relative);
    await mkdir(path.dirname(archived), { recursive: true });
    await writeFile(archived, await h.text());
    const report = await forget({ sessionIds: ["ses_flush_a"], dryRun: false }, db);
    assert.deepEqual(report.refusals, []);
    for (const text of [await h.text(), await readFile(archived, "utf8")]) {
      assert.ok(!text.includes("FLUSHFIRSTNEEDLE"));
      assert.ok(text.includes("FLUSHSECONDNEEDLE"));
    }
    const hits = searchText({ db, query: "FLUSHFIRSTNEEDLE", currentProject: "",
      filters: { corpus: "memory", currentProjectOnly: false }, limit: 20 });
    assert.equal(hits.length, 0);
    assert.equal(isMemorySessionForgotten("ses_flush_a"), true);
  });
  await check("forgotten session cannot publish a later flush", async () => {
    const h = await use("sessions");
    const result = await runFlush({ deps: h.deps, sessionID: "ses_flush_a", trigger: "compaction", compactionID: "event_after_forget",
      loadRecentTurn: async () => ({ textResponses: ["FLUSHRESURRECTIONNEEDLE"], toolCalls: [] }), log: () => {} });
    assert.equal(result.kind, "failed");
    assert.ok(!(await h.text()).includes("FLUSHRESURRECTIONNEEDLE"));
  });
  await check("forget during extraction fences the pending flush at publication", async () => {
    const h = await use("forget-race");
    const entered = deferred();
    const release = deferred();
    h.block(release.promise, entered.resolve);
    h.set("ses_flush_race", "FLUSHRACEFORGOTTENNEEDLE");
    const flushing = h.maybeFlush("ses_flush_race", "compaction", { compactionID: "event_race" });
    await entered.promise;
    try { await forget({ sessionIds: ["ses_flush_race"], dryRun: false }, db); }
    finally { release.resolve(); }
    await flushing;
    assert.ok(!(await h.text()).includes("FLUSHRACEFORGOTTENNEEDLE"));
  });
  await check("missing session identity is refused before the model runs", async () => {
    const h = await use("missing-session");
    const result = await runFlush({ deps: h.deps, sessionID: "", trigger: "occupancy",
      loadRecentTurn: async () => ({ textResponses: ["FLUSHMISSINGSESSIONNEEDLE"], toolCalls: [] }), log: () => {} });
    assert.equal(result.kind, "failed");
    assert.equal(h.calls(), 0);
  });
  db.close();
  console.log(`memory flush: ${passed} passed, ${failed} failed`);
  if (failed) process.exitCode = 1;
}

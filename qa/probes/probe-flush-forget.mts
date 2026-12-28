// bun qa/probes/probe-flush-forget.mts
// Pre-compaction flush must honor forgotten fragments through real loadRecentTurn/runFlush:
// matched IDs and unverifiable IDs are excluded, unrelated later replies survive,
// and a forget that lands after extraction still fences publication.
// Host, model and KV are controlled; the temp home is removed after child exit.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

if (process.argv[2] !== "--child") {
  const scratch = path.join(tmpdir(), "opencode");
  await mkdir(scratch, { recursive: true });
  const root = await mkdtemp(path.join(scratch, "flush-forget-"));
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
  const { runFlush } = await import("../../plugin/src/flush-run.js");
  const { memoryHomeDir, dailyMemoryFile } = await import("../../plugin/src/paths.js");
  const { registerFragmentGuards, readFragmentGuard } = await import("../../plugin/src/fragment-guard.js");
  const { forgetFragments } = await import("../../plugin/src/forget-fragments.js");
  const { openIndexAt } = await import("../../plugin/src/memory-index.js");

  const home = memoryHomeDir();
  await mkdir(home, { recursive: true });
  const values = new Map<string, unknown>();
  configureMemoryCoreDreamingState(createStorageOpenKeyedStore({ storage: {
    get: async (key: string) => values.get(key),
    set: async (key: string, value: unknown) => { values.set(key, value); },
    remove: async (key: string) => { values.delete(key); },
    scan: async ({ prefix }: { prefix: string }) => ({ entries: [...values]
      .filter(([key]) => key.startsWith(prefix)).map(([key, value]) => ({ key, value })) }),
  } } as never), { writeWorkspaceDir: home });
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
  function assistant(text: string, id: string | undefined, created = now, tokens = 100) {
    return {
      type: "assistant",
      ...(id === undefined ? {} : { id }),
      time: { created },
      model: { id: "probe", providerID: "probe" },
      tokens: { input: tokens },
      content: [{ type: "text", text }],
    };
  }

  async function createHost(name: string) {
    const workspaceDir = path.join(root, name);
    await mkdir(workspaceDir, { recursive: true });
    const messages = new Map<string, unknown[]>();
    const hooks: ((event: { sessionID: string }) => Promise<unknown>)[] = [];
    const tasks = new Set<Promise<unknown>>();
    const errors: unknown[] = [];
    const logs: string[] = [];
    let calls = 0;
    let complete = async () => JSON.stringify({ type: "decision", summary: "FLUSHDEFAULTNEEDLE", tags: [] });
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
    const deps = createCaptureDependencies(ctx as never, async input => {
      calls++;
      return complete(input);
    });
    const runBackground = (task: Promise<unknown>) => {
      const tracked = task.catch(error => { errors.push(error); }).finally(() => tasks.delete(tracked));
      tasks.add(tracked);
    };
    const flush = await createFlushHooks({
      ctx: ctx as never, options: {}, isClosed: () => false, captureDeps: deps,
      indexAppended: async () => {},
      runBackground,
      log: (message: string) => { logs.push(message); },
    });
    const prompt = async (sessionID: string) => {
      await hooks.at(-1)!({ sessionID });
      while (tasks.size) await Promise.all([...tasks]);
      assert.deepEqual(errors, []);
    };
    return {
      ...flush, deps, logs, prompt,
      calls: () => calls,
      setMessages: (sessionID: string, list: unknown[]) => { messages.set(sessionID, list); },
      useModel: (fn: (input: { systemPrompt: string; prompt: string }) => Promise<string>) => {
        complete = async input => fn(input);
      },
      text: async () => readFile(dailyMemoryFile(workspaceDir, now), "utf8").catch(() => ""),
    };
  }

  await check("loadRecentTurn excludes matched and unverifiable replies but keeps later unrelated reply", async () => {
    const h = await createHost("filter");
    const sessionID = "ses_flush_filter";
    const forgotten = "reply_filter_forgotten";
    await registerFragmentGuards(home, [{ sessionId: sessionID, messageId: forgotten }]);
    h.setMessages(sessionID, [
      { type: "user", id: "user_filter", text: "question", time: { created: now } },
      assistant("FLUSHSECRETREPLYNEEDLE", forgotten, now + 1),
      assistant("FLUSHNOIDNEEDLE", undefined, now + 2),
      assistant("FLUSHINVALIDIDNEEDLE", "bad id!", now + 3),
      assistant("FLUSHSAFELATERNEEDLE", "reply_filter_safe", now + 4, 950),
    ]);
    let seenPrompt = "";
    h.useModel(async ({ prompt }) => {
      seenPrompt = prompt;
      return JSON.stringify({ type: "decision", summary: "FLUSHSAFELATERSUMMARY", tags: [] });
    });
    await h.maybeFlush(sessionID, "occupancy");
    assert.equal(h.calls(), 1);
    assert.match(seenPrompt, /FLUSHSAFELATERNEEDLE/u);
    assert.doesNotMatch(seenPrompt, /FLUSHSECRETREPLYNEEDLE|FLUSHNOIDNEEDLE|FLUSHINVALIDIDNEEDLE/u);
    const text = await h.text();
    assert.ok(text.includes("FLUSHSAFELATERSUMMARY"));
    assert.doesNotMatch(text, /FLUSHSECRETREPLYNEEDLE|FLUSHNOIDNEEDLE|FLUSHINVALIDIDNEEDLE/u);
  });

  await check("real forgetFragments registration fences a later pre-compaction flush", async () => {
    const h = await createHost("real-forget");
    const sessionID = "ses_flush_real_forget";
    const forgottenId = "reply_real_forget";
    const term = "FLUSHREALFORGETTERM";
    const source = path.join(home, "memory", "real-forget", "2026-12-28.md");
    await mkdir(path.dirname(source), { recursive: true });
    await writeFile(source, [
      `<!-- mem-plus-session:${sessionID} -->`,
      "---",
      "## 2026-12-28T00:00:00Z · assistant",
      `<!-- mem-plus-message:${forgottenId} -->`,
      `${term} private body`,
      "",
    ].join("\n"));
    const preview = await forgetFragments({ db, home, terms: [term], dryRun: true });
    assert.deepEqual(preview.refusals, []);
    const applied = await forgetFragments({ db, home, terms: [term], dryRun: false, token: preview.token });
    assert.deepEqual(applied.refusals, []);
    assert.ok((await readFragmentGuard(home, sessionID)).has(forgottenId));
    h.setMessages(sessionID, [
      assistant(`${term} was in this reply`, forgottenId, now + 1),
      assistant("FLUSHREALSURVIVORNEEDLE", "reply_real_safe", now + 2, 950),
    ]);
    let seenPrompt = "";
    h.useModel(async ({ prompt }) => {
      seenPrompt = prompt;
      return JSON.stringify({ type: "decision", summary: "FLUSHREALSURVIVORSUMMARY", tags: [] });
    });
    await h.maybeFlush(sessionID, "occupancy");
    assert.equal(h.calls(), 1);
    assert.match(seenPrompt, /FLUSHREALSURVIVORNEEDLE/u);
    assert.doesNotMatch(seenPrompt, new RegExp(term, "u"));
    const text = await h.text();
    assert.ok(text.includes("FLUSHREALSURVIVORSUMMARY"));
    assert.doesNotMatch(text, new RegExp(term, "u"));
  });

  await check("forget during extraction fences the pending flush before publication", async () => {
    const h = await createHost("race");
    const sessionID = "ses_flush_forget_race";
    const forgottenId = "reply_forget_race";
    h.setMessages(sessionID, [
      assistant("FLUSHRACESECRETNEEDLE", forgottenId, now + 1),
      assistant("FLUSHRACESAFENEEDLE", "reply_forget_race_safe", now + 2, 950),
    ]);
    const entered = deferred();
    const release = deferred();
    let seenPrompt = "";
    h.useModel(async ({ prompt }) => {
      seenPrompt = prompt;
      entered.resolve();
      await release.promise;
      await registerFragmentGuards(home, [{ sessionId: sessionID, messageId: forgottenId }]);
      return JSON.stringify({ type: "decision", summary: "FLUSHRACESECRETNEEDLE", tags: [] });
    });
    const flushing = h.maybeFlush(sessionID, "occupancy");
    await entered.promise;
    release.resolve();
    await flushing;
    assert.equal(h.calls(), 1);
    assert.match(seenPrompt, /FLUSHRACESECRETNEEDLE/u);
    const text = await h.text();
    assert.doesNotMatch(text, /FLUSHRACESECRETNEEDLE/u);
    assert.ok(h.logs.some(line => line.includes("forgotten source")), `expected fence log, got ${h.logs.join(" | ")}`);
  });

  await check("unreadable guard and unverified loader source fail closed before extraction", async () => {
    const h = await createHost("guard-failure");
    const sessionID = "ses_flush_guard_failure";
    h.setMessages(sessionID, [assistant("FLUSHGUARDUNREADABLESECRET", "reply_guard_failure", now + 1, 950)]);
    await registerFragmentGuards(home, [{ sessionId: sessionID, messageId: "reply_guard_seed" }]);
    for (const [key, raw] of values) {
      if (key.includes("forgotten-message-ids")) {
        const wrapper = raw as { v: { value: unknown } };
        wrapper.v.value = "not-a-guard-array";
      }
    }
    await h.maybeFlush(sessionID, "occupancy");
    assert.equal(h.calls(), 0);
    assert.doesNotMatch(await h.text(), /FLUSHGUARDUNREADABLESECRET/u);

    const result = await runFlush({
      deps: h.deps,
      sessionID: "ses_flush_unverified_source",
      trigger: "occupancy",
      loadRecentTurn: async () => ({ textResponses: ["FLUSHUNVERIFIEDNEEDLE"], toolCalls: [] }),
      log: () => {},
    });
    assert.equal(result.kind, "skipped");
    assert.equal(h.calls(), 0);
    assert.doesNotMatch(await h.text(), /FLUSHUNVERIFIEDNEEDLE/u);
  });

  db.close();
  console.log(`flush forget fence: ${passed} passed, ${failed} failed`);
  if (failed) process.exitCode = 1;
}

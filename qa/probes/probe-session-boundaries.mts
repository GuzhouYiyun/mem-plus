// bun qa/probes/probe-session-boundaries.mts
// Real snapshot/capture writers; only host history, extraction and KV are synthetic.
// No service discovery, live files, real databases or models.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

if (process.argv[2] !== "--child") {
  const root = await mkdtemp(path.join(tmpdir(), "opencode", "session-boundaries-"));
  try {
    const child = Bun.spawn([process.execPath, import.meta.path, "--child", root], { stdout: "inherit", stderr: "inherit" });
    assert.equal(await child.exited, 0);
  } finally { await rm(root, { recursive: true, force: true }); }
} else {
  const root = process.argv[3]!;
  process.env.XDG_CONFIG_HOME = path.join(root, "config");
  process.env.OPENCLAW_STATE_DIR = path.join(root, "state");
  delete process.env.OPENCODE_CONFIG_DIR;
  const { configureMemoryCoreDreamingState } = await import("../../extensions/memory-core/src/dreaming-state.js");
  const { createStorageOpenKeyedStore } = await import("../../plugin/src/kv.js");
  const { writeSessionSnapshot } = await import("../../plugin/src/snapshot.js");
  const { createCaptureDependencies, loadAssistantTurn } = await import("../../plugin/src/capture-deps.js");
  const { recordCapturePrompt, performCapture } = await import("../../extensions/memory-core/src/capture/index.js");
  const { listAllCapturePrompts } = await import("../../extensions/memory-core/src/capture/landing.js");
  const { memoryHomeDir, memoryDir, titleSlug } = await import("../../plugin/src/paths.js");
  const { formatMemoryDreamingDay } = await import("../../extensions/memory-core/src/capture/day.js");
  const state = new Map<string, unknown>();
  let rejectReaderDelete = false;
  configureMemoryCoreDreamingState(createStorageOpenKeyedStore({ storage: {
    get: async (key: string) => state.get(key),
    set: async (key: string, value: unknown) => { state.set(key, value); },
    remove: async (key: string) => {
      if (rejectReaderDelete && key.includes("snapshot-readers")) throw new Error("reader cleanup unavailable");
      state.delete(key);
    },
    scan: async ({ prefix }: { prefix: string }) => ({ entries: [...state]
      .filter(([key]) => key.startsWith(prefix)).map(([key, value]) => ({ key, value })) }),
  } } as never), { writeWorkspaceDir: memoryHomeDir() });
  const workspace = path.join(root, "project");
  await mkdir(workspace, { recursive: true });
  const now = Date.now();
  const u = (id: string) => ({ id, type: "user", text: `REQUEST_${id}`, time: { created: now } });
  const a = (id: string) => ({ id, type: "assistant", content: [{ type: "text", text: `ANSWER_${id}` }], time: { created: now + 1 } });
  const idle = { id: "idle", type: "idle", outcome: "succeeded", time: { created: now + 2 } };
  let timeline: unknown[] = [u("u1"), a("a1"), idle];
  let context: unknown[] = timeline;
  const host = { location: { directory: workspace }, session: {
    get: async ({ sessionID }: { sessionID: string }) => ({ id: sessionID, title: "Same title", time: { created: now, updated: now }, location: { directory: workspace } }),
    context: async () => context,
  } };
  const fullPage = async () => ({ data: timeline.toReversed() });
  let passed = 0;
  async function check(name: string, verify: () => Promise<void>) {
    await verify(); passed++; console.log(`PASS ${name}`);
  }
  await check("same-day matching titles preserve both sessions", async () => {
    const first = await writeSessionSnapshot(host as never, "ses_a", fullPage); assert.ok(first);
    timeline = [u("u2"), a("a2"), idle];
    const second = await writeSessionSnapshot(host as never, "ses_b", fullPage); assert.ok(second);
    assert.notEqual(first.path, second.path);
    assert.match(await readFile(first.path, "utf8"), /ANSWER_a1/);
    assert.match(await readFile(second.path, "utf8"), /ANSWER_a2/);
  });
  await check("renaming keeps one searchable snapshot and preserves historical files", async () => {
    const { openIndexAt, searchText, memoryRelativePath } = await import("../../plugin/src/memory-index.js");
    const { discoverHomeFiles, reindexFiles, indexWrittenFile } = await import("../../plugin/src/memory-scan.js");
    const db = openIndexAt(path.join(root, "rename.db")); assert.ok(db);
    const sid = "ses_rename";
    const save = (title: string, updated: number, reply: string) => writeSessionSnapshot({ ...host, session: {
      get: async () => ({ ...await host.session.get({ sessionID: sid }), title, time: { created: now, updated } }),
    } } as never, sid, async () => ({ data: [idle, a(reply), u("sharedneedle")] }));
    const scan = async () => reindexFiles({ db, root: "home", files: await discoverHomeFiles(), memoryHome: memoryHomeDir(), log: () => {} });
    const hits = (query: string) => searchText({ db, query, filters: {}, limit: 10 }).map(hit => hit.path);
    try {
      const original = await save("Before rename", now, "outdatedneedle"); assert.ok(original);
      const before = await readFile(original.path, "utf8");
      await scan();
      const latest = await save("After rename", now + 10, "currentneedle"); assert.ok(latest);
      await scan();
      assert.deepEqual(hits("sharedneedle"), [memoryRelativePath(latest.path)]);
      assert.equal(original.path, latest.path);
      assert.match(await readFile(latest.path, "utf8"), /# After rename/);
      const legacy = path.join(path.dirname(latest.path), `${formatMemoryDreamingDay(now)}-before-rename.md`);
      await writeFile(legacy, before);
      await indexWrittenFile({ db, file: legacy, root: "home", project: path.basename(path.dirname(legacy)), memoryHome: memoryHomeDir(), log: () => {} });
      assert.equal(hits("sharedneedle").length, 2);
      await scan();
      assert.deepEqual(hits("outdatedneedle"), []);
      assert.deepEqual(hits("currentneedle"), [memoryRelativePath(latest.path)]);
      // A single snapshot now keeps the header, user and assistant separate.
      assert.deepEqual(db.prepare(`SELECT m.value FROM memory_index_chunks c LEFT JOIN memory_index_meta m
        ON m.key='mem-plus-role:' || c.id WHERE c.path=? ORDER BY c.start_line`).all(memoryRelativePath(latest.path))
        .map(row => row.value), ["mixed", "user", "assistant"]);
      assert.equal((await scan()).indexed, 0);
      assert.equal((await save("Before rename", now + 20, "currentneedle"))?.path, latest.path);
      assert.equal(await readFile(legacy, "utf8"), before);
      await writeFile(legacy, before.replace(`- updated: ${new Date(now).toISOString()}`, `- updated: ${new Date(now + 20).toISOString()}`));
      await scan();
      assert.equal(hits("sharedneedle").length, 2, "equal host times cannot establish order");
      await writeFile(legacy, before);
      await writeFile(latest.path, (await readFile(latest.path, "utf8")).replace("currentneedle", "replacementneedle"));
      db.exec(`CREATE TRIGGER fail_new_revision BEFORE INSERT ON memory_index_chunks
        WHEN NEW.text LIKE '%replacementneedle%' BEGIN SELECT RAISE(ABORT, 'publication failed'); END`);
      await scan();
      assert.deepEqual(hits("outdatedneedle"), [memoryRelativePath(legacy)]);
      assert.deepEqual(hits("replacementneedle"), []);
      db.exec("DROP TRIGGER fail_new_revision");
      await scan();
      assert.deepEqual(hits("replacementneedle"), [memoryRelativePath(latest.path)]);
      assert.deepEqual(hits("outdatedneedle"), []);
    } finally { db.close(); }
  });
  await check("untitled legacy snapshot survives naming and a second rename", async () => {
    const sid = "ses_untitled_XYZ";
    const save = (title: string) => writeSessionSnapshot({ ...host, session: {
      get: async () => ({ ...await host.session.get({ sessionID: sid }), title }),
    } } as never, sid, fullPage);
    const first = await save(""); assert.ok(first);
    const legacy = path.join(path.dirname(first.path), `${formatMemoryDreamingDay(now)}-${titleSlug("", sid)}.md`);
    await writeFile(legacy, await readFile(first.path)); await rm(first.path);
    assert.equal((await save("First name"))?.path, legacy);
    assert.equal((await save("Second name"))?.path, legacy);
    assert.match(await readFile(legacy, "utf8"), /# Second name/);
  });
  await check("compaction reads every durable page in chronological order", async () => {
    context = [u("u2"), a("a2"), idle];
    timeline = [u("u1"), a("a1"), { ...idle, id: "idle1" }, ...context];
    const cursors: (string | undefined)[] = [];
    const snapshot = await writeSessionSnapshot(host as never, "ses_a", async (_sid, cursor) => {
      cursors.push(cursor);
      return cursor ? { data: timeline.slice(0, 3).toReversed() } : { data: timeline.slice(3).toReversed(), cursor: { next: "older" } };
    });
    assert.ok(snapshot);
    const text = await readFile(snapshot.path, "utf8");
    assert.ok(text.indexOf("REQUEST_u1") < text.indexOf("REQUEST_u2"));
    assert.match(text, /ANSWER_a1/); assert.match(text, /ANSWER_a2/);
    assert.deepEqual(cursors, [undefined, "older"]);
  });
  await check("partial or cyclic transcript reads preserve previous snapshot bytes", async () => {
    const saved = await writeSessionSnapshot(host as never, "ses_a", fullPage); assert.ok(saved);
    const before = await readFile(saved.path, "utf8");
    await assert.rejects(writeSessionSnapshot(host as never, "ses_a", async (_sid, cursor) => {
      if (cursor) throw new Error("history offline");
      return { data: [a("partial")], cursor: { next: "older" } };
    }), /history offline/);
    await assert.rejects(writeSessionSnapshot(host as never, "ses_a", async () => ({ data: [a("partial")], cursor: { next: "repeat" } })), /repeated a cursor/);
    assert.equal(await readFile(saved.path, "utf8"), before);
    assert.ok((await readdir(path.dirname(saved.path))).every(name => !name.endsWith(".tmp")));
  });
  await check("a late old page cannot replace a newer snapshot or its searchable reply", async () => {
    const { openIndexAt, searchText } = await import("../../plugin/src/memory-index.js");
    const { createIndexWrites } = await import("../../plugin/src/index-writes.js");
    const db = openIndexAt(path.join(root, "race.db")); assert.ok(db);
    const writer = createIndexWrites({ db, workspaceDir: workspace, embedderId: "probe", log: () => {}, queueEmbed: assert.fail });
    const publish = async (page: typeof fullPage) => {
      const result = await writeSessionSnapshot(host as never, "ses_race", page);
      if (result) await writer.indexReplaced([result.path], { snapshots: new Map([[result.path, result]]) });
      return result;
    };
    const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
    const old = publish(async () => {
      entered.resolve(); await release.promise;
      return { data: [idle, a("earlierreply"), u("first")] };
    });
    await entered.promise;
    try {
      const latest = await publish(async () => ({ data: [idle, a("newestreply"), u("second"), a("earlierreply"), u("first")] }));
      assert.ok(latest);
      release.resolve(); assert.equal(await old, null);
      assert.match(await readFile(latest.path, "utf8"), /ANSWER_newestreply/);
      assert.ok(searchText({ db, query: "newestreply", filters: {}, limit: 5 }).length);
      assert.equal(db.prepare("SELECT count(DISTINCT path) n FROM memory_index_chunks").get().n, 1);
      assert.deepEqual(db.prepare(`SELECT m.value FROM memory_index_chunks c LEFT JOIN memory_index_meta m
        ON m.key='mem-plus-role:' || c.id ORDER BY c.start_line`).all().map(row => row.value),
        ["mixed", "user", "assistant", "user", "assistant"]);
    } finally { release.resolve(); await old; db.close(); }
  });
  await check("a failed newer read leaves an in-flight valid snapshot eligible", async () => {
    const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
    const old = writeSessionSnapshot(host as never, "ses_retry", async () => {
      entered.resolve(); await release.promise; return fullPage();
    });
    await entered.promise;
    try {
      await assert.rejects(writeSessionSnapshot(host as never, "ses_retry", async () => { throw new Error("offline"); }), /offline/);
    } finally { release.resolve(); }
    const saved = await old; assert.ok(saved);
    assert.match(await readFile(saved.path, "utf8"), /ANSWER_a2/);
  });
  await check("an earlier successful write keeps a newer reader eligible", async () => {
    const first = Promise.withResolvers<void>(), second = Promise.withResolvers<void>();
    const releaseFirst = Promise.withResolvers<void>(), releaseSecond = Promise.withResolvers<void>();
    const older = writeSessionSnapshot(host as never, "ses_order", async () => {
      first.resolve(); await releaseFirst.promise; return { data: [idle, a("a1"), u("u1")] };
    });
    await first.promise;
    const newer = writeSessionSnapshot(host as never, "ses_order", async () => {
      second.resolve(); await releaseSecond.promise; return fullPage();
    });
    await second.promise;
    releaseFirst.resolve();
    try { assert.ok(await older); } finally { releaseSecond.resolve(); }
    const saved = await newer; assert.ok(saved);
    assert.match(await readFile(saved.path, "utf8"), /ANSWER_a2/);
  });
  await check("failed rename withdraws only the newer reader", async () => {
    const seed = await writeSessionSnapshot(host as never, "ses_disk", fullPage); assert.ok(seed);
    await rm(seed.path); await mkdir(seed.path);
    const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
    const older = writeSessionSnapshot(host as never, "ses_disk", async () => {
      entered.resolve(); await release.promise; return fullPage();
    });
    await entered.promise;
    try {
      await assert.rejects(writeSessionSnapshot(host as never, "ses_disk", fullPage), (e: any) => e.syscall === "rename");
    } finally { await rm(seed.path, { recursive: true }); release.resolve(); }
    assert.equal((await older)?.path, seed.path);
    assert.match(await readFile(seed.path, "utf8"), /ANSWER_a2/);
    assert.ok(![...state.keys()].some(key => key.includes("snapshot-readers")));
  });
  await check("reader cleanup outage after rename cannot re-enable an old writer", async () => {
    const seed = await writeSessionSnapshot(host as never, "ses_outage", fullPage); assert.ok(seed);
    const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
    const old = writeSessionSnapshot(host as never, "ses_outage", async () => {
      entered.resolve(); await release.promise; return fullPage();
    });
    await entered.promise;
    rejectReaderDelete = true;
    try {
      await assert.rejects(writeSessionSnapshot(host as never, "ses_outage", async () => ({
        data: [idle, a("survivingreply"), u("latest")],
      })), /reader cleanup unavailable/);
      assert.match(await readFile(seed.path, "utf8"), /ANSWER_survivingreply/);
    } finally { rejectReaderDelete = false; release.resolve(); }
    const stale = await old;
    assert.match(await readFile(seed.path, "utf8"), /ANSWER_survivingreply/);
    assert.equal(stale, null);
    const { openIndexAt, searchText, memoryRelativePath } = await import("../../plugin/src/memory-index.js");
    const { discoverHomeFiles, reindexFiles } = await import("../../plugin/src/memory-scan.js");
    const db = openIndexAt(path.join(root, "outage.db")); assert.ok(db);
    try {
      await reindexFiles({ db, root: "home", files: await discoverHomeFiles(), memoryHome: memoryHomeDir(), log: () => {} });
      const relative = memoryRelativePath(seed.path);
      assert.equal(db.prepare("SELECT count(*) n FROM memory_index_chunks WHERE path=?").get(relative).n, 3);
      assert.ok(searchText({ db, query: "survivingreply", filters: {}, limit: 5 }).some(hit => hit.path === relative));
    } finally { db.close(); }
  });
  await check("legacy path is reused only by its recorded session", async () => {
    const file = path.join(memoryDir(workspace), `${formatMemoryDreamingDay(now)}-${titleSlug("Same title", "ses_legacy")}.md`);
    await writeFile(file, "<!-- mem-plus-session:ses_legacy -->\n\nLEGACY\n");
    const owner = await writeSessionSnapshot(host as never, "ses_legacy", fullPage); assert.equal(owner?.path, file);
    const before = await readFile(file, "utf8");
    const other = await writeSessionSnapshot(host as never, "ses_other", fullPage); assert.ok(other);
    assert.notEqual(other.path, file); assert.equal(await readFile(file, "utf8"), before);
  });
  for (const skip of [false, true]) {
    await check(`streaming next turn remains pending before ${skip ? "skip" : "capture"} and settles once`, async () => {
      state.clear();
      const sessionId = `ses_stream_${skip}`;
      const q1 = u(`q1_${skip}`), q2 = u(`q2_${skip}`);
      timeline = [q1, a("done1"), idle, q2, a("streaming")]; context = timeline;
      const first = await recordCapturePrompt({ workspaceDir: workspace, sessionId, messageId: q1.id, content: q1.text, nowMs: now });
      const second = await recordCapturePrompt({ workspaceDir: workspace, sessionId, messageId: q2.id, content: q2.text, nowMs: now });
      let calls = 0;
      const deps = createCaptureDependencies(host as never, async () => { calls++; return JSON.stringify({ type: skip ? "skip" : "decision", summary: `BOUNDARY_${sessionId}_${calls}`, tags: [] }); }, fullPage);
      const initial = await performCapture({ deps, sessionId, nowMs: now });
      assert.equal(initial.length, 2);
      assert.equal(initial.find(row => row.promptId === first.id)?.kind, skip ? "skipped" : "captured");
      assert.equal(initial.find(row => row.promptId === second.id)?.kind, "pending");
      let pending = (await listAllCapturePrompts()).find(row => row.id === second.id);
      assert.ok(pending); assert.equal(pending.captured, 0); assert.equal(pending.captureAttempts, 0); assert.equal(calls, 1);
      timeline = [...timeline.slice(0, -1), a("completed2"), { ...idle, id: "idle2" }]; context = timeline;
      const final = await performCapture({ deps, sessionId, nowMs: now });
      assert.equal(final.length, 1); assert.equal(final[0]?.promptId, second.id); assert.equal(calls, 2);
      assert.deepEqual(await performCapture({ deps, sessionId, nowMs: now }), []);
    });
  }
  await check("tool-step completion and a steered user are not terminal boundaries", async () => {
    state.clear();
    const prompt = u("tool-user");
    const record = await recordCapturePrompt({ workspaceDir: workspace, sessionId: "ses_tool", messageId: prompt.id, content: prompt.text, nowMs: now });
    timeline = [prompt, { ...a("step"), finish: "tool-calls", time: { created: now, completed: now + 1 } }, u("steered"), a("partial")];
    context = timeline;
    assert.equal(await loadAssistantTurn(host as never, record, fullPage), null);
    timeline.push(idle);
    assert.deepEqual((await loadAssistantTurn(host as never, record, fullPage))?.textResponses, ["ANSWER_step"]);
  });
  console.log(`session boundaries: ${passed}/${passed} passed`);
}

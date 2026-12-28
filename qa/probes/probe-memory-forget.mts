// bun qa/probes/probe-memory-forget.mts
// Exercise real snapshot/capture writers, forget, archive and index rebuilds.
// Host messages and KV are controlled; every file and SQLite database is disposable.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}

if (!["--child", "--lock-peer", "--read-fence-empty"].includes(process.argv[2] ?? "")) {
  const scratch = path.join(tmpdir(), "opencode");
  await mkdir(scratch, { recursive: true });
  const root = await mkdtemp(path.join(scratch, "memory-forget-"));
  try {
    const child = Bun.spawn([process.execPath, import.meta.path, "--child", root], {
      stdout: "inherit", stderr: "inherit",
    });
    assert.equal(await child.exited, 0);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
} else {
  const root = process.argv[3]!;
  process.env.OPENCLAW_STATE_DIR = path.join(root, "state");
  process.env.XDG_CONFIG_HOME = path.join(root, "config");
  delete process.env.OPENCODE_CONFIG_DIR;
  const { configureMemoryCoreDreamingState, readMemoryCoreWorkspaceEntries,
    writeMemoryCoreWorkspaceEntry, deleteMemoryCoreWorkspaceEntry, SHORT_TERM_RECALL_NAMESPACE, SHORT_TERM_PHASE_SIGNAL_NAMESPACE,
  } = await import("../../extensions/memory-core/src/dreaming-state.js");
  const { createStorageOpenKeyedStore } = await import("../../plugin/src/kv.js");
  const { memoryHomeDir, homeProjectMemoryDir } = await import("../../plugin/src/paths.js");
  const state = new Map<string, unknown>();
  let failBackupWrite = false;
  let failRecallDelete = false;
  let failPhaseDelete = false;
  let beforeGet: ((key: string) => Promise<void>) | undefined;
  let beforeSet: ((key: string, value: unknown) => Promise<void>) | undefined;
  let beforeScan: ((prefix: string) => Promise<void>) | undefined;
  configureMemoryCoreDreamingState(createStorageOpenKeyedStore({ storage: {
    get: async (key: string) => { await beforeGet?.(key); return state.get(key); },
    set: async (key: string, value: unknown) => {
      await beforeSet?.(key, value);
      if (failBackupWrite && key.includes("dreaming-memory-backups/")) throw new Error("Injected backup failure");
      state.set(key, value);
    },
    remove: async (key: string) => {
      if (failRecallDelete && key.includes("short-term-recall/")) throw new Error("Injected recall failure");
      if (failPhaseDelete && key.includes("short-term-phase-signals/")) throw new Error("Injected phase failure");
      state.delete(key);
    },
    scan: async ({ prefix }: { prefix: string }) => {
      await beforeScan?.(prefix);
      return { entries: [...state].filter(([key]) => key.startsWith(prefix)).map(([key, value]) => ({ key, value })) };
    },
  } } as never), { writeWorkspaceDir: memoryHomeDir() });
  const { withMemoryWorkspaceLock } = await import("../../extensions/memory-core/src/memory-workspace-lock.js");
  if (process.argv[2] === "--lock-peer") {
    const release = deferred();
    process.on("message", message => { if (message === "release") release.resolve(); });
    await withMemoryWorkspaceLock(memoryHomeDir(), async () => {
      process.send?.("held");
      await release.promise;
    });
    process.exit(0);
  }
  const { openIndexAt, indexDocument, search, searchText, storeVector, pruneIndexRetention } = await import("../../plugin/src/memory-index.js");
  const { discoverHomeFiles, reindexFiles, indexWrittenFile } = await import("../../plugin/src/memory-scan.js");
  const { forget } = await import("../../plugin/src/forget.js");
  const { writeSessionSnapshot } = await import("../../plugin/src/snapshot.js");
  const { recordMemoryEntryOrigins, recordMemorySessionTombstones, listMemorySessionTombstones, listForgottenMemoryEntryKeys } = await import("../../extensions/memory-core/src/memory-entry-origins.js");
  const { storeMemoryPreimage, readMemoryPreimages } = await import("../../extensions/memory-core/src/dreaming-consolidation-artifacts.js");
  const { createCaptureDependencies } = await import("../../plugin/src/capture-deps.js");
  const { recordCapturePrompt, listAllCapturePrompts } = await import("../../extensions/memory-core/src/capture/landing.js");
  const { renderCaptureEntry } = await import("../../extensions/memory-core/src/capture/render.js");
  const { performCapture } = await import("../../extensions/memory-core/src/capture/pipeline.js");
  const { readMemorySourceFile } = await import("../../plugin/src/memory-source.js");
  const { readCaptureEntryOrigins, scrubMemoryContent } = await import("../../extensions/memory-core/src/memory-forget-content.js");
  const { recordShortTermRecalls, readShortTermRecallEntries } = await import("../../extensions/memory-core/src/short-term-promotion-record.js");
  const { rankShortTermPromotionCandidates } = await import("../../extensions/memory-core/src/short-term-promotion.js");
  const { loadShortTermPromotionDreamingStats, recordDreamingPhaseSignals } = await import("../../extensions/memory-core/src/short-term-promotion-stats.js");
  const { runDreamingSweepPhases } = await import("../../extensions/memory-core/src/dreaming-phases.js");
  const { createShortTermRecallSourceVersion, readShortTermRecallSourceVersion } = await import("../../extensions/memory-core/src/short-term-recall-source.js");
  const { normalizeShortTermRecallStore, SHORT_TERM_RECALL_MAX_ENTRIES } = await import("../../extensions/memory-core/src/short-term-promotion-utils.js");
  const { readStore } = await import("../../extensions/memory-core/src/short-term-promotion-store.js");
  const { readMemoryHostEventRecords } = await import("../../src/memory-host-sdk/events.js");
  type Recall = import("../../extensions/memory-core/src/short-term-promotion-types.js").ShortTermRecallEntry;
  const home = memoryHomeDir();
  assert.ok(path.resolve(home).startsWith(path.resolve(root) + path.sep));
  if (process.argv[2] === "--read-fence-empty") {
    const stateExists = () => stat(process.env.OPENCLAW_STATE_DIR!).then(() => true, () => false);
    assert.equal(await stateExists(), false);
    await readStore(home, "2026-11-30T08:00:00.000Z");
    assert.equal(await stateExists(), false, "runtime reads must not create or migrate the origin database");
    process.exit(0);
  }
  await mkdir(home, { recursive: true });
  const db = openIndexAt(path.join(root, "index.db"));
  assert.ok(db);
  const now = Date.parse("2026-11-30T08:00:00Z");
  let passed = 0;
  let failed = 0;
  async function check(name: string, task: () => unknown | Promise<unknown>) {
    try { await task(); passed++; console.log(`PASS ${name}`); }
    catch (error) { failed++; console.error(`FAIL ${name}: ${error}`); }
  }
  const hasFile = async (file: string) => stat(file).then(() => true, () => false);
  const put = async (relative: string, text: string, targetDb = db) => {
    const file = path.join(home, relative);
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, text);
    indexDocument({ db: targetDb, file, root: "home", text, bytes: Buffer.byteLength(text), mtime: now });
    return file;
  };
  const hits = (query: string) => searchText({ db, query, currentProject: "",
    filters: { corpus: "memory", currentProjectOnly: false }, limit: 20 });
  const origins = (sid: string, key: string) => recordMemoryEntryOrigins({ agentId: "main", origins: [
    { entryKey: key, agentId: "main", sessionId: sid, sessionKey: null, originClass: "agent", observedAt: now },
  ] });
  const ctxFor = (sid: string, text: string, extra = {}) => ({
    location: { directory: path.join(root, sid) },
    session: {
      get: async () => ({ id: sid, title: sid, time: { created: now, updated: now }, location: { directory: path.join(root, sid) } }),
      context: async () => [{ type: "user", id: `msg_${sid}`, text, time: { created: now } },
        { type: "assistant", content: [{ type: "text", text: `Completed ${text}` }], time: { created: now + 1 } },
        { type: "idle", time: { created: now + 2 } }],
    }, ...extra,
  });

  const sid = "ses_forget_snapshot";
  const ctx = ctxFor(sid, "snapshotforgetneedle");
  const snapshot = await writeSessionSnapshot(ctx as never, sid, async () => ({ data: (await ctx.session.context()).toReversed() }));
  assert.ok(snapshot);
  await put(path.relative(home, snapshot.path), await readFile(snapshot.path, "utf8"));
  const preview = await forget({ sessionIds: [sid], dryRun: true }, db);
  await check("preview counts snapshot without changing file or tombstone", async () => {
    assert.ok(preview.artifacts.memoryFiles > 0);
    assert.ok(preview.artifacts.indexChunks > 0);
    assert.equal(await hasFile(snapshot.path), true);
    assert.equal(listMemorySessionTombstones({ agentId: "main", sessionIds: [sid] }).length, 0);
  });
  const snapshotReport = await forget({ sessionIds: [sid], dryRun: false }, db);
  await check("forget removes entire selected snapshot and search rows", async () => {
    assert.equal(await hasFile(snapshot.path), false);
    assert.equal(hits("snapshotforgetneedle").length, 0);
    assert.ok(snapshotReport.artifacts.tombstones);
  });
  await check("same session cannot recreate snapshot after tombstone", async () => {
    assert.equal(await writeSessionSnapshot(ctx as never, sid), null);
    assert.equal(await hasFile(snapshot.path), false);
  });

  const captureSid = "ses_forget_capture";
  const captureCtx = ctxFor(captureSid, "captureforgetneedle");
  const deps = createCaptureDependencies(captureCtx as never, async () => JSON.stringify({
    type: "decision", summary: "captureforgetneedle", tags: [],
  }));
  const record = await recordCapturePrompt({ workspaceDir: captureCtx.location.directory,
    sessionId: captureSid, messageId: `msg_${captureSid}`, content: "captureforgetneedle", nowMs: now });
  await performCapture({ deps, nowMs: now });
  const daily = path.join(homeProjectMemoryDir(record.workspaceDir), "2026-11-30.md");
  const retained = renderCaptureEntry({ summary: { type: "decision", summary: "othercaptureneedle", tags: [] },
    entryKey: "other-capture-key", nowMs: now });
  // Remove only the new source marker to exercise legacy landing-record resolution too.
  const legacy = (await readFile(daily, "utf8")).replace(/^<!-- mem-plus-capture-session:.* -->\r?\n/gmu, "");
  await writeFile(daily, legacy + "\n" + retained);
  await put(path.relative(home, daily), await readFile(daily, "utf8"));
  const dailyRelative = path.relative(home, daily).replaceAll("\\", "/");
  const retainedStart = (legacy + "\n").split("\n").length;
  const recallKeys = ["selected-shared-recall", "retained-shared-recall"];
  for (const [index, recallKey] of recallKeys.entries()) {
    const projection = { key: recallKey, path: dailyRelative, source: "memory", snippet: index ? "othercaptureneedle" : "captureforgetneedle",
      startLine: index ? retainedStart : 1, endLine: index ? retainedStart + retained.split("\n").length - 1 : legacy.split("\n").length - 1 };
    await writeMemoryCoreWorkspaceEntry({ namespace: SHORT_TERM_RECALL_NAMESPACE, workspaceDir: home,
      key: recallKey, value: { ...projection, sourceVersion: createShortTermRecallSourceVersion(projection,
        createHash("sha256").update(await readFile(daily)).digest("hex")) } });
    await writeMemoryCoreWorkspaceEntry({ namespace: SHORT_TERM_PHASE_SIGNAL_NAMESPACE, workspaceDir: home,
      key: recallKey, value: { key: recallKey, lightHits: 1, remHits: 0 } });
  }
  await forget({ sessionIds: [captureSid], dryRun: false }, db);
  await check("legacy capture resolved from landing record; other entry survives", async () => {
    const text = await readFile(daily, "utf8");
    assert.ok(!text.includes("captureforgetneedle"));
    assert.ok(text.includes("othercaptureneedle"));
    assert.equal(hits("captureforgetneedle").length, 0);
  });
  await check("forgotten pending capture cannot write during a later sweep", async () => {
    await recordCapturePrompt({ workspaceDir: captureCtx.location.directory,
      sessionId: captureSid, messageId: "msg_later", content: "resurrectneedle", nowMs: now + 1 });
    await performCapture({ deps, nowMs: now + 2 });
    assert.ok(!(await readFile(daily, "utf8")).includes("captureforgetneedle"));
  });
  await check("shared-file recall and phase copies preserve the unrelated entry", async () => {
    for (const namespace of [SHORT_TERM_RECALL_NAMESPACE, SHORT_TERM_PHASE_SIGNAL_NAMESPACE]) {
      const rows = await readMemoryCoreWorkspaceEntries({ namespace, workspaceDir: home });
      assert.deepEqual(rows.map(row => row.key), [recallKeys[1]]);
    }
  });

  const backupSid = "ses_forget_backups";
  const key = "memory:memory/backup-project/2026-11-01.md:1:5";
  const otherKey = "memory:memory/other-project/2026-11-01.md:1:5";
  origins(backupSid, key);
  origins("ses_other_project", otherKey);
  const curated = `# Memory\n\n<!-- openclaw-memory-promotion:${key} -->\n- backupforgetneedle\n\n<!-- openclaw-memory-promotion:${otherKey} -->\n- retainedbackupneedle\n`;
  await put("MEMORY.md", curated);
  const archived = path.join(home, "archive/memory/backup-project/2026-11-01.md");
  await mkdir(path.dirname(archived), { recursive: true });
  await writeFile(archived, curated);
  await storeMemoryPreimage({ workspaceDir: home, content: curated, nowMs: now, agentIds: ["main"], retainedEntryKeys: new Set([key, otherKey]) });
  const originalBackup = (await readMemoryPreimages(home)).find(item => item.value.content === curated)!;
  assert.ok(originalBackup);
  await writeMemoryCoreWorkspaceEntry({ namespace: SHORT_TERM_RECALL_NAMESPACE, workspaceDir: home,
    key, value: { key, path: "memory/backup-project/2026-11-01.md", snippet: "backupforgetneedle" } });
  const backupPreview = await forget({ sessionIds: [backupSid], dryRun: true }, db);
  await check("preview includes archive, preimage and short-term copies", () => {
    assert.ok(backupPreview.artifacts.memoryFiles >= 2);
    assert.equal(backupPreview.artifacts.backups, 1);
    assert.equal(backupPreview.artifacts.shortTermEntries, 1);
  });
  const backupReport = await forget({ sessionIds: [backupSid], dryRun: false }, db);
  await check("all managed copies scrub selected content and retain other project", async () => {
    for (const file of [path.join(home, "MEMORY.md"), archived]) {
      const text = await readFile(file, "utf8");
      assert.ok(!text.includes("backupforgetneedle"));
      assert.ok(text.includes("retainedbackupneedle"));
    }
    const backups = await readMemoryPreimages(home);
    const scrubbed = backups.find(item => item.key === originalBackup.key)!.value;
    assert.notEqual(scrubbed.contentHash, originalBackup.value.contentHash);
    assert.equal(scrubbed.contentHash, createHash("sha256").update(scrubbed.content).digest("hex"));
    assert.ok(backups.every(item => !item.value.content.includes("backupforgetneedle")));
    assert.ok(backups.some(item => item.value.content.includes("retainedbackupneedle")));
    assert.ok((await readMemoryCoreWorkspaceEntries({ namespace: SHORT_TERM_RECALL_NAMESPACE, workspaceDir: home }))
      .every(row => row.key !== key));
    assert.equal(backupReport.refusals.length, 0);
  });
  await check("forgotten promoted keys cannot return through a rebuilt index", async () => {
    await put("memory/restored/2026-11-01.md", curated);
    assert.equal(hits("backupforgetneedle").length, 0);
    assert.ok(hits("retainedbackupneedle").length > 0);
    const visible = readMemorySourceFile(home, "memory/restored/2026-11-01.md");
    assert.ok(!visible.ok && visible.reason === "forgotten");
  });
  await check("unsupported time and session-store selectors fail before tombstones", async () => {
    for (const extra of [{ since: "2099-01-01" }, { since: "invalid" }, { hookSources: ["hook"] }, { participants: ["person"] }]) {
      await assert.rejects(forget({ sessionIds: ["ses_selector_refusal"], dryRun: false, ...extra }, db), /unsupported|not supported/iu);
    }
    assert.equal(listMemorySessionTombstones({ agentId: "main", sessionIds: ["ses_selector_refusal"] }).length, 0);
  });
  await check("blank selectors cannot mutate files", async () => {
    await assert.rejects(forget({ sessionIds: ["  "], dryRun: false }, db), /requires/iu);
  });

  for (const location of ["memory", "archive/memory"] as const) {
    for (const dryRun of [false, true]) {
      await check(`invalid UTF-8 in ${location} rejects ${dryRun ? "preview" : "apply"} before any mutation`, async () => {
        const sessionId = `ses_invalid_utf8_${location === "memory" ? "hot" : "archive"}_${dryRun}`;
        const entryKey = `invalid-utf8-${sessionId}`;
        const relative = `${location}/encoding-project/2026-11-30-${dryRun}.md`;
        const selected = renderCaptureEntry({ summary: { type: "decision", summary: "invalidencodingselectedneedle", tags: [] },
          entryKey, nowMs: now });
        const valid = selected + "\n## Owner note\nKeep unrelated text.\n";
        const file = await put(relative, valid);
        origins(sessionId, entryKey);
        const invalid = Buffer.concat([Buffer.from(valid), Buffer.from([0xff, 0xfe]), Buffer.from("\n")]);
        await writeFile(file, invalid);
        const stateBefore = structuredClone([...state]);
        const indexBefore = db.prepare("SELECT id, path, text FROM memory_index_chunks ORDER BY id").all();
        try {
          let rejection: unknown;
          try { await forget({ sessionIds: [sessionId], dryRun }, db); }
          catch (error) { rejection = error; }
          assert.equal((await readFile(file)).equals(invalid), true, "undecodable source bytes must stay unchanged");
          assert.deepEqual([...state], stateBefore);
          assert.deepEqual(db.prepare("SELECT id, path, text FROM memory_index_chunks ORDER BY id").all(), indexBefore);
          assert.deepEqual(listMemorySessionTombstones({ agentId: "main", sessionIds: [sessionId] }), []);
          assert.deepEqual(listForgottenMemoryEntryKeys("main", [sessionId]), []);
          assert.equal((rejection as { code?: string } | undefined)?.code, "MEMORY_FORGET_INVALID_UTF8");
        } finally {
          await writeFile(file, valid);
          await forget({ sessionIds: [sessionId], dryRun: false }, db);
          await rm(file, { force: true });
        }
      });
    }
  }
  await check("valid replacement characters and multibyte shared text keep their exact bytes", async () => {
    const sessionId = "ses_valid_unicode_forget";
    const entryKey = "valid-unicode-forget";
    const selected = renderCaptureEntry({ summary: { type: "decision", summary: "validencodingselectedneedle", tags: [] },
      entryKey, nowMs: now }).replaceAll("\n", "\r\n");
    const survivor = "## Owner note\r\nKeep literal \uFFFD, 中文 and 👩🏽‍💻.\r\n";
    const file = await put("memory/encoding-project/2026-11-30-valid.md", selected + "\r\n" + survivor);
    origins(sessionId, entryKey);
    try {
      const report = await forget({ sessionIds: [sessionId], dryRun: false }, db);
      assert.deepEqual(report.refusals, []);
      const bytes = await readFile(file);
      assert.equal(bytes.includes(Buffer.from("validencodingselectedneedle")), false);
      assert.equal(bytes.subarray(-Buffer.byteLength(survivor)).equals(Buffer.from(survivor)), true);
    } finally { await rm(file, { force: true }); }
  });

  for (const location of ["memory", "archive/memory"] as const) {
    for (const fence of ["```", "~~~", "````"]) {
      await check(`${location} ${fence.length}-character ${fence[0]} examples cannot assign capture ownership`, async () => {
        const label = `${location === "memory" ? "hot" : "archive"}_${fence[0] === "`" ? "backtick" : "tilde"}_${fence.length}`;
        const selectedSession = `ses_quoted_example_${label}`;
        const ownerSession = `ses_literal_owner_${label}`;
        const selectedKey = `quoted-example-key-${label}`;
        origins(selectedSession, selectedKey);
        const summary = ["Keep the literal documentation example.", `${fence}markdown`,
          ...(fence.length === 4 ? ["```"] : []),
          "## 2026-11-30T07:00:00.000Z · auto-capture · capture",
          `<!-- mem-plus-capture-session:${selectedSession} -->`,
          `<!-- openclaw-capture:${selectedKey} -->`,
          `<!-- openclaw-memory-promotion:${selectedKey} -->`, "- Literal example only.",
          `<!-- mem-plus-scene:${encodeURIComponent(selectedKey)} -->`, "Scene example only.",
          `Session ID: ${selectedSession}`, "Keep this quoted session example.", fence,
          "Keep text after the example."].join("\n");
        const content = renderCaptureEntry({ summary: { type: "decision", summary, tags: [] },
          entryKey: `literal-owner-key-${label}`, sessionId: ownerSession, nowMs: now }).replaceAll("\n", "\r\n");
        const file = await put(`${location}/literal-project/${label}.md`, content);
        try {
          const report = await forget({ sessionIds: [selectedSession], dryRun: false }, db);
          assert.deepEqual(report.refusals, []);
          assert.deepEqual(await readFile(file), Buffer.from(content), "quoted metadata must not select the surrounding owner's text");
          assert.deepEqual(readCaptureEntryOrigins(content), [{ entryKey: `literal-owner-key-${label}`, sessionId: ownerSession }]);
          assert.equal(report.artifacts.memoryFiles, 0);
          assert.equal(report.artifacts.indexChunks, 0);
          const visible = readMemorySourceFile(home, path.relative(home, file).replaceAll("\\", "/"));
          assert.ok(visible.ok, "the unrelated owner's literal example remains readable after the tombstone");
          assert.equal(visible.content, content);
        } finally { await rm(file, { force: true }); }
      });
    }
  }
  await check("an indexed example split across chunks cannot acquire capture ownership", async () => {
    const sessionId = "ses_large_literal_example";
    const entryKey = "large-literal-example-key";
    const summary = ["Keep this complete document.", "```markdown",
      ...Array.from({ length: 12 }, (_, index) => `Literal padding ${index}. ${"Documentation example. ".repeat(15)}`),
      "## 2026-11-30T07:00:00.000Z · auto-capture · capture",
      `<!-- mem-plus-capture-session:${sessionId} -->`, `<!-- openclaw-capture:${entryKey} -->`,
      "```", "Keep text after the example."].join("\n");
    const content = renderCaptureEntry({ summary: { type: "decision", summary, tags: [] },
      entryKey: "large-literal-owner-key", sessionId: "ses_large_literal_owner", nowMs: now });
    const file = await put("memory/literal-project/large-example.md", content);
    const relative = path.relative(home, file).replaceAll("\\", "/");
    origins(sessionId, entryKey);
    const indexBefore = db.prepare("SELECT id, text FROM memory_index_chunks WHERE path = ? ORDER BY id").all(relative);
    assert.ok(indexBefore.length > 1);
    try {
      const report = await forget({ sessionIds: [sessionId], dryRun: false }, db);
      assert.deepEqual(report.refusals, []);
      assert.deepEqual(await readFile(file), Buffer.from(content));
      assert.equal(report.artifacts.indexChunks, 0);
      assert.deepEqual(db.prepare("SELECT id, text FROM memory_index_chunks WHERE path = ? ORDER BY id").all(relative), indexBefore);
    } finally {
      indexDocument({ db, file, root: "home", text: "", bytes: 0, mtime: now });
      await rm(file, { force: true });
    }
  });
  for (const failDelete of [false, true]) await check(`a real truncated recall permits ${failDelete ? "retry after KV failure" : "forget of its complete capture"}`, async () => {
    const sessionId = `ses_long_capture_recall_${failDelete}`;
    const entryKey = `long-capture-recall-key-${failDelete}`;
    const summary = [`Session ID: ${sessionId}`, "longcapturerecallneedle",
      ...Array.from({ length: 20 }, (_, index) => `Capture detail ${index}. ${"Retain complete source boundaries. ".repeat(12)}`)].join("\n");
    const content = renderCaptureEntry({ summary: { type: "decision", summary, tags: [] }, entryKey, sessionId, nowMs: now });
    const relative = `memory/recall-fragments/2026-11-29-long-${failDelete}.md`;
    const file = await put(relative, content);
    const results = hits("longcapturerecallneedle").filter(hit => hit.path === relative);
    assert.ok(results.length > 0);
    await recordShortTermRecalls({ workspaceDir: home, query: "longcapturerecallneedle", results, nowMs: now });
    const recalled = (await readMemoryCoreWorkspaceEntries<{ path: string; snippet: string }>({
      namespace: SHORT_TERM_RECALL_NAMESPACE, workspaceDir: home,
    })).filter(row => row.value.path === relative);
    assert.ok(recalled.some(row => row.value.snippet.includes(sessionId) && !row.value.snippet.includes(`openclaw-capture:${entryKey}`)));
    try {
      const preview = await forget({ sessionIds: [sessionId], dryRun: true }, db);
      assert.deepEqual(preview.refusals, []);
      assert.equal(preview.artifacts.shortTermEntries, recalled.length);
      assert.deepEqual(await readFile(file), Buffer.from(content));
      assert.deepEqual(listMemorySessionTombstones({ agentId: "main", sessionIds: [sessionId] }), []);
      failRecallDelete = failDelete;
      let report;
      try { report = await forget({ sessionIds: [sessionId], dryRun: false }, db); }
      finally { failRecallDelete = false; }
      if (failDelete) {
        assert.equal(report.refusals.length, recalled.length);
        assert.equal(report.artifacts.shortTermEntries, 0);
        const persisted = listForgottenMemoryEntryKeys("main", [sessionId]);
        assert.ok(recalled.every(row => persisted.includes(row.key)));
        report = await forget({ sessionIds: [sessionId], dryRun: false }, db);
      }
      assert.deepEqual(report.refusals, []);
      const remaining = await hasFile(file) ? await readFile(file, "utf8") : "";
      assert.equal(remaining.includes("longcapturerecallneedle"), false);
      assert.equal(report.artifacts.shortTermEntries, recalled.length);
      assert.ok((await readMemoryCoreWorkspaceEntries<{ path: string }>({ namespace: SHORT_TERM_RECALL_NAMESPACE,
        workspaceDir: home })).every(row => row.value.path !== relative));
    } finally {
      for (const row of recalled) {
        await deleteMemoryCoreWorkspaceEntry({ namespace: SHORT_TERM_RECALL_NAMESPACE, workspaceDir: home, key: row.key });
      }
      indexDocument({ db, file, root: "home", text: "", bytes: 0, mtime: now });
      await rm(file, { force: true });
    }
  });
  await check("a versionless recall fragment cannot claim a quoted session from current source lines", async () => {
    const sessionId = "ses_literal_recall_fragment";
    const summary = ["Keep complete owner documentation.", "```markdown",
      ...Array.from({ length: 12 }, (_, index) => `Example padding ${index}. ${"Literal documentation content. ".repeat(12)}`),
      `Session ID: ${sessionId}`, "literalrecallfragmentneedle",
      ...Array.from({ length: 12 }, (_, index) => `More example ${index}. ${"Literal documentation content. ".repeat(12)}`),
      "```", "Keep text after example."].join("\n");
    const content = renderCaptureEntry({ summary: { type: "decision", summary, tags: [] },
      entryKey: "literal-recall-owner-key", sessionId: "ses_literal_recall_owner", nowMs: now });
    const relative = "memory/recall-fragments/2026-11-29-example.md";
    const file = await put(relative, content);
    const result = hits("literalrecallfragmentneedle").find(hit => hit.path === relative && hit.snippet.includes(sessionId) && !hit.snippet.includes("```"));
    assert.ok(result, "the real chunker must expose the example without its opening fence");
    await recordShortTermRecalls({ workspaceDir: home, query: "literalrecallfragmentneedle", results: [result], nowMs: now });
    const recalledKeys = (await readMemoryCoreWorkspaceEntries<{ path: string }>({ namespace: SHORT_TERM_RECALL_NAMESPACE,
      workspaceDir: home })).filter(row => row.value.path === relative).map(row => row.key);
    assert.equal(recalledKeys.length, 1);
    for (const key of recalledKeys) {
      await writeMemoryCoreWorkspaceEntry({ namespace: SHORT_TERM_PHASE_SIGNAL_NAMESPACE, workspaceDir: home,
        key, value: { key, lightHits: 1, remHits: 1 } });
    }
    const stateBefore = structuredClone([...state]);
    const indexBefore = db.prepare("SELECT id, path, text FROM memory_index_chunks ORDER BY id").all();
    try {
      for (const dryRun of [true, false]) {
        await assert.rejects(forget({ sessionIds: [sessionId], dryRun }, db),
          error => (error as { code?: string }).code === "MEMORY_RECALL_PROJECTION_UNRESOLVED");
        assert.deepEqual(await readFile(file), Buffer.from(content));
        assert.deepEqual([...state], stateBefore);
        assert.deepEqual(db.prepare("SELECT id, path, text FROM memory_index_chunks ORDER BY id").all(), indexBefore);
        assert.deepEqual(listMemorySessionTombstones({ agentId: "main", sessionIds: [sessionId] }), []);
        assert.deepEqual(listForgottenMemoryEntryKeys("main", [sessionId]), []);
      }
    } finally {
      const recalled = await readMemoryCoreWorkspaceEntries<{ path: string }>({ namespace: SHORT_TERM_RECALL_NAMESPACE, workspaceDir: home });
      for (const row of recalled.filter(row => row.value.path === relative)) {
        await deleteMemoryCoreWorkspaceEntry({ namespace: SHORT_TERM_RECALL_NAMESPACE, workspaceDir: home, key: row.key });
        await deleteMemoryCoreWorkspaceEntry({ namespace: SHORT_TERM_PHASE_SIGNAL_NAMESPACE, workspaceDir: home, key: row.key });
      }
      indexDocument({ db, file, root: "home", text: "", bytes: 0, mtime: now });
      await rm(file, { force: true });
    }
  });
  for (const kind of ["snapshot", "capture-session", "capture", "scene"] as const) {
    await check(`a normalized ${kind} example cannot establish recall ownership`, async () => {
      const sessionId = `ses_recall_carrier_${kind.replaceAll("-", "_")}`;
      const entryKey = `memory:recall-carrier-${kind}:1:2`;
      const marker = kind === "snapshot" ? `<!-- mem-plus-session:${sessionId} -->` :
        kind === "capture-session" ? `<!-- mem-plus-capture-session:${sessionId} -->` :
        kind === "capture" ? `<!-- openclaw-capture:${entryKey} -->` :
        `<!-- mem-plus-scene:${encodeURIComponent(entryKey)} -->`;
      const needle = `recallcarrierneedle${kind.replaceAll("-", "")}`;
      const summary = `${needle}\n\n~~~markdown\n${marker}\nLiteral example.\n~~~\nKeep owner text.`;
      const content = renderCaptureEntry({ summary: { type: "decision", summary, tags: [] },
        entryKey: `recall-carrier-owner-${kind}`, sessionId: `ses_recall_carrier_owner_${kind.replaceAll("-", "_")}`, nowMs: now }).replaceAll("\n", "\r\n");
      const relative = `memory/recall-fragments/2026-11-29-carrier-${kind}.md`;
      const file = await put(relative, content);
      origins(sessionId, entryKey);
      const results = hits(needle).filter(hit => hit.path === relative);
      assert.ok(results.length > 0);
      await recordShortTermRecalls({ workspaceDir: home, query: needle, results, nowMs: now });
      const recalled = (await readMemoryCoreWorkspaceEntries<{ path: string; snippet: string }>({
        namespace: SHORT_TERM_RECALL_NAMESPACE, workspaceDir: home,
      })).filter(row => row.value.path === relative);
      assert.ok(recalled.some(row => row.value.snippet.includes(marker)));
      const stateBefore = structuredClone([...state]);
      const indexBefore = db.prepare("SELECT id, path, text FROM memory_index_chunks ORDER BY id").all();
      try {
        for (const dryRun of [true, false]) {
          await assert.rejects(forget({ sessionIds: [sessionId], dryRun }, db),
            error => (error as { code?: string }).code === "MEMORY_RECALL_PROJECTION_UNRESOLVED");
          assert.deepEqual(await readFile(file), Buffer.from(content));
          assert.deepEqual([...state], stateBefore);
          assert.deepEqual(db.prepare("SELECT id, path, text FROM memory_index_chunks ORDER BY id").all(), indexBefore);
          assert.deepEqual(listMemorySessionTombstones({ agentId: "main", sessionIds: [sessionId] }), []);
          assert.deepEqual(listForgottenMemoryEntryKeys("main", [sessionId]), []);
        }
      } finally {
        for (const row of recalled) {
          await deleteMemoryCoreWorkspaceEntry({ namespace: SHORT_TERM_RECALL_NAMESPACE, workspaceDir: home, key: row.key });
        }
        indexDocument({ db, file, root: "home", text: "", bytes: 0, mtime: now });
        await rm(file, { force: true });
      }
    });
  }
  for (const closingChars of [undefined, 0, 1, 2, 3] as const) await check(`a recall marker with ${closingChars ?? "all"} closing characters cannot silently survive without its source`, async () => {
    const sessionId = `ses_orphaned_normalized_recall_${closingChars ?? "complete"}`;
    const relative = `memory/recall-fragments/2026-11-29-orphan-${closingChars ?? "complete"}.md`;
    const render = (padding: number) => renderCaptureEntry({
      summary: { type: "decision", summary: `orphanednormalizedrecallneedle${"x".repeat(padding)}`, tags: [] },
      entryKey: `orphaned-normalized-recall-key-${closingChars ?? "complete"}`, sessionId, nowMs: now });
    const markerPrefix = `<!-- mem-plus-capture-session:${sessionId}`;
    const base = render(0);
    // The real retrieval cap is SNIPPET_MAX_CHARS = 600, before normalization.
    // End its actual result inside the closer, after the complete source ID.
    const content = render(closingChars === undefined ? 0 : 600 - base.indexOf(markerPrefix) - markerPrefix.length - closingChars);
    const file = await put(relative, content);
    const results = hits(closingChars === undefined ? "orphanednormalizedrecallneedle" : sessionId).filter(hit => hit.path === relative);
    assert.ok(results.length > 0);
    await recordShortTermRecalls({ workspaceDir: home, query: "orphanednormalizedrecallneedle", results, nowMs: now });
    const recalled = (await readMemoryCoreWorkspaceEntries<{ path: string; snippet: string }>({
      namespace: SHORT_TERM_RECALL_NAMESPACE, workspaceDir: home,
    })).filter(row => row.value.path === relative);
    assert.ok(recalled.some(row => closingChars === undefined ? row.value.snippet.includes(`${markerPrefix} -->`) :
      row.value.snippet.endsWith(`${markerPrefix}${" -->".slice(0, closingChars)}`.trimEnd())));
    await rm(file);
    const stateBefore = structuredClone([...state]);
    const indexBefore = db.prepare("SELECT id, path, text FROM memory_index_chunks ORDER BY id").all();
    try {
      for (const dryRun of [true, false]) {
        await assert.rejects(forget({ sessionIds: [sessionId], dryRun }, db),
          error => (error as { code?: string }).code === "MEMORY_RECALL_PROJECTION_UNRESOLVED");
        assert.deepEqual([...state], stateBefore);
        assert.deepEqual(db.prepare("SELECT id, path, text FROM memory_index_chunks ORDER BY id").all(), indexBefore);
        assert.deepEqual(listMemorySessionTombstones({ agentId: "main", sessionIds: [sessionId] }), []);
        assert.deepEqual(listForgottenMemoryEntryKeys("main", [sessionId]), []);
      }
    } finally {
      for (const row of recalled) {
        await deleteMemoryCoreWorkspaceEntry({ namespace: SHORT_TERM_RECALL_NAMESPACE, workspaceDir: home, key: row.key });
      }
      indexDocument({ db, file, root: "home", text: "", bytes: 0, mtime: now });
    }
  });
  await check("multi-session recall origins come from complete captures rather than a quoted contributor", async () => {
    const sessionIds = ["ses_recall_origin_first", "ses_recall_origin_second"];
    const files: string[] = [];
    const recallKeys = new Map<string, string[]>();
    try {
      for (const [index, sessionId] of sessionIds.entries()) {
        const needle = `recalloriginneedle${index}`;
        const summary = `${needle}\n\n\`\`\`markdown\nSession ID: ${sessionIds[1 - index]}\n\`\`\`\nKeep exact contributor ownership.`;
        const content = renderCaptureEntry({ summary: { type: "decision", summary, tags: [] },
          entryKey: `recall-origin-capture-${index}`, sessionId, nowMs: now });
        const relative = `memory/recall-fragments/2026-11-29-origin-${index}.md`;
        files.push(await put(relative, content));
        const results = hits(needle).filter(hit => hit.path === relative);
        assert.ok(results.length > 0);
        await recordShortTermRecalls({ workspaceDir: home, query: needle, results, nowMs: now });
        const recalled = (await readMemoryCoreWorkspaceEntries<{ path: string }>({ namespace: SHORT_TERM_RECALL_NAMESPACE,
          workspaceDir: home })).filter(row => row.value.path === relative);
        assert.ok(recalled.length > 0);
        recallKeys.set(sessionId, recalled.map(row => row.key));
      }
      const report = await forget({ sessionIds, dryRun: false }, db);
      assert.deepEqual(report.refusals, []);
      for (const [index, sessionId] of sessionIds.entries()) {
        assert.deepEqual(listForgottenMemoryEntryKeys("main", [sessionId]).toSorted(),
          [`recall-origin-capture-${index}`, ...recallKeys.get(sessionId)!].toSorted());
      }
    } finally {
      for (const keys of recallKeys.values()) for (const key of keys) {
        await deleteMemoryCoreWorkspaceEntry({ namespace: SHORT_TERM_RECALL_NAMESPACE, workspaceDir: home, key });
      }
      for (const file of files) {
        indexDocument({ db, file, root: "home", text: "", bytes: 0, mtime: now });
        await rm(file, { force: true });
      }
    }
  });
  for (const shared of [false, true]) for (const both of [false, true]) for (const dryRun of [true, false]) await check(`current ${shared ? "shared ranges" : "whole-file removal"} cannot assign an older recall to ${both ? "both sessions" : "one session"} during ${dryRun ? "preview" : "apply"}`, async () => {
    const label = `${shared}_${both}_${dryRun}`;
    const sessionId = `ses_recall_reused_lines_${label}`;
    const otherSession = `ses_recall_old_owner_${label}`;
    const relative = `memory/recall-fragments/2026-11-29-reused-${label}.md`;
    const oldContent = renderCaptureEntry({ summary: { type: "decision", summary: "retainedhistoricalrecallneedle", tags: [] },
      entryKey: `recall-old-owner-${label}`, sessionId: otherSession, nowMs: now });
    const file = await put(relative, oldContent);
    const results = hits("retainedhistoricalrecallneedle").filter(hit => hit.path === relative);
    assert.ok(results.length > 0);
    await recordShortTermRecalls({ workspaceDir: home, query: "retainedhistoricalrecallneedle", results, nowMs: now });
    const recalled = (await readMemoryCoreWorkspaceEntries<{ path: string; snippet: string }>({
      namespace: SHORT_TERM_RECALL_NAMESPACE, workspaceDir: home,
    })).filter(row => row.value.path === relative);
    assert.ok(recalled.length > 0);
    for (const row of recalled) {
      await writeMemoryCoreWorkspaceEntry({ namespace: SHORT_TERM_PHASE_SIGNAL_NAMESPACE, workspaceDir: home,
        key: row.key, value: { key: row.key, lightHits: 2, remHits: 1 } });
    }
    const content = renderCaptureEntry({ summary: { type: "decision", summary: "selectedcurrentrecallneedle", tags: [] },
      entryKey: `recall-current-owner-${label}`, sessionId, nowMs: now }) +
      (shared ? "\n## Unrelated owner note\nKeep exact survivor bytes.\n" : "");
    await put(relative, content);
    const stateBefore = structuredClone([...state]);
    const indexBefore = db.prepare("SELECT id, path, text FROM memory_index_chunks ORDER BY id").all();
    try {
      await assert.rejects(forget({ sessionIds: both ? [sessionId, otherSession] : [sessionId], dryRun }, db),
        error => (error as { code?: string }).code === "MEMORY_RECALL_PROJECTION_UNRESOLVED");
      assert.deepEqual(await readFile(file), Buffer.from(content));
      assert.deepEqual([...state], stateBefore);
      assert.deepEqual(db.prepare("SELECT id, path, text FROM memory_index_chunks ORDER BY id").all(), indexBefore);
      for (const sid of [sessionId, otherSession]) {
        assert.deepEqual(listMemorySessionTombstones({ agentId: "main", sessionIds: [sid] }), []);
        assert.deepEqual(listForgottenMemoryEntryKeys("main", [sid]), []);
      }
    } finally {
      for (const row of recalled) for (const namespace of [SHORT_TERM_RECALL_NAMESPACE, SHORT_TERM_PHASE_SIGNAL_NAMESPACE]) {
        await deleteMemoryCoreWorkspaceEntry({ namespace, workspaceDir: home, key: row.key });
      }
      indexDocument({ db, file, root: "home", text: "", bytes: 0, mtime: now });
      await rm(file, { force: true });
    }
  });
  for (const field of ["fileHash", "path", "source", "startLine", "endLine", "snippet"] as const) {
    await check(`recall generation binding rejects a changed ${field}`, () => {
      const projection = { path: "memory/generation/2026-11-30.md", source: "memory", startLine: 1, endLine: 3, snippet: "Exact projection" };
      const version = createShortTermRecallSourceVersion(projection, "a".repeat(64));
      assert.ok(version);
      assert.deepEqual(readShortTermRecallSourceVersion(version, projection), version);
      if (field === "fileHash") {
        assert.equal(readShortTermRecallSourceVersion({ ...version, fileHash: "b".repeat(64) }, projection), undefined);
      } else {
        const changed = { ...projection, [field]: typeof projection[field] === "number" ? 2 : `changed-${projection[field]}` };
        assert.equal(readShortTermRecallSourceVersion(version, changed), undefined);
      }
    });
  }
  for (const defect of ["missing", "lines", "snippet", "replaced-generation"] as const) {
    await check(`a ${defect} recall version refuses planning before every mutation`, async () => {
      const sessionId = `ses_recall_invalid_version_${defect.replaceAll("-", "_")}`;
      const relative = `memory/recall-fragments/2026-11-29-invalid-${defect}.md`;
      const summary = `invalidversionrecallneedle\n${"Keep long source generation evidence. ".repeat(50)}`;
      const render = (owner: string) => renderCaptureEntry({ summary: { type: "decision", summary, tags: [] },
        entryKey: `invalid-version-recall-${defect}`, sessionId: owner, nowMs: now });
      let content = render(defect === "replaced-generation" ? "ses_previous_generation_owner" : sessionId);
      const file = await put(relative, content);
      const results = hits("invalidversionrecallneedle").filter(hit => hit.path === relative);
      assert.ok(results.length > 0);
      assert.ok(results.every(hit => readShortTermRecallSourceVersion(hit.sourceVersion, hit)));
      await recordShortTermRecalls({ workspaceDir: home, query: "invalidversionrecallneedle", results, nowMs: now });
      const recalled = (await readMemoryCoreWorkspaceEntries<Recall>({ namespace: SHORT_TERM_RECALL_NAMESPACE,
        workspaceDir: home })).filter(row => row.value.path === relative);
      assert.ok(recalled.length > 0);
      if (defect === "replaced-generation") { content = render(sessionId); await put(relative, content); }
      for (const row of recalled) {
        assert.ok(readShortTermRecallSourceVersion(row.value.sourceVersion, row.value));
        const value = structuredClone(row.value);
        if (defect === "missing") delete value.sourceVersion;
        if (defect === "lines") value.startLine++;
        if (defect === "snippet") value.snippet = value.snippet.slice(1);
        if (defect === "replaced-generation") value.sourceVersion!.fileHash = createHash("sha256").update(content).digest("hex");
        await writeMemoryCoreWorkspaceEntry({ namespace: SHORT_TERM_RECALL_NAMESPACE, workspaceDir: home, key: row.key, value });
        await writeMemoryCoreWorkspaceEntry({ namespace: SHORT_TERM_PHASE_SIGNAL_NAMESPACE, workspaceDir: home,
          key: row.key, value: { key: row.key, lightHits: 2, remHits: 1 } });
      }
      const stateBefore = structuredClone([...state]);
      const indexBefore = db.prepare("SELECT id, path, text FROM memory_index_chunks ORDER BY id").all();
      try {
        for (const dryRun of [true, false]) {
          await assert.rejects(forget({ sessionIds: [sessionId], dryRun }, db),
            error => (error as { code?: string }).code === "MEMORY_RECALL_PROJECTION_UNRESOLVED");
          assert.deepEqual(await readFile(file), Buffer.from(content));
          assert.deepEqual([...state], stateBefore);
          assert.deepEqual(db.prepare("SELECT id, path, text FROM memory_index_chunks ORDER BY id").all(), indexBefore);
          assert.deepEqual(listMemorySessionTombstones({ agentId: "main", sessionIds: [sessionId] }), []);
          assert.deepEqual(listForgottenMemoryEntryKeys("main", [sessionId]), []);
        }
      } finally {
        for (const row of recalled) for (const namespace of [SHORT_TERM_RECALL_NAMESPACE, SHORT_TERM_PHASE_SIGNAL_NAMESPACE]) {
          await deleteMemoryCoreWorkspaceEntry({ namespace, workspaceDir: home, key: row.key });
        }
        indexDocument({ db, file, root: "home", text: "", bytes: 0, mtime: now });
        await rm(file, { force: true });
      }
    });
  }
  await check("real retrieval generation survives recall normalization and another store read/write", async () => {
    const relative = "memory/recall-fragments/2026-11-29-round-trip.md";
    const content = "## Exact generation\r\n\r\nroundtripgenerationneedle\t  中文 👩🏽‍💻\r\nKeep whitespace projection.\r\n";
    const file = await put(relative, content);
    let recalled: { key: string; value: Recall }[] = [];
    try {
      const results = hits("roundtripgenerationneedle").filter(hit => hit.path === relative);
      assert.ok(results.length > 0);
      for (const hit of results) assert.equal(readShortTermRecallSourceVersion(hit.sourceVersion, hit)?.fileHash,
        createHash("sha256").update(content).digest("hex"));
      await recordShortTermRecalls({ workspaceDir: home, query: "roundtripgenerationneedle", results, nowMs: now });
      recalled = (await readMemoryCoreWorkspaceEntries<Recall>({ namespace: SHORT_TERM_RECALL_NAMESPACE,
        workspaceDir: home })).filter(row => row.value.path === relative);
      assert.ok(recalled.length > 0);
      for (const row of recalled) {
        assert.ok(!/[\r\n\t]/u.test(row.value.snippet));
        assert.ok(readShortTermRecallSourceVersion(row.value.sourceVersion, row.value));
      }
      await recordShortTermRecalls({ workspaceDir: home, query: "a second distinct query", results, nowMs: now + 1 });
      const store = await readStore(home, new Date(now + 2).toISOString());
      for (const row of recalled) assert.deepEqual(store.entries[row.key]?.sourceVersion, row.value.sourceVersion);
      const raw = { ...recalled[0]!.value, snippet: ` ${recalled[0]!.value.snippet} ${"More details. ".repeat(100)}` };
      raw.sourceVersion = createShortTermRecallSourceVersion(raw, createHash("sha256").update(content).digest("hex"));
      const normalized = normalizeShortTermRecallStore({ entries: { [raw.key]: raw } }, new Date(now).toISOString()).entries[raw.key]!;
      assert.ok(normalized.snippet.length <= 800);
      assert.ok(readShortTermRecallSourceVersion(normalized.sourceVersion, normalized));
      const damaged = normalizeShortTermRecallStore({ entries: { [raw.key]: { ...raw, snippet: raw.snippet.slice(1) } } }, new Date(now).toISOString());
      assert.equal(damaged.entries[raw.key]?.sourceVersion, undefined);
    } finally {
      for (const row of recalled) await deleteMemoryCoreWorkspaceEntry({ namespace: SHORT_TERM_RECALL_NAMESPACE, workspaceDir: home, key: row.key });
      indexDocument({ db, file, root: "home", text: "", bytes: 0, mtime: now });
      await rm(file, { force: true });
    }
  });
  for (const changed of ["path", "range"] as const) await check(`daily claim merging cannot transplant generation across a changed ${changed}`, async () => {
    const relative = `memory/recall-fragments/2026-11-29-daily-${changed}.md`;
    const other = changed === "path" ? `memory/recall-fragments/2026-11-29-other-${changed}.md` : relative;
    const files = new Set<string>();
    let recalled: { key: string; value: Recall }[] = [];
    try {
      files.add(await put(relative, "dailygenerationmergeneedle\n"));
      const initial = hits("dailygenerationmergeneedle").filter(hit => hit.path === relative);
      assert.equal(initial.length, 1);
      await recordShortTermRecalls({ workspaceDir: home, query: `daily merge ${changed}`, signalType: "daily",
        results: initial.map(hit => ({ ...hit, identitySnippet: `stable daily identity ${changed}` })), nowMs: now });
      recalled = (await readMemoryCoreWorkspaceEntries<Recall>({ namespace: SHORT_TERM_RECALL_NAMESPACE,
        workspaceDir: home })).filter(row => row.value.path === relative);
      assert.equal(recalled.length, 1);
      assert.ok(readShortTermRecallSourceVersion(recalled[0]!.value.sourceVersion, recalled[0]!.value));
      files.add(await put(other, changed === "path" ? "dailygenerationmergeneedle\n" : "## Prefix\n\ndailygenerationmergeneedle\n"));
      const incoming = hits("dailygenerationmergeneedle").filter(hit => hit.path === other);
      assert.equal(incoming.length, 1);
      await recordShortTermRecalls({ workspaceDir: home, query: `daily merge ${changed}`, signalType: "daily",
        results: incoming.map(hit => ({ ...hit, identitySnippet: `stable daily identity ${changed}` })), nowMs: now + 1 });
      const store = await readStore(home, new Date(now + 2).toISOString());
      const merged = store.entries[recalled[0]!.key]!;
      assert.equal(merged.path, relative);
      assert.equal(merged.startLine, recalled[0]!.value.startLine);
      assert.equal(merged.endLine, recalled[0]!.value.endLine);
      assert.equal(merged.sourceVersion, undefined);
    } finally {
      for (const row of recalled) await deleteMemoryCoreWorkspaceEntry({ namespace: SHORT_TERM_RECALL_NAMESPACE, workspaceDir: home, key: row.key });
      for (const file of files) {
        indexDocument({ db, file, root: "home", text: "", bytes: 0, mtime: now });
        await rm(file, { force: true });
      }
    }
  });
  await check("text, CJK, vector and hybrid results retain generation through the real recall writer", async () => {
    const relative = "memory/recall-fragments/2026-11-29-search-lanes.md";
    const content = "## Search generation\n\nsearchlanegenerationneedle 检索版本证据完整保留。\n";
    const file = await put(relative, content);
    const model = "recall-generation-probe";
    let recalled: { key: string; value: Recall }[] = [];
    try {
      indexDocument({ db, file, root: "home", text: content, bytes: Buffer.byteLength(content), mtime: now, model });
      const chunks = db.prepare("SELECT id FROM memory_index_chunks WHERE path = ? AND source = 'memory'").all(relative) as { id: string }[];
      assert.ok(chunks.length > 0);
      for (const chunk of chunks) storeVector({ db, chunkId: chunk.id, model, vector: [1, 0] });
      for (const lane of ["text", "CJK", "vector", "hybrid"] as const) {
        const results = (await search({ db, query: lane === "text" ? "searchlanegenerationneedle" : "版本证据",
          mode: lane === "CJK" ? "text" : lane, filters: { corpus: "memory", currentProjectOnly: false },
          limit: 20, model, queryVector: [1, 0], nowMs: now })).filter(hit => hit.path === relative);
        assert.ok(results.length > 0, lane);
        for (const hit of results) assert.equal(readShortTermRecallSourceVersion(hit.sourceVersion, hit)?.fileHash,
          createHash("sha256").update(content).digest("hex"), lane);
        await recordShortTermRecalls({ workspaceDir: home, query: `search lane ${lane}`, results, nowMs: now });
        recalled = (await readMemoryCoreWorkspaceEntries<Recall>({ namespace: SHORT_TERM_RECALL_NAMESPACE,
          workspaceDir: home })).filter(row => row.value.path === relative);
        assert.ok(recalled.length > 0, lane);
        for (const row of recalled) assert.equal(readShortTermRecallSourceVersion(row.value.sourceVersion, row.value)?.fileHash,
          createHash("sha256").update(content).digest("hex"), lane);
      }
    } finally {
      for (const row of recalled) await deleteMemoryCoreWorkspaceEntry({ namespace: SHORT_TERM_RECALL_NAMESPACE, workspaceDir: home, key: row.key });
      indexDocument({ db, file, root: "home", text: "", bytes: 0, mtime: now });
      await rm(file, { force: true });
    }
  });
  for (const defect of ["missing-source", "source-hash", "chunk-hash"] as const) await check(`retrieval cannot mint generation from ${defect} index evidence`, async () => {
    const relative = `memory/recall-fragments/2026-11-29-index-${defect}.md`;
    const file = await put(relative, "indexedgenerationevidenceneedle\n");
    try {
      assert.ok(hits("indexedgenerationevidenceneedle").filter(hit => hit.path === relative)
        .every(hit => readShortTermRecallSourceVersion(hit.sourceVersion, hit)));
      if (defect === "missing-source") db.prepare("DELETE FROM memory_index_sources WHERE path = ?").run(relative);
      if (defect === "source-hash") db.prepare("UPDATE memory_index_sources SET hash = 'invalid' WHERE path = ?").run(relative);
      if (defect === "chunk-hash") db.prepare("UPDATE memory_index_chunks SET hash = ? WHERE path = ?").run("0".repeat(64), relative);
      const results = hits("indexedgenerationevidenceneedle").filter(hit => hit.path === relative);
      assert.ok(results.length > 0);
      assert.ok(results.every(hit => hit.sourceVersion === undefined));
    } finally {
      indexDocument({ db, file, root: "home", text: "", bytes: 0, mtime: now });
      await rm(file, { force: true });
    }
  });
  await check("shared-file disjoint and overlapping recalls persist only each complete capture's session lineage", async () => {
    const sessionIds = ["ses_shared_range_first", "ses_shared_range_second"];
    const relative = "memory/recall-fragments/2026-11-29-shared-lineage.md";
    const blocks = sessionIds.map((sessionId, index) => renderCaptureEntry({ summary: { type: "decision",
      summary: Array.from({ length: 90 }, (_, line) => `sharedrangelineageneedle${index} Detail ${line}.`).join("\n"), tags: [] },
      entryKey: `shared-range-capture-${index}`, sessionId, nowMs: now }));
    const content = blocks.join("\n");
    const file = await put(relative, content);
    let recalled: { key: string; value: Recall }[] = [];
    try {
      const results = [...new Map(sessionIds.flatMap((_, index) => hits(`sharedrangelineageneedle${index}`))
        .filter(hit => hit.path === relative).map(hit => [hit.chunkId, hit])).values()];
      assert.ok(results.length > 2);
      await recordShortTermRecalls({ workspaceDir: home, query: "shared range lineage", results, nowMs: now });
      recalled = (await readMemoryCoreWorkspaceEntries<Recall>({ namespace: SHORT_TERM_RECALL_NAMESPACE,
        workspaceDir: home })).filter(row => row.value.path === relative);
      assert.equal(recalled.length, results.length);
      const ranges = sessionIds.map(sessionId => scrubMemoryContent({ content, agentId: "main",
        entryKeys: new Set<string>(), sessionIds: new Set([sessionId]), corpusSnippets: new Set<string>() }).removedRanges);
      const keysBySession = ranges.map(removed => recalled.filter(row => removed.some(range =>
        row.value.startLine <= range.endLine && row.value.endLine >= range.startLine)).map(row => row.key));
      assert.ok(keysBySession.every(keys => keys.length > 0));
      assert.ok(keysBySession[0]!.some(key => !keysBySession[1]!.includes(key)));
      assert.ok(keysBySession[1]!.some(key => !keysBySession[0]!.includes(key)));
      assert.ok(keysBySession[0]!.some(key => keysBySession[1]!.includes(key)));
      const report = await forget({ sessionIds, dryRun: false }, db);
      assert.deepEqual(report.refusals, []);
      assert.equal(report.artifacts.shortTermEntries, recalled.length);
      for (const [index, sessionId] of sessionIds.entries()) assert.deepEqual(listForgottenMemoryEntryKeys("main", [sessionId]).toSorted(),
        [`shared-range-capture-${index}`, ...keysBySession[index]!].toSorted());
    } finally {
      for (const row of recalled) await deleteMemoryCoreWorkspaceEntry({ namespace: SHORT_TERM_RECALL_NAMESPACE, workspaceDir: home, key: row.key });
      indexDocument({ db, file, root: "home", text: "", bytes: 0, mtime: now });
      await rm(file, { force: true });
    }
  });
  for (const evidence of ["key", "session-path"] as const) await check(`a versionless recall with exact ${evidence} lineage still forgets and retains its retry identity`, async () => {
    const sessionId = `ses_recall_direct_${evidence.replaceAll("-", "_")}`;
    const key = `recall-direct-${evidence}`;
    const relative = evidence === "key" ? `memory/recall-fragments/2026-11-29-direct-${evidence}.md` : `memory/sessions/main/${sessionId}/2026-11-29.md`;
    const content = renderCaptureEntry({ summary: { type: "decision", summary: "directlineagerecallneedle", tags: [] },
      entryKey: `capture-direct-${evidence}`, sessionId, nowMs: now });
    const file = await put(relative, content);
    if (evidence === "key") origins(sessionId, key);
    await writeMemoryCoreWorkspaceEntry({ namespace: SHORT_TERM_RECALL_NAMESPACE, workspaceDir: home, key,
      value: { key, path: relative, snippet: "Historical fragment without version or useful line numbers.", startLine: 99, endLine: 100 } });
    try {
      const preview = await forget({ sessionIds: [sessionId], dryRun: true }, db);
      assert.equal(preview.artifacts.shortTermEntries, 1);
      assert.deepEqual(listMemorySessionTombstones({ agentId: "main", sessionIds: [sessionId] }), []);
      const report = await forget({ sessionIds: [sessionId], dryRun: false }, db);
      assert.deepEqual(report.refusals, []);
      assert.equal(report.artifacts.shortTermEntries, 1);
      assert.ok(listForgottenMemoryEntryKeys("main", [sessionId]).includes(key));
      assert.ok((await readMemoryCoreWorkspaceEntries({ namespace: SHORT_TERM_RECALL_NAMESPACE, workspaceDir: home }))
        .every(row => row.key !== key));
    } finally {
      await deleteMemoryCoreWorkspaceEntry({ namespace: SHORT_TERM_RECALL_NAMESPACE, workspaceDir: home, key });
      indexDocument({ db, file, root: "home", text: "", bytes: 0, mtime: now });
      await rm(file, { force: true });
    }
  });
  await check("a delayed recall write keeps the retrieved generation rather than reading today's source or index", async () => {
    const sessionId = "ses_delayed_recall_current";
    const relative = "memory/recall-fragments/2026-11-29-delayed.md";
    const previous = renderCaptureEntry({ summary: { type: "decision", summary: "delayedoldgenerationneedle", tags: [] },
      entryKey: "delayed-old-generation", sessionId: "ses_delayed_recall_previous", nowMs: now });
    const file = await put(relative, previous);
    const results = hits("delayedoldgenerationneedle").filter(hit => hit.path === relative);
    assert.ok(results.length > 0);
    const content = renderCaptureEntry({ summary: { type: "decision", summary: "delayedcurrentgenerationneedle", tags: [] },
      entryKey: "delayed-current-generation", sessionId, nowMs: now });
    await put(relative, content);
    let recalled: { key: string; value: Recall }[] = [];
    try {
      await recordShortTermRecalls({ workspaceDir: home, query: "delayedoldgenerationneedle", results, nowMs: now });
      recalled = (await readMemoryCoreWorkspaceEntries<Recall>({ namespace: SHORT_TERM_RECALL_NAMESPACE,
        workspaceDir: home })).filter(row => row.value.path === relative);
      assert.ok(recalled.length > 0);
      for (const row of recalled) assert.equal(readShortTermRecallSourceVersion(row.value.sourceVersion, row.value)?.fileHash,
        createHash("sha256").update(previous).digest("hex"));
      for (const omitVersion of [false, true]) {
        if (omitVersion) {
          await recordShortTermRecalls({ workspaceDir: home, query: "delayedoldgenerationneedle",
            results: results.map(({ sourceVersion: _version, ...hit }) => hit), nowMs: now + 1 });
          const store = await readStore(home, new Date(now + 2).toISOString());
          for (const row of recalled) assert.equal(store.entries[row.key]?.sourceVersion, undefined);
        }
        const before = structuredClone([...state]);
        for (const dryRun of [true, false]) {
          await assert.rejects(forget({ sessionIds: [sessionId], dryRun }, db),
            error => (error as { code?: string }).code === "MEMORY_RECALL_PROJECTION_UNRESOLVED");
          assert.deepEqual([...state], before);
          assert.deepEqual(await readFile(file), Buffer.from(content));
          assert.deepEqual(listMemorySessionTombstones({ agentId: "main", sessionIds: [sessionId] }), []);
          assert.deepEqual(listForgottenMemoryEntryKeys("main", [sessionId]), []);
        }
      }
    } finally {
      for (const row of recalled) await deleteMemoryCoreWorkspaceEntry({ namespace: SHORT_TERM_RECALL_NAMESPACE, workspaceDir: home, key: row.key });
      indexDocument({ db, file, root: "home", text: "", bytes: 0, mtime: now });
      await rm(file, { force: true });
    }
  });
  for (const signalType of ["recall", "daily", "grounded"] as const) for (const replayType of ["recall", "daily", "grounded"] as const) for (const failDelete of signalType === replayType ? [false, true] : [false]) await check(`a delayed ${replayType} signal cannot recreate an entry forgotten after ${signalType}${failDelete ? " while KV deletion awaits retry" : ""}`, async () => {
    const label = `${signalType}_${replayType}_${failDelete}`;
    const sessionId = `ses_late_forgotten_${label}`;
    const relative = `memory/recall-fragments/2026-11-29-late-forgotten-${label}.md`;
    const needle = `lateforgottensignalneedle${signalType}${replayType}${failDelete}`;
    const content = renderCaptureEntry({ summary: { type: "decision", summary: needle, tags: [] },
      entryKey: `late-forgotten-capture-${label}`, sessionId, nowMs: now });
    const file = await put(relative, content);
    try {
      const results = hits(needle).filter(hit => hit.path === relative);
      assert.ok(results.length > 0);
      assert.ok(results.every(hit => !(hit as { sessionOrigin?: unknown }).sessionOrigin));
      await recordShortTermRecalls({ workspaceDir: home, query: needle, results, signalType, nowMs: now });
      const recalled = (await readMemoryCoreWorkspaceEntries<Recall>({ namespace: SHORT_TERM_RECALL_NAMESPACE,
        workspaceDir: home })).filter(row => row.value.path === relative);
      assert.ok(recalled.length > 0);
      failRecallDelete = failDelete;
      let report;
      try { report = await forget({ sessionIds: [sessionId], dryRun: false }, db); }
      finally { failRecallDelete = false; }
      assert.equal(report.refusals.length > 0, failDelete);
      assert.equal(report.artifacts.shortTermEntries, failDelete ? 0 : recalled.length);
      const forgotten = new Set(listForgottenMemoryEntryKeys("main", [sessionId]));
      assert.ok(recalled.every(row => forgotten.has(row.key)));
      const retained = await readMemoryCoreWorkspaceEntries<Recall>({ namespace: SHORT_TERM_RECALL_NAMESPACE, workspaceDir: home });
      const stateBeforeReplay = structuredClone([...state]);
      const eventsBeforeReplay = await readMemoryHostEventRecords({ workspaceDir: home });
      const fileAfterForget = await hasFile(file) ? await readFile(file) : null;
      await recordShortTermRecalls({ workspaceDir: home, query: needle, results, signalType: replayType, nowMs: now + 1 });
      assert.deepEqual(await readMemoryCoreWorkspaceEntries<Recall>({ namespace: SHORT_TERM_RECALL_NAMESPACE,
        workspaceDir: home }), retained);
      assert.deepEqual([...state], stateBeforeReplay);
      assert.deepEqual(await readMemoryHostEventRecords({ workspaceDir: home }), eventsBeforeReplay);
      assert.deepEqual(await hasFile(file) ? await readFile(file) : null, fileAfterForget);
      const retry = await forget({ sessionIds: [sessionId], dryRun: false }, db);
      assert.deepEqual(retry.refusals, []);
      assert.ok((await readMemoryCoreWorkspaceEntries<Recall>({ namespace: SHORT_TERM_RECALL_NAMESPACE,
        workspaceDir: home })).every(row => row.value.path !== relative));
    } finally {
      failRecallDelete = false;
      for (const row of await readMemoryCoreWorkspaceEntries<Recall>({ namespace: SHORT_TERM_RECALL_NAMESPACE, workspaceDir: home })) {
        if (row.value.path === relative) await deleteMemoryCoreWorkspaceEntry({ namespace: SHORT_TERM_RECALL_NAMESPACE,
          workspaceDir: home, key: row.key });
      }
      indexDocument({ db, file, root: "home", text: "", bytes: 0, mtime: now });
      await rm(file, { force: true });
    }
  });
  for (const signalType of ["recall", "daily", "grounded"] as const) for (const consumer of ["reader", "ranking", "stats", "phase", "dreaming"] as const) await check(`forgotten ${signalType} rows awaiting KV retry stay out of ${consumer}`, async () => {
    const label = `${signalType}_${consumer}`;
    const sessionId = `ses_retry_read_${label}`;
    const relative = `memory/recall-fragments/2026-11-29-retry-read-${label}.md`;
    const retainedPath = `memory/recall-fragments/2026-11-29-retry-retained-${label}.md`;
    const needle = `retryreadforgottenneedle${signalType}${consumer}`;
    const retainedNeedle = `retryreadretainedneedle${signalType}${consumer}`;
    const file = await put(relative, renderCaptureEntry({ summary: { type: "decision", summary: needle, tags: [] },
      entryKey: `retry-read-capture-${label}`, sessionId, nowMs: now }));
    const retainedFile = await put(retainedPath, `${retainedNeedle}\n`);
    const phaseFile = path.join(home, "memory/2026-11-30.md");
    const phaseBefore = await hasFile(phaseFile) ? await readFile(phaseFile) : null;
    const diaryFile = path.join(home, "DREAMS.md");
    const diaryBefore = await hasFile(diaryFile) ? await readFile(diaryFile) : null;
    try {
      for (const source of [file, retainedFile]) {
        const text = await readFile(source, "utf8");
        indexDocument({ db, file: source, root: "home", text, bytes: Buffer.byteLength(text), mtime: now,
          provenance: { originClass: "agent", sessionKind: "interactive", observedAt: now } });
      }
      const results = hits(needle).filter(hit => hit.path === relative);
      const retainedResults = hits(retainedNeedle).filter(hit => hit.path === retainedPath);
      assert.ok(results.length > 0 && retainedResults.length > 0);
      assert.ok([...results, ...retainedResults].every(hit => hit.provenance?.originClass === "agent"));
      await recordShortTermRecalls({ workspaceDir: home, query: needle, results, signalType, nowMs: now });
      await recordShortTermRecalls({ workspaceDir: home, query: retainedNeedle, results: retainedResults, nowMs: now });
      const recalled = (await readMemoryCoreWorkspaceEntries<Recall>({ namespace: SHORT_TERM_RECALL_NAMESPACE,
        workspaceDir: home })).filter(row => row.value.path === relative);
      const keys = new Set(recalled.map(row => row.key));
      assert.ok(keys.size > 0);
      const candidatesBefore = await rankShortTermPromotionCandidates({ workspaceDir: home, nowMs: now,
        minScore: 0, minRecallCount: 0, minUniqueQueries: 0 });
      assert.ok(candidatesBefore.some(entry => keys.has(entry.key)), "fixture must rank before forget");
      assert.ok(candidatesBefore.some(entry => entry.path === retainedPath), "independent control must rank before forget");
      failRecallDelete = true;
      let report;
      try { report = await forget({ sessionIds: [sessionId], dryRun: false }, db); }
      finally { failRecallDelete = false; }
      assert.ok(report.refusals.length > 0);
      assert.ok(recalled.every(row => listForgottenMemoryEntryKeys("main", [sessionId]).includes(row.key)));
      const rawBefore = await readMemoryCoreWorkspaceEntries<Recall>({ namespace: SHORT_TERM_RECALL_NAMESPACE, workspaceDir: home });
      assert.ok(rawBefore.some(row => keys.has(row.key)), "failed deletion must leave a real retry row");
      if (consumer === "reader") {
        const stateBefore = structuredClone([...state]);
        const entries = await readShortTermRecallEntries({ workspaceDir: home, nowMs: now + 1 });
        assert.ok(entries.every(entry => !keys.has(entry.key)), "runtime reader must hide tombstoned rows");
        assert.ok(entries.some(entry => entry.path === retainedPath));
        assert.deepEqual([...state], stateBefore, "runtime reads must not purge the retry ledger");
      } else if (consumer === "ranking") {
        const candidates = await rankShortTermPromotionCandidates({ workspaceDir: home, nowMs: now + 1,
          minScore: 0, minRecallCount: 0, minUniqueQueries: 0 });
        assert.ok(candidates.every(entry => !keys.has(entry.key)), "ranking must exclude tombstoned rows");
        assert.ok(candidates.some(entry => entry.path === retainedPath), "ranking must retain the independent control");
      } else if (consumer === "stats") {
        const stats = await loadShortTermPromotionDreamingStats({ workspaceDir: home, nowMs: now + 1 });
        assert.ok([...stats.shortTermEntries, ...stats.signalEntries, ...stats.promotedEntries]
          .every(entry => !keys.has(entry.key)), "dreaming statistics must hide tombstoned details");
      } else if (consumer === "phase") {
        await recordDreamingPhaseSignals({ workspaceDir: home, phase: "light", keys: [...keys], nowMs: now + 1 });
        const phases = await readMemoryCoreWorkspaceEntries({ namespace: SHORT_TERM_PHASE_SIGNAL_NAMESPACE, workspaceDir: home });
        assert.ok(phases.every(entry => !keys.has(entry.key)), "phase signals must not revive forgotten identities");
      } else {
        const prompts: string[] = [];
        await runDreamingSweepPhases({ agentId: "main", workspaceDir: home, nowMs: now + 1,
          pluginConfig: { dreaming: { enabled: true, timezone: "UTC", storage: { mode: "inline", separateReports: false } } },
          logger: { info: () => {}, warn: () => {}, error: () => {} },
          subagent: { complete: async ({ message }) => { prompts.push(message); return { text: "Retry admission narrative." }; } },
        });
        assert.ok(prompts.length > 0 && prompts.some(prompt => prompt.includes(retainedNeedle)), "dreaming must use the independent control");
        assert.ok(prompts.every(prompt => !prompt.includes(needle)), "light and REM prompts must omit forgotten content");
        const phaseText = await hasFile(phaseFile) ? await readFile(phaseFile, "utf8") : "";
        assert.ok(!phaseText.includes(needle), "phase reports must omit forgotten content");
      }
      assert.deepEqual(await readMemoryCoreWorkspaceEntries<Recall>({ namespace: SHORT_TERM_RECALL_NAMESPACE,
        workspaceDir: home }), rawBefore, "consumers must retain raw rows for explicit forget retry");
      const retry = await forget({ sessionIds: [sessionId], dryRun: false }, db);
      assert.deepEqual(retry.refusals, []);
      const afterRetry = await readMemoryCoreWorkspaceEntries<Recall>({ namespace: SHORT_TERM_RECALL_NAMESPACE, workspaceDir: home });
      assert.ok(afterRetry.every(row => !keys.has(row.key)));
      assert.ok(afterRetry.some(row => row.value.path === retainedPath));
    } finally {
      failRecallDelete = false;
      for (const row of await readMemoryCoreWorkspaceEntries<Recall>({ namespace: SHORT_TERM_RECALL_NAMESPACE, workspaceDir: home })) {
        if ([relative, retainedPath].includes(row.value.path)) {
          await deleteMemoryCoreWorkspaceEntry({ namespace: SHORT_TERM_RECALL_NAMESPACE, workspaceDir: home, key: row.key });
          await deleteMemoryCoreWorkspaceEntry({ namespace: SHORT_TERM_PHASE_SIGNAL_NAMESPACE, workspaceDir: home, key: row.key });
        }
      }
      for (const source of [file, retainedFile]) {
        indexDocument({ db, file: source, root: "home", text: "", bytes: 0, mtime: now });
        await rm(source, { force: true });
      }
      if (phaseBefore) await writeFile(phaseFile, phaseBefore);
      else await rm(phaseFile, { force: true });
      if (diaryBefore) await writeFile(diaryFile, diaryBefore);
      else await rm(diaryFile, { force: true });
    }
  });
  await check("an empty runtime read does not create or migrate an origin database", async () => {
    const child = Bun.spawn([process.execPath, import.meta.path, "--read-fence-empty", path.join(root, "empty-runtime-read")], {
      stdout: "pipe", stderr: "pipe",
    });
    const stderr = new Response(child.stderr).text();
    const stdout = new Response(child.stdout).text();
    const childExit = await child.exited;
    assert.equal(childExit, 0, await stderr);
    await stdout;
  });
  for (const signalType of ["recall", "daily", "grounded"] as const) await check(`a ${signalType} read started before forget rechecks tombstones after its KV reads settle`, async () => {
    const sessionId = `ses_read_fence_${signalType}`;
    const relative = `memory/recall-fragments/2026-11-29-read-fence-${signalType}.md`;
    const needle = `readfenceforgottenneedle${signalType}`;
    const file = await put(relative, renderCaptureEntry({ summary: { type: "decision", summary: needle, tags: [] },
      entryKey: `read-fence-capture-${signalType}`, sessionId, nowMs: now }));
    const entered = deferred();
    const release = deferred();
    let reading: ReturnType<typeof readShortTermRecallEntries> | undefined;
    try {
      const results = hits(needle).filter(hit => hit.path === relative);
      assert.ok(results.length > 0);
      await recordShortTermRecalls({ workspaceDir: home, query: needle, results, signalType, nowMs: now });
      beforeScan = async prefix => {
        if (!prefix.includes("short-term-meta/")) return;
        beforeScan = undefined;
        entered.resolve();
        await release.promise;
      };
      reading = readShortTermRecallEntries({ workspaceDir: home, nowMs: now + 1 });
      await entered.promise;
      assert.deepEqual((await forget({ sessionIds: [sessionId], dryRun: false }, db)).refusals, []);
      const stateAfterForget = structuredClone([...state]);
      release.resolve();
      assert.ok((await reading).every(entry => entry.path !== relative));
      assert.deepEqual([...state], stateAfterForget);
    } finally {
      beforeScan = undefined;
      release.resolve();
      await Promise.allSettled([reading]);
      for (const row of await readMemoryCoreWorkspaceEntries<Recall>({ namespace: SHORT_TERM_RECALL_NAMESPACE, workspaceDir: home })) {
        if (row.value.path === relative) await deleteMemoryCoreWorkspaceEntry({ namespace: SHORT_TERM_RECALL_NAMESPACE,
          workspaceDir: home, key: row.key });
      }
      indexDocument({ db, file, root: "home", text: "", bytes: 0, mtime: now });
      await rm(file, { force: true });
    }
  });
  await check("forgotten retry rows cannot consume the runtime recall retention budget", async () => {
    const sessionId = "ses_retry_retention_fence";
    const relative = "memory/recall-fragments/2026-11-29-retry-retention.md";
    const retainedPath = "memory/recall-fragments/2026-11-29-retained-retention.md";
    const needle = "retryretentionforgottenneedle";
    const file = await put(relative, renderCaptureEntry({ summary: { type: "decision", summary: needle, tags: [] },
      entryKey: "retry-retention-capture", sessionId, nowMs: now }));
    const retainedFile = await put(retainedPath, "retryretentionindependentneedle\n");
    try {
      const results = hits(needle).filter(hit => hit.path === relative);
      const retainedResults = hits("retryretentionindependentneedle").filter(hit => hit.path === retainedPath);
      assert.ok(results.length > 0 && retainedResults.length > 0);
      await recordShortTermRecalls({ workspaceDir: home, query: needle, results, nowMs: now });
      await recordShortTermRecalls({ workspaceDir: home, query: "retained retention", results: retainedResults, nowMs: now });
      const recalled = (await readMemoryCoreWorkspaceEntries<Recall>({ namespace: SHORT_TERM_RECALL_NAMESPACE,
        workspaceDir: home })).find(row => row.value.path === relative);
      assert.ok(recalled);
      failRecallDelete = true;
      let report;
      try { report = await forget({ sessionIds: [sessionId], dryRun: false }, db); }
      finally { failRecallDelete = false; }
      assert.ok(report.refusals.length > 0);
      // Duplicate known retry rows only to exercise retention ordering; these
      // aliases do not claim that retrieval or forget can infer source identity.
      const aliases = Array.from({ length: SHORT_TERM_RECALL_MAX_ENTRIES }, (_, index) => `${recalled.key}:retention:${index}`);
      recordMemorySessionTombstones({ agentId: "main", sessionIds: [sessionId],
        entryOrigins: aliases.map(entryKey => ({ entryKey, sessionId })) });
      for (const key of aliases) await writeMemoryCoreWorkspaceEntry({ namespace: SHORT_TERM_RECALL_NAMESPACE,
        workspaceDir: home, key, value: { ...recalled.value, key, lastRecalledAt: new Date(now + 1).toISOString() } });
      const stateBefore = structuredClone([...state]);
      const entries = await readShortTermRecallEntries({ workspaceDir: home, nowMs: now + 2 });
      assert.ok(entries.every(entry => entry.path !== relative));
      assert.ok(entries.some(entry => entry.path === retainedPath), "forgotten rows must be excluded before the retention cap");
      assert.deepEqual([...state], stateBefore);
      const retry = await forget({ sessionIds: [sessionId], dryRun: false }, db);
      assert.deepEqual(retry.refusals, []);
      assert.ok((await readMemoryCoreWorkspaceEntries<Recall>({ namespace: SHORT_TERM_RECALL_NAMESPACE,
        workspaceDir: home })).every(row => row.value.path !== relative));
    } finally {
      failRecallDelete = false;
      for (const row of await readMemoryCoreWorkspaceEntries<Recall>({ namespace: SHORT_TERM_RECALL_NAMESPACE, workspaceDir: home })) {
        if ([relative, retainedPath].includes(row.value.path)) await deleteMemoryCoreWorkspaceEntry({
          namespace: SHORT_TERM_RECALL_NAMESPACE, workspaceDir: home, key: row.key });
      }
      for (const source of [file, retainedFile]) {
        indexDocument({ db, file: source, root: "home", text: "", bytes: 0, mtime: now });
        await rm(source, { force: true });
      }
    }
  });
  await check("a mixed recall batch rejects forgotten identities and keeps an independent source", async () => {
    const sessionId = "ses_late_forgotten_mixed";
    const relative = "memory/recall-fragments/2026-11-29-late-forgotten-mixed.md";
    const retainedPath = "memory/recall-fragments/2026-11-29-late-independent-mixed.md";
    const needle = "latemixedforgottensignalneedle";
    const file = await put(relative, renderCaptureEntry({ summary: { type: "decision", summary: needle, tags: [] },
      entryKey: "late-forgotten-mixed-capture", sessionId, nowMs: now }));
    const retainedFile = await put(retainedPath, "latemixedindependentsignalneedle\n");
    try {
      const results = hits(needle).filter(hit => hit.path === relative);
      const retainedResults = hits("latemixedindependentsignalneedle").filter(hit => hit.path === retainedPath);
      assert.ok(results.length > 0 && retainedResults.length > 0);
      await recordShortTermRecalls({ workspaceDir: home, query: needle, results, nowMs: now });
      assert.deepEqual((await forget({ sessionIds: [sessionId], dryRun: false }, db)).refusals, []);
      await recordShortTermRecalls({ workspaceDir: home, query: "late mixed batch", results: [...results, ...retainedResults], nowMs: now + 1 });
      const rows = await readMemoryCoreWorkspaceEntries<Recall>({ namespace: SHORT_TERM_RECALL_NAMESPACE, workspaceDir: home });
      assert.ok(rows.every(row => row.value.path !== relative));
      const retained = rows.filter(row => row.value.path === retainedPath);
      assert.equal(retained.length, retainedResults.length);
      assert.ok(retained.every(row => row.value.recallCount === 1 && readShortTermRecallSourceVersion(row.value.sourceVersion, row.value)));
      const event = (await readMemoryHostEventRecords({ workspaceDir: home })).findLast(event =>
        event.type === "memory.recall.recorded" && event.query === "late mixed batch");
      assert.ok(event?.type === "memory.recall.recorded");
      assert.equal(event.resultCount, retainedResults.length);
      assert.ok(event.results.every(result => result.path === retainedPath));
      assert.equal(await readFile(retainedFile, "utf8"), "latemixedindependentsignalneedle\n");
    } finally {
      for (const row of await readMemoryCoreWorkspaceEntries<Recall>({ namespace: SHORT_TERM_RECALL_NAMESPACE, workspaceDir: home })) {
        if ([relative, retainedPath].includes(row.value.path)) await deleteMemoryCoreWorkspaceEntry({
          namespace: SHORT_TERM_RECALL_NAMESPACE, workspaceDir: home, key: row.key });
      }
      for (const source of [file, retainedFile]) {
        indexDocument({ db, file: source, root: "home", text: "", bytes: 0, mtime: now });
        await rm(source, { force: true });
      }
    }
  });
  await check("a recall queued before a forget tombstone revalidates its entry identity after admission", async () => {
    const sessionId = "ses_late_forgotten_queued";
    const relative = "memory/recall-fragments/2026-11-29-late-forgotten-queued.md";
    const needle = "latequeuedforgottensignalneedle";
    const file = await put(relative, renderCaptureEntry({ summary: { type: "decision", summary: needle, tags: [] },
      entryKey: "late-forgotten-queued-capture", sessionId, nowMs: now }));
    const entered = deferred();
    const release = deferred();
    let purging: ReturnType<typeof forget> | undefined;
    let writing: ReturnType<typeof recordShortTermRecalls> | undefined;
    try {
      const results = hits(needle).filter(hit => hit.path === relative);
      assert.ok(results.length > 0);
      await recordShortTermRecalls({ workspaceDir: home, query: needle, results, nowMs: now });
      beforeScan = async prefix => {
        if (!prefix.includes("capture-prompts/")) return;
        entered.resolve();
        await release.promise;
      };
      purging = forget({ sessionIds: [sessionId], dryRun: false }, db);
      await entered.promise;
      assert.deepEqual(listMemorySessionTombstones({ agentId: "main", sessionIds: [sessionId] }), []);
      writing = recordShortTermRecalls({ workspaceDir: home, query: needle, results, nowMs: now + 1 });
      beforeScan = undefined;
      release.resolve();
      assert.deepEqual((await purging).refusals, []);
      await writing;
      assert.ok((await readMemoryCoreWorkspaceEntries<Recall>({ namespace: SHORT_TERM_RECALL_NAMESPACE,
        workspaceDir: home })).every(row => row.value.path !== relative));
    } finally {
      beforeScan = undefined;
      release.resolve();
      await Promise.allSettled([purging, writing]);
      for (const row of await readMemoryCoreWorkspaceEntries<Recall>({ namespace: SHORT_TERM_RECALL_NAMESPACE, workspaceDir: home })) {
        if (row.value.path === relative) await deleteMemoryCoreWorkspaceEntry({ namespace: SHORT_TERM_RECALL_NAMESPACE,
          workspaceDir: home, key: row.key });
      }
      indexDocument({ db, file, root: "home", text: "", bytes: 0, mtime: now });
      await rm(file, { force: true });
    }
  });
  await check("an inline prefix cannot hide a real session reference outside code", async () => {
    const sessionId = "ses_inline_prefix_reference";
    const survivor = "## Unrelated owner note\nKeep this exact body.\n";
    const content = `\`Literal prefix\` Session ID: ${sessionId}\nSelected reference body.\n${survivor}`;
    const file = await put("memory/literal-project/inline-prefix.md", content);
    try {
      const report = await forget({ sessionIds: [sessionId], dryRun: false }, db);
      assert.deepEqual(report.refusals, []);
      assert.equal(await readFile(file, "utf8"), survivor);
    } finally {
      indexDocument({ db, file, root: "home", text: "", bytes: 0, mtime: now });
      await rm(file, { force: true });
    }
  });
  for (const location of ["memory", "archive/memory"] as const) for (const fence of ["```", "~~~"]) {
    await check(`an unclosed ${location} ${fence[0]} example cannot hide a selected capture behind successful forget`, async () => {
      const label = `${location === "memory" ? "hot" : "archive"}_${fence[0] === "`" ? "backtick" : "tilde"}`;
      const sessionId = `ses_incomplete_capture_${label}`;
      const entryKey = `incomplete-capture-${label}`;
      const content = renderCaptureEntry({ summary: { type: "decision", summary: `incompletecaptureneedle\n\n${fence}markdown\nUnclosed example.`, tags: [] },
        entryKey, sessionId, nowMs: now });
      const file = await put(`${location}/literal-project/incomplete-${label}.md`, content);
      origins(sessionId, entryKey);
      const stateBefore = structuredClone([...state]);
      const indexBefore = db.prepare("SELECT id, path, text FROM memory_index_chunks ORDER BY id").all();
      try {
        for (const dryRun of [true, false]) {
          await assert.rejects(forget({ sessionIds: [sessionId], dryRun }, db),
            error => (error as { code?: string }).code === "MEMORY_CAPTURE_BOUNDARY_UNRESOLVED");
          assert.deepEqual(await readFile(file), Buffer.from(content));
          assert.deepEqual([...state], stateBefore);
          assert.deepEqual(db.prepare("SELECT id, path, text FROM memory_index_chunks ORDER BY id").all(), indexBefore);
          assert.deepEqual(listMemorySessionTombstones({ agentId: "main", sessionIds: [sessionId] }), []);
          assert.deepEqual(listForgottenMemoryEntryKeys("main", [sessionId]), []);
        }
        recordMemorySessionTombstones({ agentId: "main", sessionIds: [sessionId], entryOrigins: [{ entryKey, sessionId }] });
        assert.equal(readMemorySourceFile(home, path.relative(home, file).replaceAll("\\", "/")).ok, false);
        assert.throws(() => indexDocument({ db, file, root: "home", text: content, bytes: Buffer.byteLength(content), mtime: now }),
          error => (error as { code?: string }).code === "MEMORY_CAPTURE_BOUNDARY_UNRESOLVED");
      } finally {
        indexDocument({ db, file, root: "home", text: "", bytes: 0, mtime: now });
        await rm(file, { force: true });
        await forget({ sessionIds: [sessionId], dryRun: false }, db);
      }
    });
  }

  const failedSid = "ses_forget_failure";
  const failedKey = "memory:memory/failure-project/2026-11-01.md:1:3";
  origins(failedSid, failedKey);
  const failedContent = `<!-- openclaw-memory-promotion:${failedKey} -->\n- failureforgetneedle\n`;
  await put("memory/failure-project/2026-11-01.md", failedContent);
  await storeMemoryPreimage({ workspaceDir: home, content: failedContent, nowMs: now + 1,
    agentIds: ["main"], retainedEntryKeys: new Set([failedKey]) });
  failBackupWrite = true;
  let failureReported = false;
  try {
    const report = await forget({ sessionIds: [failedSid], dryRun: false }, db);
    failureReported = report.refusals.length > 0;
  } catch { failureReported = true; }
  failBackupWrite = false;
  await check("copy failure stays visible and tombstone remains durable", () => {
    assert.equal(failureReported, true);
    assert.equal(listMemorySessionTombstones({ agentId: "main", sessionIds: [failedSid] }).length, 1);
  });
  await forget({ sessionIds: [failedSid], dryRun: false }, db);
  await check("retry removes failed backup and stale search content", async () => {
    assert.ok((await readMemoryPreimages(home)).every(item => !item.value.content.includes("failureforgetneedle")));
    assert.equal(hits("failureforgetneedle").length, 0);
  });

  await check("archive collision preserves both existing archive and active source", async () => {
    const retentionDb = openIndexAt(path.join(root, "retention.db"));
    assert.ok(retentionDb);
    try {
      const relative = "memory/retention-project/2026-11-01.md";
      const source = await put(relative, "newarchivecontent\n", retentionDb);
      const target = path.join(home, "archive", relative);
      await mkdir(path.dirname(target), { recursive: true });
      await writeFile(target, "oldarchivecontent\n");
      assert.equal(pruneIndexRetention(retentionDb, 0, home), 0);
      assert.equal(await readFile(target, "utf8"), "oldarchivecontent\n");
      assert.equal(await readFile(source, "utf8"), "newarchivecontent\n");
      assert.equal((retentionDb.prepare("SELECT COUNT(*) AS n FROM memory_index_chunks").get() as { n: number }).n, 1);
      await rm(target);
      assert.equal(pruneIndexRetention(retentionDb, 0, home), 1);
      assert.equal(await readFile(target, "utf8"), "newarchivecontent\n");
      assert.equal(await hasFile(source), false);
    } finally { retentionDb.close(); }
  });
  await check("archive directory junction cannot redirect writes outside home", async () => {
    const archiveHome = path.join(root, "junction-home");
    const outside = path.join(root, "outside");
    await mkdir(path.join(archiveHome, "memory/project"), { recursive: true });
    await mkdir(outside, { recursive: true });
    await symlink(outside, path.join(archiveHome, "archive"), "junction");
    const source = path.join(archiveHome, "memory/project/2026-11-01.md");
    await writeFile(source, "junctionneedle\n");
    // An explicit source row exercises the archive's own home argument and path guards.
    const retentionDb = openIndexAt(path.join(root, "junction.db"));
    assert.ok(retentionDb);
    try {
      await put("memory/project/2026-11-01.md", "junctionneedle\n", retentionDb);
      assert.equal(pruneIndexRetention(retentionDb, 0, archiveHome), 0);
      assert.equal(await hasFile(source), true);
      assert.equal(await hasFile(path.join(outside, "memory/project/2026-11-01.md")), false);
    } finally { retentionDb.close(); }
  });
  await check("reindex does not resurrect a restored forgotten snapshot", async () => {
    const restored = `<!-- mem-plus-session:${sid} -->\n\n# Restored\n\nsnapshotforgetneedle\n`;
    await writeFile(snapshot.path, restored);
    await reindexFiles({ db, files: await discoverHomeFiles(), root: "home", memoryHome: home });
    assert.equal(hits("snapshotforgetneedle").length, 0);
  });
  await check("an identical published archive finishes safely on retry", async () => {
    const retentionDb = openIndexAt(path.join(root, "archive-retry.db"));
    assert.ok(retentionDb);
    try {
      const relative = "memory/archive-retry/2026-11-01.md";
      const source = await put(relative, "retryarchiveneedle\n", retentionDb);
      const target = path.join(home, "archive", relative);
      await mkdir(path.dirname(target), { recursive: true });
      await writeFile(target, "retryarchiveneedle\n");
      assert.equal(pruneIndexRetention(retentionDb, 0, home), 1);
      assert.equal(await hasFile(source), false);
      assert.equal(await readFile(target, "utf8"), "retryarchiveneedle\n");
      assert.equal(pruneIndexRetention(retentionDb, 0, home), 0);
    } finally { retentionDb.close(); }
  });
  await check("snapshot finishing a host read after forget cannot publish", async () => {
    const raceSid = "ses_snapshot_race";
    const raceCtx = ctxFor(raceSid, "snapshotraceneedle");
    const readPage = async () => ({ data: (await raceCtx.session.context()).toReversed() });
    const seeded = await writeSessionSnapshot(raceCtx as never, raceSid, readPage);
    assert.ok(seeded);
    const entered = deferred();
    const release = deferred();
    const originalContext = raceCtx.session.context;
    raceCtx.session.context = async () => {
      entered.resolve();
      await release.promise;
      return originalContext();
    };
    const pending = writeSessionSnapshot(raceCtx as never, raceSid, readPage);
    await entered.promise;
    try { await forget({ sessionIds: [raceSid], dryRun: false }, db); }
    finally { release.resolve(); }
    assert.equal(await pending, null);
    assert.equal(await hasFile(seeded.path), false);
  });
  await check("capture finishing extraction after forget leaves no prompt or daily text", async () => {
    const raceSid = "ses_capture_race";
    const raceCtx = ctxFor(raceSid, "captureraceneedle");
    const entered = deferred();
    const release = deferred();
    const raceDeps = createCaptureDependencies(raceCtx as never, async () => {
      entered.resolve();
      await release.promise;
      return JSON.stringify({ type: "decision", summary: "captureraceneedle", tags: [] });
    });
    await recordCapturePrompt({ workspaceDir: raceCtx.location.directory, sessionId: raceSid,
      messageId: `msg_${raceSid}`, content: "captureraceneedle", nowMs: now });
    const pending = performCapture({ deps: raceDeps, nowMs: now });
    await entered.promise;
    try { await forget({ sessionIds: [raceSid], dryRun: false }, db); }
    finally { release.resolve(); }
    const outcomes = await pending;
    assert.ok(outcomes.every(outcome => outcome.kind === "skipped"));
    assert.ok((await listAllCapturePrompts()).every(record => record.sessionId !== raceSid));
    const file = path.join(homeProjectMemoryDir(raceCtx.location.directory), "2026-11-30.md");
    assert.equal(await hasFile(file), false);
  });
  await check("capture KV publication holds admission until forget can remove it", async () => {
    const raceSid = "ses_capture_kv_race";
    const entered = deferred();
    const release = deferred();
    beforeSet = async key => {
      if (!key.includes("capture-prompts/")) return;
      entered.resolve();
      await release.promise;
    };
    const writing = recordCapturePrompt({ workspaceDir: path.join(root, raceSid), sessionId: raceSid,
      messageId: "msg_race", content: "kvraceneedle", nowMs: now });
    await entered.promise;
    let settled = false;
    const forgetting = forget({ sessionIds: [raceSid], dryRun: false }, db);
    forgetting.finally(() => { settled = true; }).catch(() => {});
    try {
      await Bun.sleep(50);
      assert.equal(settled, false);
    } finally { beforeSet = undefined; release.resolve(); await writing; await forgetting; }
    assert.ok((await listAllCapturePrompts()).every(record => record.sessionId !== raceSid));
  });
  await check("default capture append waits for forget admission and rechecks its tombstone", async () => {
    const raceSid = "ses_default_capture_admission";
    const checkpoint = deferred();
    const releaseWrite = deferred();
    const reading = deferred();
    const releaseRead = deferred();
    await recordCapturePrompt({ workspaceDir: home, sessionId: raceSid,
      messageId: "msg_default_race", content: "defaultcaptureraceneedle", nowMs: now });
    beforeSet = async (key, value) => {
      const record = (value as { v?: { value?: { sessionId?: string; writeStartedAt?: number } } })?.v?.value;
      if (!key.includes("capture-prompts/") || record?.sessionId !== raceSid || record.writeStartedAt === undefined) return;
      beforeSet = undefined;
      checkpoint.resolve();
      await releaseWrite.promise;
    };
    const capturing = performCapture({ deps: { workspaceDir: home, timezone: "UTC",
      loadTurn: async () => ({ textResponses: ["Completed default capture"], toolCalls: [] }),
      complete: async () => JSON.stringify({ type: "decision", summary: "defaultcaptureraceneedle", tags: [] }),
    }, sessionId: raceSid, nowMs: now });
    let forgetting: ReturnType<typeof forget> | undefined;
    try {
      await Promise.race([checkpoint.promise, capturing.then(() => { throw new Error("Capture missed its write checkpoint"); })]);
      beforeScan = async prefix => {
        if (!prefix.includes("capture-prompts/")) return;
        beforeScan = undefined;
        reading.resolve();
        await releaseRead.promise;
      };
      forgetting = forget({ sessionIds: [raceSid], dryRun: false }, db);
      releaseWrite.resolve();
      await reading.promise;
      // Forget owns admission but has not planned files or published a tombstone.
      // The default filesystem writer must remain queued throughout this interval.
      await Bun.sleep(50);
      assert.equal(await hasFile(path.join(home, "memory/2026-11-30.md")), false);
    } finally {
      beforeSet = undefined;
      beforeScan = undefined;
      releaseWrite.resolve();
      releaseRead.resolve();
      await forgetting;
      await capturing;
    }
    assert.ok((await capturing).every(outcome => outcome.kind === "skipped"));
    assert.equal(await hasFile(path.join(home, "memory/2026-11-30.md")), false);
    assert.ok((await listAllCapturePrompts()).every(record => record.sessionId !== raceSid));
  });
  for (const mode of ["rebuild", "per-file"] as const) {
    await check(`${mode} index publication and forget share admission`, async () => {
      const raceSid = `ses_index_${mode.replaceAll("-", "_")}`;
      const file = await put(`memory/${raceSid}/2026-11-30.md`, `<!-- mem-plus-session:${raceSid} -->\n\nindexraceneedle\n`);
      const entry = (await discoverHomeFiles()).find(entry => entry.file === file)!;
      const entered = deferred();
      const release = deferred();
      beforeGet = async key => {
        if (!key.includes("workspace-files/")) return;
        entered.resolve();
        await release.promise;
      };
      const indexing = mode === "rebuild"
        ? reindexFiles({ db, files: [entry], root: "home", memoryHome: home })
        : indexWrittenFile({ db, file, root: "home", project: entry.project, memoryHome: home, log: () => {} });
      await entered.promise;
      let settled = false;
      const forgetting = forget({ sessionIds: [raceSid], dryRun: false }, db);
      forgetting.finally(() => { settled = true; }).catch(() => {});
      try {
        await Bun.sleep(50);
        assert.equal(settled, false);
      } finally { beforeGet = undefined; release.resolve(); await indexing; await forgetting; }
      assert.equal(hits("indexraceneedle").length, 0);
      assert.equal(await hasFile(file), false);
    });
  }
  await check("multi-session tombstones retain only each entry's actual origin", async () => {
    const ids = ["ses_origin_first", "ses_origin_second"];
    const keys = ["origin-first-key", "origin-second-key"];
    ids.forEach((id, index) => origins(id, keys[index]!));
    await put("memory/origin-map/2026-11-30.md", keys.map((key, index) =>
      `<!-- openclaw-memory-promotion:${key} -->\n- origin ${index}\n`).join("\n"));
    await forget({ sessionIds: ids, dryRun: false }, db);
    ids.forEach((id, index) => assert.deepEqual(listForgottenMemoryEntryKeys("main", [id]), [keys[index]]));
  });
  for (const failure of ["recall", "phase", "both"] as const) {
    await check(`failed ${failure} cleanup stays targetable after file scrub`, async () => {
      const retrySid = `ses_recall_retry_${failure}`;
      const relative = `memory/recall-retry-${failure}/2026-11-30.md`;
      const rendered = renderCaptureEntry({ summary: { type: "decision", summary: "recallretryneedle", tags: [] },
        entryKey: `recall-retry-capture-${failure}`, sessionId: retrySid, nowMs: now });
      await put(relative, rendered);
      const recallKey = `recall-retry-key-${failure}`;
      const projection = { key: recallKey, path: relative, source: "memory", snippet: "recallretryneedle",
        startLine: 1, endLine: rendered.split("\n").length };
      await writeMemoryCoreWorkspaceEntry({ namespace: SHORT_TERM_RECALL_NAMESPACE, workspaceDir: home, key: recallKey,
        value: { ...projection, sourceVersion: createShortTermRecallSourceVersion(projection,
          createHash("sha256").update(rendered).digest("hex")) } });
      await writeMemoryCoreWorkspaceEntry({ namespace: SHORT_TERM_PHASE_SIGNAL_NAMESPACE, workspaceDir: home,
        key: recallKey, value: { key: recallKey, lightHits: 1, remHits: 0 } });
      failRecallDelete = failure !== "phase";
      failPhaseDelete = failure !== "recall";
      let report;
      try { report = await forget({ sessionIds: [retrySid], dryRun: false }, db); }
      finally { failRecallDelete = false; failPhaseDelete = false; }
      assert.equal(report.refusals.length, failure === "both" ? 2 : 1);
      assert.equal(report.artifacts.shortTermEntries, failure === "phase" ? 1 : 0);
      await forget({ sessionIds: [retrySid], dryRun: false }, db);
      for (const namespace of [SHORT_TERM_RECALL_NAMESPACE, SHORT_TERM_PHASE_SIGNAL_NAMESPACE]) {
        assert.ok((await readMemoryCoreWorkspaceEntries({ namespace, workspaceDir: home })).every(row => row.key !== recallKey));
      }
    });
  }
  await check("web save refuses a forgotten copy before writing or indexing", async () => {
    const { savePromptFile } = await import("../../plugin/src/web/api.js");
    const file = path.join(home, "MEMORY.md");
    const before = await readFile(file, "utf8");
    const response = await savePromptFile({ name: "MEMORY.md", workspaceDir: root, db,
      content: curated, baseSha256: createHash("sha256").update(before).digest("hex"), log: () => {} });
    assert.equal(response.status, 409);
    assert.equal(await readFile(file, "utf8"), before);
    assert.equal(hits("backupforgetneedle").length, 0);
  });
  await check("crash-left archive staging copies participate in forget", async () => {
    const stagingSid = "ses_staging_copy";
    const file = path.join(home, "archive/memory/staging-project/.2026-11-30.md.crash.staging.md");
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, `<!-- mem-plus-session:${stagingSid} -->\n\nstagingcopyneedle\n`);
    const report = await forget({ sessionIds: [stagingSid], dryRun: false }, db);
    assert.equal(report.refusals.length, 0);
    assert.equal(report.artifacts.memoryFiles, 1);
    assert.equal(await hasFile(file), false);
  });
  for (const table of ["memory_index_chunks", "memory_index_sources"] as const) {
    await check(`failed ${table} purge reports zero and retries after source deletion`, async () => {
      const indexSid = `ses_index_purge_retry_${table}`;
      const relative = `memory/index-purge-retry-${table}/2026-11-30.md`;
      await put(relative, `<!-- mem-plus-session:${indexSid} -->\n\nindexpurgeretryneedle\n`);
      db.exec(`CREATE TRIGGER forget_probe_refusal BEFORE DELETE ON ${table}
      WHEN old.path = '${relative}' BEGIN SELECT RAISE(ABORT, 'Injected index failure'); END`);
      let report;
      try { report = await forget({ sessionIds: [indexSid], dryRun: false }, db); }
      finally { db.exec("DROP TRIGGER forget_probe_refusal"); }
      assert.ok(report.refusals.length > 0);
      assert.equal(report.artifacts.indexChunks, 0, "aborted purge must not count chunks");
      assert.equal(report.artifacts.indexSources, 0, "aborted purge must not count source headers");
      assert.ok(Number(db.prepare("SELECT COUNT(*) AS n FROM memory_index_chunks WHERE path = ?").get(relative)!.n) > 0,
        "failed purge must roll back chunk and FTS deletions");
      assert.equal(await hasFile(path.join(home, relative)), false);
      const retry = await forget({ sessionIds: [indexSid], dryRun: false }, db);
      assert.equal(retry.refusals.length, 0);
      assert.equal(hits("indexpurgeretryneedle").length, 0);
      assert.equal(db.prepare("SELECT COUNT(*) AS n FROM memory_index_sources WHERE path = ?").get(relative)!.n, 0,
        "retry must remove the already-deleted file's source header");
    });
  }
  await check("another process holding admission fences forget despite weak host KV", async () => {
    const ready = deferred();
    const child = Bun.spawn([process.execPath, import.meta.path, "--lock-peer", root], {
      stdout: "inherit", stderr: "inherit", ipc: message => { if (message === "held") ready.resolve(); },
    });
    let settled = false;
    let pending: ReturnType<typeof forget> | undefined;
    try {
      await Promise.race([ready.promise, child.exited.then(code => { throw new Error(`Lock peer exited early: ${code}`); })]);
      pending = forget({ sessionIds: ["ses_cross_process_lock"], dryRun: false }, db);
      pending.finally(() => { settled = true; }).catch(() => {});
      // One bounded contention interval distinguishes exclusion from immediate
      // success; no polling, host service or live state participates.
      await Bun.sleep(150);
      assert.equal(settled, false);
    } finally {
      child.send("release");
      assert.equal(await child.exited, 0);
      await pending;
    }
  });
  db.close();
  console.log(`memory forget: ${passed} passed, ${failed} failed`);
  if (failed) process.exitCode = 1;
}

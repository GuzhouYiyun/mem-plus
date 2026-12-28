// bun qa/probes/probe-archive-capacity.mts [--full | --shared-forget]
// E1: 60 synthetic UTC days in each lane. Default capacity run uses a reduced
// ceiling; --full crosses the production ceiling with actual Markdown chunks.
// The full lane uses about 600 MB of scratch space on the Windows/Bun baseline.
// SQLite WAL and filesystem bytes are sampled without forced checkpoint/VACUUM:
// https://sqlite.org/wal.html (§2–4). Counts describe live rows; bytes include
// allocated pages and sidecars. All timings are wall time on this machine.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { appendFileSync } from "node:fs";
import { appendFile, mkdir, mkdtemp, readFile, rm, stat, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

const [childRoot, ...args] = process.argv[2] === "--child" ? process.argv.slice(3) : [undefined, ...process.argv.slice(2)];
assert.ok(args.length === 0 || (args.length === 1 && ["--full", "--shared-forget"].includes(args[0]!)),
  "Expected --full, --shared-forget or no arguments");
const full = args.includes("--full");
const temporary = path.join(tmpdir(), "opencode");
if (childRoot) {
  assert.equal(path.dirname(childRoot), temporary);
  assert.match(path.basename(childRoot), /^archive-capacity-[A-Za-z0-9]{6}$/u);
  const root = childRoot;
  process.env.TZ = "UTC";
  process.env.XDG_CONFIG_HOME = path.join(root, "config");
  process.env.OPENCLAW_STATE_DIR = path.join(root, "state");
  delete process.env.OPENCODE_CONFIG_DIR;
  await run(root);
} else {
  await mkdir(temporary, { recursive: true });
  const root = await mkdtemp(path.join(temporary, "archive-capacity-"));
  try {
    const child = Bun.spawn([process.execPath, import.meta.path, "--child", root, ...args], { stdout: "inherit", stderr: "inherit" });
    process.exitCode = await child.exited;
  } finally {
    // Close the child first: SQLite origin state retains its connection on Windows.
    await rm(root, { recursive: true, force: true, maxRetries: 4 });
  }
}

async function run(root: string) {
  const { configureMemoryCoreDreamingState } = await import("../../extensions/memory-core/src/dreaming-state.js");
  const { withMemoryWorkspaceLock } = await import("../../extensions/memory-core/src/memory-workspace-lock.js");
  const { recordCapturePrompt, recordCaptureWriteStarted, markCapturePromptCaptured } =
    await import("../../extensions/memory-core/src/capture/landing.js");
  const { renderCaptureEntry } = await import("../../extensions/memory-core/src/capture/render.js");
  const { readDailyIngestionState, writeDailyIngestionState } = await import("../../extensions/memory-core/src/dreaming-ingestion-state.js");
  const { createStorageOpenKeyedStore } = await import("../../plugin/src/kv.js");
  const { memoryHomeDir, projectSlug, wikiDir } = await import("../../plugin/src/paths.js");
  const { indexPath, openIndexAt, indexStats, searchText, pruneIndexRetention, INDEX_RETENTION_MAX_CHUNKS } =
    await import("../../plugin/src/memory-index.js");
  const { buildMemoryTools } = await import("../../plugin/src/memory-tools.js");
  const { indexFileId, indexWrittenFile, discoverHomeFiles, discoverWikiFiles, reindexFiles } = await import("../../plugin/src/memory-scan.js");
  const { createIndexReconciler } = await import("../../plugin/src/index-reconcile.js");
  const { writeSessionSnapshot } = await import("../../plugin/src/snapshot.js");
  const { createCaptureDependencies } = await import("../../plugin/src/capture-deps.js");
  const { archiveCutoff, archiveLocalDay, readArchiveConfig } = await import("../../plugin/src/archive-config.js");
  const { archiveExpiredMemory, listArchivedMemory, readArchivedMemory, restoreArchivedMemory, archiveReadActive } =
    await import("../../plugin/src/memory-archive.js");
  const { readMemorySourceFile } = await import("../../plugin/src/memory-source.js");
  const { handleArchiveApi } = await import("../../plugin/src/web/archive-api.js");
  const { forget } = await import("../../plugin/src/forget.js");
  const { createContextHooks } = await import("../../plugin/src/context-hooks.js");

  const home = memoryHomeDir();
  const dbPath = indexPath();
  const wiki = wikiDir();
  for (const location of [home, dbPath, wiki]) assert.ok(path.resolve(location).startsWith(root + path.sep));
  const state = new Map<string, unknown>();
  configureMemoryCoreDreamingState(createStorageOpenKeyedStore({ storage: {
    get: async (key: string) => state.get(key),
    set: async (key: string, value: unknown) => { state.set(key, structuredClone(value)); },
    remove: async (key: string) => { state.delete(key); },
    scan: async ({ prefix }: { prefix: string }) => ({ entries: [...state.keys()]
      .filter(key => key.startsWith(prefix)).map(key => ({ key, value: state.get(key) })) }),
  } } as never), { writeWorkspaceDir: home });
  const alpha = path.join(root, "alpha");
  const beta = path.join(root, "beta");
  const pressure = path.join(root, "pressure");
  await Promise.all([home, wiki, alpha, beta, pressure].map(dir => mkdir(dir, { recursive: true })));
  const options = { wiki: { enabled: true, dir: wiki } };
  const config = readArchiveConfig({ archive: { retentionDays: 30 } });
  const noModel = async (): Promise<never> => { throw new Error("Model calls are prohibited in this probe"); };
  const diagnostics: Array<{ message: string; detail?: unknown }> = [];
  const log = (message: string, detail?: unknown) => {
    if (/failed|refused/u.test(message)) diagnostics.push({ message, detail });
  };
  const days = 60;
  const date = (day: number, year = 2025) => Date.UTC(year, 0, day, 12);
  const relative = (file: string) => path.relative(home, file).split(path.sep).join("/");
  const absolute = (file: string) => path.join(home, file);
  const coldPath = (file: string) => absolute(`archive/${file}`);
  const digest = (data: string) => createHash("sha256").update(data).digest("hex");
  const fileSize = async (file: string) => (await stat(file).catch(error => {
    if (error.code !== "ENOENT") throw error;
    return undefined;
  }))?.size ?? 0;
  const samePaths = (actual: Iterable<string>, expected: Iterable<string>, message?: string) =>
    assert.deepEqual([...actual].sort(), [...expected].sort(), message);
  const emit = (phase: string, fields: object) => console.log(JSON.stringify({ phase, ...fields }));
  async function timed<T>(phase: string, action: () => T | Promise<T>): Promise<T> {
    const start = performance.now();
    try {
      const value = await action();
      emit(phase, { ms: +(performance.now() - start).toFixed(2) });
      return value;
    } catch (error) {
      emit(phase, { ms: +(performance.now() - start).toFixed(2), failed: true });
      throw error;
    }
  }
  const db = openIndexAt(dbPath);
  assert.ok(db, "SQLite/FTS is required");
  type Db = NonNullable<typeof db>;
  type Archive = Awaited<ReturnType<typeof readArchivedMemory>>;
  async function footprint(index: Db, filename: string) {
    const { sources, chunks, vectors } = indexStats(index);
    const { page_size: pageBytes } = index.prepare("PRAGMA page_size").get() as { page_size: number };
    const { freelist_count: freePages } = index.prepare("PRAGMA freelist_count").get() as { freelist_count: number };
    const [dbBytes, walBytes, shmBytes] = await Promise.all(["", "-wal", "-shm"].map(suffix => fileSize(filename + suffix)));
    assert.equal(vectors, 0);
    return { sources, chunks, dbBytes, walBytes, shmBytes, freePageBytes: pageBytes * freePages };
  }
  async function checkpoint(day: number, lane: string) {
    const files = await discoverHomeFiles();
    emit("growth", { day, lane, hotMarkdownFiles: files.length, hotMarkdownBytes: files.reduce((n, file) => n + file.bytes, 0),
      diaryBytes: await fileSize(absolute("DREAMS.md")), curatedBytes: await fileSize(absolute("MEMORY.md")),
      ...await footprint(db!, dbPath) });
  }
  const host = (workspaceDir: string, sid: string, time: number, text: string) => ({
    location: { directory: workspaceDir },
    session: { get: async () => ({ id: sid, title: sid, time: { created: time, updated: time }, location: { directory: workspaceDir } }) },
    messages: [{ id: `msg_${sid}`, type: "user", text, time: { created: time } }],
  });
  async function snapshot(workspace: string, sid: string, time: number, text: string) {
    const ctx = host(workspace, sid, time, text);
    const receipt = await writeSessionSnapshot(ctx as never, sid, async () => ({ data: ctx.messages }));
    assert.ok(receipt);
    await utimes(receipt.path, time / 1000, time / 1000);
    return receipt.path;
  }
  async function capture(workspace: string, sid: string, time: number, text: string) {
    const ctx = host(workspace, sid, time, text);
    const record = await recordCaptureWriteStarted(await recordCapturePrompt({ workspaceDir: workspace, sessionId: sid,
      messageId: `msg_${sid}`, content: text, nowMs: time, projectKey: `project/${path.basename(workspace)}` }), time);
    const rendered = renderCaptureEntry({ summary: { type: "decision", summary: text, tags: [] },
      entryKey: record.id, nowMs: time, projectKey: record.projectKey, sessionId: sid });
    const file = await createCaptureDependencies(ctx as never, noModel)
      .writeEntry({ record, day: archiveLocalDay(time), rendered, entryKey: record.id });
    await markCapturePromptCaptured(record);
    await utimes(file, time / 1000, time / 1000);
    return file;
  }
  async function indexFiles(files: readonly string[], workspace: string) {
    for (const file of files) {
      await indexWrittenFile({ db: db!, file, root: "home", project: projectSlug(workspace), memoryHome: home, log });
    }
    assert.deepEqual(diagnostics, []);
  }
  function queries(index: Db, token: string, workspace?: string, corpus: "memory" | "wiki" = "memory") {
    return new Set(searchText({ db: index, query: token, filters: { corpus, currentProjectOnly: !!workspace },
      currentProject: workspace && projectSlug(workspace), limit: 25, onError: message => assert.fail(message) }).map(hit => hit.path));
  }
  async function restore(archive: Archive, project = archive.meta.project, nowMs = date(days) + 3600_000) {
    return restoreArchivedMemory({ home, db: db!, config, ...archive.meta, project, nowMs });
  }
  async function inventory(expected: Iterable<string>) {
    const found = new Map<string, Archive["meta"]>();
    let offset = 0;
    for (;;) {
      const page = await listArchivedMemory(home, offset);
      assert.deepEqual(page.refusals, []);
      assert.equal(page.offset, offset);
      for (const meta of page.items) {
        assert.ok(!found.has(meta.path), `Duplicate archive entry ${meta.path}`);
        found.set(meta.path, meta);
      }
      if (offset + page.limit >= page.total) {
        assert.equal(found.size, page.total);
        break;
      }
      assert.equal(page.items.length, page.limit);
      offset += page.limit;
    }
    samePaths(found.keys(), expected);
    return found;
  }

  async function diagnoseSharedForget(index: Db) {
    // No archive pass, rebuild, or embeddings. Synthetic copies exercise
    // exclusions; the forget handler uses the same adapter as the web server.
    const { forgetMemory } = await import("../../plugin/src/web/api.js");
    const time = date(1);
    const targetSid = "ses_e1_diagnostic_forget";
    const target = "eonediscarddiagnostic";
    const survivor = "eonekeepdiagnostic";
    const file = await capture(alpha, targetSid, time, `${target} belongs to the selected session.`);
    assert.equal(await capture(alpha, "ses_e1_diagnostic_keep", time + 1000, `${survivor} belongs to the other session.`), file);
    await indexFiles([file], alpha);
    const key = relative(file);
    const hiddenDir = path.join(path.dirname(file), ".undiscovered");
    await mkdir(hiddenDir);
    await mkdir(path.dirname(coldPath(key)), { recursive: true });
    const nonIndexed = [absolute("DREAMS.md"), coldPath(key), path.join(hiddenDir, "copies.md")];
    const originalBytes = await readFile(file);
    await Promise.all(nonIndexed.map(copy => writeFile(copy, originalBytes)));
    const reader = openIndexAt(dbPath);
    assert.ok(reader, "Independent reader of committed index state is required");
    try {
      async function inspect(phase: string) {
        const text = await readFile(file, "utf8");
        const source = reader!.prepare("SELECT size, mtime, hash FROM memory_index_sources WHERE path=? AND source='memory'").get(key);
        const count = (stmt: string, parameter: string) => reader!.prepare(stmt).get(parameter)!.n as number;
        const rawFts = (token: string) => count(`SELECT COUNT(*) AS n FROM memory_index_chunks_fts
          WHERE memory_index_chunks_fts MATCH ?`, token);
        const status = { sourceRows: source ? 1 : 0, sourceHashMatches: source?.hash === digest(text),
          sourceSize: source?.size, fileSize: Buffer.byteLength(text),
          chunks: count("SELECT COUNT(*) AS n FROM memory_index_chunks WHERE path=? AND source='memory'", key),
          targetOnDisk: text.includes(target), survivorOnDisk: text.includes(survivor),
          targetFts: rawFts(target), survivorFts: rawFts(survivor),
          targetHits: queries(reader!, target, alpha).size, survivorHits: queries(reader!, survivor, alpha).size };
        emit(phase, status);
        return status;
      }
      const previous = await inspect("shared_before_forget");
      assert.ok(previous.sourceHashMatches && previous.targetOnDisk && previous.survivorOnDisk);
      assert.equal(previous.targetHits, 1);
      assert.equal(previous.survivorHits, 1);
      const model = "e1-fixture-model"; // Index identity only; no embedding service.
      const apply = async (sid: string, dryRun = false, logForIndex = log) => {
        const reply = await forgetMemory({ log, body: { sessionIds: [sid], dryRun },
          forget: async input => (await forget(input, index, { model, log: logForIndex })) as unknown as Record<string, unknown> });
        assert.equal(reply.status, 200);
        return (await reply.json() as { data: Awaited<ReturnType<typeof forget>> }).data;
      };
      const preview = await apply(targetSid, true, () => assert.fail("Dry run must not publish"));
      assert.equal(preview.artifacts.indexChunks, previous.chunks);
      assert.deepEqual(await inspect("shared_after_dry_run"), previous);
      const indexed: string[] = [];
      const report = await timed("shared_forget_handler", () => apply(targetSid, false, (message, detail) => {
        if (message === "index file start") indexed.push((detail as { id: string }).id);
        log(message, detail);
      }));
      assert.deepEqual(report.refusals, []);
      assert.equal(report.artifacts.memoryFiles, 4);
      assert.deepEqual(indexed, [indexFileId(file)]);
      for (const copy of nonIndexed) {
        const content = await readFile(copy, "utf8");
        assert.ok(content.includes(survivor) && !content.includes(target));
      }
      emit("shared_forget_report", { artifacts: report.artifacts, refusals: report.refusals });
      const purged = await inspect("shared_after_forget");
      assert.ok(purged.survivorOnDisk && !purged.targetOnDisk);
      assert.equal(purged.sourceRows, 1);
      assert.equal(purged.targetHits, 0);
      assert.equal(purged.targetFts, 0);
      // Before the fix: the retained file was 255 bytes, the source still said
      // 516, both MATCH counts were zero; the ensuing 300,000 ms timer pass repaired it.
      assert.equal(purged.survivorHits, 1);
      assert.equal(purged.survivorFts, 1);
      assert.ok(purged.sourceHashMatches);
      assert.equal(index.prepare("SELECT model FROM memory_index_chunks WHERE path=?").get(key)?.model, model);
      assert.equal(indexStats(index).vectors, 0);

      const failedSid = "ses_e1_failed_refresh";
      const failedToken = "eonerefreshdiscard";
      const failedSurvivor = "eonerefreshkeep";
      const failedFile = await capture(alpha, failedSid, date(2), `${failedToken} belongs to the selected session.`);
      assert.equal(await capture(alpha, "ses_e1_failed_refresh_keep", date(2) + 1000, `${failedSurvivor} belongs to a neighbor.`), failedFile);
      await indexFiles([failedFile], alpha);
      index.exec(`CREATE TEMP TRIGGER fail_survivor_refresh BEFORE INSERT ON memory_index_chunks
        BEGIN SELECT RAISE(ABORT, 'E1 simulated refresh failure'); END`);
      let failedReport;
      try { failedReport = await apply(failedSid, false, () => {}); }
      finally { index.exec("DROP TRIGGER fail_survivor_refresh"); }
      assert.equal(failedReport.artifacts.memoryFiles, 1);
      assert.equal(failedReport.artifacts.indexChunks, 1);
      assert.equal(failedReport.artifacts.tombstones, 1);
      assert.deepEqual(failedReport.refusals, [
        `Purged ${relative(failedFile)}, but could not refresh its surviving search index; index sync will retry.`,
      ]);
      samePaths(queries(reader, failedToken, alpha), []);
      samePaths(queries(reader, failedSurvivor, alpha), []);
      assert.doesNotMatch(await readFile(failedFile, "utf8"), /eonerefreshdiscard/u);
      assert.match(await readFile(failedFile, "utf8"), /eonerefreshkeep/u);

      // Capture only the reconciler's timer registration, then invoke its real
      // callback. The pass uses ordinary discovery/reindex on the same live DB.
      const done = Promise.withResolvers<void>();
      let tick: (() => void) | undefined;
      let intervalMs: number | undefined;
      const original = globalThis.setInterval;
      const reconciler = (() => {
        globalThis.setInterval = ((fn: () => void, delay?: number) => {
          assert.equal(tick, undefined);
          tick = fn;
          intervalMs = delay;
          return { unref() {} };
        }) as unknown as typeof setInterval;
        try {
          return createIndexReconciler({ db: index, model, options: { wiki: { enabled: false } }, log: (message, detail) => {
            log(message, detail);
            if (message === "index reconcile end") done.resolve();
          } });
        } finally { globalThis.setInterval = original; }
      })();
      try {
        assert.ok(tick && intervalMs && intervalMs > 0);
        await timed("shared_reconcile_timer_pass", async () => { tick!(); await done.promise; });
      } finally { await reconciler.dispose(); }
      const settled = await inspect("shared_after_reconcile");
      assert.deepEqual(diagnostics, []);
      assert.ok(settled.sourceHashMatches && settled.survivorOnDisk && !settled.targetOnDisk);
      assert.equal(settled.survivorHits, 1);
      assert.ok(settled.survivorFts > 0);
      assert.equal(settled.targetHits, 0);
      assert.equal(settled.targetFts, 0);
      samePaths(queries(reader, failedToken, alpha), []);
      samePaths(queries(reader, failedSurvivor, alpha), [relative(failedFile)]);
      assert.equal(indexStats(index).vectors, 0);

      const retireFirst = "ses_e1_concurrent_first";
      const retireSecond = "ses_e1_concurrent_second";
      const neighbor = "eoneconcurrentkeep";
      const racingFile = await capture(alpha, retireFirst, date(3), "eoneconcurrentfirst belongs to one session.");
      await capture(alpha, retireSecond, date(3) + 1000, "eoneconcurrentsecond belongs to another session.");
      await capture(alpha, "ses_e1_concurrent_keep", date(3) + 2000, `${neighbor} belongs to the third session.`);
      await indexFiles([racingFile], alpha);
      // Register outside the workspace lease. Attempt a second forget while
      // the first owns the lease and is publishing the intermediate generation.
      const publishing = Promise.withResolvers<void>();
      let startedPublishing = false;
      const second = publishing.promise.then(() => apply(retireSecond));
      const first = apply(retireFirst, false, (message, detail) => {
        if (message === "index file start") { startedPublishing = true; publishing.resolve(); }
        log(message, detail);
      });
      const firstResult = await first;
      assert.ok(startedPublishing, "First forget must start publication before the concurrent forget");
      const secondResult = await second;
      assert.deepEqual(firstResult.refusals, []);
      assert.deepEqual(secondResult.refusals, []);
      samePaths(queries(reader, "eoneconcurrentfirst", alpha), []);
      samePaths(queries(reader, "eoneconcurrentsecond", alpha), []);
      samePaths(queries(reader, neighbor, alpha), [relative(racingFile)]);

      const changedSid = "ses_e1_changed_on_publish";
      const changed = await capture(alpha, changedSid, date(4), "eonechangeddiscard belongs to the selected session.");
      await capture(alpha, "ses_e1_changed_keep", date(4) + 1000, "eonechangedkeep belongs to another session.");
      await indexFiles([changed], alpha);
      let edited = false;
      const editedReport = await apply(changedSid, false, (message, detail) => {
        if (message === "index file start" && !edited) {
          edited = true;
          appendFileSync(changed, "\nEonelateredit was written after the forget rewrite.\n");
        }
        log(message, detail);
      });
      assert.equal(edited, true);
      assert.deepEqual(editedReport.refusals, []);
      samePaths(queries(reader, "eonechangeddiscard", alpha), []);
      samePaths(queries(reader, "eonechangedkeep", alpha), [relative(changed)]);
      samePaths(queries(reader, "eonelateredit", alpha), [relative(changed)]);
      emit("shared_diagnosis", { intervalMs, immediateSurvivorFts: true, failedRefreshReported: true,
        automaticFtsRepair: true, concurrentForgetsConverged: true, laterFileGenerationIndexed: true, naturalTimerWaitIncluded: false });
    } finally { reader.close(); }
  }

  try {
    if (args.includes("--shared-forget")) {
      await diagnoseSharedForget(db);
      return;
    }
    emit("settings", { days, full, bun: Bun.version, platform: process.platform, retentionDays: config.retentionDays,
      sqlite: db.prepare("SELECT sqlite_version() AS version").get(), tz: Intl.DateTimeFormat().resolvedOptions().timeZone,
      fixture: "Production snapshot/capture writers; synthetic diary and curated Markdown; simulated ingestion checkpoints; in-memory host KV" });
    const sn: string[] = [];
    const daily: string[] = [];
    const foreign: string[] = [];
    const curated = absolute("MEMORY.md");
    const diary = absolute("DREAMS.md");
    const user = absolute("USER.md");
    const wikiPage = path.join(wiki, "preserve.md");
    const wikiIndexPath = wikiPage.split(path.sep).join("/");
    const manual = `memory/${projectSlug(alpha)}/notes.md`;
    await writeFile(curated, "# Long-term memory\n");
    await writeFile(user, "# User preferences\n\n- Use metric units.\n");
    await writeFile(wikiPage, "# Reference\n\nEonewikipreserve belongs to the wiki.\n");
    await mkdir(path.dirname(absolute(manual)), { recursive: true });
    await writeFile(absolute(manual), "Eonemanualpreserve is a handwritten project note.\n");
    await indexFiles([absolute(manual)], alpha);
    const wikiSeed = await reindexFiles({ db, files: await discoverWikiFiles(wiki), root: "wiki", log });
    assert.equal(wikiSeed.indexed, 1);
    const ingestion = await readDailyIngestionState(home);
    await timed("prepare_retention_60_days", async () => {
      for (let day = 1; day <= days; day++) {
        const time = date(day);
        const sid = `ses_e1_alpha_${day}`;
        const alphaSnapshot = await snapshot(alpha, sid, time, `eonescopepair eonesnapshot${day} The build used a verified test asset.`);
        const captureFile = await capture(alpha, sid, time, `eonecapture${day} The build receipt confirms the test asset checksum.`);
        if (day === 1) assert.equal(await capture(alpha, "ses_e1_shared_survivor", time + 1000,
          "eonesharedsurvivor The independent receipt belongs to a different session."), captureFile);
        for (const file of [alphaSnapshot, captureFile]) {
          const info = await stat(file);
          ingestion.files[relative(file)] = { mtimeMs: Math.floor(info.mtimeMs), size: info.size,
            contentHash: digest(await readFile(file, "utf8")), lastDreamingDayIngested: archiveLocalDay(time) };
        }
        sn.push(relative(alphaSnapshot));
        daily.push(relative(captureFile));
        await indexFiles([alphaSnapshot, captureFile], alpha);
        if (day <= 30) {
          const file = await snapshot(beta, `ses_e1_beta_${day}`, time, `eonescopepair eoneforeign${day} Beta validated the reference dataset.`);
          const info = await stat(file);
          foreign.push(relative(file));
          ingestion.files[relative(file)] = { mtimeMs: Math.floor(info.mtimeMs), size: info.size,
            contentHash: digest(await readFile(file, "utf8")), lastDreamingDayIngested: archiveLocalDay(time) };
          await indexFiles([file], beta);
        }
        const dayKey = archiveLocalDay(time);
        await appendFile(diary, `\n## ${dayKey}\n\nEonediary${day}: the synthetic log recorded the day's verification.\n`);
        await appendFile(curated, `\n- Eonecurated${day} records the verified test fixture and its reproducibility. ${"The fixture checksum and input manifest are archived for repeatable verification. ".repeat(4)}\n`);
        if (day % 10 === 0) {
          await indexFiles([curated], alpha);
          await checkpoint(day, "retention-before-archive");
        }
      }
      await writeDailyIngestionState(home, ingestion);
    });

    const protectedFiles = [curated, diary, user, wikiPage, absolute(manual)];
    const protectedBytes = await Promise.all(protectedFiles.map(file => readFile(file)));
    const checkProtected = async () => assert.deepEqual(await Promise.all(protectedFiles.map(file => readFile(file))), protectedBytes);
    const nowMs = date(days) + 3600_000;
    assert.equal(archiveLocalDay(archiveCutoff(nowMs, 30)), archiveLocalDay(date(31)));
    samePaths(queries(db, "eonesnapshot1", alpha), [sn[0]!]);
    samePaths(queries(db, "eoneforeign1", alpha), []);
    samePaths(queries(db, "eoneforeign1", beta), [foreign[0]!]);
    const retentionPaths = [...sn.slice(0, 10), ...daily.slice(0, 30)];
    const retentionBytes = await Promise.all(retentionPaths.map(file => readFile(absolute(file))));
    const expired = await timed("retention_archive", () => archiveExpiredMemory({ home, db, config, nowMs, scheduled: true }));
    assert.equal(expired.status, "completed");
    assert.equal(expired.archivedFiles, 40);
    assert.equal(expired.archivedRecords, 41);
    samePaths(expired.refusals.filter(item => item.code === "EXPIRED_RATIO").map(item => item.path), [`${projectSlug(beta)}:L0`]);
    samePaths(expired.refusals.filter(item => item.code === "MIXED_OR_MINIMUM").map(item => item.path), sn.slice(10, 30));
    assert.equal(expired.refusals.length, 21);
    assert.equal((await archiveExpiredMemory({ home, db, config, nowMs, scheduled: true })).status, "already-ran");
    const ttl = await timed("retention_list", () => inventory(retentionPaths));
    assert.ok([...ttl.values()].every(meta => meta.reason === "retention" && meta.project === projectSlug(alpha)));
    assert.deepEqual(await Promise.all(retentionPaths.map(file => readFile(coldPath(file)))), retentionBytes);
    samePaths((await discoverHomeFiles()).map(file => relative(file.file)), ["MEMORY.md", manual, ...sn.slice(10), ...daily.slice(30), ...foreign]);
    samePaths(queries(db, "eonecapture31", alpha), [daily[30]!]);
    samePaths(queries(db, "eonesnapshot1"), []);
    samePaths(queries(db, "eonecapture1"), []);
    const l0 = await readArchivedMemory(home, sn[0]!);
    const l1 = await readArchivedMemory(home, daily[0]!);
    assert.deepEqual(readMemorySourceFile(home, l0.meta.path), { ok: true, content: l0.text,
      lines: l0.text.split(/\r?\n/), archivedPath: `archive/${l0.meta.path}` });
    await assert.rejects(restore(l0, projectSlug(beta)), /STALE_ARCHIVE/u);
    const restoredL0 = await timed("retention_restore_snapshot", () => restore(l0));
    assert.equal(restoredL0.restoredUntilDay, archiveLocalDay(date(days + 29)));
    await timed("retention_restore_shared_capture", () => restore(l1));
    samePaths(queries(db, "eonesnapshot1", alpha), [l0.meta.path]);
    samePaths(queries(db, "eonesnapshot1", beta), []);
    samePaths(queries(db, "eonecapture1", alpha), [l1.meta.path]);
    samePaths(queries(db, "eonewikipreserve", undefined, "wiki"), [wikiIndexPath]);
    await checkProtected();
    emit("retention_result", { files: ttl.size, records: expired.archivedRecords,
      archivePayloadBytes: retentionBytes.reduce((n, bytes) => n + bytes.length, 0), alphaActive: { L0: 50, L1: 30 },
      betaActive: { L0: 30 }, limitProtection: 20, ratioProtection: 1, cooldownThrough: restoredL0.restoredUntilDay });

    // Measure the actual context hook with a synthetic transcript and no model methods.
    let inject: ((event: { sessionID: string; messages: []; system: { type: string; text: string }[] }) => Promise<void>) | undefined;
    await createContextHooks({ workspaceDir: alpha, log, ctx: { session: { hook: async (name: string, fn: typeof inject) => {
      assert.equal(name, "context"); inject = fn;
    } } } as never });
    assert.ok(inject);
    const system: { type: string; text: string }[] = [];
    await timed("bootstrap_context", () => inject!({ sessionID: "ses_e1_bootstrap", messages: [], system }));
    assert.equal(system.length, 1);
    const injected = system[0]!.text;
    assert.ok(injected.includes("Eonecurated1"));
    assert.ok(!injected.includes("Eonecurated60"));
    assert.doesNotMatch(injected, /eonesnapshot|eonecapture|Eonediary|Eonewikipreserve/u);
    const curatedBody = injected.slice(injected.indexOf("# Long-term memory")).trimEnd();
    assert.ok(curatedBody.length > 0 && curatedBody.length <= 20_000);
    emit("bootstrap_result", { fileBytes: await fileSize(curated), injectedCuratedChars: curatedBody.length,
      renderedSectionChars: injected.length });

    const survivorPublications: string[] = [];
    const forgotten = await timed("forget", () => forget({ sessionIds: ["ses_e1_alpha_1"], dryRun: false }, db, { log: (message, detail) => {
      if (message === "index file start") survivorPublications.push((detail as { id: string }).id);
      log(message, detail);
    } }));
    assert.deepEqual(forgotten.refusals, []);
    assert.deepEqual(survivorPublications, [indexFileId(absolute(l1.meta.path))]);
    assert.equal(await fileSize(absolute(l0.meta.path)), 0);
    assert.equal(await fileSize(coldPath(l0.meta.path)), 0);
    const survivor = await readArchivedMemory(home, l1.meta.path);
    assert.equal(survivor.meta.records.length, 1);
    assert.equal(survivor.meta.records[0]!.sessionId, "ses_e1_shared_survivor");
    assert.match(survivor.text, /eonesharedsurvivor/u);
    assert.doesNotMatch(survivor.text, /eonecapture1\b/u);
    assert.equal(await readFile(absolute(l1.meta.path), "utf8"), survivor.text);
    samePaths(queries(db, "eonesnapshot1"), []);
    samePaths(queries(db, "eonecapture1"), []);
    const survivorHitsBeforeRebuild = queries(db, "eonesharedsurvivor", alpha).size;
    assert.equal(survivorHitsBeforeRebuild, 1);

    // Reintroduce test-only stale bytes: assert denial while both copies actually exist.
    await writeFile(absolute(l0.meta.path), l0.text);
    await writeFile(coldPath(l0.meta.path), l0.text);
    await assert.rejects(restore(l0), /FORGOTTEN|CONTENT_CONFLICT/u);
    assert.deepEqual(readMemorySourceFile(home, l0.meta.path), { ok: false, reason: "forgotten" });
    const freshPath = path.join(root, "rebuilt.db");
    const rebuilt = openIndexAt(freshPath);
    assert.ok(rebuilt);
    try {
      const tools = buildMemoryTools({ db: rebuilt, workspaceDir: alpha, service: null, options, log });
      const reindex = tools.tools.find(tool => tool.name === "memory_reindex");
      assert.ok(reindex);
      await timed("fresh_index_rebuild", () => reindex.execute({ embed: false }));
      assert.deepEqual(diagnostics, []);
      samePaths(queries(rebuilt, "eonesnapshot1"), []);
      samePaths(queries(rebuilt, "eonecapture1"), []);
      samePaths(queries(rebuilt, "eonesnapshot2"), []);
      samePaths(queries(rebuilt, "eonesharedsurvivor", alpha), [l1.meta.path]);
      samePaths(queries(rebuilt, "eonesharedsurvivor", beta), []);
      samePaths(queries(rebuilt, "eoneforeign1", beta), [foreign[0]!]);
      samePaths(queries(rebuilt, "eonemanualpreserve", alpha), [manual]);
      samePaths(queries(rebuilt, "eonewikipreserve", undefined, "wiki"), [wikiIndexPath]);
      samePaths(queries(rebuilt, "eonediary1"), []);
      const unaffected = (index: Db) => index.prepare(`SELECT path, source, COUNT(*) AS chunks
        FROM memory_index_chunks WHERE path <> ? GROUP BY path, source ORDER BY path, source`).all(l1.meta.path);
      assert.deepEqual(unaffected(rebuilt), unaffected(db));
      assert.equal(rebuilt.prepare("PRAGMA quick_check").get()?.quick_check, "ok");
      emit("rebuild_result", { forgottenMatches: 0, coldOnlyMatches: 0, survivorHitsBeforeRebuild, survivorMatches: 1,
        chunksBeforeRebuild: indexStats(db).chunks, ...await footprint(rebuilt, freshPath) });
    } finally { rebuilt.close(); }
    await rm(absolute(l0.meta.path));
    await rm(coldPath(l0.meta.path));

    // An older 60-day project crosses capacity independently of TTL. Each line
    // has a unique ID, so actual chunking/FTS runs on distinct text without SQL seeding.
    const rowsPerSnapshot = full ? 875 : 8;
    const filler = "Verified sample measurement and reference record for the synthetic fixture, replaying the accepted test input. ".repeat(11);
    const pressureFiles: string[] = [];
    await timed("prepare_capacity_60_days", async () => {
      for (let day = 1; day <= days; day++) {
        const text = `eonepressure${day}\n\n` + Array.from({ length: rowsPerSnapshot }, (_, row) =>
          `Run ${day}, item ${row}: ${filler}`).join("\n");
        const file = await snapshot(pressure, `ses_e1_pressure_${day}`, date(day, 2024), text);
        pressureFiles.push(relative(file));
        await indexFiles([file], pressure);
        if (day % 10 === 0) await checkpoint(day, "capacity-before-pass");
      }
    });
    const before = await footprint(db, dbPath);
    assert.equal(INDEX_RETENTION_MAX_CHUNKS, 50_000, "Policy ceiling changed; update E1 fixture and docs");
    const countFor = (file: string) => db.prepare("SELECT COUNT(*) AS n FROM memory_index_chunks WHERE path=?").get(file)!.n as number;
    const ceiling = full ? INDEX_RETENTION_MAX_CHUNKS : before.chunks - pressureFiles.slice(0, 3).reduce((n, file) => n + countFor(file), 0);
    assert.ok(before.chunks > ceiling && ceiling > 0, "Fixture must actually exceed the selected ceiling");
    const wouldRemove: string[] = [];
    let expected = before.chunks;
    for (const file of pressureFiles) {
      if (expected <= ceiling) break;
      wouldRemove.push(file);
      expected -= countFor(file);
    }
    assert.ok(wouldRemove.length > 0 && wouldRemove.length < pressureFiles.length);
    const sourceKeys = () => db.prepare("SELECT path, source FROM memory_index_sources ORDER BY path, source").all() as
      { path: string; source: string }[];
    const expectedSources = sourceKeys().filter(row => row.source !== "memory" || !wouldRemove.includes(row.path));
    const rawBytes = await Promise.all(wouldRemove.map(file => readFile(absolute(file))));
    async function reconcile(phase: string) {
      const reconciler = createIndexReconciler({ db, options, log });
      try { await timed(phase, () => reconciler.runNow()); }
      finally { await reconciler.dispose(); }
      assert.deepEqual(diagnostics, []);
    }
    if (full) {
      await reconcile("capacity_reconcile_production");
    } else {
      const changed = await timed("capacity_prune_reduced_ceiling", () => withMemoryWorkspaceLock(home, async () => {
        assert.equal(await archiveReadActive(home), false);
        return pruneIndexRetention(db, ceiling, home, (file, code) => assert.fail(`${file}: ${code}`));
      }));
      assert.equal(changed, before.chunks - expected);
    }
    const after = await footprint(db, dbPath);
    assert.deepEqual(diagnostics, []);
    assert.equal(after.chunks, expected);
    assert.equal(after.sources, before.sources - wouldRemove.length);
    assert.deepEqual(sourceKeys(), expectedSources);
    assert.deepEqual(await Promise.all(wouldRemove.map(file => readFile(coldPath(file)))), rawBytes);
    assert.ok((await Promise.all(wouldRemove.map(file => fileSize(absolute(file))))).every(bytes => bytes === 0));
    const listed = await timed("capacity_list", () => inventory([...retentionPaths.filter(file => file !== l0.meta.path), ...wouldRemove]));
    assert.ok(wouldRemove.every(file => listed.get(file)?.reason === "capacity" && listed.get(file)?.project === projectSlug(pressure)));
    samePaths(queries(db, "eonepressure1"), []);
    samePaths(queries(db, "eonepressure60", pressure), [pressureFiles.at(-1)!]);
    samePaths(queries(db, "eoneforeign1", beta), [foreign[0]!]);
    await checkProtected();
    const artifact = listed.get(wouldRemove[0]!)!;
    const requestRestore = (project: string) => handleArchiveApi(new Request("http://localhost/api/archive/restore", {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ ...artifact, project }),
    }), { db, archive: { config } });
    assert.equal((await requestRestore(projectSlug(beta)))?.status, 409);
    const reply = await timed("capacity_restore_api_handler", () => requestRestore(artifact.project));
    assert.equal(reply?.status, 200, await reply?.clone().text());
    assert.deepEqual(await readFile(absolute(artifact.path)), rawBytes[0]);
    samePaths(queries(db, "eonepressure1", pressure), [artifact.path]);
    samePaths(queries(db, "eonepressure1", alpha), []);
    const afterRestore = await footprint(db, dbPath);
    emit("capacity_result", { productionCeiling: INDEX_RETENTION_MAX_CHUNKS, testedCeiling: ceiling, rowsPerSnapshot,
      before, after, afterRestore, archivedFiles: wouldRemove.length, restoredFiles: 1,
      archivedPayloadBytes: rawBytes.reduce((n, bytes) => n + bytes.length, 0) });
    if (full) {
      assert.ok(afterRestore.chunks > ceiling, "Full fixture must exercise the post-restore capacity window");
      const next = pressureFiles[wouldRemove.length]!;
      const nextChunks = countFor(next);
      await reconcile("capacity_reconcile_after_restore");
      const settled = await footprint(db, dbPath);
      assert.equal(settled.chunks, afterRestore.chunks - nextChunks);
      assert.ok(settled.chunks <= ceiling);
      assert.equal(await fileSize(absolute(next)), 0);
      assert.ok(await fileSize(coldPath(next)) > 0);
      samePaths(queries(db, "eonepressure1", pressure), [artifact.path]);
      await checkProtected();
      emit("post_restore_reconcile_result", { ...settled, restoredFileStillSearchable: true });
    }
    assert.equal(db.prepare("PRAGMA quick_check").get()?.quick_check, "ok");
    emit("passed", { full });
  } finally { db.close(); }
}

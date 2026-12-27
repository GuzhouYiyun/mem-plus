// bun qa/probes/probe-memory-archive.mts
// Real writers, independent identity/provenance, SQLite, restore and forget.
// Each child confines paths, KV, auth token and origin ledger to one temp tree.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rename, rm, stat, symlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

if (!process.argv.includes("--child")) {
  const root = await mkdtemp(path.join(tmpdir(), "opencode", "memory-archive-"));
  try {
    const child = Bun.spawn([process.execPath, import.meta.path, "--child", root], {
      env: { ...process.env, TZ: "America/New_York" }, stdout: "inherit", stderr: "inherit",
    });
    assert.equal(await child.exited, 0);
  } finally { await rm(root, { recursive: true, force: true }); }
} else {
  const root = process.argv[3]!;
  process.env.OPENCLAW_STATE_DIR = path.join(root, "state");
  process.env.XDG_CONFIG_HOME = path.join(root, "config");
  delete process.env.OPENCODE_CONFIG_DIR;
  const { configureMemoryCoreDreamingState, readMemoryCoreWorkspaceEntry, writeMemoryCoreWorkspaceEntry } =
    await import("../../extensions/memory-core/src/dreaming-state.js");
  const { createStorageOpenKeyedStore } = await import("../../plugin/src/kv.js");
  const { memoryHomeDir, projectSlug } = await import("../../plugin/src/paths.js");
  const { openIndexAt, searchText } = await import("../../plugin/src/memory-index.js");
  const { indexWrittenFile, discoverHomeFiles, reindexFiles } = await import("../../plugin/src/memory-scan.js");
  const { writeSessionSnapshot } = await import("../../plugin/src/snapshot.js");
  const { createCaptureDependencies } = await import("../../plugin/src/capture-deps.js");
  const { recordCapturePrompt, recordCaptureWriteStarted, markCapturePromptCaptured } =
    await import("../../extensions/memory-core/src/capture/landing.js");
  const { renderCaptureEntry } = await import("../../extensions/memory-core/src/capture/render.js");
  const { writeDailyIngestionState, readDailyIngestionState } =
    await import("../../extensions/memory-core/src/dreaming-ingestion-state.js");
  const { runDreamingSweepPhases } = await import("../../extensions/memory-core/src/dreaming-phases.js");
  const { readMemoryArtifactProvenance, recordMemoryArtifactWriteProvenance } =
    await import("../../plugin/src/memory-artifact-provenance.js");
  const { archiveExpiredMemory, listArchivedMemory, readArchivedMemory, restoreArchivedMemory,
    withArchiveReadActivity, assertArchivePath, createArchiveScheduler } = await import("../../plugin/src/memory-archive.js");
  const { archiveConfigError, readArchiveConfig, archiveCutoff, archiveLocalDay, nextArchiveRun } =
    await import("../../plugin/src/archive-config.js");
  const { readMemorySourceFile } = await import("../../plugin/src/memory-source.js");
  const { forget } = await import("../../plugin/src/forget.js");
  const { handleArchiveApi } = await import("../../plugin/src/web/archive-api.js");
  const { startWebServer } = await import("../../plugin/src/web/server.js");
  const { getOrCreateAuthToken, AUTH_HEADER } = await import("../../plugin/src/web/auth-token.js");
  const home = memoryHomeDir();
  assert.ok(path.resolve(home).startsWith(path.resolve(root) + path.sep));
  const values = new Map<string, unknown>();
  let beforeSet: ((key: string, value: unknown) => Promise<void>) | undefined;
  configureMemoryCoreDreamingState(createStorageOpenKeyedStore({ storage: {
    get: async (key: string) => values.get(key),
    set: async (key: string, value: unknown) => { await beforeSet?.(key, value); values.set(key, value); },
    remove: async (key: string) => { values.delete(key); },
    scan: async ({ prefix }: { prefix: string }) => ({ entries: [...values]
      .filter(([key]) => key.startsWith(prefix)).map(([key, value]) => ({ key, value })) }),
  } } as never), { writeWorkspaceDir: home });
  await mkdir(home, { recursive: true });
  const db = openIndexAt(path.join(root, "index.db"));
  assert.ok(db);
  const now = new Date(2026, 10, 30, 12).getTime();
  const old = new Date(2026, 10, 25, 12).getTime();
  const recent = new Date(2026, 10, 29, 12).getTime();
  const config = { retentionDays: 3, runAt: "03:00" };
  const digest = (text: string) => createHash("sha256").update(text).digest("hex");
  const relative = (file: string) => path.relative(home, file).replaceAll(path.sep, "/");
  const exists = (file: string) => stat(file).then(() => true, () => false);
  let passed = 0;
  let failed = 0;
  async function check(name: string, action: () => Promise<unknown> | unknown) {
    try { await action(); passed++; console.log(`PASS ${name}`); }
    catch (error) { failed++; console.error(`FAIL ${name}: ${error instanceof Error ? error.stack : error}`); }
  }
  async function reset() {
    beforeSet = undefined;
    values.clear();
    db!.exec("DELETE FROM memory_index_sources; DELETE FROM memory_index_chunks;");
    await rm(home, { recursive: true, force: true });
    await mkdir(home, { recursive: true });
  }
  async function checkpoint(files: string[], hashed = true) {
    const state = await readDailyIngestionState(home);
    for (const file of files) {
      const info = await stat(file);
      state.files[relative(file)] = { mtimeMs: Math.floor(info.mtimeMs), size: info.size,
        lastDreamingDayIngested: "2026-11-29", ...(hashed ? { contentHash: digest(await readFile(file, "utf8")) } : {}) };
    }
    await writeDailyIngestionState(home, state);
  }
  function context(project: string, sid: string, time: number) {
    return { location: { directory: path.join(root, project) }, session: {
      get: async () => ({ id: sid, title: sid, time: { created: time, updated: time },
        location: { directory: path.join(root, project) } }),
      context: async () => [{ id: `msg_${sid}`, type: "user", text: `Archive source ${sid} includes retained evidence.`, time: { created: time } }],
    } };
  }
  async function snapshot(project: string, sid: string, time: number) {
    const host = context(project, sid, time);
    const result = await writeSessionSnapshot(host as never, sid,
      async () => ({ data: (await host.session.context()).toReversed() }));
    assert.ok(result);
    await utimes(result.path, time / 1000, time / 1000);
    await indexWrittenFile({ db: db!, file: result.path, root: "home", project: projectSlug(path.join(root, project)),
      memoryHome: home, log: () => {} });
    return result.path;
  }
  async function snapshots(project: string, expired: number, fresh: number, clock = { old, recent }) {
    const files: string[] = [];
    for (let index = 0; index < expired + fresh; index++) {
      files.push(await snapshot(project, `ses_${project}_${index}`, (index < expired ? clock.old : clock.recent) + index));
    }
    await checkpoint(files);
    return files;
  }
  async function captures(project: string, expired: number, fresh: number) {
    const files = new Set<string>();
    const records: Array<{ file: string; sid: string }> = [];
    for (let index = 0; index < expired + fresh; index++) {
      const sid = `ses_${project}_${index}`;
      const time = (index < expired ? old : recent) + index;
      const ctx = context(project, sid, time);
      const record = await recordCaptureWriteStarted(await recordCapturePrompt({
        workspaceDir: ctx.location.directory, sessionId: sid, messageId: `msg_${sid}`,
        content: "A captured source claim.", nowMs: time, projectKey: `project/${project}`,
      }), time);
      const rendered = renderCaptureEntry({ summary: { type: "decision", summary: `Captured source ${sid} includes retained evidence.`, tags: [] },
        entryKey: record.id, nowMs: time, projectKey: record.projectKey, sessionId: sid });
      const day = new Date(time).toISOString().slice(0, 10);
      const file = await createCaptureDependencies(ctx as never, async () => "unused").writeEntry({ record, day, rendered, entryKey: record.id });
      await markCapturePromptCaptured(record);
      await utimes(file, time / 1000, time / 1000);
      records.push({ file, sid });
      files.add(file);
    }
    return { files: [...files], records };
  }
  const run = (extra: Record<string, unknown> = {}) => archiveExpiredMemory({ home, db, config, nowMs: now, ...extra });
  const restore = async (meta: { path: string; project: string; hash: string }, extra: Record<string, unknown> = {}) => {
    const restored = await restoreArchivedMemory({ home, db, config, ...meta, nowMs: now, ...extra });
    // Restores publish using the filesystem's real clock. Keep this fixed-date
    // fixture on its simulated clock before testing cooldown and future times.
    const restoredAt = typeof extra.nowMs === "number" ? extra.nowMs : now;
    await utimes(path.join(home, meta.path), restoredAt / 1000, restoredAt / 1000);
    return restored;
  };

  try {
    await check("default off; invalid TTL and clock fail closed", async () => {
      assert.deepEqual(readArchiveConfig({}), { retentionDays: 0, runAt: "03:00" });
      for (const retentionDays of [-1, 1, 2, 3.5, "3", 36501, NaN]) {
        assert.ok(archiveConfigError({ archive: { retentionDays } }));
        assert.equal(readArchiveConfig({ archive: { retentionDays } }).retentionDays, 0);
      }
      assert.ok(archiveConfigError({ archive: { runAt: "25:00" } }));
      assert.equal(archiveConfigError({ archive: { retentionDays: 3 } }), undefined);
      assert.throws(() => archiveLocalDay(1e30), /UNTRUSTED_CLOCK/);
      assert.equal((await run({ config: readArchiveConfig({}) })).status, "disabled");
    });
    await check("3-day local cutoff crosses 23-hour and 25-hour days", () => {
      assert.equal(new Date(2026, 2, 9, 12).getTimezoneOffset(), 240);
      for (const [month, date, hours] of [[2, 9, 47], [10, 2, 49]]) {
        const clock = new Date(2026, month, date, 12).getTime();
        const start = new Date(2026, month, date).getTime();
        const cutoff = archiveCutoff(clock, 3);
        assert.equal((start - cutoff) / 3600000, hours);
        assert.equal(new Date(cutoff).getHours(), 0);
      }
      assert.equal(archiveLocalDay(archiveCutoff(now, 3)), "2026-11-28");
    });
    await check("daily schedule rebuilds after DST gap; no multi-day catch-up", () => {
      const spring = new Date(2026, 2, 8, 4).getTime();
      const next = new Date(nextArchiveRun(spring, "02:30"));
      assert.equal(next.getDate(), 9);
      assert.equal(next.getHours(), 2);
      assert.equal(next.getMinutes(), 30);
      assert.equal(archiveLocalDay(nextArchiveRun(now, "03:00")), "2026-12-01");
    });
    await reset();
    const l0 = await snapshots("lzero", 10, 50);
    await check("old size/mtime checkpoints do not authorize archive", async () => {
      await checkpoint(l0, false);
      const report = await run();
      assert.equal(report.archivedFiles, 0);
      assert.ok(report.refusals.some(item => item.code === "PENDING_OR_PROTECTED"));
    });
    await checkpoint(l0);
    await check("active integration blocks TTL; released activity permits retry", async () => {
      assert.equal((await withArchiveReadActivity(home, () => run())).status, "busy");
      assert.equal((await run()).archivedFiles, 10);
      assert.equal((await listArchivedMemory(home)).total, 10);
    });
    const archivedL0 = (await listArchivedMemory(home)).items[0]!;
    await check("L0 floor retains newest 50 logical records; hot index excludes archive", async () => {
      assert.equal((await Promise.all(l0.map(exists))).filter(Boolean).length, 50);
      assert.equal(db.prepare("SELECT COUNT(*) AS n FROM memory_index_sources").get()!.n, 50);
      const files = await discoverHomeFiles();
      assert.equal(files.length, 50);
      await reindexFiles({ db, files, root: "home", memoryHome: home });
      assert.equal(db.prepare("SELECT COUNT(*) AS n FROM memory_index_sources").get()!.n, 50);
    });
    await check("original source path resolves archived bytes and line ranges", async () => {
      const cold = await readArchivedMemory(home, archivedL0.path);
      const source = readMemorySourceFile(home, archivedL0.path);
      assert.ok(source.ok);
      assert.equal(source.archivedPath, `archive/${archivedL0.path}`);
      assert.equal(source.content, cold.text);
      assert.deepEqual(source.lines, cold.text.split(/\r?\n/));
    });
    await check("restore checks requested project and hash", async () => {
      await assert.rejects(restore(archivedL0, { project: "foreign--123456" }), /STALE_ARCHIVE/);
      await assert.rejects(restore(archivedL0, { hash: "0".repeat(64) }), /STALE_ARCHIVE/);
      assert.equal(await exists(path.join(home, archivedL0.path)), false);
    });
    await check("restore conflict preserves both generations", async () => {
      const target = path.join(home, archivedL0.path);
      await writeFile(target, "Unrelated target content.");
      await assert.rejects(restore(archivedL0), /CONTENT_CONFLICT/);
      assert.equal(await readFile(target, "utf8"), "Unrelated target content.");
      await rm(target);
    });
    await check("restore and retry retain unknown writer context and N local days", async () => {
      const restored = await restore(archivedL0);
      assert.equal(restored.restoredUntilDay, "2026-12-02");
      assert.deepEqual(await restore(archivedL0), restored);
      const provenance = await readMemoryArtifactProvenance({ workspaceDir: home, relativePath: archivedL0.path });
      assert.equal(provenance?.sessionKind, "unknown");
      const row = db.prepare(`SELECT p.session_kind AS kind FROM memory_index_chunk_provenance p
        JOIN memory_index_chunks c ON c.id=p.chunk_id WHERE c.path=?`).get(archivedL0.path);
      assert.equal(row?.kind, "unknown");
      const newer: string[] = [];
      for (let index = 0; index < 54; index++) newer.push(await snapshot("lzero", `ses_newer_${index}`, new Date(2026, 11, 1, 12).getTime() + index));
      await checkpoint(newer);
      const report = await run({ nowMs: new Date(2026, 11, 2, 12).getTime() });
      assert.ok(report.refusals.some(item => item.path === archivedL0.path && item.code === "PENDING_OR_PROTECTED"));
      assert.equal(await exists(path.join(home, archivedL0.path)), true);
      const expiredCooldown = await run({ nowMs: new Date(2026, 11, 3, 12).getTime() });
      assert.equal(expiredCooldown.archivedFiles, 1);
      assert.equal(await exists(path.join(home, archivedL0.path)), false);
      await restore(archivedL0);
    });
    await check("later provenance downgrade cannot be undone by restore", async () => {
      const meta = (await listArchivedMemory(home)).items.find(item => item.path !== archivedL0.path)!;
      const cold = await readArchivedMemory(home, meta.path);
      await recordMemoryArtifactWriteProvenance({ workspaceDir: home, relativePath: meta.path,
        contentBefore: cold.text, contentAfter: cold.text, originClass: "untrusted", sessionKind: "unknown", observedAt: now });
      await restore(meta);
      const provenance = await readMemoryArtifactProvenance({ workspaceDir: home, relativePath: meta.path });
      assert.equal(provenance?.originClass, "untrusted");
      assert.equal(provenance?.sessionKind, "unknown");
    });
    await check("forget erases hot and archive; tombstone rejects restored stale copy", async () => {
      const cold = await readArchivedMemory(home, archivedL0.path);
      const report = await forget({ sessionIds: [archivedL0.records[0]!.sessionId], dryRun: false }, db);
      assert.equal(report.refusals.length, 0);
      assert.equal(await exists(path.join(home, archivedL0.path)), false);
      assert.equal(await exists(path.join(home, "archive", archivedL0.path)), false);
      await writeFile(path.join(home, "archive", archivedL0.path), cold.text);
      await assert.rejects(restore(archivedL0), /FORGOTTEN|CONTENT_CONFLICT/);
    });
    await reset();
    await snapshots("ratio", 200, 50);
    await snapshots("blocked", 51, 0);
    await check("exactly 80% allowed; greater than 80% blocks only its project", async () => {
      const report = await run();
      assert.equal(report.archivedRecords, 200);
      assert.ok(report.refusals.some(item => item.path.endsWith(":L0") && item.code === "EXPIRED_RATIO"));
      const remaining = await discoverHomeFiles();
      assert.equal(remaining.filter(file => file.project === projectSlug(path.join(root, "ratio"))).length, 50);
      assert.equal(remaining.filter(file => file.project === projectSlug(path.join(root, "blocked"))).length, 51);
    });
    await check("archive pages cover each file once and stop at the last page", async () => {
      const first = await listArchivedMemory(home);
      const second = await listArchivedMemory(home, first.limit);
      const end = await listArchivedMemory(home, second.offset + second.limit);
      assert.equal(first.total, 200);
      assert.equal(first.items.length, 100);
      assert.equal(second.items.length, 100);
      assert.equal(end.items.length, 0);
      assert.equal(end.total, first.total);
      assert.equal(new Set([...first.items, ...second.items].map(item => item.path)).size, first.total);
      assert.equal(first.refusals.length + second.refusals.length + end.refusals.length, 0);
    });
    await reset();
    const l1 = await captures("lone", 2, 20);
    await check("real dreaming records hash only for complete accepted batches", async () => {
      const large = path.join(home, "memory/large--123456/2026-11-29.md");
      await mkdir(path.dirname(large), { recursive: true });
      await writeFile(large, Array.from({ length: 1000 }, (_, index) => `- A separately accepted factual claim number ${index} about the archive budget.\n`).join(""));
      await runDreamingSweepPhases({ agentId: "main", workspaceDir: home, includeProjectDailyNotes: true,
        pluginConfig: { dreaming: { enabled: true, timezone: "America/New_York", storage: { mode: "inline", separateReports: false } } },
        logger: { info: () => {}, warn: () => {}, error: () => {} },
        subagent: { complete: async () => ({ text: "A completed dream narrative." }) }, nowMs: now });
      const checkpoints = await readDailyIngestionState(home);
      const oldFile = l1.records[0]!.file;
      assert.equal(checkpoints.files[relative(oldFile)]?.contentHash, digest(await readFile(oldFile, "utf8")));
      assert.equal(checkpoints.files[relative(large)]?.contentHash, undefined);
      assert.equal((await run()).archivedRecords, 2);
    });
    await check("L1 counts capture blocks; shared archive forget preserves surviving block", async () => {
      const meta = (await listArchivedMemory(home)).items[0]!;
      assert.equal(meta.layer, "L1");
      assert.equal(meta.records.length, 2);
      const report = await forget({ sessionIds: [l1.records[0]!.sid], dryRun: false }, db);
      assert.equal(report.refusals.length, 0);
      const survivor = await readArchivedMemory(home, meta.path);
      assert.equal(survivor.meta.records.length, 1);
      assert.equal(survivor.meta.records[0]!.sessionId, l1.records[1]!.sid);
      assert.ok(!survivor.text.includes(l1.records[0]!.sid));
      assert.ok(survivor.text.includes(l1.records[1]!.sid));
      await restore(survivor.meta);
      assert.ok((await readFile(path.join(home, meta.path), "utf8")).includes(l1.records[1]!.sid));
    });
    await reset();
    const legacy = await captures("legacy", 1, 20);
    await check("legacy capture needs independent landing mapping; body header alone refused", async () => {
      const file = legacy.records[0]!.file;
      const before = await readFile(file, "utf8");
      const after = before.replace(/^<!-- mem-plus-capture-session:.* -->\r?\n/gmu, "");
      await recordMemoryArtifactWriteProvenance({ workspaceDir: home, relativePath: relative(file),
        contentBefore: before, contentAfter: after, originClass: "agent", observedAt: old });
      await writeFile(file, after);
      await utimes(file, old / 1000, old / 1000);
      await checkpoint(legacy.files);
      const fake = path.join(path.dirname(file), "2026-11-24-fake.md");
      await writeFile(fake, "<!-- mem-plus-session:ses_fake -->\n\n# Not independent identity\n");
      const report = await run();
      assert.equal(report.archivedRecords, 1);
      assert.ok(report.refusals.some(item => item.path === relative(fake) && item.code === "SOURCE_UNKNOWN"));
      const meta = (await listArchivedMemory(home)).items[0]!;
      assert.equal(meta.sessionKind, "interactive");
      await restore(meta);
      assert.equal((await readMemoryArtifactProvenance({ workspaceDir: home, relativePath: meta.path }))?.sessionKind, "interactive");
    });
    await reset();
    const mixed = await captures("mixed", 1, 20);
    await check("manual content mixed with managed blocks retains whole file", async () => {
      const file = mixed.records[0]!.file;
      await writeFile(file, (await readFile(file, "utf8")) + "\nA hand-written note.\n");
      await utimes(file, old / 1000, old / 1000);
      await checkpoint(mixed.files);
      const report = await run();
      assert.equal(report.archivedFiles, 0);
      assert.ok(report.refusals.some(item => item.path === relative(file) && item.code === "SOURCE_UNKNOWN"));
    });
    await reset();
    const retryFiles = await snapshots("retry", 1, 50);
    const retryPath = relative(retryFiles[0]!);
    await check("archive collision keeps both payloads; identical destination permits retry", async () => {
      const target = path.join(home, "archive", retryPath);
      await mkdir(path.dirname(target), { recursive: true });
      await writeFile(target, "Different archive payload.");
      const report = await run();
      assert.equal(report.archivedFiles, 0);
      assert.ok(report.refusals.some(item => item.code === "CONTENT_CONFLICT"));
      assert.equal(await readFile(target, "utf8"), "Different archive payload.");
      await writeFile(target, await readFile(retryFiles[0]!, "utf8"));
      assert.equal((await run()).archivedFiles, 1);
    });
    await check("archive aliases and restore target junctions are refused", async () => {
      for (const unsafe of ["../outside", "memory/a./file.md", "memory/a/file.md:ads", "memory\\a\\file.md"]) {
        assert.throws(() => assertArchivePath(home, unsafe, true), /UNSAFE_PATH/);
      }
      const projectDir = path.dirname(retryFiles[0]!);
      const parked = path.join(root, "parked");
      await rename(projectDir, parked);
      await symlink(parked, projectDir, "junction");
      try {
        const meta = (await listArchivedMemory(home)).items[0]!;
        await assert.rejects(restore(meta), /UNSAFE_PATH/);
      } finally { await rm(projectDir); await rename(parked, projectDir); }
    });
    await reset();
    const failureFiles = await snapshots("failure", 1, 50);
    await check("index failure retains readable source and archive; retry finishes", async () => {
      db.exec("CREATE TEMP TRIGGER reject_archive_cleanup BEFORE DELETE ON memory_index_chunks BEGIN SELECT RAISE(ABORT,'injected'); END");
      const report = await run();
      assert.equal(report.archivedFiles, 0);
      assert.ok(report.refusals.length);
      assert.equal(await exists(failureFiles[0]!), true);
      assert.equal(await exists(path.join(home, "archive", relative(failureFiles[0]!))), true);
      db.exec("DROP TRIGGER reject_archive_cleanup");
      assert.equal((await run()).archivedFiles, 1);
    });
    await reset();
    const changing = await snapshots("changing", 1, 50);
    await check("source mutation while journal awaits never removes changed source", async () => {
      let changed = false;
      beforeSet = async (_key, value) => {
        const item = value as { v?: { value?: { archivedAt?: number } } };
        if (!changed && item.v?.value?.archivedAt) {
          changed = true;
          await writeFile(changing[0]!, "Changed source during publication.");
        }
      };
      const report = await run();
      beforeSet = undefined;
      assert.equal(changed, true);
      assert.equal(report.archivedFiles, 0);
      assert.ok(report.refusals.some(item => item.code === "SOURCE_CHANGED"));
      assert.equal(await readFile(changing[0]!, "utf8"), "Changed source during publication.");
    });
    await reset();
    await snapshots("schedule", 1, 50);
    await check("concurrent scheduled passes claim once; backward clock refused", async () => {
      const reports = await Promise.all([run({ scheduled: true }), run({ scheduled: true })]);
      assert.deepEqual(reports.map(report => report.status).sort(), ["already-ran", "completed"]);
      assert.equal(reports.reduce((total, report) => total + report.archivedFiles, 0), 1);
      await assert.rejects(run({ scheduled: true, nowMs: now - 86400000 }), /UNTRUSTED_CLOCK/);
    });
    await check("archive API checks methods, input, conflicts and restore callback", async () => {
      await reset();
      // HTTP restore uses the real clock. Its retained records must stay recent
      // on that clock instead of expiring as the fixed DST fixture ages.
      const apiNow = Date.now();
      await snapshots("api", 1, 50, { old: apiNow - 5 * 86400000, recent: apiNow - 86400000 });
      assert.equal((await run({ nowMs: Date.now() })).archivedFiles, 1);
      let restored = "";
      const deps = { db, archive: { config, onRestored: (file: string) => { restored = file; } } };
      const call = (suffix: string, init?: RequestInit) => handleArchiveApi(new Request(`http://127.0.0.1/api/archive${suffix}`, init), deps);
      assert.equal((await call("", { method: "DELETE" }))?.status, 405);
      assert.equal((await call("?offset=-1"))?.status, 409);
      assert.equal((await call("/restore", { method: "POST", body: "{}" }))?.status, 400);
      const meta = (await listArchivedMemory(home)).items[0]!;
      const response = await call("/restore", { method: "POST", body: JSON.stringify(meta) });
      assert.equal(response?.status, 200);
      assert.equal(restored, meta.path);
      assert.equal(response?.headers.get("cache-control"), "no-store");
    });
    await check("real HTTP auth guards archive; invalid settings leave config intact", async () => {
      const server = await startWebServer({ port: 0, host: "127.0.0.1", dir: "",
        authUser: "archive-probe", authPassword: "temporary-probe-password" }, { db, archive: { config } } as never, () => {});
      assert.ok(server.url);
      const authorization = `Basic ${Buffer.from("archive-probe:temporary-probe-password").toString("base64")}`;
      try {
        for (const [suffix, method] of [["", "GET"], ["/restore", "POST"]]) {
          const url = `${server.url}/api/archive${suffix}`;
          assert.equal((await fetch(url, { method })).status, 401);
          assert.equal((await fetch(url, { method, headers: { authorization } })).status, 401);
        }
        assert.equal((await fetch(`${server.url}/api/archive`, {
          headers: { authorization, [AUTH_HEADER]: getOrCreateAuthToken() },
        })).status, 200);
        const configFile = path.join(path.dirname(home), "config.jsonc");
        const originalConfig = JSON.stringify({ archive: config, preserved: "untouched" });
        await writeFile(configFile, originalConfig);
        for (const archive of [{ retentionDays: 2 }, { retentionDays: "3" }, { runAt: "25:00" }]) {
          const response = await fetch(`${server.url}/api/config`, {
            method: "PUT", headers: { authorization, [AUTH_HEADER]: getOrCreateAuthToken(), "content-type": "application/json" },
            body: JSON.stringify({ options: { archive }, sha256: digest(originalConfig) }),
          });
          assert.equal(response.status, 400);
          assert.equal(await readFile(configFile, "utf8"), originalConfig);
        }
      } finally { await server.stop(); }
    });
    await check("web shutdown returns 503, aborts and drains active reindex", async () => {
      const activeRequests = 8;
      const lateRequestBurst = 64;
      const entered = Promise.withResolvers<void>();
      const canceled = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      let enteredCount = 0;
      let passedSignal: AbortSignal | undefined;
      const server = await startWebServer(
        { enabled: true, port: 0, host: "127.0.0.1", dir: "", authUser: "", authPassword: "" },
        { db, reindex: async ({ signal }: { signal?: AbortSignal }) => {
          passedSignal = signal;
          signal?.addEventListener("abort", () => canceled.resolve(), { once: true });
          enteredCount++;
          if (enteredCount === activeRequests) entered.resolve();
          await canceled.promise;
          await release.promise;
          return { content: "reindex canceled", metadata: {} };
        } } as never,
        () => {},
      );
      assert.ok(server.url);
      let stopped = false;
      const reindex = () => fetch(`${server.url}/api/reindex`, {
        method: "POST",
        headers: { [AUTH_HEADER]: getOrCreateAuthToken(), "content-type": "application/json" },
        body: JSON.stringify({ embed: false }),
      });
      try {
        const responseTasks = Array.from({ length: activeRequests }, reindex);
        await entered.promise;
        const stopping = server.stop().then(() => { stopped = true; });
        await canceled.promise;
        await new Promise<void>(resolve => setImmediate(resolve));
        assert.equal(passedSignal?.aborted, true);
        assert.equal(stopped, false, "shutdown must wait for the reindex request to finish");
        const rejected = await Promise.all(Array.from({ length: lateRequestBurst }, reindex));
        assert.deepEqual(rejected.map(response => response.status), Array(lateRequestBurst).fill(503),
          "shutdown must reject every request in a burst while draining");
        release.resolve();
        const responses = await Promise.all(responseTasks);
        assert.deepEqual(responses.map(response => response.status), Array(activeRequests).fill(200));
        assert.equal(enteredCount, activeRequests, "rejected requests must not start reindex work");
        await stopping;
        assert.equal(stopped, true);
        await server.stop();
      } finally {
        release.resolve();
        await server.stop();
      }
    });
    await check("scheduler dispose cancels timer; queued callback remains inert", async () => {
      const original = globalThis.setTimeout;
      const clear = globalThis.clearTimeout;
      let callback: (() => void) | undefined;
      let cleared = false;
      let unref = false;
      globalThis.setTimeout = ((fn: () => void) => { callback = fn; return { unref() { unref = true; } }; }) as never;
      globalThis.clearTimeout = (() => { cleared = true; }) as never;
      let scheduler: ReturnType<typeof createArchiveScheduler>;
      try {
        scheduler = createArchiveScheduler({ home, db, config, log: () => {} });
        assert.equal(unref, true);
        await scheduler.dispose();
        assert.equal(cleared, true);
      } finally { globalThis.setTimeout = original; globalThis.clearTimeout = clear; }
      // A timer callback already queued before cancellation must remain inert.
      const saved = await readMemoryCoreWorkspaceEntry({ namespace: "memory-archive", workspaceDir: home, key: "schedule" });
      callback?.();
      await scheduler!.dispose();
      assert.deepEqual(await readMemoryCoreWorkspaceEntry({ namespace: "memory-archive", workspaceDir: home, key: "schedule" }), saved);
    });
    await check("scheduler dispose waits for a started journal write", async () => {
      await reset();
      const original = globalThis.setTimeout;
      const clear = globalThis.clearTimeout;
      let callback: (() => void) | undefined;
      let release!: () => void;
      let started!: () => void;
      const barrier = new Promise<void>(resolve => { release = resolve; });
      const entered = new Promise<void>(resolve => { started = resolve; });
      beforeSet = async (key, value) => {
        const item = value as { v?: { value?: { day?: string; now?: number } } };
        if (key.startsWith("mem-plus/memory-archive/") && item.v?.value?.day && item.v.value.now) {
          started();
          await barrier;
        }
      };
      globalThis.setTimeout = ((fn: () => void) => { callback = fn; return { unref() {} }; }) as never;
      globalThis.clearTimeout = (() => {}) as never;
      let scheduler: ReturnType<typeof createArchiveScheduler> | undefined;
      try {
        scheduler = createArchiveScheduler({ home, db, config, log: () => {} });
        callback!();
        await entered;
        let finished = false;
        const stopping = scheduler.dispose().then(() => { finished = true; });
        await Promise.resolve();
        assert.equal(finished, false);
        release();
        await stopping;
        assert.equal(finished, true);
        assert.ok(await readMemoryCoreWorkspaceEntry({ namespace: "memory-archive", workspaceDir: home, key: "last-report" }));
      } finally {
        release();
        await scheduler?.dispose();
        beforeSet = undefined;
        globalThis.setTimeout = original;
        globalThis.clearTimeout = clear;
      }
    });
    console.log(`memory archive: ${passed} passed, ${failed} failed`);
    if (failed) process.exitCode = 1;
  } finally { db.close(); }
}

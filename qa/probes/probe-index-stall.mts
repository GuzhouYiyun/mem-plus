// bun qa/probes/probe-index-stall.mts [--sample FILE] [--limited] [--package DIR]
// --baseline measures the old synchronous implementation without enforcing latency/dedup gates.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, utimes, writeFile } from "node:fs/promises";
import { cpus, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const args = process.argv.slice(2);
const flag = (name: string) => args.includes(name) ? args[args.indexOf(name) + 1] : undefined;
const limited = args.includes("--limited"), baseline = args.includes("--baseline");
const small = args.includes("--quick");
const bytes = small ? 384 * 1024 : 32_714_839;
const hash = (value: Buffer | string) => createHash("sha256").update(value).digest("hex");

if (!flag("--child")) {
  await mkdir(join(tmpdir(), "opencode"), { recursive: true });
  const root = await mkdtemp(join(tmpdir(), "opencode", "stall-"));
  let timer: ReturnType<typeof setInterval> | undefined;
  const checks: Promise<void>[] = [];
  let failures = 0;
  let finish: () => void = () => {};
  try {
    const child = Bun.spawn([process.execPath, import.meta.path, ...args, "--child", root], {
      stdout: "inherit", stderr: "inherit",
      ipc({ phase, port }: { phase: string; port?: number }) {
        clearInterval(timer);
        if (!port) { finish(); return; }
        const latencies: number[] = [];
        let timeouts = 0;
        const pending: Promise<void>[] = [];
        const ping = async () => {
          const start = performance.now();
          try {
            const r = await fetch(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(2000) });
            if (await r.text() !== "ok") throw Error("health");
            latencies.push(Math.ceil(performance.now() - start));
          } catch { timeouts++; }
        };
        timer = setInterval(() => pending.push(ping()), 500);
        const done = Promise.withResolvers<void>();
        finish = done.resolve;
        checks.push(done.promise.then(async () => {
          await Promise.all(pending);
          console.log(phase, { health: latencies.length, maxHttpMs: Math.max(0, ...latencies), timeouts });
          if (timeouts || !latencies.length || Math.max(...latencies) >= 2000) failures++;
        }));
        pending.push(ping());
      },
    });
    assert.equal(await child.exited, 0);
    finish();
    await Promise.all(checks);
    if (!baseline) assert.equal(failures, 0);
  } finally {
    clearInterval(timer);
    await rm(root, { recursive: true, force: true, maxRetries: 5 });
  }
} else {
  const root = flag("--child")!;
  process.env.XDG_CONFIG_HOME = join(root, "xdg");
  process.env.OPENCLAW_STATE_DIR = join(root, "state");
  process.env.OPENCLAW_HOME = join(root, "home");
  delete process.env.OPENCODE_CONFIG_DIR;
  const load = (name: string) => import(pathToFileURL(resolve(flag("--package") ?? ".", name)).href);
  const { memoryHomeDir } = await load("plugin/src/paths.ts");
  const { openIndexAt, searchText, storeVector } = await load("plugin/src/memory-index.ts");
  const { withMemoryWorkspaceLock } = await load("extensions/memory-core/src/memory-workspace-lock.ts");
  const { discoverHomeFiles, reindexFiles } = await load("plugin/src/memory-scan.ts");
  const { createIndexReconciler } = await load("plugin/src/index-reconcile.ts");
  const { createIndexWrites } = await load("plugin/src/index-writes.ts");
  const { configureMemoryCoreDreamingState } = await load("extensions/memory-core/src/dreaming-state.ts");
  const { createStorageOpenKeyedStore } = await load("plugin/src/kv.ts");
  const home = memoryHomeDir(), values = new Map();
  assert.ok(home.startsWith(root));
  configureMemoryCoreDreamingState(createStorageOpenKeyedStore({ storage: {
    get: async (k: string) => values.get(k), set: async (k: string, v: unknown) => values.set(k, v),
    remove: async (k: string) => values.delete(k),
    scan: async ({ prefix }: { prefix: string }) => ({ entries: [...values].filter(([k]) => k.startsWith(prefix)).map(([key, value]) => ({ key, value })) }),
  } }), { writeWorkspaceDir: home });
  const dbPath = join(root, "index.db");
  const db = openIndexAt(dbPath); assert.ok(db);
  db.exec(`CREATE TABLE publications(n INTEGER); CREATE TRIGGER published AFTER INSERT ON memory_index_sources
    BEGIN INSERT INTO publications VALUES (1); END;
    CREATE TRIGGER republished AFTER UPDATE OF hash ON memory_index_sources BEGIN INSERT INTO publications VALUES (1); END`);
  const count = () => db.prepare("SELECT count(*) n FROM publications").get().n;
  const file = join(home, "memory", "fixture--000001", "2026-10-20-long.md");
  await mkdir(join(file, ".."), { recursive: true });
  const sample = flag("--sample");
  const suffix = Buffer.from("---\n\n");
  const input = sample ? await readFile(sample) : Buffer.from("<!-- mem-plus-session:ses_fixture -->\n\n" +
    Array.from({ length: small ? 70 : 5600 }, (_, i) => `## unknown · assistant\n\nsample${i} ${"memory ".repeat(170)}\n\n### tool \`demo\`\n\n\`\`\`\n${"x".repeat(5000)}\n\`\`\`\n\n`).join(""));
  assert.ok(input.length >= bytes);
  const data = Buffer.concat([input.subarray(0, bytes - suffix.length), suffix]);
  const digest = hash(data);
  await writeFile(file, data);
  const logs: { message: string; detail: any }[] = [];
  const log = (message: string, detail?: any) => {
    logs.push({ message, detail });
    if (message === "index file end" || message === "index file failed") console.log(message, JSON.stringify(detail));
  };
  const model = "probe";
  const opts = { db, memoryHome: home, root: "home", model, log };
  const peers = [db, openIndexAt(dbPath), openIndexAt(dbPath)];
  const timers: (() => void)[] = [];
  const nativeInterval = globalThis.setInterval;
  globalThis.setInterval = ((fn: () => void, ms: number) => {
    if (ms === 300_000) timers.push(fn);
    return nativeInterval(fn, ms);
  }) as typeof setInterval;
  const tasks = peers.map(connection => createIndexReconciler({ db: connection, options: { wiki: { enabled: false } }, model, log }));
  globalThis.setInterval = nativeInterval;
  const writer = createIndexWrites({ db, embedderId: model, log, workspaceDir: root, queueEmbed: assert.fail });
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("ok") });
  if (limited) {
    // Windows JobObjectCpuRateControlInformation, ENABLE | HARD_CAP, 75/10000.
    const { dlopen, ptr } = await import("bun:ffi");
    const { symbols: k } = dlopen("kernel32.dll", {
      CreateJobObjectW: { args: ["ptr", "ptr"], returns: "ptr" },
      SetInformationJobObject: { args: ["ptr", "u32", "ptr", "u32"], returns: "i32" },
      OpenProcess: { args: ["u32", "i32", "u32"], returns: "ptr" },
      AssignProcessToJobObject: { args: ["ptr", "ptr"], returns: "i32" },
    });
    const job = k.CreateJobObjectW(null, null), info = new Uint32Array([5, 75]);
    assert.ok(k.SetInformationJobObject(job, 15, ptr(info), info.byteLength));
    assert.ok(k.AssignProcessToJobObject(job, k.OpenProcess(0x101, 0, process.pid)));
  }
  console.log({ bun: Bun.version, cpus: cpus().length, limited, bytes });
  let expected = 0, fingerprint = "";
  async function measure(phase: string, fn: () => Promise<unknown>, writes: number) {
    logs.length = 0;
    const before = count();
    let previous = performance.now(), gap = 0, ticks = 0;
    const beat = () => { const now = performance.now(); gap = Math.max(gap, now - previous); previous = now; ticks++; };
    const interval = setInterval(beat, 100);
    if (writes) process.send!({ phase, port: server.port });
    const start = performance.now();
    let result;
    try { result = await fn(); } finally { clearInterval(interval); if (writes) process.send!({ phase }); }
    const elapsed = Math.round(performance.now() - start);
    beat();
    const published = count() - before;
    const rows = db.prepare("SELECT id FROM memory_index_chunks ORDER BY id").all();
    console.log(phase, JSON.stringify({ elapsed, gap: Math.ceil(gap), ticks: ticks - 1, published, chunks: rows.length, result }));
    assert.ok(rows.length > 0);
    expected ||= rows.length;
    const ids = hash(JSON.stringify(rows));
    fingerprint ||= ids;
    assert.equal(ids, fingerprint);
    assert.equal(rows.length, expected);
    assert.equal(db.prepare("SELECT hash FROM memory_index_sources").get().hash, digest);
    if (!baseline) {
      assert.equal(published, writes);
      assert.equal(logs.filter(l => l.detail?.stage === "chunk").length, writes);
      assert.equal(logs.filter(l => l.message === "index file failed").length, 0);
      if (phase === "reconcile") assert.equal(logs.filter(l => l.message === "index reconcile start").length, 1);
      if (phase === "mtime" || phase === "current") {
        const reports = result as { indexed: number; skipped: number; units: number }[];
        assert.equal(reports.length, 3);
        assert.equal(reports.reduce((n, r) => n + r.skipped, 0), 3 - writes);
        assert.equal(reports.reduce((n, r) => n + r.indexed, 0), writes);
        assert.equal(reports.reduce((n, r) => n + r.units, 0), writes * expected);
      }
      assert.ok(gap < 2000);
      if (elapsed > 2000) assert.ok(ticks > 2);
    }
  }
  const touch = async () => {
    const time = db.prepare("SELECT mtime FROM memory_index_sources").get().mtime + 3000;
    await utimes(file, new Date(), new Date(time));
  };
  const three = async () => {
    const files = await discoverHomeFiles();
    return Promise.all(peers.map(() => reindexFiles({ ...opts, files })));
  };
  try {
    if (!baseline) assert.equal(timers.length, 1);
    await measure("empty", async () => reindexFiles({ ...opts, files: await discoverHomeFiles() }), 1);
    await measure("current", three, 0);
    if (!limited) { await touch(); await measure("mtime", three, 1); }
    if (!baseline || !limited) {
      await touch(); await measure("immediate", () => writer.indexReplaced([file]), 1);
      await touch(); await measure("reconcile", () => Promise.all(tasks.map(t => t.runNow())), 1);
    }
    const query = db.prepare("SELECT text FROM memory_index_chunks ORDER BY end_line DESC LIMIT 64").all()
      .map((row: any) => row.text.match(/\b[A-Za-z][a-zA-Z0-9]{5,30}\b/)?.[0]).find(Boolean);
    assert.ok(query && searchText({ db, query, filters: {}, limit: 5 }).length);
    assert.equal(hash(await readFile(file)), digest);
    console.log("PASS FTS, source bytes and chunk ID digest", fingerprint);
    if (!baseline && !limited) {
      await tasks[0].dispose();
      const hits = (query: string) => searchText({ db: peers[2], query, filters: {}, limit: 5 }).length;
      const scan = async () => reindexFiles({ ...opts, files: await discoverHomeFiles() });
      db.exec(`CREATE TABLE edits(op TEXT);
        CREATE TRIGGER added AFTER INSERT ON memory_index_chunks BEGIN INSERT INTO edits VALUES ('insert'); END;
        CREATE TRIGGER removed AFTER DELETE ON memory_index_chunks BEGIN INSERT INTO edits VALUES ('delete'); END;
        CREATE TRIGGER rewritten AFTER UPDATE OF chunk_rowid,text,id,path,source,model,start_line,end_line ON memory_index_chunks
          BEGIN INSERT INTO edits VALUES ('rewrite'); END`);
      const oldCount = db.prepare("SELECT count(*) n FROM memory_index_chunks").get().n;
      const editTail = async (phase: string, needle: string) => {
        // A fixed byte cut can land inside a fenced tool result. Finish the
        // synthetic fence and give the assertion a user-only chunk at the tail.
        const close = !sample && (data.toString().match(/^```$/gm)?.length ?? 0) % 2 ? "```\n\n" : "";
        const payload = Buffer.concat([data, Buffer.from(`${close}## unknown · user\n\n${"additional user text\n".repeat(160)}${needle}\n`)]);
        const line = payload.toString().split("\n").length - 1;
        process.send!({ phase, port: server.port });
        const start = performance.now();
        try {
          await writeFile(file, payload);
          await writer.indexReplaced([file]);
        } finally { process.send!({ phase }); }
        const elapsed = Math.round(performance.now() - start);
        const row = db.prepare(`SELECT c.start_line, c.end_line, m.value role FROM memory_index_chunks c
          JOIN memory_index_meta m ON m.key='mem-plus-role:'||c.id WHERE instr(c.text,?)>0`).get(needle);
        assert.ok(row && row.start_line <= line && row.end_line >= line, JSON.stringify(row));
        if (!sample) assert.equal(row.role, "user");
        assert.ok(hits(needle));
        console.log(phase, JSON.stringify({ elapsed, line, ...row }));
        return elapsed;
      };
      const appendMs = await editTail("append", "appendprobeunique");
      const edits = db.prepare("SELECT count(*) n FROM edits").get().n;
      console.log(`APPEND oldChunks=${oldCount} FTS edits=${edits} elapsedMs=${appendMs}`);
      await editTail("same-size", "editedprobeunique");
      assert.equal(hits("appendprobeunique"), 0);
      db.exec("DROP TRIGGER added; DROP TRIGGER removed; DROP TRIGGER rewritten; DROP TABLE edits");
      assert.ok(edits < oldCount, "unchanged snapshot rows must not trigger FTS rebuilds");
      const note = (needle: string) => `<!-- mem-plus-session:ses_fixture -->\n\n## unknown · user\n\n${"stable paragraph\n".repeat(10000)}\n${needle}\n`;
      await writeFile(file, note("oldgeneration"));
      const old = await scan();
      assert.ok(old.units > 5 && hits("oldgeneration"));
      const vectorId = db.prepare("SELECT id FROM memory_index_chunks ORDER BY start_line LIMIT 1").get().id;
      storeVector({ db, chunkId: vectorId, model, vector: [1, 0, 0] });
      const snapshot = () => db.prepare("SELECT id, hex(embedding) vector FROM memory_index_chunks ORDER BY id").all();
      const oldRows = snapshot();
      db.exec(`CREATE TRIGGER interrupt BEFORE INSERT ON memory_index_chunks WHEN NEW.start_line > 50
        BEGIN SELECT RAISE(ABORT, 'private failure text'); END`);
      await writeFile(file, note("retrygeneration"));
      const failed = await scan();
      assert.equal(failed.indexed + failed.skipped, 0);
      assert.deepEqual(snapshot(), oldRows);
      assert.ok(hits("oldgeneration") && !hits("retrygeneration"));
      assert.ok(logs.some(l => l.message === "index file failed" && l.detail.stage === "write" && l.detail.reason));
      db.exec("DROP TRIGGER interrupt");
      timers[0]!();
      await tasks[1].runNow();
      assert.ok(hits("retrygeneration") && !hits("oldgeneration"));
      assert.equal((await scan()).skipped, 1);
      assert.equal(db.prepare("SELECT length(embedding) n FROM memory_index_chunks WHERE id=?").get(vectorId).n, 24);
      console.log("PASS worker rollback, FTS reader, timer handoff, retry, vector and skip");

      const held = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
      const holder = withMemoryWorkspaceLock(home, async () => { held.resolve(); await release.promise; });
      await held.promise;
      await writeFile(file, note("queuedgeneration"));
      const files = await discoverHomeFiles();
      const before = count();
      const queued = Promise.all([writer.indexReplaced([file]), ...peers.slice(1).map(connection => reindexFiles({ ...opts, db: connection, files }))]);
      try { await writeFile(file, note("latestgenerationreplaced")); } finally { release.resolve(); }
      await Promise.all([holder, queued]);
      assert.equal(count(), before + 1);
      assert.ok(hits("latestgenerationreplaced") && !hits("queuedgeneration"));
      assert.equal((await scan()).skipped, 1);
      const newer = note("publishedaftermutation");
      await writeFile(file, note("replacethisduringwrite"));
      let mutation: Promise<void> | undefined;
      const changed = await reindexFiles({ ...opts, files: await discoverHomeFiles(), log(message: string, detail: any) {
        log(message, detail);
        if (!mutation && detail?.stage === "chunk") mutation = writeFile(file, newer);
      } });
      await mutation;
      assert.equal(changed.indexed, 1);
      assert.ok(mutation && hits("publishedaftermutation") && !hits("replacethisduringwrite"));
      assert.equal(count(), before + 2);
      assert.ok(logs.some(l => l.message === "index file changed"));
      assert.doesNotMatch(JSON.stringify(logs), /private failure text|2026-10-20-long|oldgeneration/);
      const collisionTime = new Date(Date.now() - 20000);
      await writeFile(file, note("collisionone"));
      await utimes(file, collisionTime, collisionTime);
      await scan();
      const replacement = join(file, "..", "replacement.tmp");
      await writeFile(replacement, note("collisiontwo"));
      await utimes(replacement, collisionTime, collisionTime);
      await (await import("node:fs/promises")).rename(replacement, file);
      await writer.indexReplaced([file]);
      assert.ok(hits("collisiontwo") && !hits("collisionone"), "equal mtime/size replacement");
      const extra = join(file, "..", "2026-10-21.md");
      await writeFile(file, note("inventoryrace"));
      const inventory = await discoverHomeFiles();
      const deferred = Promise.withResolvers<void>();
      const inProgress = reindexFiles({ ...opts, files: inventory, log(message: string, detail: any) {
        log(message, detail);
        if (detail?.stage === "chunk") deferred.resolve();
      } });
      await Promise.race([deferred.promise, inProgress.then(() => { throw Error("worker not reached"); })]);
      await writeFile(extra, "latearrival");
      await writer.indexReplaced([extra]);
      await inProgress;
      assert.ok(hits("latearrival"));
      console.log("PASS equal size/timestamp replacement and late arrival");
      await writeFile(extra, "");
      assert.equal((await scan()).indexed, 1);
      assert.equal(hits("latearrival"), 0);
      const afterEmpty = count();
      assert.equal((await scan()).indexed, 0, "unchanged empty file must not be republished");
      assert.equal(count(), afterEmpty);
      await writeFile(extra, "refilledsource");
      assert.equal((await scan()).indexed, 1);
      assert.ok(hits("refilledsource"));
      console.log("PASS empty source clears stale FTS, skips repeat scans and reindexes on refill");
      const { writeSessionSnapshot } = await load("plugin/src/snapshot.ts");
      const now = Date.now();
      const host = { location: { directory: root }, session: { get: async () => ({ id: "ses_repeat",
        title: "repeat", time: { created: now, updated: now } }) } };
      const body = "多字节 memory paragraph\n".repeat(small ? 8000 : 1200000);
      const settle = async (term: string) => {
        const result = await writeSessionSnapshot(host, "ses_repeat", async () => ({ data: [
          { id: "u", type: "user", text: body + term },
        ] }));
        assert.ok(result);
        await writer.indexReplaced([result.path], { snapshots: new Map([[result.path,
          { contentHash: result.contentHash, stamp: result.stamp }]]) });
        return result;
      };
      const initial = await settle("firstsnapshotterm");
      const published = count();
      const started = performance.now();
      await settle("firstsnapshotterm");
      const repeatedMs = Math.round(performance.now() - started);
      assert.equal(count(), published, "identical snapshot republished");
      assert.ok(hits("firstsnapshotterm"));
      const afterRepeatScan = await reindexFiles({ ...opts, files: await discoverHomeFiles() });
      assert.equal(afterRepeatScan.indexed, 0, "repeat snapshot should stay current for reconciliation");
      assert.equal(count(), published);
      await settle("othersnapshotterm");
      assert.equal(count(), published + 1);
      assert.ok(!hits("firstsnapshotterm") && hits("othersnapshotterm"));
      const staleIdentity = await settle("othersnapshotterm");
      const priorText = await readFile(staleIdentity.path, "utf8");
      const concurrentText = priorText.replace("othersnapshotterm", "staleidentityterm");
      assert.notEqual(concurrentText, priorText);
      assert.equal(Buffer.byteLength(concurrentText), Buffer.byteLength(priorText));
      await writeFile(staleIdentity.path, concurrentText);
      await writer.indexReplaced([staleIdentity.path], { snapshots: new Map([[staleIdentity.path,
        { contentHash: staleIdentity.contentHash, stamp: staleIdentity.stamp }]]) });
      assert.equal(count(), published + 2);
      assert.ok(!hits("othersnapshotterm") && hits("staleidentityterm"));
      console.log("PASS identical snapshot and equal-length edit", { bytes: initial.bytes, repeatedMs });
      await Promise.all(tasks.map(t => t.dispose()));
      const events = logs.length;
      timers[0]!();
      assert.equal(logs.length, events);
      console.log("PASS queued rewrite, mixed callers, mid-parse change, anonymous logs, timer disposal");
    }
  } finally {
    await Promise.all(tasks.map(t => t.dispose()));
    peers.forEach(d => d.close());
    server.stop(true);
    process.disconnect?.();
  }
}

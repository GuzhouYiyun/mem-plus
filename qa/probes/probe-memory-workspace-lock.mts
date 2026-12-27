// bun qa/probes/probe-memory-workspace-lock.mts [isolated-package-copy]
// Exercise actual workspace admission after SIGKILL, PID reuse and concurrent
// recovery. Only temporary workspaces and a controlled in-memory host KV are used.
// Retention/race controls use the same SDK with a zero-retry budget.
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { mkdir, mkdtemp, readFile, rm, stat, utimes, writeFile, open } from "node:fs/promises";
import { renameSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}

if (process.argv[2] !== "--worker") {
  const packageRoot = path.resolve(process.argv[2] ?? path.join(import.meta.dir, "../.."));
  const scratch = path.join(tmpdir(), "opencode");
  await mkdir(scratch, { recursive: true });
  const root = await mkdtemp(path.join(scratch, "memory-workspace-lock-"));
  try {
    const worker = Bun.spawn([process.execPath, import.meta.path, "--worker", packageRoot, root, "suite"], {
      stdout: "inherit", stderr: "inherit",
    });
    assert.equal(await worker.exited, 0);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
} else {
  const packageRoot = process.argv[3]!;
  const root = process.argv[4]!;
  const mode = process.argv[5]!;
  process.env.OPENCLAW_STATE_DIR = path.join(root, "state");
  process.env.XDG_CONFIG_HOME = path.join(root, "config");
  delete process.env.OPENCODE_CONFIG_DIR;
  const load = (relative: string) => import(pathToFileURL(path.join(packageRoot, relative)).href);
  const { configureMemoryCoreDreamingState } = await load("extensions/memory-core/src/dreaming-state.ts");
  const { createStorageOpenKeyedStore } = await load("plugin/src/kv.ts");
  const state = new Map<string, unknown>();
  configureMemoryCoreDreamingState(createStorageOpenKeyedStore({ storage: {
    get: async (key: string) => state.get(key),
    set: async (key: string, value: unknown) => { state.set(key, value); },
    remove: async (key: string) => { state.delete(key); },
    scan: async ({ prefix }: { prefix: string }) => ({ entries: [...state]
      .filter(([key]) => key.startsWith(prefix)).map(([key, value]) => ({ key, value })) }),
  } } as never));
  const { withMemoryWorkspaceLock, isShortTermLockStealable } = await load("extensions/memory-core/src/memory-workspace-lock.ts");
  // Resolve the actual provider used by the tested package, including installed copies.
  const requireFromWorkspace = createRequire(path.join(packageRoot, "extensions/memory-core/src/memory-workspace-lock.ts"));
  const sdk = await import(pathToFileURL(requireFromWorkspace.resolve("openclaw/plugin-sdk/file-lock")).href);
  const { getFileLockProcessStartTime, isPidDefinitelyDead } = await load("src/plugin-sdk/process-runtime.ts");
  const lockPath = (workspace: string) => path.join(workspace, ".mem-plus-workspace.lock");
  const targetPath = (workspace: string) => path.join(workspace, ".mem-plus-workspace");
  const go = deferred();
  process.on("message", message => { if (message === "go" || message === "release") go.resolve(); });
  if (mode === "hold") {
    const workspace = process.argv[6]!;
    await withMemoryWorkspaceLock(workspace, async () => {
      process.send?.({ type: "held" });
      await go.promise;
    });
    process.exit(0);
  }
  if (mode === "increment") {
    const workspace = process.argv[6]!;
    process.send?.({ type: "ready" });
    await go.promise;
    await withMemoryWorkspaceLock(workspace, async () => {
      const active = path.join(workspace, "active-writer");
      const sentinel = await open(active, "wx");
      try {
        const counter = path.join(workspace, "counter");
        const before = Number(await readFile(counter, "utf8"));
        await Bun.sleep(35);
        await writeFile(counter, String(before + 1));
      } finally {
        await sentinel.close();
        await rm(active);
      }
    });
    process.exit(0);
  }

  const watchdog = setTimeout(() => { console.error("workspace-lock probe exceeded 60s"); process.exit(2); }, 60_000);
  watchdog.unref();
  const peers = new Set<ReturnType<typeof Bun.spawn>>();
  async function spawnPeer(peerMode: string, workspace: string) {
    const ready = deferred();
    const peer = Bun.spawn([process.execPath, import.meta.path, "--worker", packageRoot, root, peerMode, workspace], {
      stdout: "pipe", stderr: "pipe",
      ipc: message => { if (message?.type === "held" || message?.type === "ready") ready.resolve(); },
    });
    peers.add(peer);
    const output = Promise.all([new Response(peer.stdout).text(), new Response(peer.stderr).text()]);
    await Promise.race([ready.promise, peer.exited.then(async code => {
      throw new Error(`Lock peer exited before readiness (${code}): ${(await output).join("\n")}`);
    })]);
    return { peer, output, async finish() {
      const code = await peer.exited;
      const text = (await output).join("\n");
      peers.delete(peer);
      assert.equal(code, 0, text);
    } };
  }
  let passed = 0;
  let failed = 0;
  async function check(name: string, task: () => Promise<void>) {
    try { await task(); passed++; console.log(`PASS ${name}`); }
    catch (error) { failed++; console.error(`FAIL ${name}: ${error}`); }
  }
  const workspace = async (name: string) => {
    const dir = path.join(root, name);
    await mkdir(dir, { recursive: true });
    return dir;
  };
  const absent = async (file: string) => assert.equal(await stat(file).then(() => true, () => false), false, file);
  const strictOptions = { stale: 120_000, staleRecovery: "remove-if-definitely-stale" as const,
    retries: { retries: 0, factor: 1, minTimeout: 1, maxTimeout: 1 } };
  let deadPayload: { pid: number; starttime?: number; createdAt: string };
  try {
    // Create the leftover through the production writer and terminate its process
    // without allowing exit hooks to release it. This is not a hand-written fixture.
    const crashedWorkspace = await workspace("crashed");
    const owner = await spawnPeer("hold", crashedWorkspace);
    deadPayload = JSON.parse(await readFile(lockPath(crashedWorkspace), "utf8"));
    owner.peer.kill("SIGKILL");
    await owner.peer.exited;
    await owner.output;
    peers.delete(owner.peer);
    assert.equal(isPidDefinitelyDead(deadPayload.pid), true);
    await check("fresh KV lease recovers a confirmed dead process before the first wait timeout", async () => {
      const now = Date.now();
      assert.equal(isShortTermLockStealable("fresh", { owner: `${deadPayload.pid}:crashed`, acquiredAt: now }, now), true);
    });
    await check("live, malformed and unproven owners stay protected", async () => {
      const now = Date.now();
      for (const owner of [`${process.pid}:active`, `unknown`, `0:bad`, `99999999999999999:overflow`, `${deadPayload.pid}:`]) {
        assert.equal(isShortTermLockStealable("fresh", { owner, acquiredAt: now }, now), false, owner);
      }
      const live = await spawnPeer("hold", await workspace("live-kv"));
      try {
        for (const age of [0, 120_000]) {
          assert.equal(isShortTermLockStealable("live", { owner: `${live.peer.pid}:valid`, acquiredAt: now - age }, now), false);
        }
      } finally { live.peer.send("release"); await live.finish(); }
    });
    await check("SIGKILL leftover admits the next workspace writer and cleans its sidecar", async () => {
      let entered = false;
      await withMemoryWorkspaceLock(crashedWorkspace, async () => { entered = true; });
      assert.equal(entered, true);
      await absent(lockPath(crashedWorkspace));
    });
    await check("a timeout thrown after admission cannot replay a writer", async () => {
      const dir = await workspace("no-replay");
      const failure = new Error(`file lock timeout for ${targetPath(dir)}`);
      let writes = 0;
      let retries = 0;
      await assert.rejects(withMemoryWorkspaceLock(dir, async () => {
        writes++;
        throw failure;
      }, { retryAdmission: async () => { retries++; return true; } }), failure);
      assert.equal(writes, 1);
      assert.equal(retries, 0);
      await absent(lockPath(dir));
    });
    await check("legacy dead owner without a process start time is recovered", async () => {
      const dir = await workspace("legacy");
      await writeFile(lockPath(dir), JSON.stringify({ pid: deadPayload.pid, createdAt: new Date().toISOString() }));
      await withMemoryWorkspaceLock(dir, async () => { await writeFile(path.join(dir, "written"), "ok"); });
      assert.equal(await readFile(path.join(dir, "written"), "utf8"), "ok");
      await absent(lockPath(dir));
    });
    await check("reused PID with a different observed start identity is recovered", async () => {
      const dir = await workspace("pid-reuse");
      const actualStart = getFileLockProcessStartTime(process.pid);
      assert.notEqual(actualStart, null, "this host must expose process start identity");
      await writeFile(lockPath(dir), JSON.stringify({ pid: process.pid, starttime: actualStart + 1,
        createdAt: new Date().toISOString() }));
      await withMemoryWorkspaceLock(dir, async () => {});
      await absent(lockPath(dir));
    });
    await check("aged live owner remains authoritative until its normal release", async () => {
      const dir = await workspace("live");
      const holder = await spawnPeer("hold", dir);
      const raw = await readFile(lockPath(dir), "utf8");
      const old = (Date.now() - 3_600_000) / 1000;
      await utimes(lockPath(dir), old, old);
      let entered = false;
      const pending = withMemoryWorkspaceLock(dir, async () => { entered = true; });
      try {
        await Bun.sleep(200);
        assert.equal(entered, false);
        assert.equal(await readFile(lockPath(dir), "utf8"), raw);
      } finally { holder.peer.send("release"); }
      await Promise.all([holder.finish(), pending]);
      assert.equal(entered, true);
      await absent(lockPath(dir));
    });
    await check("four processes recover one dead lock without concurrent writers or lost increments", async () => {
      const dir = await workspace("concurrent");
      await writeFile(lockPath(dir), JSON.stringify(deadPayload));
      await writeFile(path.join(dir, "counter"), "0");
      const contenders = await Promise.all(Array.from({ length: 4 }, () => spawnPeer("increment", dir)));
      for (const contender of contenders) contender.peer.send("go");
      await Promise.all(contenders.map(contender => contender.finish()));
      assert.equal(await readFile(path.join(dir, "counter"), "utf8"), "4");
      await absent(lockPath(dir));
      await absent(`${lockPath(dir)}.reclaim`);
      await absent(path.join(dir, "active-writer"));
    });
    for (const [name, raw] of [
      ["malformed", "{\"pid\":"],
      ["ownerless", JSON.stringify({ createdAt: "2000-01-01T00:00:00.000Z" })],
      ["invalid-pid", JSON.stringify({ pid: 0, createdAt: "invalid" })],
      ["live-without-start", JSON.stringify({ pid: process.pid, createdAt: "2000-01-01T00:00:00.000Z" })],
    ]) {
      await check(`${name} sidecar is retained byte-for-byte`, async () => {
        const dir = await workspace(name!);
        await writeFile(lockPath(dir), raw!);
        await assert.rejects(() => sdk.acquireFileLock(targetPath(dir), strictOptions),
          (error: { code?: string }) => error.code === "file_lock_timeout");
        assert.equal(await readFile(lockPath(dir), "utf8"), raw);
      });
    }
    await check("replacement live owner during reclamation is retained", async () => {
      const dir = await workspace("replacement");
      await writeFile(lockPath(dir), JSON.stringify(deadPayload));
      const live = JSON.stringify({ pid: process.pid, createdAt: new Date().toISOString() });
      const replacement = path.join(dir, "replacement.lock");
      let checks = 0;
      await assert.rejects(() => sdk.acquireFileLock(targetPath(dir), { ...strictOptions,
        assertResourceUnborrowed: () => {
          if (++checks === 3) {
            writeFileSync(replacement, live);
            renameSync(replacement, lockPath(dir));
          }
        },
      }), (error: { code?: string }) => error.code === "file_lock_timeout");
      assert.ok(checks >= 3, "replacement must happen at stale removal authorization");
      assert.equal(await readFile(lockPath(dir), "utf8"), live);
      await absent(`${lockPath(dir)}.reclaim`);
    });
    await check("task failure releases the recovered lock and permits reentrant writes", async () => {
      const dir = await workspace("failure");
      await writeFile(lockPath(dir), JSON.stringify(deadPayload));
      await assert.rejects(() => withMemoryWorkspaceLock(dir, async () => { throw new Error("controlled writer failure"); }),
        /controlled writer failure/);
      await absent(lockPath(dir));
      let nested = 0;
      await withMemoryWorkspaceLock(dir, async () => {
        await withMemoryWorkspaceLock(dir, async () => { nested++; });
      });
      assert.equal(nested, 1);
      await absent(lockPath(dir));
    });
  } finally {
    clearTimeout(watchdog);
    for (const peer of peers) peer.kill("SIGKILL");
    await Promise.all([...peers].map(peer => peer.exited));
  }
  console.log(`memory workspace lock: ${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
}

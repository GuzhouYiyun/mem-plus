// node --import tsx qa/probes/probe-service-process.mts [isolated-package-copy]
// Production client and real loopback HTTP; only child_process is controlled.
// Every spawn is intercepted before importing the client. One real Node fixture
// checks IPC shutdown; no inference or OpenCode CLI is ever started.
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { createServer, type Server } from "node:http";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { createRequire, syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";

const native = createRequire(import.meta.url)("node:child_process");
const original = { spawn: native.spawn, spawnSync: native.spawnSync };
let onSpawn: ((child: ControlledChild) => void) | undefined;
let children: ControlledChild[] = [];
let realRelay: { marker: string; exited: Promise<void>; close: Promise<void>; process: ReturnType<typeof original.spawn> } | undefined;
let useRealRelay = false;
let realShutdownDelay = 80;
class ControlledChild extends EventEmitter {
  stdout = new PassThrough();
  stderr = new PassThrough();
  connected = true;
  exitCode: number | null = null;
  signalCode: string | null = null;
  signals: (string | undefined)[] = [];
  shutdown: (() => void) | undefined;
  killAction: ((signal?: string) => boolean) | undefined;
  send(message: string) { assert.equal(message, "shutdown"); this.shutdown?.(); return true; }
  kill(signal?: string) { this.signals.push(signal); this.emit("kill", signal); return this.killAction?.(signal) ?? true; }
  exit(code: number | null = 0, signal: string | null = null) {
    this.exitCode = code; this.signalCode = signal;
    this.emit("exit", code, signal);
  }
}
native.spawn = (_command: string, args: string[], options: Record<string, unknown>) => {
  assert.ok(args.some(value => value.endsWith("server.mjs")), "only the inference relay spawn may be substituted");
  if (useRealRelay) {
    assert.deepEqual(options.stdio, ["ignore", "pipe", "pipe", "ipc"]);
    const marker = path.join(root, "shutdown-received.txt");
    const port = args[args.indexOf("--port") + 1];
    const script = `
      const { createServer } = require('node:http');
      const { writeFileSync } = require('node:fs');
      const server = createServer((req, res) => {
        req.resume(); res.end(JSON.stringify({ok:true,service:'mem-plus',loaded:{embed:true}}));
      });
      process.on('message', message => {
        if(message !== 'shutdown') process.exit(7);
        writeFileSync(process.argv[2], 'cooperative shutdown');
        server.close(() => { process.disconnect(); setTimeout(() => process.exit(0), ${realShutdownDelay}); });
      });
      server.listen(Number(process.argv[1]), '127.0.0.1');
    `;
    const proc = original.spawn(process.execPath, ["-e", script, port, marker], options);
    const exited = new Promise<void>(resolve => proc.once("exit", () => resolve()));
    const close = new Promise<void>(resolve => proc.once("close", () => resolve()));
    realRelay = { marker, exited, close, process: proc };
    return proc;
  }
  const child = new ControlledChild();
  children.push(child); onSpawn?.(child);
  return child;
};
native.spawnSync = () => ({ status: 0 });
syncBuiltinESMExports();

const packageRoot = process.argv[2] ? path.resolve(process.argv[2]) : fileURLToPath(new URL("../../", import.meta.url));
const scratch = path.join(tmpdir(), "opencode");
await mkdir(scratch, { recursive: true });
const root = await mkdtemp(path.join(scratch, "service-process-"));
const previousXdg = process.env.XDG_CONFIG_HOME;
process.env.XDG_CONFIG_HOME = path.join(root, "config");
const { createServiceClient } = await import(pathToFileURL(path.join(packageRoot, "plugin/src/model/client.ts")).href);
const { readModelConfig, readServiceConfig } = await import(pathToFileURL(path.join(packageRoot, "plugin/src/model/config.ts")).href);
let passed = 0, failed = 0;
async function bounded<T>(pending: Promise<T>, ms = 2000): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([pending, new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error("controlled process lifecycle timed out")), ms);
    })]);
  } finally { clearTimeout(timer); }
}
async function check(name: string, task: () => Promise<void>) {
  children = []; onSpawn = undefined;
  try { await task(); passed++; console.log(`PASS ${name}`); }
  catch (error) { failed++; console.error(`FAIL ${name}:`, error); }
  finally { for (const child of children) child.exit(); }
}
async function fixture() {
  let ready = false;
  let probes = 0;
  const logs: string[] = [];
  const server = createServer((req, res) => {
    req.resume(); probes++;
    res.end(JSON.stringify(ready ? { ok: true, service: "mem-plus", loaded: { embed: true } } : { ok: false }));
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const address = server.address(); assert.ok(address && typeof address === "object");
  const client = createServiceClient(readServiceConfig({ service: { host: "127.0.0.1", port: address.port,
    runtimeVariant: "cpu", startTimeoutMs: 1000, autostart: true, pauseOnBattery: false } }),
    readModelConfig({}), (text: string) => logs.push(text));
  return { client, logs, server, get probes() { return probes; }, set ready(value: boolean) { ready = value; },
    async close() {
      for (const child of children) child.exit();
      await client.dispose();
      server.closeAllConnections();
      await new Promise<void>(resolve => server.close(() => resolve()));
    } };
}

try {
  await check("asynchronous spawn failure is handled and settles readiness promptly", async () => {
    const f = await fixture();
    const spawned = Promise.withResolvers<ControlledChild>();
    onSpawn = child => { spawned.resolve(child); };
    const ready = f.client.ready();
    try {
      const child = await bounded(spawned.promise);
      const error = Object.assign(new Error("controlled node executable missing"), { code: "ENOENT" });
      assert.doesNotThrow(() => child.emit("error", error));
      assert.equal(await bounded(ready, 250), false);
      assert.ok(f.logs.some(text => text.includes("controlled node executable missing")));
      assert.equal(f.client.spawnedVariant, undefined);
    } finally { await f.close(); await ready; }
  });

  await check("readiness retry retains the still-starting child instead of spawning another", async () => {
    const f = await fixture();
    try {
      assert.equal(await bounded(f.client.ready()), false);
      assert.equal(children.length, 1);
      const retry = f.client.ready();
      try {
        await delay(400);
        assert.equal(children.length, 1, "a readiness timeout must not orphan a preparing child");
        f.ready = true;
        assert.equal(await bounded(retry), true);
      } finally { f.ready = true; await retry; }
    } finally { await f.close(); }
  });

  await check("synchronous child exit completes stop without a missed-event timeout", async () => {
    const f = await fixture();
    onSpawn = () => { f.ready = true; };
    try {
      assert.equal(await bounded(f.client.ready()), true);
      children[0]!.shutdown = () => children[0]!.exit();
      await bounded(f.client.stop(), 150);
      assert.equal(f.client.spawnedVariant, undefined);
    } finally { await f.close(); }
  });

  await check("a failed child exit ends readiness immediately and a later request can retry", async () => {
    const f = await fixture();
    const spawned = Promise.withResolvers<ControlledChild>();
    onSpawn = child => spawned.resolve(child);
    const ready = f.client.ready();
    try {
      const old = await bounded(spawned.promise);
      old.exit(1);
      assert.equal(await bounded(ready, 250), false);
      onSpawn = () => { f.ready = true; };
      assert.equal(await bounded(f.client.ready()), true);
      assert.equal(children.length, 2);
      old.emit("exit", 1, null);
      assert.equal(f.client.spawnedVariant, "cpu", "retired process events cannot clear the new owner");
    } finally { await f.close(); await ready; }
  });

  await check("a relay joining another instance may exit successfully while discovery continues", async () => {
    const f = await fixture();
    const spawned = Promise.withResolvers<ControlledChild>();
    onSpawn = child => spawned.resolve(child);
    const ready = f.client.ready();
    try {
      const relay = await bounded(spawned.promise);
      f.ready = true;
      relay.exit(0);
      assert.equal(await bounded(ready), true);
      assert.equal(f.client.spawnedVariant, undefined);
    } finally { await f.close(); await ready; }
  });

  await check("concurrent stop and dispose retain ownership and block requests until child exit", async () => {
    const f = await fixture();
    const stopping = Promise.withResolvers<void>();
    onSpawn = () => { f.ready = true; };
    try {
      assert.equal(await bounded(f.client.ready()), true);
      children[0]!.shutdown = () => stopping.resolve();
      let firstDone = false, secondDone = false;
      const first = f.client.stop().then(() => { firstDone = true; });
      await bounded(stopping.promise);
      const before = f.probes;
      await assert.rejects(f.client.embed("while stopping"), /stopping/);
      assert.equal(f.probes, before);
      const second = f.client.dispose().then(() => { secondDone = true; });
      try {
        await delay(20);
        assert.equal(firstDone || secondDone, false);
        assert.equal(f.client.spawnedVariant, "cpu", "a stopping child is still owned until observed exit");
        const before = f.probes;
        assert.equal(await f.client.ready(), false);
        assert.equal(f.probes, before);
      } finally { children[0]!.exit(null, "SIGTERM"); await Promise.all([first, second]); }
    } finally { await f.close(); }
  });

  await check("grace timeout forces termination and joins the original child's exit", async () => {
    const f = await fixture();
    onSpawn = () => { f.ready = true; };
    try {
      assert.equal(await bounded(f.client.ready()), true);
      const child = children[0]!;
      const forced = Promise.withResolvers<string | undefined>();
      child.once("kill", signal => forced.resolve(signal));
      let stopped = false;
      const stop = f.client.stop().then(() => { stopped = true; });
      try {
        assert.equal(await bounded(forced.promise, 10000), "SIGKILL");
        await delay(20);
        assert.equal(stopped, false, "sending kill is not proof of exit");
      } finally { child.exit(null, "SIGKILL"); await stop; }
    } finally { await f.close(); }
  });

  await check("failed child termination reports failure and keeps ownership for retry", async () => {
    const f = await fixture();
    onSpawn = () => { f.ready = true; };
    try {
      assert.equal(await bounded(f.client.ready()), true);
      const child = children[0]!;
      child.connected = false;
      child.killAction = () => { throw new Error("controlled kill denied"); };
      await assert.rejects(f.client.stop(), /controlled kill denied/);
      assert.equal(f.client.spawnedVariant, "cpu");
      child.killAction = () => { queueMicrotask(() => child.exit()); return true; };
      await bounded(f.client.stop());
      assert.equal(f.client.spawnedVariant, undefined);
    } finally { await f.close(); }
  });

  await check("an unconfirmed forced exit keeps requests blocked until explicit stop retry", async () => {
    const f = await fixture();
    onSpawn = () => { f.ready = true; };
    try {
      assert.equal(await bounded(f.client.ready()), true);
      const child = children[0]!;
      await assert.rejects(bounded(f.client.stop(), 14000), /did not exit after SIGKILL/);
      assert.deepEqual(child.signals, ["SIGKILL"]);
      assert.equal(f.client.spawnedVariant, "cpu");
      await assert.rejects(f.client.embed("after failed stop"), /stopping/);
      child.shutdown = () => { f.ready = false; child.exit(); };
      await bounded(f.client.stop());
      assert.equal(f.client.spawnedVariant, undefined);
      assert.equal(await bounded(f.client.ready()), true);
      assert.equal(children.length, 2);
    } finally { await f.close(); }
  });

  for (const shutdownDelay of [80, 3400]) await check(`real Node relay joins IPC cleanup taking ${shutdownDelay} ms`, async () => {
    const reservation = createServer();
    await new Promise<void>(resolve => reservation.listen(0, "127.0.0.1", resolve));
    const address = reservation.address(); assert.ok(address && typeof address === "object");
    await new Promise<void>(resolve => reservation.close(() => resolve()));
    useRealRelay = true;
    realShutdownDelay = shutdownDelay;
    const client = createServiceClient(readServiceConfig({ service: { port: address.port, startTimeoutMs: 2000,
      autostart: true, pauseOnBattery: false, runtimeVariant: "cpu" } }), readModelConfig({}), () => {});
    try {
      assert.equal(await bounded(client.ready(), 3000), true);
      assert.ok(realRelay?.process.connected, "the production spawn must establish IPC");
      let exited = false;
      void realRelay.exited.then(() => { exited = true; });
      await bounded(client.stop(), 6000);
      assert.equal(exited, true, "stop returned before the child exit event");
      await realRelay.close;
      assert.equal(realRelay.process.exitCode, 0);
      assert.equal(await readFile(realRelay.marker, "utf8"), "cooperative shutdown");
      assert.equal(client.spawnedVariant, undefined);
    } finally {
      if (realRelay && realRelay.process.exitCode === null && realRelay.process.signalCode === null) {
        realRelay.process.kill("SIGKILL");
      }
      await realRelay?.close;
      await client.dispose(); useRealRelay = false;
    }
  });
} finally {
  Object.assign(native, original); syncBuiltinESMExports();
  if (previousXdg === undefined) delete process.env.XDG_CONFIG_HOME;
  else process.env.XDG_CONFIG_HOME = previousXdg;
  await rm(root, { recursive: true, force: true });
}
console.log(`service process: ${passed} passed, ${failed} failed`);
if (failed) process.exitCode = 1;

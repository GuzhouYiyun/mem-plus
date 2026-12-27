// Production relay functions, controlled child processes and readiness responses.
// No native engine, live data, external network or OpenCode CLI is used.
// Optional first argument selects an isolated installed package.
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { readFileSync } from "node:fs";
import path from "node:path";
import { PassThrough } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import vm from "node:vm";

const packageRoot = process.argv[2] ? path.resolve(process.argv[2]) : fileURLToPath(new URL("../../", import.meta.url));
const serveRoot = path.join(packageRoot, "plugin", "serve");
const { createEmbeddingQueue } = await import(pathToFileURL(path.join(serveRoot, "embedding-queue.mjs")).href);
const source = readFileSync(path.join(serveRoot, "server.mjs"), "utf8");
function section(start, end) {
  const first = source.indexOf(start), last = source.indexOf(end, first);
  assert.ok(first >= 0 && last > first, `Missing production section: ${start}`);
  return source.slice(first, last);
}
const stateSource = section("const state = {", "function describeGpu(");
const startSource = section("async function startChild(", "/** /embed 入口");
const stopStart = source.indexOf("async function waitForNativeExit(");
const shutdownStart = source.indexOf("function shutdown(", stopStart);
const stopEnd = source.indexOf("\n}\n", shutdownStart) + 3;
assert.ok(stopStart >= 0 && shutdownStart > stopStart && stopEnd > shutdownStart, "Missing production shutdown functions");
const stopSource = source.slice(stopStart, stopEnd);
const deferred = () => {
  let resolve, reject;
  const promise = new Promise((a, b) => { resolve = a; reject = b; });
  return { promise, resolve, reject };
};
async function bounded(promise, ms = 500) {
  let timer;
  try { return await Promise.race([promise, new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error("inference lifecycle timed out")), ms);
  })]); } finally { clearTimeout(timer); }
}
class ControlledChild extends EventEmitter {
  pid = 101;
  stdout = new PassThrough();
  stderr = new PassThrough();
  exitCode = null;
  signalCode = null;
  signals = [];
  killAction;
  kill(signal) {
    this.signals.push(signal);
    this.emit("kill", signal);
    return this.killAction?.(signal) ?? true;
  }
  exit(code = 0, signal = null) {
    this.exitCode = code; this.signalCode = signal;
    this.emit("exit", code, signal);
  }
}
function fixture({ port, health, accelerated = false } = {}) {
  const child = new ControlledChild();
  const spawned = deferred();
  const exitCalls = [], logs = [];
  let spawns = 0;
  const state = vm.createContext({
    Promise, Error, AbortController, AbortSignal, Date, path,
    config: { embedPath: "unused.gguf", variant: "cpu", gpu: "auto", logLevel: "silent" },
    RUNTIME: { tag: "b1" }, runtimeRetention: { protect() { return () => {}; } },
    embeddingQueue: createEmbeddingQueue(), delay,
    process: { exit(code) { exitCalls.push(code); } },
    server: { close() {} },
    clearInterval, clearTimeout,
    setTimeout: (task, ms) => setTimeout(task, accelerated ? Math.min(ms, 30) : ms),
    findChildPort: () => port ?? Promise.resolve(4848),
    childArgs: () => [], log: (...args) => logs.push(args.map(String).join(" ")),
    spawn: () => { spawns++; spawned.resolve(); return child; },
    httpGet: (_url, _ms, signal) => {
      if (signal?.aborted) return Promise.resolve(null);
      if (!health) return Promise.resolve({ status: 200 });
      return new Promise(resolve => {
        const abort = () => resolve(null);
        signal?.addEventListener("abort", abort, { once: true });
        void health.then(value => {
          signal?.removeEventListener("abort", abort);
          resolve(value);
        });
      });
    },
  });
  vm.runInContext(stateSource + "\nlet runtimePreparationTask = null;\n" + startSource + stopSource, state);
  const evaluate = text => vm.runInContext(text, state);
  return {
    child, logs, exitCalls, spawned: spawned.promise, get spawns() { return spawns; },
    start() { return evaluate("childStartTask = startChild('fixture-runtime')"); },
    stop() { return evaluate("shutdown(0)"); },
    get owner() { return evaluate("state.child"); },
    get ready() { return evaluate("state.modelReady"); },
    get failure() { return evaluate("state.childFailure"); },
  };
}

let passed = 0, failed = 0;
async function check(name, run) {
  try { await run(); passed++; console.log(`PASS ${name}`); }
  catch (error) { failed++; console.error(`FAIL ${name}:`, error); }
}
await check("repeated shutdown joins one native child and never exits early", async () => {
  const f = fixture(); await f.start();
  const first = f.stop();
  await delay(10);
  const second = f.stop();
  try {
    await delay(10);
    assert.deepEqual(f.exitCalls, [], "second shutdown exited before the native child");
    assert.equal(f.owner, f.child, "shutdown must retain the child until its exit event");
    assert.equal(first, second, "all shutdown callers must share the same task");
  } finally { f.child.exit(); await Promise.allSettled([first, second]); }
  assert.deepEqual(f.exitCalls, [0]);
});
await check("synchronous native child exit is observed before kill returns", async () => {
  const f = fixture(); await f.start();
  f.child.killAction = () => { f.child.exit(); return true; };
  await bounded(f.stop(), 150);
  assert.deepEqual(f.exitCalls, [0]);
});
await check("force termination uses SIGKILL and awaits the native exit event", async () => {
  const f = fixture({ accelerated: true }); await f.start();
  const forced = deferred();
  f.child.on("kill", signal => { if (f.child.signals.length === 2) forced.resolve(signal); });
  const stop = f.stop();
  try {
    assert.equal(await bounded(forced.promise, 5000), "SIGKILL");
    assert.deepEqual(f.exitCalls, [], "a sent kill is not an observed exit");
  } finally { f.child.exit(null, "SIGKILL"); await stop; }
});
await check("failed native termination preserves ownership and permits shutdown retry", async () => {
  const f = fixture({ accelerated: true }); await f.start();
  f.child.killAction = () => { throw new Error("controlled native kill denied"); };
  await assert.rejects(f.stop(), /controlled native kill denied/);
  assert.deepEqual(f.exitCalls, []);
  assert.equal(f.owner, f.child);
  f.child.killAction = () => { f.child.exit(); return true; };
  await bounded(f.stop());
  assert.deepEqual(f.exitCalls, [0]);
});
await check("unconfirmed native exit fails shutdown instead of claiming cleanup", async () => {
  const f = fixture({ accelerated: true }); await f.start();
  try {
    await assert.rejects(f.stop(), /did not exit after SIGKILL/);
    assert.deepEqual(f.exitCalls, []);
    assert.equal(f.owner, f.child);
  } finally { f.child.exit(); await f.stop(); }
});
await check("shutdown during port discovery fences a late native spawn", async () => {
  const port = deferred();
  const f = fixture({ port: port.promise });
  const start = f.start();
  const stop = f.stop();
  await delay(10);
  port.resolve(4848);
  try {
    await bounded(Promise.allSettled([start, stop]));
    assert.equal(f.spawns, 0, "port discovery resumed and spawned after shutdown");
  } finally { f.child.exit(); }
});
await check("asynchronous native spawn failure rejects readiness without an unhandled error", async () => {
  const health = deferred();
  const f = fixture({ health: health.promise });
  const start = f.start(); await f.spawned;
  try {
    const error = Object.assign(new Error("controlled native executable missing"), { code: "ENOENT" });
    f.child.pid = undefined;
    assert.doesNotThrow(() => f.child.emit("error", error));
    await bounded(start, 150);
    assert.match(f.failure?.message ?? "", /controlled native executable missing/);
    assert.equal(f.owner, null);
  } finally { f.child.exit(); health.resolve(null); await start; }
});
await check("a late health response cannot mark an exited native child ready", async () => {
  const health = deferred();
  const f = fixture({ health: health.promise });
  const start = f.start(); await f.spawned;
  f.child.exit(1);
  health.resolve({ status: 200 });
  await bounded(start);
  assert.equal(f.ready, false, "health from a retired child was published");
});
console.log(`inference lifecycle: ${passed} passed, ${failed} failed`);
if (failed) process.exitCode = 1;

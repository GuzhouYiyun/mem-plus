// Real filesystem and subprocess probes. No running OpenCode service is touched.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import vm from "node:vm";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { RuntimeRetention } from "../../plugin/serve/runtime-retention.mjs";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "opencode", "runtime-retention-"));
let passed = 0;
const check = (name, action) => { action(); passed++; console.log(`PASS ${name}`); };
const dir = (tag, family = "cpu", base = root) => path.join(base, `llama-b${tag}-win-${family}-x64`);
function install(tag, family = "cpu", base = root) {
  const target = dir(tag, family, base);
  fs.mkdirSync(target, { recursive: true });
  fs.writeFileSync(path.join(target, "llama-server.exe"), "fixture");
  return target;
}
let worker;
try {
  for (let tag = 1; tag <= 9; tag++) install(tag);
  install(1, "vulkan");
  const store = new RuntimeRetention(root, "cpu");
  await store.locked(async () => {
    store.sweep(dir(9));
    check("migration retains newest five", () => {
      for (let tag = 1; tag <= 9; tag++) assert.equal(fs.existsSync(dir(tag)), tag >= 5);
    });
    check("other family preserved", () => assert.ok(fs.existsSync(dir(1, "vulkan"))));
    install(1); store.recordUse(dir(1)); store.recordUse(dir(7)); store.recordUse(dir(1));
    check("persistent MRU unique newest first", () => assert.deepEqual(new RuntimeRetention(root, "cpu").history(), ["b1", "b7"]));
    store.sweep(dir(9));
    check("recent old version survives over newer unused", () => {
      assert.ok(fs.existsSync(dir(1))); assert.equal(fs.existsSync(dir(5)), false);
    });
    install(2);
    const release = store.protect(dir(2));
    store.sweep(dir(9));
    check("active lease exceeds five-version budget", () => assert.ok(fs.existsSync(dir(2))));
    release(); store.sweep(dir(9));
    check("released lease becomes eligible", () => assert.equal(fs.existsSync(dir(2)), false));
    install(3); store.sweep(dir(9), [path.basename(dir(3))]);
    check("health-protected version survives", () => assert.ok(fs.existsSync(dir(3))));
    fs.writeFileSync(store.historyFile, "broken");
    check("corrupt MRU blocks deletion", () => { assert.throws(() => store.sweep(dir(9))); assert.ok(fs.existsSync(dir(3))); });
    fs.rmSync(store.historyFile);
    for (let tag = 1; tag <= 8; tag++) store.recordUse(install(tag));
    check("history bounded to five", () => assert.deepEqual(store.history(), ["b8", "b7", "b6", "b5", "b4"]));
  });

  // A real second process holds the lock while awaiting an explicit IPC release.
  const moduleUrl = new URL("../../plugin/serve/runtime-retention.mjs", import.meta.url).href;
  worker = spawn(process.execPath, ["--input-type=module", "-e", `
    import { RuntimeRetention } from ${JSON.stringify(moduleUrl)};
    const store = new RuntimeRetention(${JSON.stringify(root)}, 'cpu');
    await store.locked(async () => {
      process.send('locked');
      await new Promise(resolve => process.once('message', resolve));
    });
    process.disconnect();
  `], { stdio: ["ignore", "inherit", "inherit", "ipc"] });
  await once(worker, "message");
  let acquired = false;
  const pending = store.locked(async () => { acquired = true; });
  check("concurrent process cannot enter preparation", () => assert.equal(acquired, false));
  const workerExit = once(worker, "exit");
  worker.send("release");
  await pending;
  await workerExit;
  worker = null;
  check("waiter enters after release", () => assert.equal(acquired, true));

  // Exercise the actual server preparation functions; substitute only network
  // discovery and OS ZIP extraction. Files, retention and control flow are real.
  const source = fs.readFileSync(new URL("../../plugin/serve/server.mjs", import.meta.url), "utf8");
  const start = source.indexOf("function sweepRuntimeOrphans(");
  const end = source.indexOf("/**\n * 下载到 dest", start);
  assert.ok(start > 0 && end > start);
  const base = path.join(root, "server-case");
  const runtimeRoot = path.join(base, "runtime");
  fs.mkdirSync(runtimeRoot, { recursive: true });
  for (let tag = 1; tag <= 7; tag++) install(tag, "cpu", runtimeRoot);
  const current = dir(8, "cpu", runtimeRoot);
  const config = { variant: "cpu", ensureOnly: true, autoPrepare: true, autoDelete: true, port: 1 };
  const context = vm.createContext({
    ...fs, path, RuntimeRetention, config, process: { pid: process.pid, once() {} },
    RUNTIME: { tag: "b8", assets: { cpu: { sha256: "test", sizeBytes: 1 } } },
    MAX_PORT_TRIES: 1, log() {}, setTimeout, stateRoot: () => base,
    releaseVariantString: () => "cpu", runtimeDir: () => current,
    runtimeAssetFile: () => "llama-b8-bin-win-cpu-x64.zip",
    applyLatestNightly: async () => {}, httpGet: async () => null,
    sha256File: async () => "test", downloadUrl: (name) => name,
    downloadTo: async (_, file) => fs.writeFileSync(file, "zip"),
    extractZip: async (_, target) => fs.writeFileSync(path.join(target, "llama-server.exe"), "fixture"),
  });
  vm.runInContext(source.slice(start, end), context);
  config.autoDelete = false;
  await vm.runInContext("ensureRuntime()", context);
  check("disabled switch preserves all installed versions", () => {
    for (let tag = 1; tag <= 8; tag++) assert.ok(fs.existsSync(dir(tag, "cpu", runtimeRoot)));
  });
  check("completed ZIP removed independently of retention", () => assert.equal(fs.existsSync(path.join(runtimeRoot, "llama-b8-bin-win-cpu-x64.zip")), false));
  config.autoDelete = true;
  fs.rmSync(current, { recursive: true });
  await vm.runInContext("ensureRuntime()", context);
  check("fresh extraction triggers five-version sweep", () => {
    assert.equal(fs.existsSync(dir(3, "cpu", runtimeRoot)), false);
    for (let tag = 4; tag <= 8; tag++) assert.ok(fs.existsSync(dir(tag, "cpu", runtimeRoot)));
  });
  install(1, "cpu", runtimeRoot);
  await vm.runInContext("ensureRuntime()", context);
  check("ensure-only fast path defers MRU sweep", () => assert.ok(fs.existsSync(dir(1, "cpu", runtimeRoot))));
  config.ensureOnly = false;
  await vm.runInContext("ensureRuntime()", context);
  check("normal startup records actual version and preserves others", () => {
    assert.deepEqual(new RuntimeRetention(runtimeRoot, "cpu").history(), ["b8"]);
    assert.equal(fs.existsSync(dir(1, "cpu", runtimeRoot)), false);
  });
  config.ensureOnly = true;
  fs.rmSync(current, { recursive: true });
  install(1, "cpu", runtimeRoot);
  context.httpGet = async () => ({ status: 200, body: JSON.stringify({ service: "mem-plus", variant: "cpu" }) });
  await vm.runInContext("ensureRuntime()", context);
  check("legacy service postpones eviction", () => assert.ok(fs.existsSync(dir(1, "cpu", runtimeRoot))));

  // Half-finished staging: same-family .part/.tmp are orphans under the lock
  // and get swept; another family's staging is left alone (its own lock may be
  // mid-download/mid-extract right now).
  const stalePart = path.join(runtimeRoot, "llama-b9-bin-win-cpu-x64.zip.424242.part");
  const staleTmp = path.join(runtimeRoot, "llama-b9-win-cpu-x64.tmp");
  const otherPart = path.join(runtimeRoot, "llama-b9-bin-win-vulkan-x64.zip.424242.part");
  const otherTmp = path.join(runtimeRoot, "llama-b9-win-vulkan-x64.tmp");
  fs.writeFileSync(stalePart, "half");
  fs.mkdirSync(staleTmp); fs.writeFileSync(path.join(staleTmp, "x"), "x");
  fs.writeFileSync(otherPart, "half");
  fs.mkdirSync(otherTmp); fs.writeFileSync(path.join(otherTmp, "x"), "x");
  await vm.runInContext("ensureRuntime()", context);
  check("stale same-family staging swept", () => {
    assert.equal(fs.existsSync(stalePart), false);
    assert.equal(fs.existsSync(staleTmp), false);
  });
  check("other family staging preserved", () => {
    assert.ok(fs.existsSync(otherPart));
    assert.ok(fs.existsSync(otherTmp));
  });

  // Under the family lock only a bounded, digest-specific prefix survives.
  fs.rmSync(current, { recursive: true, force: true });
  context.downloadTo = async (_, file) => { fs.writeFileSync(file, "half"); throw new Error("network down"); };
  await assert.rejects(() => vm.runInContext("ensureRuntime()", context), /network down/);
  check("oversized download is discarded", () => {
    assert.ok(!fs.existsSync(path.join(runtimeRoot, "llama-cpu-test.part")));
    assert.deepEqual(fs.readdirSync(runtimeRoot).filter((n) => /^llama-b\d+-bin-win-cpu-x64\.zip\.\d+\.part$/.test(n)), []);
  });
  context.RUNTIME.assets.cpu.sizeBytes = 8;
  await assert.rejects(() => vm.runInContext("ensureRuntime()", context), /network down/);
  check("failed download keeps reusable progress", () => {
    assert.equal(fs.readFileSync(path.join(runtimeRoot, "llama-cpu-test.part"), "utf8"), "half");
  });
  context.downloadTo = async (_, file) => fs.writeFileSync(file, "zip");
  context.extractZip = async (_, target) => {
    fs.writeFileSync(path.join(target, "half.exe"), "half");
    throw new Error("extract boom");
  };
  await assert.rejects(() => vm.runInContext("ensureRuntime()", context), /extract boom/);
  check("failed extraction leaves no .tmp", () => {
    assert.equal(fs.existsSync(path.join(runtimeRoot, "llama-b8-win-cpu-x64.tmp")), false);
  });
  console.log(`${passed} probes passed`);
} finally {
  if (worker && worker.exitCode === null) {
    const exit = once(worker, "exit"); worker.kill(); await exit;
  }
  fs.rmSync(root, { recursive: true, force: true });
}

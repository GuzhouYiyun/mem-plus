// Real preparation functions and filesystem locks; controlled network and OS
// commands. No live service, model or OpenCode CLI is used. An optional package
// root runs the same checks against an isolated installed copy.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import vm from "node:vm";
import { Readable } from "node:stream";
import { createHash } from "node:crypto";
import { pipeline } from "node:stream/promises";
import { spawn, spawnSync } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
import { createServer } from "node:http";
import { fileURLToPath, pathToFileURL } from "node:url";

const packageRoot = process.argv[2] ? path.resolve(process.argv[2]) : fileURLToPath(new URL("../../", import.meta.url));
const serveRoot = path.join(packageRoot, "plugin", "serve");
const { RuntimeRetention } = await import(pathToFileURL(path.join(serveRoot, "runtime-retention.mjs")).href);

const temporaryRoot = path.join(os.tmpdir(), "opencode");
fs.mkdirSync(temporaryRoot, { recursive: true });
const root = fs.mkdtempSync(path.join(temporaryRoot, "runtime-preparation-"));
const source = fs.readFileSync(path.join(serveRoot, "server.mjs"), "utf8");
let passed = 0;
let failed = 0;
async function check(name, action) {
  try { await action(); passed++; console.log(`PASS ${name}`); }
  catch (error) { failed++; console.error(`FAIL ${name}: ${error.stack ?? error}`); }
}
function section(start, end) {
  const first = source.indexOf(start);
  const last = source.indexOf(end, first);
  assert.ok(first >= 0 && last > first, `Missing production section: ${start}`);
  return source.slice(first, last);
}
const argsSource = section("function readArgs(", "const config = readArgs(");
const processStart = source.indexOf("function runProcess(");
const processEnd = source.indexOf("async function applyLatestNightly(", processStart);
const processSource = processStart >= 0 && processEnd > processStart ? source.slice(processStart, processEnd) : "";
const downloadSource = section("async function downloadTo(", "async function sha256File(");
const alignmentSource = section("async function applyLatestNightly(", "function publishRuntimeManifest(");
const quoteStart = source.indexOf("function psQuote(");
const extractSource = quoteStart >= 0
  ? section("function psQuote(", "// ---------------------------------------------------------------- GPU 检查")
  : section("async function extractZip(", "// ---------------------------------------------------------------- GPU 检查");
function context(overrides = {}) {
  const values = {
    ...fs, path, PLUGIN_ROOT: root, log() {}, AbortSignal, AbortController, Readable, pipeline, setTimeout, clearTimeout,
    Date, config: { automaticEnsure: true }, preparationDeadline: Date.now() + 120_000,
    ...overrides,
  };
  values.runProcess ??= async (command, args, options = {}) => {
    const result = values.spawnSync(command, args, { timeout: options.timeoutMs,
      killSignal: options.timeoutMs !== undefined ? "SIGKILL" : undefined, stdio: "pipe", encoding: "utf8" });
    return { status: result.status, error: result.error, stdout: result.stdout ?? "", stderr: result.stderr ?? "" };
  };
  const state = vm.createContext(values);
  const budgetStart = source.indexOf("function preparationTimeRemaining(");
  if (budgetStart >= 0) {
    vm.runInContext(section("function preparationTimeRemaining(", "// ---------------------------------------------------------------- 路径"), state);
  }
  return state;
}
async function cli(name, { busy = false, installed = false, expired = false, shutdownDuringPreparation = false, bundled = false, latestDownloadFailure = false, interruptedAlignment = false, upgrade = false, retention = false, failPublish = false } = {}) {
  const base = path.join(root, name);
  const serve = path.join(base, "plugin", "serve");
  fs.mkdirSync(serve, { recursive: true });
  for (const file of ["server.mjs", "runtime-retention.mjs", "embedding-queue.mjs", "embedding-http.mjs"]) {
    fs.copyFileSync(path.join(serveRoot, file), path.join(serve, file));
  }
  const asset = { sha256: "a".repeat(64), sizeBytes: 1 };
  fs.writeFileSync(path.join(serve, "runtime.json"), JSON.stringify({ tag: "b1", assets: { vulkan: asset, cpu: asset } }));
  const xdg = path.join(base, "config");
  const runtime = path.join(xdg, "opencode", "mem-plus", "runtime");
  const variant = bundled ? "vulkan" : "cpu";
  const store = new RuntimeRetention(runtime, variant);
  if (bundled) {
    const zip = path.join(runtime, "llama-b1-bin-win-vulkan-x64.zip");
    fs.writeFileSync(path.join(base, "llama-server.exe"), "offline sentinel");
    assert.equal(spawnSync("tar", ["-cf", zip, "-C", base, "llama-server.exe"]).status, 0);
    asset.sha256 = createHash("sha256").update(fs.readFileSync(zip)).digest("hex");
    asset.sizeBytes = fs.statSync(zip).size;
    if (upgrade) fs.copyFileSync(zip, path.join(base, "upgrade.zip"));
    if (upgrade === "resume" || upgrade === "corrupt") {
      const prefix = fs.readFileSync(zip).subarray(0, 32);
      if (upgrade === "corrupt") prefix[0] ^= 1;
      fs.writeFileSync(path.join(runtime, `llama-vulkan-${asset.sha256}.part`), prefix);
      fs.writeFileSync(path.join(runtime, `llama-vulkan-${"d".repeat(64)}.part`), "stale");
    }
    if (retention) {
      for (let tag = 3; tag <= 7; tag++) store.recordUse(path.join(runtime, `llama-b${tag}-win-vulkan-x64`));
    }
    fs.writeFileSync(path.join(serve, "runtime.json"), JSON.stringify({ tag: "b1", assets: { vulkan: asset } }));
  }
  if (busy) fs.writeFileSync(store.lockFile, String(process.pid));
  if (installed) {
    const dir = path.join(runtime, "llama-b1-win-cpu-x64");
    fs.mkdirSync(dir);
    fs.writeFileSync(path.join(dir, "llama-server.exe"), "sentinel, never executed");
  }
  const before = fs.readFileSync(path.join(serve, "runtime.json"), "utf8");
  const preload = path.join(base, "controlled.mjs");
  const enteredPath = path.join(base, "preparation-entered.txt");
  fs.writeFileSync(preload, `
    import childProcess from "node:child_process";
    import fs, { readFileSync, writeFileSync } from "node:fs";
    ${failPublish ? `const rename = fs.renameSync;
    fs.renameSync = (from, to) => {
      if (to === ${JSON.stringify(path.join(serve, "runtime.json"))}) throw new Error("controlled manifest failure");
      return rename(from, to);
    };` : ""}
    import { syncBuiltinESMExports } from "node:module";
    const unexpected = () => { throw new Error("UNEXPECTED_SUBPROCESS"); };
    const originalSpawn = childProcess.spawn;
    childProcess.spawn = (cmd, ...args) => {
      if (${bundled} && cmd === "tar") return originalSpawn(cmd, ...args);
      if (cmd === "curl.exe") return originalSpawn(process.execPath, ["-e", "process.exit(56)"]);
      return unexpected();
    };
    childProcess.spawnSync = unexpected;
    syncBuiltinESMExports();
    const now = Date.now();
    let clock = now;
    ${shutdownDuringPreparation ? "setInterval(() => {}, 1000);" : ""}
    ${expired ? "Date.now = () => clock;" : ""}
    let discoveryCalls = 0;
    globalThis.fetch = async (url, options = {}) => {
      process.stdout.write("CONTROLLED_NETWORK\\n");
      ${upgrade === "reset" ? `if (String(url).includes("api.github.com") && ++discoveryCalls === 1)
        throw new TypeError("fetch failed", {cause: {code: "ECONNRESET"}});` : ""}
      ${upgrade ? `if (String(url).includes("api.github.com")) return Response.json([{tag_name:"b2", assets:[{name:"llama-b2-bin-win-vulkan-x64.zip", digest:"sha256:${asset.sha256}",size:${asset.sizeBytes}}]}]);
        if (readFileSync(${JSON.stringify(path.join(serve, "runtime.json"))}, "utf8") !== ${JSON.stringify(before)}) process.exit(77);
        const bytes = readFileSync(${JSON.stringify(path.join(base, "upgrade.zip"))});
        if (${upgrade === "resume" || upgrade === "corrupt"}) {
          if (options.headers.Range !== "bytes=32-") process.exit(78);
          return new Response(bytes.subarray(32), {status:206,headers:{"Content-Range":"bytes 32-"+(bytes.length-1)+"/"+bytes.length}});
        }
        return new Response(bytes);` : ""}
      ${bundled || latestDownloadFailure ? `if (String(url).includes("api.github.com")) return new Response(JSON.stringify([{tag_name:"b2", assets:[{name:"llama-b2-bin-win-vulkan-x64.zip", digest:"sha256:"+"b".repeat(64),size:100},{name:"llama-b2-bin-win-cpu-x64.zip", digest:"sha256:"+"b".repeat(64),size:100}]}]));
        ${interruptedAlignment ? `process.kill(process.pid, "SIGKILL");` : `throw new Error("controlled newer asset reset");`}
      ` : ""}
      ${shutdownDuringPreparation ? `
        writeFileSync(${JSON.stringify(enteredPath)}, "entered");
        await new Promise((resolve, reject) => {
          if (options.signal.aborted) { reject(options.signal.reason); return; }
          options.signal.addEventListener("abort", () => reject(options.signal.reason), { once: true });
        });
      ` : ""}
      ${expired ? "clock += 120_001; throw new Error('controlled deadline exhaustion');" :
        "return new Response(JSON.stringify([{tag_name: 'b1', assets: []}]));"}
    };
  `);
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ["--import", pathToFileURL(preload).href,
      path.join(serve, "server.mjs"), "--variant", variant, "--auto-ensure", ...(retention ? ["--port", "59480"] : bundled ? ["--no-auto-delete"] : [])], {
      env: { ...process.env, XDG_CONFIG_HOME: xdg },
      stdio: ["ignore", "pipe", "pipe", ...(shutdownDuringPreparation ? ["ipc"] : [])],
      // Give the isolated Node process time to load on a busy machine. The
      // shutdown check below still starts at the controlled request and lasts 200 ms.
      windowsHide: true, timeout: shutdownDuringPreparation ? 16_000 : 5_000,
    });
    let output = "";
    let aliveAfterShutdownMessage = false;
    let lockPresentAfterShutdownMessage = false;
    child.stdout.on("data", chunk => { output += chunk; });
    child.stderr.on("data", chunk => { output += chunk; });
    child.on("error", reject);
    let startupFailure;
    child.on("close", (code, signal) => {
      if (startupFailure) return reject(startupFailure);
      resolve({ code, signal, output, runtime, before, lock: store.lockFile, manifest: path.join(serve, "runtime.json"),
        aliveAfterShutdownMessage, lockPresentAfterShutdownMessage });
    });
    if (shutdownDuringPreparation) void (async () => {
      const deadline = Date.now() + 15_000;
      while (!fs.existsSync(enteredPath) && child.exitCode === null && Date.now() < deadline) await delay(10);
      if (!fs.existsSync(enteredPath)) {
        startupFailure = new Error(`runtime preparation never reached controlled fetch: ${output}`);
        child.kill("SIGKILL");
        return;
      }
      try { child.send("shutdown"); } catch {}
      await delay(200);
      aliveAfterShutdownMessage = child.exitCode === null;
      lockPresentAfterShutdownMessage = fs.existsSync(store.lockFile);
      if (aliveAfterShutdownMessage) child.kill("SIGKILL");
    })().catch(reject);
  });
}
try {
  await check("automatic preparation has a separate CLI mode", () => {
    const state = context();
    vm.runInContext(argsSource, state);
    const automatic = vm.runInContext("readArgs(['--auto-ensure'])", state);
    assert.equal(automatic.automaticEnsure, true);
    assert.equal(automatic.ensureOnly, true);
    const explicit = vm.runInContext("readArgs(['--ensure'])", state);
    assert.equal(explicit.automaticEnsure, false);
    assert.equal(explicit.ensureOnly, true);
  });

  await check("automatic preparation skips a busy family instead of waiting", async () => {
    const owner = new RuntimeRetention(root, "cpu");
    fs.writeFileSync(owner.lockFile, String(process.pid));
    let entered = false;
    // Release even on the old implementation: a failing control must not retain
    // a ten-minute waiter in the test process.
    const release = setTimeout(() => fs.rmSync(owner.lockFile, { force: true }), 120);
    let failure;
    try {
      await new RuntimeRetention(root, "cpu").locked(async () => { entered = true; }, { wait: false });
    } catch (error) { failure = error; }
    finally { clearTimeout(release); fs.rmSync(owner.lockFile, { force: true }); }
    assert.equal(entered, false);
    assert.equal(failure?.code, "RUNTIME_PREPARATION_BUSY");
  });

  await check("shutdown cancels active preparation, removes its lock, and does not listen", async () => {
    const result = await cli("cancel-preparation", { shutdownDuringPreparation: true });
    assert.equal(result.lockPresentAfterShutdownMessage, false, "shutdown returned without releasing the preparation lock");
    assert.equal(result.aliveAfterShutdownMessage, false, "relay ignored the shutdown message during preparation");
    assert.equal(result.code, 0, result.output);
    assert.doesNotMatch(result.output, /UNEXPECTED_SUBPROCESS|listening on/);
    assert.equal(fs.existsSync(result.lock), false, "shutdown left a live preparation lock");
    assert.deepEqual(fs.readdirSync(result.runtime), [".retention"]);
    assert.deepEqual(fs.readdirSync(path.join(result.runtime, ".retention")), []);
  });

  await check("preparation lock wait aborts immediately and never enters the action", async () => {
    const owner = new RuntimeRetention(root, "cpu");
    fs.writeFileSync(owner.lockFile, String(process.pid));
    const controller = new AbortController();
    let entered = false;
    try {
      const pending = new RuntimeRetention(root, "cpu").locked(async () => { entered = true; }, { signal: controller.signal });
      await delay(15);
      controller.abort(new Error("controlled preparation shutdown"));
      await assert.rejects(pending, /controlled preparation shutdown/);
      assert.equal(entered, false);
    } finally { fs.rmSync(owner.lockFile, { force: true }); }
  });

  if (processSource) await check("async process helper kills and joins a controlled command on abort", async () => {
    const controller = new AbortController();
    const state = context({ spawn, controller });
    vm.runInContext(processSource, state);
    const started = Date.now();
    const pending = vm.runInContext(`runProcess(${JSON.stringify(process.execPath)}, ["-e", "setInterval(() => {}, 1000)"], { signal: controller.signal })`, state);
    await delay(30);
    controller.abort(new Error("controlled command shutdown"));
    const result = await pending;
    assert.equal(result.signal, "SIGKILL");
    assert.ok(Date.now() - started < 2_000, "helper survived lifecycle cancellation");
  });

  if (processSource) await check("async process helper enforces a deadline and joins the timed-out command", async () => {
    const state = context({ spawn });
    vm.runInContext(processSource, state);
    const result = await vm.runInContext(`runProcess(${JSON.stringify(process.execPath)}, ["-e", "setInterval(() => {}, 1000)"], { timeoutMs: 30 })`, state);
    assert.equal(result.error?.code, "ETIMEDOUT");
    assert.equal(result.signal, "SIGKILL");
  });

  for (const phase of ["headers", "body"]) await check(`stalled ${phase} leave time for curl`, async () => {
    const dest = path.join(root, `${phase}.part`);
    let curls = 0;
    const state = context({ preparationDeadline: Date.now() + 800,
      setTimeout: (fn, ms) => setTimeout(fn, ms === 30_000 ? 40 : ms),
      fetch: async (_, { signal }) => {
        if (phase === "headers") return new Promise((_, reject) => {
          signal.addEventListener("abort", () => reject(signal.reason), { once: true });
        });
        return new Response(new ReadableStream({ start(controller) {
          controller.enqueue(new Uint8Array([42]));
          signal.addEventListener("abort", () => controller.error(signal.reason), { once: true });
        } }));
      },
      spawnSync: (_, args, options) => {
        assert.ok(options.timeout > 0 && options.timeout <= 800);
        curls++; fs.writeFileSync(dest, "complete"); return { status: 0 };
      } });
    vm.runInContext(downloadSource, state);
    const guard = setTimeout(() => {}, 1500);
    try { await vm.runInContext(`downloadTo('https://example.invalid/runtime.zip', ${JSON.stringify(dest)})`, state); }
    finally { clearTimeout(guard); }
    assert.equal(curls, 1); assert.equal(fs.readFileSync(dest, "utf8"), "complete");
  });

  await check("active body refreshes the idle timer without losing bytes", async () => {
    const dest = path.join(root, "active.part");
    let refreshes = 0;
    const state = context({
      setTimeout: () => ({ refresh() { refreshes++; } }), clearTimeout() {},
      fetch: async () => new Response(new ReadableStream({ start(controller) {
        for (const byte of [65, 66, 67]) controller.enqueue(new Uint8Array([byte]));
        controller.close();
      } })),
    });
    vm.runInContext(downloadSource, state);
    await vm.runInContext(`downloadTo('https://example.invalid/runtime.zip', ${JSON.stringify(dest)})`, state);
    assert.ok(refreshes >= 2); assert.equal(fs.readFileSync(dest, "utf8"), "ABC");
  });

  await check("interrupted HTTP body resumes across redirect in a fresh download context", async () => {
    const dest = path.join(root, "resume.part");
    const ranges = [];
    const server = createServer((req, res) => {
      if (req.url === "/") { res.writeHead(302, { Location: "/asset" }); res.end(); return; }
      ranges.push(req.headers.range);
      if (!req.headers.range) { res.writeHead(200, { "Content-Length": 6 }); res.write("abc"); return; }
      res.writeHead(206, { "Content-Range": "bytes 3-5/6" }); res.end("def");
    });
    await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
    const call = (controller) => {
      const state = context({ fetch, controller, dest, runProcess: async () => { throw new Error("unexpected curl"); } });
      vm.runInContext(downloadSource, state);
      return vm.runInContext(`downloadTo('http://127.0.0.1:${server.address().port}/', dest, controller.signal, 6)`, state);
    };
    try {
      const controller = new AbortController();
      const pending = call(controller);
      const until = Date.now() + 3000;
      while (Date.now() < until && fs.statSync(dest, { throwIfNoEntry: false })?.size !== 3) await delay(10);
      controller.abort();
      await assert.rejects(pending, { name: "AbortError" });
      assert.equal(fs.readFileSync(dest, "utf8"), "abc");
      await call(new AbortController());
      assert.deepEqual(ranges, [undefined, "bytes=3-"]);
      assert.equal(fs.readFileSync(dest, "utf8"), "abcdef");
    } finally { server.close(); server.closeAllConnections(); }
  });

  for (const status of [200, 206]) await check(`range fallback HTTP ${status} avoids invalid append`, async () => {
    const dest = path.join(root, `range-${status}.part`);
    fs.writeFileSync(dest, "abc");
    let curls = 0;
    const state = context({ dest, fetch: async () => status === 200 ? new Response("abcdef") :
      new Response("bad", { status, headers: { "Content-Range": "bytes 0-2/6" } }),
      runProcess: async (_, args) => {
        assert.equal(fs.readFileSync(dest, "utf8"), "abc");
        assert.equal(args.includes("--continue-at"), curls === 0);
        if (++curls === 1) return { status: 33 };
        fs.writeFileSync(dest, "abcdef"); return { status: 0 };
      } });
    vm.runInContext(downloadSource, state);
    await vm.runInContext("downloadTo('https://example.invalid', dest, undefined, 6)", state);
    assert.equal(curls, status === 200 ? 0 : 2);
    assert.equal(fs.readFileSync(dest, "utf8"), "abcdef");
  });

  await check("automatic curl receives the remaining total budget", async () => {
    const dest = path.join(root, "bounded.part");
    let timeout;
    const state = context({ fetch: async () => { throw new Error("controlled fetch failure"); },
      spawnSync: (_command, _args, options) => {
        timeout = options.timeout;
        assert.equal(options.killSignal, "SIGKILL");
        fs.writeFileSync(dest, "download");
        return { status: 0 };
      } });
    vm.runInContext(downloadSource, state);
    await vm.runInContext(`downloadTo('https://example.invalid/runtime.zip', ${JSON.stringify(dest)})`, state);
    assert.ok(Number.isFinite(timeout) && timeout > 0 && timeout <= 120_000, `unbounded curl timeout: ${timeout}`);
  });

  await check("an exhausted automatic budget cannot start curl fallback", async () => {
    let curls = 0;
    let clock = 1000;
    const state = context({ Date: { now: () => clock }, preparationDeadline: 1100,
      fetch: async () => { clock = 1200; throw new Error("controlled timeout"); },
      spawnSync: () => { curls++; return { status: 1 }; } });
    vm.runInContext(downloadSource, state);
    await assert.rejects(() => vm.runInContext(`downloadTo('https://example.invalid/runtime.zip', ${JSON.stringify(path.join(root, "expired.part"))})`, state));
    assert.equal(curls, 0);
  });

  await check("automatic download timeout terminates a real controlled subprocess", async () => {
    const started = Date.now();
    const state = context({ preparationDeadline: started + 100,
      fetch: async () => { throw new Error("controlled fetch failure"); },
      spawnSync: (_command, _args, options) => spawnSync(process.execPath,
        ["-e", "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000)"], options),
    });
    vm.runInContext(downloadSource, state);
    await assert.rejects(() => vm.runInContext(`downloadTo('https://example.invalid/runtime.zip', ${JSON.stringify(path.join(root, "timeout.part"))})`, state), /curl exit ETIMEDOUT/);
    assert.ok(Date.now() - started < 2_500, "controlled subprocess outlived its timeout");
  });

  await check("automatic extraction shares the same remaining budget", async () => {
    const timeouts = [];
    const state = context({ spawnSync: (_command, _args, options) => {
      timeouts.push(options.timeout);
      return { status: timeouts.length === 1 ? 1 : 0 };
    } });
    vm.runInContext(extractSource, state);
    await vm.runInContext("extractZip('fixture.zip', 'fixture-dir')", state);
    assert.equal(timeouts.length, 2);
    assert.ok(timeouts.every(value => Number.isFinite(value) && value > 0 && value <= 120_000));
  });

  if (quoteStart >= 0) await check("PowerShell extraction escapes apostrophes in literal paths", async () => {
    const calls = [];
    const state = context({ config: { automaticEnsure: false }, runProcess: async (command, args) => {
      calls.push({ command, args });
      return { status: calls.length === 1 ? 1 : 0, stdout: "", stderr: "" };
    } });
    vm.runInContext(extractSource, state);
    await vm.runInContext("extractZip(\"C:/runtime's/engine.zip\", \"C:/runtime's/tmp\")", state);
    assert.equal(calls[1].command, "powershell.exe");
    assert.match(calls[1].args[2], /runtime''s/);
  });

  await check("exhausted tar budget cannot launch PowerShell fallback", async () => {
    let clock = 1000;
    const commands = [];
    const state = context({ Date: { now: () => clock }, preparationDeadline: 1100,
      spawnSync: command => {
        commands.push(command);
        clock = 1200;
        return { status: null, error: { code: "ETIMEDOUT" } };
      } });
    vm.runInContext(extractSource, state);
    await assert.rejects(() => vm.runInContext("extractZip('fixture.zip', 'fixture-dir')", state));
    assert.deepEqual(commands, ["tar"]);
  });

  await check("CLI skips a busy family, preserves its lock and never uses the network", async () => {
    const result = await cli("busy", { busy: true });
    assert.equal(result.code, 0, result.output);
    assert.match(result.output, /automatic runtime preparation skipped/);
    assert.doesNotMatch(result.output, /CONTROLLED_NETWORK|UNEXPECTED_SUBPROCESS|listening on/);
    assert.equal(fs.readFileSync(result.lock, "utf8"), String(process.pid));
  });

  await check("CLI stages bundled Vulkan before an unavailable newer release", async () => {
    const result = await cli("bundled", { bundled: true });
    assert.match(result.output, /downloading runtime llama-b2/);
    assert.equal(fs.readFileSync(path.join(result.runtime, "llama-b1-win-vulkan-x64", "llama-server.exe"), "utf8"), "offline sentinel");
    assert.equal(fs.existsSync(result.lock), false);
    assert.doesNotMatch(result.output, /listening on/);
  });

  for (const upgrade of ["resume", "corrupt"]) await check(`CLI verifies resumed bytes: ${upgrade}`, async () => {
    const result = await cli(`cli-${upgrade}`, { bundled: true, upgrade });
    assert.equal(result.code, upgrade === "resume" ? 0 : 1, result.output);
    assert.match(result.output, /resuming runtime download at 32/);
    if (upgrade === "corrupt") assert.match(result.output, /sha256 mismatch/);
    assert.equal(JSON.parse(fs.readFileSync(result.manifest, "utf8")).tag, upgrade === "resume" ? "b2" : "b1");
    assert.ok(!fs.readdirSync(result.runtime).some(file => file.endsWith(".part")));
  });

  await check("CLI retries a transient release lookup before staging and publishing", async () => {
    const result = await cli("reset-discovery", { bundled: true, upgrade: "reset" });
    assert.equal(result.code, 0, result.output);
    assert.equal(JSON.parse(fs.readFileSync(result.manifest, "utf8")).tag, "b2", result.output);
    assert.match(result.output, /ECONNRESET/);
  });

  for (const mode of ["reset", "rate-limit", "certificate", "abort", "timeout", "expand", "invalid"]) {
    await check(`release discovery: ${mode}`, async () => {
      let clock = 0;
      const controller = new AbortController();
      const sizes = [];
      const signals = [];
      const state = context({ RUNTIME: { tag: "b1" }, controller, preparationDeadline: 120000,
        Date: { now: () => clock }, delay: async ms => { clock += ms; },
        fetch: async (url, { signal }) => {
          sizes.push(new URL(url).searchParams.get("per_page")); signals.push(signal);
          if (mode === "expand") return Response.json([{ tag_name: sizes.length === 1 ? "other" : "b1" }]);
          if (mode === "rate-limit") return new Response(null, { status: 429, headers: { "Retry-After": "60" } });
          if (mode === "invalid") return new Response("bad json");
          if (mode === "abort") controller.abort();
          if (mode === "timeout") clock = 10001;
          throw new TypeError("fetch failed", {cause: {code: mode === "certificate" ? "CERT_HAS_EXPIRED" : "ECONNRESET"}});
        } });
      vm.runInContext(alignmentSource, state);
      const run = vm.runInContext("applyLatestNightly(controller.signal)", state);
      if (mode === "expand") await run; else await assert.rejects(run);
      assert.deepEqual(sizes, mode === "expand" ? ["3", "30"] : mode === "reset" ? ["3", "3"] : ["3"]);
      assert.equal(new Set(signals).size, 1);
      assert.equal(state.RUNTIME.tag, "b1");
    });
  }

  await check("verified upgrade publishes only after extraction", async () => {
    const result = await cli("upgrade", { bundled: true, upgrade: true });
    assert.equal(result.code, 0, result.output);
    assert.match(result.output, /runtime ready: .*llama-b2-win-vulkan-x64[\s\S]*runtime.json now pins b2/);
    assert.equal(JSON.parse(fs.readFileSync(result.manifest, "utf8")).tag, "b2");
    assert.ok(fs.existsSync(path.join(result.runtime, "llama-b2-win-vulkan-x64", "llama-server.exe")));
  });

  await check("failed manifest replacement keeps the pinned runtime despite full retention history", async () => {
    const result = await cli("blocked-publish", { bundled: true, upgrade: true, retention: true, failPublish: true });
    assert.equal(result.code, 1, result.output);
    assert.match(result.output, /controlled manifest failure/);
    assert.equal(fs.readFileSync(result.manifest, "utf8"), result.before);
    assert.ok(fs.existsSync(path.join(result.runtime, "llama-b1-win-vulkan-x64", "llama-server.exe")), result.output);
    assert.equal(fs.existsSync(result.lock), false);
  });

  await check("successful manifest replacement precedes version cleanup", async () => {
    const result = await cli("retention-publish", { bundled: true, upgrade: true, retention: true });
    assert.equal(result.code, 0, result.output);
    assert.match(result.output, /runtime.json now pins b2[\s\S]*runtime retention: removed llama-b1/);
  });

  await check("CLI successful automatic preparation never starts inference", async () => {
    const result = await cli("installed", { installed: true });
    assert.equal(result.code, 0, result.output);
    assert.match(result.output, /runtime ready \(ensure mode\)/);
    assert.doesNotMatch(result.output, /UNEXPECTED_SUBPROCESS|listening on/);
    assert.equal(fs.existsSync(result.lock), false);
  });

  await check("failed latest download preserves original manifest and installed fallback", async () => {
    const result = await cli("latest-download-failure", { installed: true, latestDownloadFailure: true });
    assert.equal(result.code, 1, result.output);
    assert.doesNotMatch(result.output, /runtime.json now pins b2/);
    assert.match(result.output, /runtime download failed.*curl exit 56/);
    assert.equal(fs.readFileSync(result.manifest, "utf8"), result.before);
    assert.equal(JSON.parse(fs.readFileSync(result.manifest, "utf8")).tag, "b1");
    assert.ok(fs.existsSync(path.join(result.runtime, "llama-b1-win-cpu-x64", "llama-server.exe")));
    assert.equal(fs.existsSync(result.lock), false);
  });

  await check("forced exit during asset fetch leaves the original manifest intact", async () => {
    const result = await cli("interrupted-alignment", { installed: true, interruptedAlignment: true, latestDownloadFailure: true });
    assert.notEqual(result.code, 0, result.output);
    assert.match(result.output, /downloading runtime llama-b2/);
    assert.equal(fs.readFileSync(result.manifest, "utf8"), result.before);
    const store = new RuntimeRetention(result.runtime, "cpu");
    await store.locked(async () => {}, { wait: false });
    assert.equal(fs.existsSync(result.lock), false);
  });

  await check("CLI exhausted automatic budget exits and cleans its staging and lock", async () => {
    const result = await cli("expired", { expired: true });
    assert.equal(result.code, 1, result.output);
    assert.match(result.output, /Automatic runtime preparation timed out/);
    assert.doesNotMatch(result.output, /UNEXPECTED_SUBPROCESS|listening on/);
    assert.equal(fs.existsSync(result.lock), false);
    assert.deepEqual(fs.readdirSync(result.runtime), [".retention"]);
  });

  await check("explicit preparation retains its existing download timeout policy", async () => {
    const dest = path.join(root, "explicit.part");
    let timeout;
    const state = context({ config: { automaticEnsure: false }, preparationDeadline: undefined,
      fetch: async () => { throw new Error("controlled fetch failure"); },
      spawnSync: (_command, _args, options) => { timeout = options.timeout; fs.writeFileSync(dest, "download"); return { status: 0 }; } });
    vm.runInContext(downloadSource, state);
    await vm.runInContext(`downloadTo('https://example.invalid/runtime.zip', ${JSON.stringify(dest)})`, state);
    assert.equal(timeout, undefined);
  });
} finally { fs.rmSync(root, { recursive: true, force: true }); }
console.log(`runtime preparation: ${passed} passed, ${failed} failed`);
if (failed) process.exitCode = 1;

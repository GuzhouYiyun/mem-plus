// node qa/probes/probe-installer-upgrade.mjs [--runtime <node-or-bun-executable>]
// Exercises the actual installer helper, native rename and an independent reader.
// Only temporary fixtures are touched; no installer, service or real model runs.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, readdir, rm, stat, symlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Worker } from "node:worker_threads";

const runtimeIndex = process.argv.indexOf("--runtime");
const runtime = runtimeIndex < 0 ? process.execPath : process.argv[runtimeIndex + 1];
assert.ok(runtime, "--runtime needs an executable");
const helper = fileURLToPath(new URL("../../installer/nsis/sync-payload.mjs", import.meta.url));
const scratch = path.join(tmpdir(), "opencode");
await mkdir(scratch, { recursive: true });
const root = await mkdtemp(path.join(scratch, "installer-upgrade-"));
const digest = bytes => createHash("sha256").update(bytes).digest("hex");
const entryPath = "plugin/src/index.ts";
const oldEntry = `export default { id: "old" };\n/*${"old".repeat(8192)}*/\n`;
const newEntry = `export default { id: "new" };\n/*${"new".repeat(16384)}*/\n`;
let passed = 0, failed = 0, sequence = 0;

async function bounded(promise, ms = 10_000) {
  let timer;
  try { return await Promise.race([promise, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error("isolated upgrade probe timed out")), ms); })]); }
  finally { clearTimeout(timer); }
}

async function put(rootDir, relative, content) {
  const file = path.join(rootDir, relative);
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, content);
}

async function fixture() {
  const dir = path.join(root, String(++sequence));
  const source = path.join(dir, "source"), target = path.join(dir, "target");
  const files = new Map([
    ["index.ts", 'export { default } from "./plugin/src/index.js";\n'],
    [entryPath, newEntry],
    ["unchanged.txt", "identical payload\n"],
    ["plugin/src/new.ts", "export const introduced = true;\n"],
  ]);
  for (const [relative, content] of files) await put(source, relative, content);
  for (const [relative, content] of files) {
    if (relative !== "plugin/src/new.ts") await put(target, relative, relative === entryPath ? oldEntry : content);
  }
  await put(target, "obsolete.js", "old owned module\n");
  await put(target, "models/user.keep", "user model sentinel\n");
  await put(target, "user-note.md", "user note sentinel\n");
  const oldFiles = ["index.ts", entryPath, "unchanged.txt", "obsolete.js"];
  await put(target, ".mem-plus-payload-files.txt", oldFiles.join("\n") + "\n");
  await put(target, ".mem-plus-payload-dirs.txt", "plugin/src\nplugin\n");
  const hashes = path.join(dir, "hashes.txt"), dirs = path.join(dir, "dirs.txt");
  await writeFile(hashes, [...files].map(([name, content]) => `${name}|${digest(content)}`).join("\n") + "\n");
  await writeFile(dirs, "plugin/src\nplugin\n");
  return { dir, source, target, files, hashes, dirs };
}

async function execute(f) {
  const child = spawn(runtime, [helper, "--target", f.target, "--source", f.source, "--hashes", f.hashes, "--new-dirs", f.dirs],
    { windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
  let output = "";
  child.stdout.on("data", bytes => { output += bytes; });
  child.stderr.on("data", bytes => { output += bytes; });
  try {
    const [code] = await bounded(once(child, "exit"));
    return { code, output };
  } finally { if (child.exitCode === null) child.kill(); }
}

async function check(name, action) {
  try { await action(await fixture()); passed++; console.log(`PASS ${name}`); }
  catch (error) { failed++; console.error(`FAIL ${name}:`, error); }
}

async function oldFilesIntact(f) {
  assert.equal(await readFile(path.join(f.target, entryPath), "utf8"), oldEntry);
  assert.equal(await readFile(path.join(f.target, "obsolete.js"), "utf8"), "old owned module\n");
}

async function reader(file, permitted) {
  const worker = new Worker(`
    const { parentPort, workerData } = require("node:worker_threads");
    const fs = require("node:fs");
    const { createHash } = require("node:crypto");
    let reads = 0; const errors = [];
    const inspect = () => {
      try {
        const hash = createHash("sha256").update(fs.readFileSync(workerData.file)).digest("hex");
        reads++;
        if (!workerData.permitted.includes(hash) && errors.length < 10) errors.push("partial or unexpected payload");
      } catch (error) { if (errors.length < 10) errors.push(error.code); }
    };
    inspect();
    const timer = setInterval(inspect, 1);
    parentPort.on("message", () => { clearInterval(timer); inspect(); parentPort.postMessage({ reads, errors }); parentPort.close(); });
    parentPort.postMessage("ready");
  `, { eval: true, workerData: { file, permitted } });
  assert.equal((await bounded(once(worker, "message")))[0], "ready");
  return {
    async stop() { const result = bounded(once(worker, "message")); worker.postMessage("stop"); return (await result)[0]; },
    async dispose() { await worker.terminate(); },
  };
}

try {
  await check("fresh installation publishes every verified payload file", async f => {
    await rm(f.target, { recursive: true, force: true });
    const result = await execute(f); assert.equal(result.code, 0, result.output);
    for (const [name, content] of f.files) assert.equal(await readFile(path.join(f.target, name), "utf8"), content);
  });

  await check("upgrade replaces changed files and adds newly required modules", async f => {
    const result = await execute(f); assert.equal(result.code, 0, result.output);
    for (const [name, content] of f.files) assert.equal(await readFile(path.join(f.target, name), "utf8"), content);
  });

  await check("an independent reader sees only complete old or new entrypoints", async f => {
    const monitor = await reader(path.join(f.target, entryPath), [digest(oldEntry), digest(newEntry)]);
    try {
      const result = await execute(f); assert.equal(result.code, 0, result.output);
      const reads = await monitor.stop();
      assert.ok(reads.reads > 1); assert.deepEqual(reads.errors, []);
    } finally { await monitor.dispose(); }
  });

  await check("unchanged files retain their filesystem timestamps", async f => {
    const file = path.join(f.target, "unchanged.txt");
    await utimes(file, 1_000_000, 1_000_000);
    const before = await stat(file);
    assert.equal((await execute(f)).code, 0);
    assert.equal((await stat(file)).mtimeMs, before.mtimeMs);
  });

  await check("obsolete owned modules are removed and user files remain", async f => {
    assert.equal((await execute(f)).code, 0);
    await assert.rejects(stat(path.join(f.target, "obsolete.js")), { code: "ENOENT" });
    assert.equal(await readFile(path.join(f.target, "models/user.keep"), "utf8"), "user model sentinel\n");
    assert.equal(await readFile(path.join(f.target, "user-note.md"), "utf8"), "user note sentinel\n");
  });

  await check("invalid incoming hashes fail before old files are changed or removed", async f => {
    await put(f.source, "plugin/src/new.ts", "corrupt incoming asset\n");
    assert.notEqual((await execute(f)).code, 0);
    await oldFilesIntact(f);
  });

  await check("missing incoming files fail before old files are changed or removed", async f => {
    await rm(path.join(f.source, "plugin/src/new.ts"));
    assert.notEqual((await execute(f)).code, 0);
    await oldFilesIntact(f);
  });

  await check("a nonempty user directory blocks publication without removing old modules", async f => {
    await put(f.target, "plugin/src/new.ts/user.keep", "unowned child\n");
    assert.notEqual((await execute(f)).code, 0);
    await oldFilesIntact(f);
    assert.equal(await readFile(path.join(f.target, "plugin/src/new.ts/user.keep"), "utf8"), "unowned child\n");
  });

  await check("an empty owned directory can become a payload file", async f => {
    await mkdir(path.join(f.target, "plugin/src/new.ts"));
    await writeFile(path.join(f.target, ".mem-plus-payload-dirs.txt"), "plugin/src/new.ts\nplugin/src\nplugin\n");
    const result = await execute(f); assert.equal(result.code, 0, result.output);
    assert.equal(await readFile(path.join(f.target, "plugin/src/new.ts"), "utf8"), f.files.get("plugin/src/new.ts"));
  });

  await check("an owned file can become a directory without touching user siblings", async f => {
    await put(f.target, "converted", "old owned file\n");
    await writeFile(path.join(f.target, ".mem-plus-payload-files.txt"), "index.ts\nplugin/src/index.ts\nunchanged.txt\nobsolete.js\nconverted\n");
    await put(f.source, "converted/child.js", "export const child = true;\n");
    await writeFile(f.hashes, await readFile(f.hashes, "utf8") + `converted/child.js|${digest("export const child = true;\n")}\n`);
    await writeFile(f.dirs, "plugin/src\nplugin\nconverted\n");
    const result = await execute(f); assert.equal(result.code, 0, result.output);
    assert.equal(await readFile(path.join(f.target, "converted/child.js"), "utf8"), "export const child = true;\n");
  });

  await check("target junctions cannot redirect publication outside the install tree", async f => {
    const outside = path.join(f.dir, "outside");
    await put(outside, "src/index.ts", "outside sentinel\n");
    await rm(path.join(f.target, "plugin"), { recursive: true, force: true });
    await symlink(outside, path.join(f.target, "plugin"), process.platform === "win32" ? "junction" : "dir");
    assert.notEqual((await execute(f)).code, 0);
    assert.equal(await readFile(path.join(outside, "src/index.ts"), "utf8"), "outside sentinel\n");
    assert.equal(await readFile(path.join(f.target, "obsolete.js"), "utf8"), "old owned module\n");
  });

  await check("incoming junctions are refused before publication", async f => {
    const outside = path.join(f.dir, "outside");
    await put(outside, "src/index.ts", newEntry);
    await put(outside, "src/new.ts", f.files.get("plugin/src/new.ts"));
    await rm(path.join(f.source, "plugin"), { recursive: true, force: true });
    await symlink(outside, path.join(f.source, "plugin"), process.platform === "win32" ? "junction" : "dir");
    assert.notEqual((await execute(f)).code, 0);
    await oldFilesIntact(f);
  });

  await check("path traversal in a new manifest cannot change the old installation", async f => {
    await writeFile(f.hashes, `../outside.txt|${digest("outside")}\n`);
    assert.notEqual((await execute(f)).code, 0);
    await oldFilesIntact(f);
  });

  if (process.platform === "win32") {
    await check("case-only manifest spelling never deletes a replacement", async f => {
      await writeFile(path.join(f.target, ".mem-plus-payload-files.txt"), "INDEX.TS\nPLUGIN/SRC/INDEX.TS\nunchanged.txt\nobsolete.js\n");
      const result = await execute(f); assert.equal(result.code, 0, result.output);
      assert.equal(await readFile(path.join(f.target, entryPath), "utf8"), newEntry);
    });

    await check("colliding Windows payload paths are refused before mutation", async f => {
      await writeFile(f.hashes, await readFile(f.hashes, "utf8") + `INDEX.TS|${digest(f.files.get("index.ts"))}\n`);
      assert.notEqual((await execute(f)).code, 0);
      await oldFilesIntact(f);
    });

    await check("a native Windows sharing lock preserves the old file and removes temporary files", async f => {
      const file = path.join(f.target, entryPath).replaceAll("'", "''");
      const locker = spawn("pwsh", ["-NoProfile", "-NonInteractive", "-Command",
        `$s=[IO.File]::Open('${file}',[IO.FileMode]::Open,[IO.FileAccess]::Read,[IO.FileShare]::Read); try { [Console]::WriteLine('locked'); [Console]::Out.Flush(); [Console]::ReadLine() | Out-Null } finally { $s.Dispose() }`],
      { windowsHide: true, stdio: ["pipe", "pipe", "pipe"] });
      try {
        const [ready] = await bounded(once(locker.stdout, "data")); assert.match(ready.toString(), /locked/);
        const result = await execute(f); assert.notEqual(result.code, 0, result.output);
        await oldFilesIntact(f);
        const files = await readdir(f.target, { recursive: true });
        assert.equal(files.filter(name => /\.mem-plus-update-.*\.tmp$/.test(name)).length, 0);
      } finally {
        const exited = once(locker, "exit"); locker.stdin.end("\n");
        try { await bounded(exited); } finally { if (locker.exitCode === null) locker.kill(); }
      }
    });
  }
} finally { await rm(root, { recursive: true, force: true }); }

console.log(`installer upgrade: ${passed} passed, ${failed} failed`);
if (failed) process.exitCode = 1;

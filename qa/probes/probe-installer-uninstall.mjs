// node qa/probes/probe-installer-uninstall.mjs [--keep]
// Compile the production uninstall section and support functions into an isolated
// NSIS harness. Registry keys, shortcuts, host commands, data and native libraries
// belong to each fixture. No real OpenCode process or user memory is touched.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { fileURLToPath } from "node:url";

assert.equal(process.platform, "win32", "NSIS uninstall probe requires Windows");
const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const tempRoot = path.join(os.tmpdir(), "opencode");
fs.mkdirSync(tempRoot, { recursive: true });
const root = fs.mkdtempSync(path.join(tempRoot, "installer-uninstall-"));
const compiler = ["C:/Program Files (x86)/NSIS/makensis.exe", "C:/Program Files/NSIS/makensis.exe"].find(fs.existsSync);
assert.ok(compiler, "NSIS compiler not found");
const source = fs.readFileSync(path.join(repo, "installer/nsis/installer.nsi"), "utf8");
const section = source.match(/^Section "Uninstall"\r?\n[\s\S]*?^SectionEnd\r?$/m)?.[0];
assert.ok(section, "production uninstall section not found");
const supportPath = path.join(repo, "installer/nsis/uninstall-support.nsh");
const support = fs.existsSync(supportPath) ? fs.readFileSync(supportPath, "utf8") : "";
const variables = [...source.matchAll(/^Var [A-Za-z0-9_.]+\r?$/gm)].map(match => match[0]).join("\n");
const pwsh = path.join(process.env.ProgramFiles, "PowerShell/7/pwsh.exe");
const reg = path.join(process.env.SystemRoot, "System32/reg.exe");
const nsisText = value => value.replaceAll("$", "$$").replaceAll('"', '$\\"');
let passed = 0, failed = 0, sequence = 0;
const fixturePaths = [];

async function bounded(promise, stage, ms = 10_000) {
  let timer;
  try { return await Promise.race([promise, new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`native lock fixture ${stage} timed out after ${ms}ms`)), ms);
  })]); }
  finally { clearTimeout(timer); }
}
function put(filename, content) { fs.mkdirSync(path.dirname(filename), { recursive: true }); fs.writeFileSync(filename, content); }
function run(exe, args, options = {}) {
  const result = spawnSync(exe, args, { encoding: "utf8", windowsHide: true, timeout: 30_000, ...options });
  assert.equal(result.error, undefined, String(result.error));
  return result;
}
function registry(key, name) { return run(reg, ["query", `HKCU\\${key}`, "/v", name, "/reg:32"]); }

async function fixture(options = {}) {
  const dir = path.join(root, String(++sequence));
  const target = path.join(dir, "config/plugins/mem-plus");
  const stateRoot = path.join(dir, "data with spaces/记忆/mem-plus");
  const key = `Software\\mem-plus-uninstall-probe\\${path.basename(root)}\\${sequence}`;
  const uninstallKey = `${key}\\Uninstall`;
  const calls = path.join(dir, "calls.jsonl"), shims = path.join(dir, "shims");
  const stop = path.join(dir, "release"), released = path.join(dir, "released");
  fixturePaths.push({ dir, key });
  fs.mkdirSync(shims, { recursive: true });
  for (const [relative, text] of [
    ["package.json", '{"name":"mem-plus"}'], ["index.ts", "export default {};"],
    ["plugin/src/index.ts", "export default {};"], ["models/user.gguf", "model"],
    ["workspace/memory/old.md", "legacy memory"], ["config.jsonc", "{}"], ["user-note.txt", "keep me"],
  ]) put(path.join(target, relative), text);
  put(path.join(stateRoot, "workspace/memory/new.md"), "current memory");
  put(path.join(stateRoot, "runtime/engine.keep"), "runtime");
  put(path.join(target, ".mem-plus-uninstall.ini"), Buffer.from(`\uFEFF[mem-plus]\r\nProduct=mem-plus\r\nInstallDir=${target}\r\nStateRoot=${stateRoot}\r\n`, "utf16le"));
  const native = path.join(target, "node_modules/native/locked.node");
  fs.mkdirSync(path.dirname(native), { recursive: true });
  fs.copyFileSync(path.join(process.env.SystemRoot, "System32/version.dll"), native);
  const rewritten = text => text.replaceAll('HKCU "Software\\mem-plus"', `HKCU "${key}"`)
    .replaceAll('HKCU "Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\mem-plus"', `HKCU "${uninstallKey}"`)
    .replaceAll('$SMPROGRAMS\\mem-plus', '$INSTDIR\\probe-shortcuts');
  put(path.join(dir, "uninstall-support.nsh"), rewritten(support));
  const payload = ["index.ts", "plugin/src/index.ts", "package.json"];
  const removes = payload.map(name => `Delete "$INSTDIR\\${name.replaceAll("/", "\\")}"`).join("\n") + '\nRMDir "$INSTDIR\\plugin\\src"\nRMDir "$INSTDIR\\plugin"';
  const checks = payload.map(name => `IfFileExists "$INSTDIR\\${name.replaceAll("/", "\\")}" 0 +2\nStrCpy $UninstallError "$INSTDIR\\${name.replaceAll("/", "\\")}"`).join("\n");
  put(path.join(dir, "payload-manifest.nsh"), support
    ? `!macro MemPlusRemovePayload\n${removes}\n!macroend\n!macro MemPlusCheckPayload\n${checks}\n!macroend\n`
    : removes);
  const exe = path.join(dir, "setup.exe"), nsi = path.join(dir, "probe.nsi");
  const pages = support ? "!insertmacro MUI_UNPAGE_CONFIRM\nUninstPage custom un.MemoryOptionsCreate un.MemoryOptionsLeave\n!insertmacro MUI_UNPAGE_INSTFILES" : "UninstPage uninstConfirm\nUninstPage instfiles";
  put(nsi, `Unicode true\n!include "MUI2.nsh"\n!include "FileFunc.nsh"\n!include "LogicLib.nsh"\n!include "nsDialogs.nsh"\nName "mem-plus isolated uninstall probe"\nOutFile "${nsisText(exe)}"\nInstallDir "${nsisText(target)}"\nRequestExecutionLevel user\nSilentInstall silent\n${variables}\n${pages}\n!insertmacro MUI_LANGUAGE "SimpChinese"\nSection\nSetOutPath "$INSTDIR"\nWriteRegStr HKCU "${key}" "InstallDir" "$INSTDIR"\nWriteRegStr HKCU "${key}" "StateRoot" "${nsisText(stateRoot)}"\nWriteRegStr HKCU "${uninstallKey}" "InstallLocation" "$INSTDIR"\nWriteUninstaller "$INSTDIR\\Uninstall.exe"\nSectionEnd\n${support ? '!include "uninstall-support.nsh"\n' : ""}${rewritten(section)}\n`);
  const built = run(compiler, ["/INPUTCHARSET", "UTF8", nsi]);
  assert.equal(built.status, 0, built.stdout + built.stderr);
  const shimConfig = path.join(shims, "config.json");
  put(shimConfig, JSON.stringify({ calls, stop, released, target, active: !!options.active, restartFails: !!options.restartFails }));
  put(path.join(shims, "shim.cjs"), `const fs=require("node:fs");const c=JSON.parse(fs.readFileSync(process.argv[2],"utf8"));const args=process.argv.slice(3);fs.appendFileSync(c.calls,JSON.stringify({args,entryExists:fs.existsSync(c.target+"/index.ts"),packageExists:fs.existsSync(c.target+"/package.json")})+"\\n");if(args.join(" ")==="service status")process.exit(c.active?0:1);if(args.join(" ")==="service restart"){if(c.restartFails)process.exit(7);fs.writeFileSync(c.stop,"release");const end=Date.now()+5000;const t=setInterval(()=>{if(fs.existsSync(c.released)){clearInterval(t);process.exit(0)}if(Date.now()>end){clearInterval(t);process.exit(8)}},20)}else process.exit(99);`);
  put(path.join(shims, "opencode.cmd"), `@echo off\r\n"${process.execPath}" "%~dp0shim.cjs" "%~dp0config.json" %*\r\n`);
  const env = { ...process.env, TEMP: dir, TMP: dir, XDG_CONFIG_HOME: path.join(dir, "changed-environment") };
  for (const name of Object.keys(env)) if (name.toLowerCase() === "path") delete env[name];
  env.PATH = `${shims};${process.env.SystemRoot}\\System32`;
  assert.equal(run(path.join(process.env.SystemRoot, "System32/cmd.exe"), ["/d", "/c", "opencode service status"], { env }).status, options.active ? 0 : 1);
  fs.rmSync(calls, { force: true });
  assert.equal(run(exe, ["/S", `/D=${target}`], { env }).status, 0);
  return { dir, target, stateRoot, key, uninstallKey, native, env, stop, released, shimConfig,
    calls: () => fs.existsSync(calls) ? fs.readFileSync(calls, "utf8").trim().split(/\r?\n/).filter(Boolean).map(line => JSON.parse(line)) : [],
    uninstall: (args = []) => run(path.join(target, "Uninstall.exe"), ["/S", ...args, `_?=${target}`], { env }).status };
}

async function lockNative(f) {
  const script = path.join(f.dir, "hold-native.ps1");
  put(script, `Add-Type -TypeDefinition 'using System; using System.Runtime.InteropServices; public static class Native { [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)] public static extern IntPtr LoadLibrary(string path); [DllImport("kernel32.dll")] public static extern bool FreeLibrary(IntPtr handle); }'\n$handle=[Native]::LoadLibrary('${f.native.replaceAll("'", "''")}')\nif($handle -eq [IntPtr]::Zero){throw 'LoadLibrary failed'}\ntry { [Console]::WriteLine('loaded'); [Console]::Out.Flush(); while(-not [IO.File]::Exists('${f.stop.replaceAll("'", "''")}')){Start-Sleep -Milliseconds 20} } finally { [Native]::FreeLibrary($handle) | Out-Null; [IO.File]::WriteAllText('${f.released.replaceAll("'", "''")}','released') }\n`);
  const child = spawn(pwsh, ["-NoProfile", "-NonInteractive", "-File", script], { windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
  const exited = once(child, "exit");
  let detail = "";
  child.stderr.on("data", chunk => { detail = (detail + chunk).slice(-1000); });
  try {
    // PowerShell startup and Add-Type compilation can exceed 10 s before the
    // uninstaller even runs. Keep the release and uninstaller deadlines separate.
    // The interpreter can also spend over 11 s exiting after FreeLibrary.
    const [ready] = await bounded(Promise.race([
      once(child.stdout, "data"),
      exited.then(([code]) => { throw new Error(`native lock fixture exited before loading (${code}): ${detail}`); }),
    ]), "startup", 45_000);
    assert.match(String(ready), /loaded/);
    assert.throws(() => fs.unlinkSync(f.native), /EPERM|EBUSY|EACCES/, "native image must actually block deletion");
    return { async close() {
      try {
        const requested = Date.now();
        put(f.stop, "release");
        const [code] = await bounded(exited, "process exit", 45_000);
        assert.equal(code, 0, detail);
        assert.ok(fs.existsSync(f.released), "fixture did not confirm library release");
        // A successful simulated restart may already have released the library.
        const released = fs.statSync(f.released).mtimeMs;
        assert.ok(released - requested < 10_000, "native library release took 10 s or more");
      } finally {
        if (child.exitCode === null && child.kill()) await bounded(exited, "termination");
      }
    } };
  } catch (error) {
    if (child.pid && child.exitCode === null && child.kill()) await bounded(exited, "termination");
    throw error;
  }
}

async function check(name, action, options) {
  let f;
  try { f = await fixture(options); await action(f); passed++; console.log(`PASS ${name}`); }
  catch (error) { failed++; console.error(`FAIL ${name}:`, error); }
  finally { if (f) run(reg, ["delete", `HKCU\\${f.key}`, "/f", "/reg:32"]); }
}

async function checkStateRoots() {
  const resolve = source.match(/^Function ResolveStateDir\r?\n[\s\S]*?^FunctionEnd\r?$/m)?.[0];
  assert.ok(resolve, "production data root resolver not found");
  const dir = path.join(root, "state-roots"); fs.mkdirSync(dir);
  const shims = path.join(dir, "shims"); fs.mkdirSync(shims);
  put(path.join(shims, "opencode.cmd"), "@exit /b 97\r\n");
  const exe = path.join(dir, "probe.exe"), nsi = path.join(dir, "probe.nsi"), result = path.join(dir, "result.txt");
  put(nsi, `Unicode true\n!include "LogicLib.nsh"\nName "mem-plus isolated state resolver"\nOutFile "${nsisText(exe)}"\nRequestExecutionLevel user\nSilentInstall silent\nVar StateRoot\nSection\nCall ResolveStateDir\nFileOpen $0 "${nsisText(result)}" w\nFileWriteUTF16LE $0 "$StateRoot"\nFileClose $0\nSectionEnd\n${resolve}\n`);
  const built = run(compiler, ["/INPUTCHARSET", "UTF8", nsi]); assert.equal(built.status, 0, built.stdout + built.stderr);
  const missingXdg = path.join(dir, "missing 记忆 root");
  for (const [name, xdg, expected] of [
    ["clean data root resolves before its directory exists", missingXdg, path.join(missingXdg, "opencode/mem-plus")],
    ["uninstall data root is independent of OPENCODE_CONFIG_DIR", path.join(dir, "other-xdg"), path.join(dir, "other-xdg/opencode/mem-plus")],
    ["trailing XDG separator resolves without a duplicate path segment", `${path.join(dir, "trailing-xdg")}${path.sep}`, path.join(dir, "trailing-xdg/opencode/mem-plus")],
    ["default data root uses the profile without creating user directories", undefined, path.join(os.homedir(), ".config/opencode/mem-plus")],
    ["UNC data root resolves without accessing a network share", "\\\\mem-plus-fixture.invalid\\memory", "\\\\mem-plus-fixture.invalid\\memory\\opencode\\mem-plus"],
    ["drive-relative data roots are rejected", "C:relative-data", ""],
    ["ordinary relative data roots are rejected", "relative-data", ""],
  ]) {
    try {
      const env = { ...process.env, OPENCODE_CONFIG_DIR: path.join(dir, "unrelated-discovery") };
      for (const key of Object.keys(env)) if (key.toUpperCase() === "XDG_CONFIG_HOME") delete env[key];
      for (const key of Object.keys(env)) if (key.toLowerCase() === "path") delete env[key];
      env.PATH = `${shims};${process.env.SystemRoot}\\System32`;
      if (xdg !== undefined) env.XDG_CONFIG_HOME = xdg;
      assert.equal(run(exe, ["/S"], { env }).status, 0);
      const actual = fs.readFileSync(result, "utf16le").replace(/^\uFEFF/, "");
      assert.equal(actual, expected);
      assert.equal(fs.existsSync(missingXdg), false);
      passed++; console.log(`PASS ${name}`);
    } catch (error) { failed++; console.error(`FAIL ${name}:`, error); }
  }
}

try {
  await checkStateRoots();
  await check("default uninstall preserves current and legacy memory, models and unrelated files", async f => {
    assert.equal(f.uninstall(), 0);
    assert.equal(fs.existsSync(f.native), false);
    assert.equal(fs.readFileSync(path.join(f.stateRoot, "workspace/memory/new.md"), "utf8"), "current memory");
    assert.equal(fs.readFileSync(path.join(f.target, "workspace/memory/old.md"), "utf8"), "legacy memory");
    assert.equal(fs.readFileSync(path.join(f.target, "models/user.gguf"), "utf8"), "model");
    assert.equal(fs.readFileSync(path.join(f.target, "user-note.txt"), "utf8"), "keep me");
  });
  await check("loaded native image is released after entry removal and deleted on retry", async f => {
    const holder = await lockNative(f);
    try {
      assert.equal(f.uninstall(), 0);
      assert.equal(fs.existsSync(f.native), false);
      const restart = f.calls().find(call => call.args.join(" ") === "service restart");
      assert.ok(restart); assert.equal(restart.entryExists, false); assert.equal(restart.packageExists, false);
    } finally { await holder.close(); }
  }, { active: true });
  await check("a locked native image with failed host release reports failure and keeps uninstall registration", async f => {
    const holder = await lockNative(f);
    try {
      assert.notEqual(f.uninstall(), 0);
      assert.equal(fs.existsSync(f.native), true);
      assert.equal(fs.existsSync(path.join(f.target, "Uninstall.exe")), true);
      assert.equal(registry(f.key, "InstallDir").status, 0);
    } finally { await holder.close(); }
  }, { active: true, restartFails: true });
  await check("failed uninstall remains retryable after its package.json has been removed", async f => {
    const holder = await lockNative(f);
    try { assert.notEqual(f.uninstall(), 0); }
    finally { await holder.close(); }
    const config = JSON.parse(fs.readFileSync(f.shimConfig, "utf8")); config.active = false;
    fs.writeFileSync(f.shimConfig, JSON.stringify(config));
    assert.equal(f.uninstall(), 0);
    assert.equal(fs.existsSync(f.native), false);
    assert.notEqual(registry(f.key, "InstallDir").status, 0);
  }, { active: true, restartFails: true });
  await check("explicit data removal deletes saved data and recognized legacy data while preserving unrelated files", async f => {
    assert.equal(f.uninstall(["/PURGEDATA=1"]), 0);
    assert.equal(fs.existsSync(f.stateRoot), false);
    for (const relative of ["workspace", "models", "config.jsonc"]) assert.equal(fs.existsSync(path.join(f.target, relative)), false, relative);
    assert.equal(fs.readFileSync(path.join(f.target, "user-note.txt"), "utf8"), "keep me");
  });
  await check("purge trusts the registered install-time root, not a sidecar path", async f => {
    const otherRoot = path.join(f.dir, "other-xdg", "opencode", "mem-plus");
    put(path.join(otherRoot, "workspace/memory/keep.md"), "leave unrelated root");
    const sidecar = path.join(f.target, ".mem-plus-uninstall.ini");
    const conflicting = `[mem-plus]\r\nProduct=mem-plus\r\nInstallDir=${f.target}\r\nStateRoot=${otherRoot}\r\n`;
    put(sidecar, Buffer.from(`\uFEFF${conflicting}`, "utf16le"));
    assert.equal(f.uninstall(["/PURGEDATA=1"]), 0);
    assert.equal(fs.existsSync(f.stateRoot), false);
    assert.equal(fs.readFileSync(path.join(otherRoot, "workspace/memory/keep.md"), "utf8"), "leave unrelated root");
  });
  await check("purge never follows a junction inside the data directory", async f => {
    const outside = path.join(f.dir, "outside"); put(path.join(outside, "keep.txt"), "outside");
    fs.symlinkSync(outside, path.join(f.stateRoot, "linked"), "junction");
    assert.equal(f.uninstall(["/PURGEDATA=1"]), 0);
    assert.equal(fs.readFileSync(path.join(outside, "keep.txt"), "utf8"), "outside");
    assert.equal(fs.existsSync(f.stateRoot), false);
  });
  await check("a redirected data root fails without removing outside data", async f => {
    const outside = path.join(f.dir, "outside");
    fs.renameSync(f.stateRoot, outside); fs.symlinkSync(outside, f.stateRoot, "junction");
    assert.notEqual(f.uninstall(["/PURGEDATA=1"]), 0);
    assert.equal(fs.readFileSync(path.join(outside, "workspace/memory/new.md"), "utf8"), "current memory");
  });
  await check("a file at the registered data root is never purged as a directory", async f => {
    fs.rmSync(f.stateRoot, { recursive: true });
    fs.writeFileSync(f.stateRoot, "ordinary user file");
    assert.notEqual(f.uninstall(["/PURGEDATA=1"]), 0);
    assert.equal(fs.readFileSync(f.stateRoot, "utf8"), "ordinary user file");
    assert.equal(fs.existsSync(path.join(f.target, "Uninstall.exe")), true);
  });
  await check("a non-directory ancestor cannot redirect or silently skip the purge", async f => {
    const blocker = path.join(f.dir, "blocker"); fs.writeFileSync(blocker, "not a directory");
    const redirected = path.join(blocker, "child", "mem-plus");
    const added = run(reg, ["add", `HKCU\\${f.key}`, "/v", "StateRoot", "/t", "REG_SZ", "/d", redirected, "/f", "/reg:32"], { env: f.env });
    assert.equal(added.status, 0, added.stdout + added.stderr);
    assert.notEqual(f.uninstall(["/PURGEDATA=1"]), 0);
    assert.equal(fs.readFileSync(blocker, "utf8"), "not a directory");
    assert.equal(fs.readFileSync(path.join(f.stateRoot, "workspace/memory/new.md"), "utf8"), "current memory");
  });
  await check("an unrecognized purge value cannot opt into data removal", async f => {
    assert.notEqual(f.uninstall(["/PURGEDATA=yes"]), 0);
    assert.equal(fs.readFileSync(path.join(f.stateRoot, "workspace/memory/new.md"), "utf8"), "current memory");
  });
  await check("a locked data file reports incomplete deletion and keeps the retry entry", async f => {
    const lockedData = path.join(f.stateRoot, "models/locked.gguf");
    fs.mkdirSync(path.dirname(lockedData), { recursive: true }); fs.copyFileSync(path.join(process.env.SystemRoot, "System32/version.dll"), lockedData);
    const holder = await lockNative({ ...f, native: lockedData });
    try {
      assert.notEqual(f.uninstall(["/PURGEDATA=1"]), 0);
      assert.equal(fs.existsSync(lockedData), true);
      assert.equal(fs.existsSync(path.join(f.target, "Uninstall.exe")), true);
      assert.equal(registry(f.key, "InstallDir").status, 0);
    } finally { await holder.close(); }
    assert.equal(f.uninstall(["/PURGEDATA=1"]), 0);
    assert.equal(fs.existsSync(f.stateRoot), false);
  });
  await check("missing or conflicting install identity cannot authorize a data purge", async f => {
    const sidecar = path.join(f.target, ".mem-plus-uninstall.ini");
    fs.unlinkSync(sidecar);
    assert.notEqual(f.uninstall(["/PURGEDATA=1"]), 0);
    assert.equal(fs.existsSync(path.join(f.target, "package.json")), true);
    assert.equal(fs.readFileSync(path.join(f.stateRoot, "workspace/memory/new.md"), "utf8"), "current memory");
  });
  await check("a data root containing the installation cannot be purged", async f => {
    const containing = path.join(f.dir, "mem-plus");
    fs.mkdirSync(containing);
    const moved = path.join(containing, "plugin");
    fs.renameSync(f.target, moved);
    put(path.join(moved, ".mem-plus-uninstall.ini"), Buffer.from(`\uFEFF[mem-plus]\r\nProduct=mem-plus\r\nInstallDir=${moved}\r\nStateRoot=${containing}\r\n`, "utf16le"));
    const result = run(path.join(moved, "Uninstall.exe"), ["/S", "/PURGEDATA=1", `_?=${moved}`], { env: f.env });
    assert.notEqual(result.status, 0);
    assert.equal(fs.existsSync(path.join(moved, "package.json")), true);
  });
  await check("case-insensitive path aliases cannot place the data root inside the plugin", async f => {
    const nested = path.join(f.target, "extra", "mem-plus");
    put(path.join(nested, "keep.md"), "inside plugin");
    const aliased = path.join(f.target.toUpperCase(), "extra", "mem-plus");
    const updated = run(reg, ["add", `HKCU\\${f.key}`, "/v", "StateRoot", "/t", "REG_SZ", "/d", aliased, "/f", "/reg:32"], { env: f.env });
    assert.equal(updated.status, 0, updated.stdout + updated.stderr);
    assert.notEqual(f.uninstall(["/PURGEDATA=1"]), 0);
    assert.equal(fs.readFileSync(path.join(nested, "keep.md"), "utf8"), "inside plugin");
    assert.equal(fs.existsSync(path.join(f.target, "Uninstall.exe")), true);
  });
  await check("data deletion remains retryable after the state root was removed but a legacy model was locked", async f => {
    const lockedModel = path.join(f.target, "models/locked.gguf");
    fs.copyFileSync(path.join(process.env.SystemRoot, "System32/version.dll"), lockedModel);
    const holder = await lockNative({ ...f, native: lockedModel });
    try {
      assert.notEqual(f.uninstall(["/PURGEDATA=1"]), 0);
      assert.equal(fs.existsSync(f.stateRoot), false);
      assert.equal(fs.existsSync(lockedModel), true);
    } finally { await holder.close(); }
    assert.equal(f.uninstall(["/PURGEDATA=1"]), 0);
    assert.equal(fs.existsSync(path.join(f.target, "models")), false);
  });
  for (const purge of [false, true]) {
    await check(`interactive checkbox ${purge ? "deletes selected" : "preserves default"} data and survives back navigation`, async f => {
      const report = path.join(f.dir, "ui-report.json");
      const args = ["-NoProfile", "-NonInteractive", "-File", path.join(repo, "qa/probes/probe-installer-uninstall-ui.ps1"),
        "-Uninstaller", path.join(f.target, "Uninstall.exe"), "-Target", f.target, "-StateRoot", f.stateRoot, "-Report", report];
      if (purge) args.push("-Purge");
      const result = run(pwsh, args, { env: f.env, timeout: 35_000 });
      assert.equal(result.status, 0, result.stdout + result.stderr);
      const ui = JSON.parse(fs.readFileSync(report, "utf8").replace(/^\uFEFF/, ""));
      assert.equal(ui.DefaultState, 0); assert.equal(ui.SelectedState, Number(purge));
      assert.equal(ui.RestoredState, Number(purge));
      assert.equal(fs.existsSync(f.stateRoot), !purge);
      assert.equal(fs.existsSync(path.join(f.target, "models/user.gguf")), !purge);
      assert.equal(fs.existsSync(path.join(f.target, "Uninstall.exe")), false);
      assert.notEqual(registry(f.key, "InstallDir").status, 0);
    });
  }
  console.log(JSON.stringify({ passed, failed, evidence: process.argv.includes("--keep") ? root : undefined }));
  if (failed) process.exitCode = 1;
} finally {
  for (const fixture of fixturePaths) run(reg, ["delete", `HKCU\\${fixture.key}`, "/f", "/reg:32"]);
  if (process.argv.includes("--keep")) console.log(`Evidence: ${root}`);
  else fs.rmSync(root, { recursive: true, force: true });
}

// node qa/probes/probe-installer-dependencies.mjs
// Compile the unchanged production dependency section into a private harness.
// No registry, shortcuts, real package managers or OpenCode commands.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

assert.equal(process.platform, "win32", "NSIS dependency probe requires Windows");
const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const root = fs.mkdtempSync(path.join(os.tmpdir(), "opencode", "installer-dependencies-"));
const compiler = ["C:/Program Files (x86)/NSIS/makensis.exe", "C:/Program Files/NSIS/makensis.exe"].find(fs.existsSync);
assert.ok(compiler, "NSIS compiler not found");
const source = fs.readFileSync(path.join(repo, "installer/nsis/installer.nsi"), "utf8");
const section = source.match(/^Section "安装依赖" SecDeps\r?\n[\s\S]*?^SectionEnd\r?$/m)?.[0];
assert.ok(section, "production dependency section not found");
let passed = 0;
try {
  for (const [mode, npm, bun, expectedExit, expectedCalls] of [
    ["npm-success", 0, 19, 0, ["npm"]],
    ["npm-failure-bun-success", 17, 0, 0, ["npm", "bun"]],
    ["npm-missing-bun-success", null, 0, 0, ["bun"]],
    ["both-fail", 17, 19, 1, ["npm", "bun"]],
    ["npm-missing-bun-fails", null, 19, 1, ["bun"]],
    ["both-missing", null, null, 1, []],
  ]) {
    const fixture = path.join(root, mode), target = path.join(fixture, "target"), shims = path.join(fixture, "shims");
    fs.mkdirSync(target, { recursive: true }); fs.mkdirSync(shims);
    const callsFile = path.join(fixture, "calls.txt");
    for (const [name, code] of [["npm", npm], ["bun", bun]]) {
      if (code !== null) fs.writeFileSync(path.join(shims, `${name}.cmd`), `@echo ${name}>>"${callsFile}"\r\n@exit /b ${code}\r\n`);
    }
    const env = { ...process.env, TEMP: root, TMP: root };
    for (const key of Object.keys(env)) if (key.toLowerCase() === "path") delete env[key];
    env.PATH = `${shims};${process.env.SystemRoot}\\System32`;
    const cmd = path.join(process.env.SystemRoot, "System32/cmd.exe");
    for (const [name, code] of [["npm", npm], ["bun", bun]]) {
      const control = spawnSync(cmd, ["/d", "/c", `${name} --version`], { env, windowsHide: true, timeout: 5000 });
      if (code !== null) assert.equal(control.status, code);
      else {
        assert.notEqual(control.status, 0);
        assert.equal(spawnSync(path.join(process.env.SystemRoot, "System32/where.exe"), [name], { env, windowsHide: true }).status, 1);
      }
    }
    fs.rmSync(callsFile, { force: true });
    const exe = path.join(fixture, "probe.exe"), nsi = path.join(fixture, "probe.nsi");
    fs.writeFileSync(nsi, `Unicode true\n!include "LogicLib.nsh"\nName "Isolated dependency exit probe"\nOutFile "${exe}"\nInstallDir "${target}"\nRequestExecutionLevel user\nSilentInstall silent\nVar Vectors\nVar InstallFlags\nVar SetupFailure\nFunction .onInit\nStrCpy $Vectors "1"\nFunctionEnd\n${section}\nSection "continuation"\nFileOpen $0 "$INSTDIR\\continued.txt" w\nFileWrite $0 "dependencies completed"\nFileClose $0\nSectionEnd\n`);
    const built = spawnSync(compiler, ["/INPUTCHARSET", "UTF8", nsi], { encoding: "utf8", windowsHide: true, timeout: 15000 });
    assert.equal(built.status, 0, built.stdout + built.stderr);
    const result = spawnSync(exe, ["/S", `/D=${target}`], { env, encoding: "utf8", windowsHide: true, timeout: 15000 });
    assert.equal(result.error, undefined, String(result.error));
    assert.equal(result.status, expectedExit, mode);
    const calls = fs.existsSync(callsFile) ? fs.readFileSync(callsFile, "utf8").trim().split(/\r?\n/) : [];
    assert.deepEqual(calls, expectedCalls, mode);
    assert.equal(fs.existsSync(path.join(target, "continued.txt")), expectedExit === 0, mode);
    passed++; console.log(`PASS ${mode}`);
  }
  console.log(`installer dependencies: ${passed}/${passed} passed`);
} finally { fs.rmSync(root, { recursive: true, force: true }); }

// bun qa/probes/probe-web-write-boundaries.mts
// Authenticated production HTTP routes and a no-UI native picker control.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

if (process.argv[2] !== "--child") {
  const root = await mkdtemp(path.join(tmpdir(), "opencode", "web-boundaries-"));
  try {
    const child = Bun.spawn([process.execPath, import.meta.path, "--child", root], { stdout: "inherit", stderr: "inherit" });
    assert.equal(await child.exited, 0);
  } finally { await rm(root, { recursive: true, force: true }); }
} else {
  const root = process.argv[3]!;
  process.env.XDG_CONFIG_HOME = path.join(root, "config");
  process.env.OPENCLAW_STATE_DIR = path.join(root, "state");
  delete process.env.OPENCODE_CONFIG_DIR;
  const { startWebServer } = await import("../../plugin/src/web/server.js");
  const { handlePickDirectory } = await import("../../plugin/src/web/api.js");
  const workspace = path.join(root, "project"), bundle = path.join(root, "bundle");
  await mkdir(workspace, { recursive: true }); await mkdir(bundle, { recursive: true });
  await writeFile(path.join(bundle, "index.html"), "<html><head></head><body>Fixture</body></html>");
  const server = await startWebServer({ port: 0, host: "127.0.0.1", dir: bundle,
    authUser: "fixture", authPassword: "fixture-password" }, { db: null, workspaceDir: workspace }, () => {});
  assert.ok(server.url);
  const authorization = `Basic ${Buffer.from("fixture:fixture-password").toString("base64")}`;
  const index = await fetch(`${server.url}/index.html`, { headers: { authorization } });
  const match = /window\.__MEM_PLUS_TOKEN__=("[^"]+");/.exec(await index.text()); assert.ok(match);
  const headers = { authorization, "x-mem-plus-token": JSON.parse(match[1]!), "content-type": "application/json" };
  const file = path.join(workspace, "USER.md");
  const baseline = "# Fixture preferences\n\nRetain these bytes.\n";
  const sha256 = createHash("sha256").update(baseline).digest("hex");
  let passed = 0;
  const check = async (name: string, action: () => Promise<void>) => { await action(); passed++; console.log(`PASS ${name}`); };
  const put = (value: unknown, customHeaders = headers) => fetch(`${server.url}/api/prompt-files`, {
    method: "PUT", headers: customHeaders, body: JSON.stringify(value), signal: AbortSignal.timeout(3000),
  });
  try {
    for (const [name, fields] of [["missing", {}], ["null", { content: null }], ["number", { content: 42 }],
      ["boolean", { content: false }], ["array", { content: [] }], ["object", { content: {} }]] as const) {
      await check(`invalid ${name} content returns 400 and preserves bytes`, async () => {
        await writeFile(file, baseline);
        const response = await put({ name: "USER.md", baseSha256: sha256, ...fields });
        assert.equal(response.status, 400); assert.match(await response.text(), /content must be a string/);
        assert.equal(await readFile(file, "utf8"), baseline);
      });
    }
    await check("null request body returns 400", async () => { assert.equal((await put(null)).status, 400); });
    await check("missing credentials and token cannot write", async () => {
      for (const customHeaders of [{ "content-type": "application/json" }, { authorization, "content-type": "application/json" }]) {
        assert.equal((await put({ name: "USER.md", content: "", baseSha256: sha256 }, customHeaders as typeof headers)).status, 401);
        assert.equal(await readFile(file, "utf8"), baseline);
      }
    });
    await check("stale SHA refuses valid content", async () => {
      assert.equal((await put({ name: "USER.md", content: "", baseSha256: "0".repeat(64) })).status, 409);
      assert.equal(await readFile(file, "utf8"), baseline);
    });
    await check("valid content and explicit empty string still save", async () => {
      for (const content of ["# Edited fixture\n", ""]) {
        await writeFile(file, baseline);
        assert.equal((await put({ name: "USER.md", content, baseSha256: sha256 })).status, 200);
        assert.equal(await readFile(file, "utf8"), content);
      }
    });
    if (process.platform === "win32") {
      const shim = path.join(root, "shims"); await mkdir(shim);
      const source = path.join(shim, "Picker.cs");
      await writeFile(source, 'using System; using System.Threading; class Picker { [STAThread] static int Main() { Thread.Sleep(250); Console.WriteLine(Environment.GetEnvironmentVariable("FIXTURE_PICKER_RESULT")); return Environment.GetEnvironmentVariable("FIXTURE_PICKER_FAIL") == "1" ? 17 : 0; } }');
      const compiler = path.join(process.env.SystemRoot!, "Microsoft.NET/Framework64/v4.0.30319/csc.exe");
      const built = spawnSync(compiler, ["/nologo", "/target:winexe", `/out:${path.join(shim, "pwsh.exe")}`, source], { encoding: "utf8", windowsHide: true, env: { ...process.env, TEMP: root, TMP: root } });
      assert.equal(built.status, 0, built.stdout + built.stderr);
      process.env.PATH = shim + path.delimiter + process.env.PATH;
      process.env.FIXTURE_PICKER_RESULT = workspace;
      await check("picker wait leaves host timers and HTTP responsive", async () => {
        const started = performance.now();
        const pending = handlePickDirectory();
        assert.ok(performance.now() - started < 150);
        await Bun.sleep(20);
        assert.equal((await fetch(`${server.url}/api/health`)).status, 200);
        const response = await pending;
        assert.deepEqual((await response.json() as { data: unknown }).data, { path: workspace });
      });
      await check("picker process failure rejects instead of reporting cancellation", async () => {
        process.env.FIXTURE_PICKER_FAIL = "1";
        await assert.rejects(handlePickDirectory(), /failed|17/i);
      });
    }
    console.log(`web write boundaries: ${passed}/${passed} passed`);
  } finally { await server.stop(); }
}

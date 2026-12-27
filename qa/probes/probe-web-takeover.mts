// bun qa/probes/probe-web-takeover.mts
// The page server, when a peer already owns the port: the adopter must probe that
// peer and bind the port once it exits. Before this, the adopter logged the peer's
// URL once and never looked again, so closing the owning window left every other
// window pointing at a closed port until OpenCode reloaded the plugin.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

if (process.platform !== "win32" && process.platform !== "linux" && process.platform !== "darwin") {
  throw new Error("unsupported platform");
}

const root = await mkdtemp(join(tmpdir(), "opencode", "web-"));
process.env["XDG_CONFIG_HOME"] = join(root, "cfg");
const bundle = join(root, "dist");
await mkdir(bundle, { recursive: true });
await writeFile(join(bundle, "index.html"), "<!doctype html><html><head></head><body>probe page</body></html>");

const packageRoot = resolve(process.argv[2] ?? ".");
const { startWebServer } = await import(pathToFileURL(resolve(packageRoot, "plugin/src/web/server.ts")).href);
const { readWebConfig } = await import(pathToFileURL(resolve(packageRoot, "plugin/src/web/config.ts")).href);
const config = (port: number) => ({ port, host: "127.0.0.1", dir: bundle, authPassword: "", authUser: "" });
const api = { db: null } as never;

// Capture the watcher without waiting 15 s of wall clock: the interval callback is
// the probe, so the test can await one round at a time.
const intervals: Array<() => unknown> = [];
const nativeSetInterval = globalThis.setInterval;
globalThis.setInterval = ((fn: () => unknown, ms: number) => {
  intervals.push(fn);
  return nativeSetInterval(fn as never, ms);
}) as typeof setInterval;

const messages: string[] = [];
const log = (message: string) => messages.push(message);
const health = async (url: string) => {
  const response = await fetch(`${url}/api/health`, { signal: AbortSignal.timeout(2_000) });
  const body = await response.json() as { data?: { service?: string } };
  return body.data?.service;
};

let failures = 0;
const running: Array<{ stop(): Promise<void> }> = [];
const start = async (options: any) => {
  const server = await startWebServer(options, api, log);
  running.push(server);
  return server;
};
const check = (name: string, fn: () => Promise<void>) => fn()
  .then(() => console.log("PASS", name))
  .catch((error) => { failures += 1; console.log("FAIL", name, error instanceof Error ? error.message : error); });

try {
  // Port 0 asks the OS for a free port; every later instance uses the real one.
  const first = await start(config(0), api, log);
  assert.ok(first.url, "first instance must bind");
  const url = first.url!;
  const port = Number(new URL(url).port);
  assert.equal(await health(url), "mem-plus");

  await check("peer reuse stays a single server", async () => {
    const second = await start(config(port), api, log);
    assert.equal(second.url, url);
    assert.ok(messages.some((m) => m.includes("already served")), "adoption must be logged");
    assert.equal(intervals.length, 1, "the adopter must watch the peer");
    // A live peer must not be stolen.
    await intervals[0]!();
    assert.equal(await health(url), "mem-plus");
    assert.equal(intervals.length, 1);
    // Keep the handle for the takeover step.
    (globalThis as Record<string, unknown>)["__second"] = second;
  });

  await check("peer exit is not taken as a one-off blip", async () => {
    await first.stop();
    await assert.rejects(health(url));
    await intervals[0]!();
    await assert.rejects(health(url), "one miss must not trigger a bind");
    assert.ok(!messages.some((m) => m.includes("took over")));
  });

  await check("second miss rebinds and serves again", async () => {
    await intervals[0]!();
    assert.equal(await health(url), "mem-plus");
    const page = await fetch(`${url}/`, { signal: AbortSignal.timeout(2_000) });
    assert.equal(page.status, 200);
    assert.match(await page.text(), /probe page/);
    assert.ok(messages.some((m) => m.includes(`took over ${url}/`)), "takeover must be logged");
    assert.ok(messages.some((m) => m.startsWith("memory browser at")), "new bind must be logged");
  });

  await check("stop releases the port and the watcher", async () => {
    const second = (globalThis as Record<string, unknown>)["__second"] as { stop(): Promise<void> };
    await second.stop();
    await intervals[0]!();
    await assert.rejects(health(url), "a stopped server must not come back");
    await assert.rejects(fetch(`${url}/`, { signal: AbortSignal.timeout(1_000) }));
  });

  await check("disabled key is ignored, bad dir falls back to the bundled page", async () => {
    const parsed = readWebConfig({ web: { enabled: false, port: 0 } });
    assert.equal("enabled" in parsed, false, "web.enabled must not stay a switch");
    const fallback = await start({ ...parsed, dir: join(root, "missing-bundle") }, api, log);
    assert.ok(fallback.url, "a bad web.dir must not take the page down");
    const page = await fetch(`${fallback.url}/`, { signal: AbortSignal.timeout(2_000) });
    assert.equal(page.status, 200);
    assert.match(await page.text(), /id="app"/, "the bundled page is served");
    assert.ok(messages.some((m) => m.includes("has no index.html")));
    await fallback.stop();
  });
  await check("two surviving windows race, exactly one serves", async () => {
    const owner = await start(config(0), api, log);
    const ownUrl = owner.url!;
    const ownPort = Number(new URL(ownUrl).port);
    const b = await start(config(ownPort), api, log);
    const c = await start(config(ownPort), api, log);
    assert.equal(b.url, ownUrl);
    assert.equal(c.url, ownUrl);
    assert.equal(intervals.length, 3, "each adopter owns one watcher");
    await owner.stop();
    await Promise.all([intervals[1]!(), intervals[2]!()]);
    await Promise.all([intervals[1]!(), intervals[2]!()]);
    assert.equal(await health(ownUrl), "mem-plus", "the port must serve again");
    assert.equal(c.url, b.url);
    assert.equal(messages.filter(m => m.includes(`took over ${ownUrl}/`)).length, 1);
    await b.stop();
    await c.stop();
    await assert.rejects(fetch(`${ownUrl}/`, { signal: AbortSignal.timeout(1_000) }));
  });
  await check("adopter follows the new port when a foreign service replaces the owner", async () => {
    const owner = await start(config(0));
    const port = Number(new URL(owner.url!).port);
    const adopter = await start(config(port));
    const tick = intervals.at(-1)!;
    await owner.stop();
    const foreign = Bun.serve({ hostname: "127.0.0.1", port, fetch: () => new Response(null, { status: 404 }) });
    try {
      await tick();
      assert.equal(adopter.url, owner.url);
      await tick();
      assert.notEqual(adopter.url, owner.url);
      assert.equal(await health(adopter.url!), "mem-plus");
    } finally { await foreign.stop(true); await adopter.stop(); }
  });
  for (const mode of ["startup", "handoff", "foreign", "persistent"] as const) await check(`busy port: ${mode}`, async () => {
    let probes = 0;
    const peer = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch() {
      probes++;
      if (mode === "foreign") return Response.json({ success: true, data: { status: "ok", service: "other" } });
      if (probes === 1 || mode === "persistent") {
        if (mode === "handoff") void peer.stop(false);
        return new Response(null, { status: 503 });
      }
      return Response.json({ success: true, data: { status: "ok", service: "mem-plus" } });
    } });
    const primary = `http://127.0.0.1:${peer.port}`;
    try {
      const handle = await start(config(peer.port!));
      if (mode === "persistent") assert.equal(probes, 2);
      if (mode === "foreign" || mode === "persistent") assert.notEqual(handle.url, primary);
      else assert.equal(handle.url, primary);
      assert.equal(await health(handle.url!), "mem-plus");
      await handle.stop();
    } finally { await peer.stop(true); }
  });
} finally {
  globalThis.setInterval = nativeSetInterval;
  await Promise.allSettled(running.map(s => s.stop()));
  await rm(root, { recursive: true, force: true, maxRetries: 5 });
}

if (failures > 0) process.exitCode = 1;
else console.log("web takeover: all checks passed");

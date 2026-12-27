// bun qa/probes/probe-service-lifecycle.mts [isolated-package-copy]
// Real client HTTP transport and lifecycle, isolated loopback listeners and
// controlled HTTP requests. No model, live state or OpenCode CLI is used.
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

const packageRoot = path.resolve(process.argv[2] ?? path.join(import.meta.dir, "../.."));
const scratch = path.join(tmpdir(), "opencode");
await mkdir(scratch, { recursive: true });
const root = await mkdtemp(path.join(scratch, "service-lifecycle-"));
const previousXdg = process.env.XDG_CONFIG_HOME;
process.env.XDG_CONFIG_HOME = path.join(root, "config");
const { createServiceClient } = await import(pathToFileURL(path.join(packageRoot, "plugin/src/model/client.ts")).href);
const { readServiceConfig, readModelConfig } = await import(pathToFileURL(path.join(packageRoot, "plugin/src/model/config.ts")).href);
let passed = 0;
let failed = 0;

async function bounded<T>(pending: Promise<T>, ms = 1500, label = "operation"): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([pending, new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`service lifecycle did not settle: ${label}`)), ms);
    })]);
  } finally { clearTimeout(timer); }
}
const outcome = <T>(pending: Promise<T>) => pending.then(
  value => ({ value, error: undefined }), error => ({ value: undefined, error }),
);
async function check(name: string, task: () => Promise<void>) {
  try { await task(); passed++; console.log(`PASS ${name}`); }
  catch (error) { failed++; console.error(`FAIL ${name}:`, error); }
}
async function listen(server: Server) {
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address && typeof address === "object");
  return `http://127.0.0.1:${address.port}`;
}
async function close(server: Server) {
  server.closeAllConnections();
  await new Promise<void>(resolve => server.close(() => resolve()));
}
const health = { ok: true, service: "mem-plus", loaded: { embed: true } };
const serviceConfig = (url: string) => readServiceConfig({ service: { url, autostart: false, pauseOnBattery: false } });

try {
  for (const stop of ["stop", "dispose"] as const) {
    for (const warmOnly of [false, true]) {
      await check(`${stop} cancels and drains an active ${warmOnly ? "warm-only" : "query"} HTTP request`, async () => {
        const entered = Promise.withResolvers<void>();
        const disconnected = Promise.withResolvers<void>();
        const server = createServer((req, res) => {
          req.resume();
          if (req.url === "/health") res.end(JSON.stringify(health));
          else { entered.resolve(); res.once("close", () => disconnected.resolve()); }
        });
        const client = createServiceClient(serviceConfig(await listen(server)), readModelConfig({}), () => {});
        const pending = outcome(client.embed("active request", undefined, warmOnly ? { autostart: false } : undefined));
        try {
          await bounded(entered.promise);
          await bounded(client[stop]());
          const result = await bounded(pending, 150);
          assert.ok(result.error, "stopped HTTP request must reject");
          await bounded(disconnected.promise);
        } finally { await close(server); await pending; await client.dispose(); }
      });
    }
  }

  for (const stop of ["stop", "dispose"] as const) {
    await check(`${stop} cancels a warm-only health probe before it can publish an embed`, async () => {
      const entered = Promise.withResolvers<void>();
      let response: import("node:http").ServerResponse | undefined;
      let embeds = 0;
      const server = createServer((req, res) => {
        req.resume();
        if (req.url === "/health") { response = res; entered.resolve(); }
        else { embeds++; res.end(JSON.stringify({ vector: [1, 0] })); }
      });
      const client = createServiceClient(serviceConfig(await listen(server)), readModelConfig({}), () => {});
      const pending = outcome(client.embed("late discovery", undefined, { autostart: false }));
      try {
        await bounded(entered.promise);
        await bounded(client[stop]());
        response!.end(JSON.stringify(health));
        const result = await bounded(pending);
        assert.ok(result.error, "an earlier lifecycle cannot continue after stop");
        assert.equal(embeds, 0);
      } finally { response?.end(); await close(server); await pending; await client.dispose(); }
    });
  }

  await check("temporary stop preserves an external service and allows a fresh request", async () => {
    const server = createServer((req, res) => {
      req.resume(); res.end(JSON.stringify(req.url === "/health" ? health : { vector: [0, 1] }));
    });
    const client = createServiceClient(serviceConfig(await listen(server)), readModelConfig({}), () => {});
    try {
      assert.deepEqual(await bounded(client.embed("before stop")), [0, 1]);
      await client.stop();
      assert.deepEqual(await bounded(client.embed("after stop")), [0, 1]);
      await client.dispose();
      await assert.rejects(client.embed("after disposal"), /disposed/);
    } finally { await client.dispose(); await close(server); }
  });

  await check("concurrent stop and dispose cancel and join active requests", async () => {
    const entered = Promise.withResolvers<void>();
    const disconnected = Promise.withResolvers<void>();
    const server = createServer((req, res) => {
      req.resume();
      if (req.url === "/health") res.end(JSON.stringify(health));
      else { entered.resolve(); res.once("close", () => disconnected.resolve()); }
    });
    const client = createServiceClient(serviceConfig(await listen(server)), readModelConfig({}), () => {});
    const active = outcome(client.embed("active during concurrent shutdown"));
    try {
      await bounded(entered.promise);
      await bounded(Promise.all([client.stop(), client.dispose()]));
      assert.ok((await bounded(active)).error);
      await bounded(disconnected.promise);
      await assert.rejects(client.embed("after concurrent shutdown"), /disposed/);
    } finally { await client.dispose(); await close(server); }
  });
} finally {
  if (previousXdg === undefined) delete process.env.XDG_CONFIG_HOME;
  else process.env.XDG_CONFIG_HOME = previousXdg;
  await rm(root, { recursive: true, force: true });
}
console.log(`service lifecycle: ${passed} passed, ${failed} failed`);
if (failed) process.exitCode = 1;

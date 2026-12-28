// bun qa/probes/probe-recall-preparation.mts
// Loopback HTTP and isolated cache only; never contacts a real inference engine.
import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { createEmbeddingActivity } from "../../plugin/src/auto-embed.js";
import { createRecallIntentGate } from "../../plugin/src/recall-intent-embed.js";

const scratch = process.platform === "win32" ? path.join(tmpdir(), "opencode") : tmpdir();
await mkdir(scratch, { recursive: true });
const root = await mkdtemp(path.join(scratch, "recall-preparation-"));
const previousXdg = process.env.XDG_CONFIG_HOME;
let passed = 0;
let failed = 0;
async function bounded<T>(pending: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([pending, new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => reject(new Error("recall preparation gate timed out")), 3000);
    })]);
  } finally { clearTimeout(timer); }
}
async function check(name: string, verify: () => Promise<void>) {
  process.env.XDG_CONFIG_HOME = path.join(root, String(passed + failed));
  try { await verify(); passed++; console.log(`PASS ${name}`); }
  catch (error) { failed++; console.error(`FAIL ${name}:`, error); }
}
async function fixture(onEmbed?: (req: IncomingMessage, res: ServerResponse, body: { input: string; priority?: string }) => void) {
  let warm = true;
  const requests: { input: string; priority?: string }[] = [];
  const server = createServer(async (req, res) => {
    if (req.url === "/health") {
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ ok: true, service: "mem-plus", loaded: { embed: warm } }));
      return;
    }
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    requests.push(body);
    if (onEmbed) onEmbed(req, res, body);
    else res.end(JSON.stringify({ vector: [1, 0, 0] }));
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const address = server.address(); assert.ok(address && typeof address === "object");
  const options = {
    service: { url: `http://127.0.0.1:${address.port}`, autostart: true, pauseOnBattery: false } as never,
    embedModelPath: "recall-preparation.gguf", log: () => {},
    preparation: { debounceMs: 0, cooldownMs: 0, maxPassMs: 1000 },
  };
  return { requests, options, setWarm(value: boolean) { warm = value; }, async close() {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
  } };
}

try {
  await check("exemplar preparation stops at eight and resumes without repeating completed vectors", async () => {
    let vector: unknown = [1, 0, 0];
    const host = await fixture((_req, res) => res.end(JSON.stringify({ vector })));
    // prepare() only queues work. The scheduler reports the completed batch
    // after the last response, so a slow loopback cannot expose a partial count.
    let completed = Promise.withResolvers<void>();
    const gate = createRecallIntentGate({ ...host.options, log(message, detail) {
      if (/^auto-embed: \d+ chunk\(s\) from new memory$/.test(message)) completed.resolve();
      if (message === "auto-embed failed") completed.reject(detail);
    } });
    try {
      for (let batch = 1; batch <= 7; batch++) {
        completed = Promise.withResolvers<void>();
        await gate.prepare();
        await bounded(completed.promise);
        assert.equal(host.requests.length, Math.min(53, batch * 8), `unexpected request count after batch ${batch}`);
      }
      assert.equal(new Set(host.requests.map(request => request.input)).size, 53);
      assert.ok(host.requests.every(request => request.priority === "background"));
      assert.equal(await gate.prepare(), true);
      assert.equal(await gate.evaluate("a foreground recall query"), true);
      assert.equal(host.requests.at(-1)?.priority, "query");
      vector = [1, 0];
      assert.equal(await gate.evaluate("a truncated query vector"), false);
    } finally { await gate.dispose(); await host.close(); }
  });

  await check("a foreground turn cancels preparation from another project", async () => {
    const entered = Promise.withResolvers<void>();
    const disconnected = Promise.withResolvers<void>();
    const host = await fixture((_req, res) => { entered.resolve(); res.once("close", () => disconnected.resolve()); });
    const gate = createRecallIntentGate(host.options);
    const activity = createEmbeddingActivity();
    try {
      const warming = gate.prepare(); await bounded(entered.promise);
      const started = Date.now();
      activity.update("other-project-foreground", true);
      await bounded(disconnected.promise); await warming;
      assert.ok(Date.now() - started < 800, "foreground cancellation must beat the per-request timeout");
      assert.equal(host.requests.length, 1);
    } finally { activity.dispose(); await gate.dispose(); await host.close(); }
  });

  await check("exemplar preparation aborts HTTP at its total elapsed-time budget", async () => {
    const entered = Promise.withResolvers<void>();
    const disconnected = Promise.withResolvers<void>();
    const host = await fixture((_req, res) => { entered.resolve(); res.once("close", () => disconnected.resolve()); });
    const gate = createRecallIntentGate({ ...host.options,
      preparation: { debounceMs: 0, cooldownMs: 0, maxPassMs: 25 } });
    try {
      const started = Date.now(); const warming = gate.prepare();
      await bounded(entered.promise); await bounded(disconnected.promise); await warming;
      assert.ok(Date.now() - started < 800, "total budget must cancel before the 1200 ms per-request timeout");
      assert.equal(host.requests.length, 1);
    } finally { await gate.dispose(); await host.close(); }
  });

  await check("a configured cold relay does not receive preparation work", async () => {
    const host = await fixture(); host.setWarm(false);
    const gate = createRecallIntentGate(host.options);
    try {
      assert.equal(await gate.prepare(), false); await Bun.sleep(40);
      assert.equal(host.requests.length, 0);
    } finally { await gate.dispose(); await host.close(); }
  });

  await check("preparation rechecks loaded state between exemplars", async () => {
    const host = await fixture((_req, res) => {
      host.setWarm(false); res.end(JSON.stringify({ vector: [1, 0, 0] }));
    });
    const gate = createRecallIntentGate(host.options);
    try {
      await gate.prepare(); await Bun.sleep(80);
      assert.equal(host.requests.length, 1, "a stale warm probe must not leave 52 waiting requests");
    } finally { await gate.dispose(); await host.close(); }
  });
} finally {
  if (previousXdg === undefined) delete process.env.XDG_CONFIG_HOME;
  else process.env.XDG_CONFIG_HOME = previousXdg;
  await rm(root, { recursive: true, force: true });
}
console.log(`recall preparation: ${passed} passed, ${failed} failed`);
if (failed) process.exitCode = 1;

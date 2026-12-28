// bun qa/probes/probe-embedding-service.mts
// Production queue, both HTTP hops, client and index writer; temporary loopback
// listeners and databases only. Never starts or contacts a real inference engine.
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { createRequire, syncBuiltinESMExports } from "node:module";
import { createEmbeddingQueue } from "../../plugin/serve/embedding-queue.mjs";
import { postEmbeddingJson, serveEmbeddingRequest } from "../../plugin/serve/embedding-http.mjs";
import { createServiceClient, postJson, probeService } from "../../plugin/src/model/client.js";
import type { ServiceConfig, ModelConfig } from "../../plugin/src/model/config.js";
import { indexDocument, openIndexAt } from "../../plugin/src/memory-index.js";
import { embedMissing, type RetrievalDeps } from "../../plugin/src/memory-tools.js";

let passed = 0;
let failed = 0;
async function bounded<T>(promise: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([promise, new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error("isolated embedding gate timed out")), 3000);
    })]);
  } finally { clearTimeout(timer); }
}
async function check(name: string, verify: () => Promise<void>) {
  try { await verify(); passed++; console.log(`PASS ${name}`); }
  catch (error) { failed++; console.error(`FAIL ${name}:`, error); }
}
async function listen(server: Server): Promise<string> {
  await new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", resolve); });
  const address = server.address();
  assert.ok(address && typeof address === "object");
  return `http://127.0.0.1:${address.port}`;
}
async function close(server: Server): Promise<void> {
  server.closeAllConnections();
  await new Promise<void>(resolve => server.close(() => resolve()));
}
const outcome = <T>(pending: Promise<T>) => pending.then(value => ({ value, error: undefined }), error => ({ value: undefined, error }));

function fragmentedServer(body: unknown, finishMs: number): Server {
  return createServer((req, res) => {
    req.resume();
    res.setHeader("content-type", "application/json");
    res.write(JSON.stringify(body).slice(0, -1));
    const heartbeat = setInterval(() => res.write(" "), 5);
    const finish = setTimeout(() => { clearInterval(heartbeat); res.end("}"); }, finishMs);
    res.once("close", () => { clearInterval(heartbeat); clearTimeout(finish); });
  });
}

for (const [name, request] of [["plugin client", postJson], ["inference relay", postEmbeddingJson]] as const) {
  await check(`${name} enforces a total HTTP deadline despite continuous response bytes`, async () => {
    const server = fragmentedServer({ vector: [1, 0, 0] }, 220);
    const url = await listen(server);
    try {
      await assert.rejects(bounded(request(`${url}/embed`, { input: "bounded request" }, 40)), /request timed out after 40 ms/);
    } finally { await close(server); }
  });

  await check(`${name} rejects an interrupted response before its deadline`, async () => {
    const server = createServer((req, res) => {
      req.resume();
      res.writeHead(200, { "content-type": "application/json", "content-length": "1000" });
      res.write('{"vector":[');
      const interrupt = setTimeout(() => res.destroy(), 10);
      res.once("close", () => clearTimeout(interrupt));
    });
    const url = await listen(server);
    try {
      const started = performance.now();
      await assert.rejects(bounded(request(`${url}/embed`, { input: "interrupted response" }, 1000)), /aborted|closed|socket|reset|premature/i);
      assert.ok(performance.now() - started < 600, "response failure must settle the request without waiting for its deadline");
    } finally { await close(server); }
  });
}

await check("health probes enforce a total response deadline", async () => {
  const server = fragmentedServer({ ok: true, service: "mem-plus", loaded: { embed: true } }, 1800);
  const url = await listen(server);
  try {
    assert.equal(await bounded(probeService({ url } as ServiceConfig)), null);
  } finally { await close(server); }
});

await check("port discovery shares one deadline across all candidates", async () => {
  const server = createServer(req => req.resume());
  const url = new URL(await listen(server));
  try {
    const started = performance.now();
    assert.equal(await bounded(probeService({ host: url.hostname, port: Number(url.port) } as ServiceConfig)), null);
    assert.ok(performance.now() - started < 900, "one unresponsive port cannot overrun the 400 ms discovery budget");
  } finally { await close(server); }
});

await check("an interrupted health response resolves as unavailable", async () => {
  const server = createServer((req, res) => {
    req.resume();
    res.writeHead(200, { "content-type": "application/json", "content-length": "1000" });
    res.write('{"ok":');
    const interrupt = setTimeout(() => res.destroy(), 10);
    res.once("close", () => clearTimeout(interrupt));
  });
  const url = await listen(server);
  try {
    const started = performance.now();
    assert.equal(await bounded(probeService({ url } as ServiceConfig)), null);
    assert.ok(performance.now() - started < 600, "a broken health response cannot strand shutdown waiting on discovery");
  } finally { await close(server); }
});

await check("a downstream total deadline frees the inference slot for a waiting query", async () => {
  const entered = Promise.withResolvers<void>();
  const disconnected = Promise.withResolvers<void>();
  const upstream = createServer(async (req, res) => {
    const chunks = []; for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    res.setHeader("content-type", "application/json");
    if (body.input !== "trickling index response") {
      res.end(JSON.stringify({ data: [{ embedding: [0, 1, 0] }] }));
      return;
    }
    res.write('{"data":[');
    const heartbeat = setInterval(() => res.write(" "), 5);
    res.once("close", () => { clearInterval(heartbeat); disconnected.resolve(); });
    entered.resolve();
  });
  const upstreamUrl = await listen(upstream);
  const queue = createEmbeddingQueue();
  const relay = createServer((req, res) => {
    void serveEmbeddingRequest(req, res, { queue, embed: async (text: string, signal: AbortSignal) => {
      const response = await postEmbeddingJson(`${upstreamUrl}/v1/embeddings`, { input: text }, 80, signal);
      return response.json.data[0].embedding;
    } });
  });
  const relayUrl = await listen(relay);
  const stalled = postJson(`${relayUrl}/embed`, { input: "trickling index response", priority: "index" }, 2000);
  try {
    await bounded(entered.promise);
    const query = postJson(`${relayUrl}/embed`, { input: "foreground query" }, 2000);
    const [indexResponse, queryResponse] = await bounded(Promise.all([stalled, query]));
    assert.equal(indexResponse.status, 503);
    assert.match(JSON.stringify(indexResponse.json), /request timed out after 80 ms/);
    assert.equal(queryResponse.status, 200);
    assert.deepEqual(queryResponse.json, { vector: [0, 1, 0] });
    await bounded(disconnected.promise);
    assert.equal(queue.busy, false);
  } finally {
    await queue.dispose(); await close(relay); await close(upstream);
    await outcome(stalled);
  }
});

await check("queued queries precede explicit and automatic index work", async () => {
  const queue = createEmbeddingQueue();
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const order: string[] = [];
  const active = queue.run(async () => { order.push("active"); entered.resolve(); await release.promise; }, { priority: "index" });
  await bounded(entered.promise);
  const index = queue.run(async () => { order.push("index"); }, { priority: "index" });
  const background = queue.run(async () => { order.push("background"); }, { priority: "background" });
  const queryOne = queue.run(async () => { order.push("query-one"); });
  const queryTwo = queue.run(async () => { order.push("query-two"); });
  try {
    release.resolve(); await bounded(Promise.all([active, index, background, queryOne, queryTwo]));
    assert.deepEqual(order, ["active", "query-one", "query-two", "index", "background"]);
  } finally { release.resolve(); await queue.dispose(); }
});

await check("a query cancels the active automatic request", async () => {
  const queue = createEmbeddingQueue();
  const entered = Promise.withResolvers<AbortSignal>();
  const automatic = outcome(queue.run(async (signal: AbortSignal) => {
    entered.resolve(signal);
    await new Promise<void>((_resolve, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }));
  }, { priority: "background" }));
  try {
    const signal = await bounded(entered.promise);
    const query = queue.run(async () => "query finished");
    assert.equal(signal.aborted, true);
    assert.match(String((await bounded(automatic)).error), /yielded to a foreground query/);
    assert.equal(await bounded(query), "query finished");
  } finally { await queue.dispose(); }
});

await check("canceled queued requests never enter inference", async () => {
  const queue = createEmbeddingQueue();
  const release = Promise.withResolvers<void>();
  const entered = Promise.withResolvers<void>();
  let calls = 0;
  const active = queue.run(async () => { entered.resolve(); await release.promise; }, { priority: "index" });
  await bounded(entered.promise);
  const controller = new AbortController();
  const waiting = outcome(queue.run(async () => { calls++; }, { priority: "index", signal: controller.signal }));
  try {
    controller.abort(); assert.ok((await bounded(waiting)).error);
    release.resolve(); await bounded(active);
    assert.equal(calls, 0);
  } finally { release.resolve(); await queue.dispose(); }
});

await check("queue capacity and shutdown bound retained work", async () => {
  const queue = createEmbeddingQueue({ maxQueued: 1 });
  const entered = Promise.withResolvers<void>();
  const active = outcome(queue.run(async (signal: AbortSignal) => {
    entered.resolve();
    await new Promise<void>((_resolve, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }));
  }, { priority: "index" }));
  await bounded(entered.promise);
  const waiting = outcome(queue.run(async () => {}, { priority: "index" }));
  await assert.rejects(queue.run(async () => {}), /queue is full/);
  assert.equal(queue.busy, true);
  await bounded(queue.dispose());
  assert.ok((await active).error); assert.ok((await waiting).error);
  assert.equal(queue.busy, false);
  await assert.rejects(queue.run(async () => {}), /queue is stopped/);
});

await check("HTTP cancellation reaches the downstream inference connection", async () => {
  const entered = Promise.withResolvers<void>();
  const disconnected = Promise.withResolvers<void>();
  const upstream = createServer((req, res) => {
    req.resume(); entered.resolve(); res.once("close", () => disconnected.resolve());
  });
  const upstreamUrl = await listen(upstream);
  const queue = createEmbeddingQueue();
  const relay = createServer((req, res) => {
    void serveEmbeddingRequest(req, res, { queue, embed: async (text: string, signal: AbortSignal) => {
      const response = await postEmbeddingJson(`${upstreamUrl}/v1/embeddings`, { input: text }, 2000, signal);
      return response.json.data[0].embedding;
    } });
  });
  const relayUrl = await listen(relay);
  const controller = new AbortController();
  const pending = outcome(postJson(`${relayUrl}/embed`, { input: "cancel downstream", priority: "index" }, 2000, controller.signal));
  try {
    await bounded(entered.promise); controller.abort();
    assert.ok((await bounded(pending)).error);
    await bounded(disconnected.promise);
  } finally { controller.abort(); await queue.dispose(); await close(relay); await close(upstream); }
});

await check("a client query preempts automatic HTTP work through both hops", async () => {
  const entered = Promise.withResolvers<void>();
  const disconnected = Promise.withResolvers<void>();
  const upstream = createServer(async (req, res) => {
    const chunks = []; for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    if (body.input === "automatic") { entered.resolve(); res.once("close", () => disconnected.resolve()); return; }
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ data: [{ embedding: [1, 0, 0] }] }));
  });
  const upstreamUrl = await listen(upstream);
  const queue = createEmbeddingQueue();
  const relay = createServer((req, res) => {
    void serveEmbeddingRequest(req, res, { queue, embed: async (text: string, signal: AbortSignal) => {
      const response = await postEmbeddingJson(`${upstreamUrl}/v1/embeddings`, { input: text }, 2000, signal);
      return response.json.data[0].embedding;
    } });
  });
  const relayUrl = await listen(relay);
  const automatic = postJson(`${relayUrl}/embed`, { input: "automatic", priority: "background" }, 2000);
  try {
    await bounded(entered.promise);
    const query = await bounded(postJson(`${relayUrl}/embed`, { input: "query" }, 2000));
    assert.equal(query.status, 200); assert.deepEqual(query.json, { vector: [1, 0, 0] });
    assert.equal((await automatic).status, 503);
    await bounded(disconnected.promise);
  } finally { await queue.dispose(); await close(relay); await close(upstream); }
});

await check("malformed relay vectors cannot reach query or indexing callers", async () => {
  let vector: unknown;
  const server = createServer((req, res) => {
    req.resume();
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify(req.url === "/health" ? { ok: true, service: "mem-plus", loaded: { embed: true } } : { vector }));
  });
  const url = await listen(server);
  const client = createServiceClient({ url, autostart: false } as ServiceConfig, {} as ModelConfig, () => {});
  try {
    for (vector of [[], [1], [0, 0], [1, null], ["1", 0], [true, 0], [1e300, 0], [1e-300, 0]]) {
      await assert.rejects(client.embed("query"), /invalid vector/);
      await assert.rejects(client.embed("write", undefined, { priority: "index" }), /invalid vector/);
    }
    vector = [-1, 0];
    assert.deepEqual(await client.embed("recovered"), vector);
  } finally { await client.dispose(); await close(server); }
});

await check("warm-only clients reject a cold relay without posting or spawning", async () => {
  let embeds = 0;
  const logs: string[] = [];
  const server = createServer((req, res) => {
    res.setHeader("content-type", "application/json");
    if (req.url === "/health") res.end(JSON.stringify({ ok: true, service: "mem-plus", loaded: { embed: false } }));
    else { embeds++; res.end(JSON.stringify({ vector: [1, 0, 0] })); }
  });
  const url = await listen(server);
  const client = createServiceClient({ url, autostart: true } as ServiceConfig, {} as ModelConfig, text => logs.push(text));
  try {
    await assert.rejects(client.embed("automatic", undefined, { autostart: false, priority: "background" }), /model is not loaded/);
    assert.equal(embeds, 0); assert.ok(!logs.some(text => text.includes("starting service")));
  } finally { await client.dispose(); await close(server); }
});

await check("warm-only discovery cannot fall through to a cold start", async () => {
  const server = createServer();
  const url = await listen(server); await close(server);
  const logs: string[] = [];
  const client = createServiceClient({ url, autostart: true } as ServiceConfig, {} as ModelConfig, text => logs.push(text));
  try {
    await assert.rejects(client.embed("automatic", undefined, { autostart: false }), /model is not loaded/);
    assert.ok(!logs.some(text => text.includes("starting service")));
  } finally { await client.dispose(); }
});

for (const warmOnly of [false, true]) {
  await check(`${warmOnly ? "warm-only" : "shared"} health discovery cancels before health completes`, async () => {
    const entered = Promise.withResolvers<void>();
    const disconnected = Promise.withResolvers<void>();
    let response: import("node:http").ServerResponse | undefined;
    const server = createServer((req, res) => {
      req.resume(); response = res; entered.resolve();
      res.once("close", () => disconnected.resolve());
    });
    const url = await listen(server);
    const client = createServiceClient({ url, autostart: false } as ServiceConfig, {} as ModelConfig, () => {});
    const controller = new AbortController();
    const reason = new Error("cancelled health wait");
    const pending = outcome(client.embed("cancel before health", controller.signal, warmOnly ? { autostart: false } : undefined));
    try {
      await bounded(entered.promise); controller.abort(reason);
      const result = await Promise.race([pending, Bun.sleep(200).then(() => ({ error: new Error("cancellation waited for health") }))]);
      assert.equal(result.error, reason);
      await bounded(disconnected.promise);
    } finally { response?.end(); await pending; await client.dispose(); await close(server); }
  });
}

await check("cancelling one shared waiter preserves the other and ready ownership", async () => {
  const entered = Promise.withResolvers<void>();
  let response: import("node:http").ServerResponse | undefined;
  let healthCalls = 0, embedCalls = 0;
  const server = createServer((req, res) => {
    req.resume();
    if (req.url === "/health") { healthCalls++; response = res; entered.resolve(); }
    else { embedCalls++; res.end(JSON.stringify({ vector: [1, 0] })); }
  });
  const url = await listen(server);
  const client = createServiceClient({ url, autostart: false } as ServiceConfig, {} as ModelConfig, () => {});
  const controller = new AbortController();
  const canceled = outcome(client.embed("canceled waiter", controller.signal));
  const peer = client.embed("live waiter");
  const ready = client.ready();
  try {
    await bounded(entered.promise); controller.abort();
    assert.ok((await bounded(canceled)).error);
    assert.equal(healthCalls, 1);
    response!.end(JSON.stringify({ ok: true, service: "mem-plus", loaded: { embed: true } }));
    assert.deepEqual(await bounded(peer), [1, 0]); assert.equal(await bounded(ready), true);
    assert.equal(embedCalls, 1);
  } finally { response?.end(); await client.dispose(); await outcome(peer); await close(server); }
});

await check("the last canceled discovery cannot spawn inference later", async () => {
  const native = createRequire(import.meta.url)("node:child_process");
  const original = { spawn: native.spawn, spawnSync: native.spawnSync };
  let spawns = 0;
  native.spawn = native.spawnSync = () => { spawns++; throw new Error("test forbids a real child process"); };
  syncBuiltinESMExports();
  const entered = Promise.withResolvers<void>();
  const server = createServer((req) => { req.resume(); entered.resolve(); });
  const url = new URL(await listen(server));
  const client = createServiceClient({ host: url.hostname, port: Number(url.port), autostart: true,
    pauseOnBattery: false, startTimeoutMs: 1000 } as ServiceConfig, {} as ModelConfig, () => {});
  const controller = new AbortController();
  const pending = outcome(client.embed("cold cancelled request", controller.signal));
  try {
    await bounded(entered.promise); controller.abort();
    const result = await Promise.race([pending, Bun.sleep(200).then(() => ({ error: undefined }))]);
    assert.ok(result.error);
    await Bun.sleep(350);
    assert.equal(spawns, 0);
  } finally {
    await client.dispose(); await close(server); await pending;
    Object.assign(native, original); syncBuiltinESMExports();
  }
});

await check("dispose aborts shared discovery and rejects its waiting request", async () => {
  const entered = Promise.withResolvers<void>();
  const server = createServer(req => { req.resume(); entered.resolve(); });
  const url = await listen(server);
  const client = createServiceClient({ url, autostart: false } as ServiceConfig, {} as ModelConfig, () => {});
  const pending = outcome(client.embed("pending during shutdown"));
  try {
    await bounded(entered.promise); await bounded(client.dispose());
    assert.ok((await bounded(pending)).error);
    await assert.rejects(client.embed("after dispose"), /disposed/);
  } finally { await client.dispose(); await close(server); }
});

await check("Runtime restart keeps the shared client usable after stopping its child", async () => {
  let healthCalls = 0;
  const server = createServer((req, res) => {
    req.resume();
    if (req.url === "/health") {
      healthCalls++;
      res.end(JSON.stringify({ ok: true, service: "mem-plus", loaded: { embed: true } }));
    } else {
      res.end(JSON.stringify({ vector: [1, 0] }));
    }
  });
  const url = await listen(server);
  const client = createServiceClient({ url, autostart: false } as ServiceConfig, {} as ModelConfig, () => {});
  try {
    assert.equal(await bounded(client.ready()), true);
    await client.stop();
    assert.equal(await bounded(client.ready()), true);
    assert.ok(healthCalls >= 2, "restart must re-probe the configured service");
    assert.deepEqual(await bounded(client.embed("after restart")), [1, 0]);
  } finally { await client.dispose(); await close(server); }
});

const scratch = process.platform === "win32" ? path.join(tmpdir(), "opencode") : tmpdir();
await mkdir(scratch, { recursive: true });
const root = await mkdtemp(path.join(scratch, "embedding-service-"));
async function indexed(name: string) {
  const file = path.join(root, `${name}.md`);
  const text = `# ${name}\n\nA persistent isolated embedding source.\n`;
  await writeFile(file, text);
  const db = openIndexAt(path.join(root, `${name}.db`)); assert.ok(db);
  indexDocument({ db, file, root: "home", text, bytes: Buffer.byteLength(text), mtime: 1, model: "probe" });
  return { db, file, text };
}
try {
  await check("automatic batch shares slots across recent document tails and excludes same-path wiki", async () => {
    const { db } = await indexed("tail-order");
    try {
      db.exec("DELETE FROM memory_index_chunks");
      const add = db.prepare(`INSERT INTO memory_index_chunks
        (id,path,source,start_line,end_line,hash,model,text,embedding,updated_at)
        VALUES (?,?,?,?,?,'hash','probe',?,x'',1)`);
      add.run("00", "a.md", "wiki", 99, 99, "wiki");
      for (const file of ["a", "b", "c"]) for (let n = 1; n <= 12; n++) {
        add.run(`${file}-${n}`, `${file}.md`, "memory", n, n, `${file}-${n}`);
      }
      const seen: string[] = [];
      const deps = { db, workspaceDir: root, model: "probe", log: () => {}, service: {
        embed: async (text: string) => { seen.push(text); return [1, 0, 0]; },
      } } as unknown as RetrievalDeps;
      const paths = ["b.md", "a.md"];
      assert.equal(await embedMissing(deps, 3, undefined, paths, { autostart: false }), 3);
      assert.deepEqual(seen, ["a-12", "b-12", "a-11"]);
      assert.equal(await embedMissing(deps, 1, undefined, undefined), 1);
      assert.equal(seen.at(-1), "wiki", "explicit repair retains all corpora");
    } finally { db.close(); }
  });

  await check("overlapping writers and a canceled waiter share per-chunk admission", async () => {
    const { db } = await indexed("admission");
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    let calls = 0;
    const deps = { db, workspaceDir: root, model: "probe", log: () => {}, service: { embed: async () => {
      calls++; entered.resolve(); await release.promise; return [1, 0, 0];
    } } } as unknown as RetrievalDeps;
    const owner = embedMissing(deps, 8, undefined);
    await bounded(entered.promise);
    const canceled = new AbortController();
    const waiter = embedMissing(deps, 8, canceled.signal);
    canceled.abort();
    try {
      assert.equal(await bounded(waiter), 0);
      const third = embedMissing(deps, 8, undefined);
      await Bun.sleep(10); assert.equal(calls, 1);
      release.resolve();
      assert.deepEqual(await bounded(Promise.all([owner, third])), [1, 0]);
      assert.equal(calls, 1);
    } finally { release.resolve(); await owner; db.close(); }
  });

  await check("late vectors cannot restore a removed index row", async () => {
    const { db } = await indexed("forget-late");
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const pending = embedMissing({ db, workspaceDir: root, model: "probe", log: () => {}, service: { embed: async () => {
      entered.resolve(); await release.promise; return [1, 0, 0];
    } } } as unknown as RetrievalDeps, 8, undefined);
    try {
      await bounded(entered.promise);
      db.prepare("DELETE FROM memory_index_chunks").run(); release.resolve();
      assert.equal(await bounded(pending), 0);
      assert.equal((db.prepare("SELECT COUNT(*) AS n FROM memory_index_chunks").get() as { n: number }).n, 0);
    } finally { release.resolve(); await pending; db.close(); }
  });

  await check("index writes transmit explicit and automatic priorities", async () => {
    const { db } = await indexed("priorities");
    const options: unknown[] = [];
    const deps = { db, workspaceDir: root, model: "probe", log: () => {}, service: {
      embed: async (_text: string, _signal: AbortSignal | undefined, request: unknown) => {
        options.push(request); return [1, 0, 0];
      },
    } } as unknown as RetrievalDeps;
    try {
      assert.equal(await embedMissing(deps, 1, undefined, undefined, { autostart: false }), 1);
      db.prepare("UPDATE memory_index_chunks SET embedding = x''").run();
      assert.equal(await embedMissing(deps, 1, undefined), 1);
      assert.deepEqual(options, [{ autostart: false, priority: "background" }, { priority: "index" }]);
    } finally { db.close(); }
  });
} finally { await rm(root, { recursive: true, force: true }); }

console.log(`embedding service: ${passed} passed, ${failed} failed`);
if (failed) process.exitCode = 1;

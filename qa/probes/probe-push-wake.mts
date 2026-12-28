// bun qa/probes/probe-push-wake.mts — temporary index and loopback relay only.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

const scratch = process.platform === "win32" ? path.join(tmpdir(), "opencode") : tmpdir();
await mkdir(scratch, { recursive: true });
const root = await mkdtemp(path.join(scratch, "push-wake-"));
const config = path.join(root, "config");
const state = path.join(config, "opencode", "mem-plus");
const isolated = { XDG_CONFIG_HOME: config, XDG_DATA_HOME: root, XDG_STATE_HOME: root, XDG_CACHE_HOME: root,
  OPENCLAW_STATE_DIR: state, OPENCLAW_HOME: root, OPENCLAW_CONFIG_PATH: undefined,
  OPENCODE_CONFIG_DIR: undefined, OPENCODE_CONFIG: undefined, OPENCODE_CONFIG_CONTENT: undefined };
const previous = Object.fromEntries(Object.keys(isolated).map(key => [key, process.env[key]]));
function apply(env: Record<string, string | undefined>) {
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined) delete process.env[key]; else process.env[key] = value;
  }
}
try { apply(isolated); await run(); }
finally { apply(previous); await rm(root, { recursive: true, force: true }); }

async function run() {
  const { createRecallPushLane } = await import("../../plugin/src/recall-push.js");
  const { createAutoEmbedScheduler } = await import("../../plugin/src/auto-embed.js");
  const { readServiceConfig } = await import("../../plugin/src/model/config.js");
  const { indexDocument, openIndexAt, storeVector } = await import("../../plugin/src/memory-index.js");
  const { memoryHomeDir, projectSlug } = await import("../../plugin/src/paths.js");
  assert.equal(memoryHomeDir(), path.join(state, "workspace"));
  const workspaceDir = root, model = "synthetic", project = projectSlug(root);
  const relative = `memory/${project}/${new Date().toISOString().slice(0, 10)}.md`;
  const file = path.join(memoryHomeDir(), relative);
  const text = "The cobalt lighthouse marks the northern harbour entrance.";
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, text);
  const db = openIndexAt(path.join(root, "index.db"))!;
  let available = true, loaded = true, posts = 0, status = 200;
  let vector: unknown = [1, 0];
  let beforeReply: (() => Promise<void>) | undefined;
  const relay = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch(req) {
    if (new URL(req.url).pathname === "/health") {
      return Response.json({ ok: available, service: "mem-plus", loaded: { embed: loaded } });
    }
    posts++;
    const reply = () => Response.json({ vector }, { status });
    return beforeReply ? beforeReply().then(reply) : reply();
  } });
  const service = readServiceConfig({ service: { url: `http://127.0.0.1:${relay.port}` } });
  const logs: string[] = [];
  const log = (message: string) => { logs.push(message); };
  const pending = { db, workspaceDir, model };
  let auto: ReturnType<typeof createAutoEmbedScheduler> | undefined;
  try {
    indexDocument({ db, file, root: "home", text, bytes: text.length, mtime: Date.now(), model,
      provenance: { originClass: "owner", sessionKind: "interactive", observedAt: Date.now() } });
    const writer = createAutoEmbedScheduler({ enabled: true, pending, log, embedMissing: async () => assert.fail() });
    writer.schedule(relative);
    await writer.dispose();
    let wakes = 0, checks = 0;
    const pass = Promise.withResolvers<readonly string[]>();
    auto = createAutoEmbedScheduler({ enabled: true, pending, log, debounceMs: 0, cooldownMs: 0,
      serviceReady: async () => { checks++; return loaded; },
      embedMissing: async (_, _signal, paths) => { pass.resolve(paths); return 0; } });
    assert.ok(logs.some(line => line.includes("restored 1 pending")));
    const evaluate = (onQueryEmbedded = () => { wakes++; auto!.notifyModelReady(); }) =>
      createRecallPushLane({ service, model, options: {}, log, onQueryEmbedded }).evaluate({
        db, workspaceDir, sessionID: "probe", message: "unrelatedneedle", activeProjectKeys: [project] });
    available = false;
    await evaluate();
    assert.equal(posts, 0);
    available = true;
    status = 500;
    await evaluate();
    status = 200;
    for (vector of [null, [], [1], [0, 0], [1, null], [1, "2"]]) await evaluate();
    assert.equal(wakes, 0);
    assert.equal(checks, 0);
    vector = [1, 0];
    assert.equal(await evaluate(), undefined);
    assert.equal(wakes, 1, "a successful push embedding with no hits must wake pending work");
    const deadline = setTimeout(() => pass.reject(new Error("pending pass timeout")), 2000);
    try { assert.deepEqual(await pass.promise, [relative]); } finally { clearTimeout(deadline); }
    loaded = false; // Existing push may POST to an already starting relay and receive a valid response.
    await evaluate();
    assert.equal(wakes, 2);
    loaded = true;
    const row = db.prepare("SELECT id FROM memory_index_chunks WHERE path=?").get(relative)!;
    storeVector({ db, chunkId: String(row.id), model, vector: [1, 0] });
    // A real matching vector and a strong lexical match expose silent numeric
    // coercion and keyword-only fallback hidden by the no-hit control above.
    const invalidPushes: string[] = [];
    for (vector of [[], [0, 0], [1, null], [1, "0"], [true, 0], [1], [1, 0, 0], [0, 1]]) {
      for (const minScore of [0.45, 0]) {
        const lane = createRecallPushLane({ service, model, options: { recallPush: { minScore } }, log });
        const pushed = await lane.evaluate({ db, workspaceDir, sessionID: "invalid", message: "cobalt lighthouse", activeProjectKeys: [project] });
        if (pushed) invalidPushes.push(`${JSON.stringify(vector)}@${minScore}`);
      }
    }
    assert.deepEqual(invalidPushes, []);
    vector = [1, 0];
    const hit = await evaluate(() => { throw new Error("observer failed"); });
    assert.match(hit ?? "", /cobalt lighthouse/, logs.join("; "));
    assert.ok(!logs.includes("recall push aborted"));
    await Bun.sleep(25);
    assert.equal(checks, 1, "empty queue must stay idle");
    await auto.dispose();
    const stopped = Promise.withResolvers<void>();
    auto = createAutoEmbedScheduler({ enabled: true, log, debounceMs: 0, cooldownMs: 0,
      serviceReady: async () => { checks++; stopped.resolve(); return false; },
      embedMissing: async () => assert.fail() });
    auto.schedule(relative);
    await stopped.promise;
    beforeReply = () => auto!.dispose();
    await evaluate();
    await Bun.sleep(25);
    assert.equal(wakes, 3);
    assert.equal(checks, 2, "late success must not restart a disposed queue");
    console.log("PASS push wake: restored queue, no hit, invalid replies, relay loading, empty/disposed queue, observer failure");
  } finally { await auto?.dispose(); await relay.stop(true); db.close(); }
}

// bun qa/probes/probe-no-answer.mts
// B3 diagnostic: score source retrieval and actual context delivery separately.
// Synthetic daily notes, owner provenance, clock, host, embedding intent miss and
// loopback HTTP responses. No model, installer, live service or answer generation.
// Each project supplies the missing field/entity for the other project's question.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { PluginContext } from "../../plugin/src/opencode.js";
import type { MemoryTool } from "../../plugin/src/memory-tools.js";

const pairs = [
  {
    topic: "雾港巡检",
    questions: ["雾港巡检的集合地点在哪里？", "雾港巡检的集合时间是几点？"],
    notes: ["雾港巡检的集合地点是银杉桥。", "雾港巡检的集合时间为九点半。"],
    markers: ["银杉桥", "九点半"],
  },
  {
    topic: "KESTREL72",
    questions: ["KESTREL72 预发布环境的端口是多少？", "KESTREL72 生产环境的端口是多少？"],
    notes: ["KESTREL72 预发布环境的端口为 18341。", "KESTREL72 生产环境的端口为 29756。"],
    markers: ["18341", "29756"],
  },
  {
    topic: "溪谷接驳",
    questions: ["溪谷接驳东线的终点站是哪一站？", "溪谷接驳西线的终点站是哪一站？"],
    notes: ["溪谷接驳东线的终点站为青松岭。", "溪谷接驳西线的终点站为白石滩。"],
    markers: ["青松岭", "白石滩"],
  },
] as const;

// Same encoding for both questions and both documents; no project or gold labels.
function encode(text: string, similarity = 1) {
  const values = pairs.map(p => text.includes(p.topic) ? similarity : 0);
  return [...values, Math.sqrt(1 - similarity ** 2)];
}
const scratch = path.join(tmpdir(), "opencode");
await mkdir(scratch, { recursive: true });
const root = await mkdtemp(path.join(scratch, "no-answer-"));
const env = { XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME, OPENCLAW_STATE_DIR: process.env.OPENCLAW_STATE_DIR,
  OPENCODE_CONFIG_DIR: process.env.OPENCODE_CONFIG_DIR };
const clock = Date.now;
const now = Date.UTC(2026, 10, 16, 12);
try {
  process.env.XDG_CONFIG_HOME = path.join(root, "config");
  process.env.OPENCLAW_STATE_DIR = path.join(root, "state");
  delete process.env.OPENCODE_CONFIG_DIR;
  const { memoryHomeDir, projectSlug } = await import("../../plugin/src/paths.js");
  const { openIndexAt, indexDocument, storeVector } = await import("../../plugin/src/memory-index.js");
  const { buildMemoryTools } = await import("../../plugin/src/memory-tools.js");
  const { createRecallPushLane } = await import("../../plugin/src/recall-push.js");
  const { installMemoryInjection } = await import("../../plugin/src/recall-inject.js");
  const { readServiceConfig } = await import("../../plugin/src/model/config.js");
  const { configureMemoryCoreDreamingState } = await import("../../extensions/memory-core/src/dreaming-state.js");
  const { createStorageOpenKeyedStore } = await import("../../plugin/src/kv.js");
  const { closeOpenClawAgentDatabasesAsync } = await import("../../src/state/openclaw-agent-db.js");
  const { closeOpenClawStateDatabaseAsync } = await import("../../src/state/openclaw-state-db.js");
  const home = memoryHomeDir();
  assert.ok(home.startsWith(root + path.sep));
  const state = new Map<string, unknown>();
  configureMemoryCoreDreamingState(createStorageOpenKeyedStore({ storage: {
    get: async (key: string) => state.get(key),
    set: async (key: string, value: unknown) => { state.set(key, value); },
    remove: async (key: string) => { state.delete(key); },
    scan: async ({ prefix }: { prefix: string }) => ({ entries: [...state]
      .filter(([key]) => key.startsWith(prefix)).map(([key, value]) => ({ key, value })) }),
  } } as unknown as PluginContext));
  const db = openIndexAt(path.join(root, "index.db"));
  assert.ok(db);
  const model = "probe-topic";
  const workspaces = [path.join(root, "A"), path.join(root, "B")] as const;
  const sources = workspaces.map(dir => pairs.map((_, i) => `memory/${projectSlug(dir)}/2026-11-${14+i}.md`));
  const inputs: string[] = [];
  let similarity: number | null = null;
  let healthChecks = 0;
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(request) {
    const route = new URL(request.url).pathname;
    if (route === "/health") {
      healthChecks++;
      return Response.json({ ok: similarity !== null, service: "mem-plus" });
    }
    if (route !== "/embed" || similarity === null) return new Response(null, { status: 404 });
    const { input } = await request.json() as { input: string };
    inputs.push(input);
    return Response.json({ vector: encode(input, similarity) });
  } });
  try {
    Date.now = () => now;
    const service = readServiceConfig({ service: { url: `http://127.0.0.1:${server.port}`, autostart: false } });
    assert.equal(service.url, `http://127.0.0.1:${server.port}`);
    for (const side of [0, 1] as const) {
      await mkdir(workspaces[side]);
      for (const [i, pair] of pairs.entries()) {
        const relative = sources[side]![i]!;
        const file = path.join(home, relative);
        const text = pair.notes[side];
        await mkdir(path.dirname(file), { recursive: true });
        await writeFile(file, text);
        indexDocument({ db, file, root: "home", text, bytes: Buffer.byteLength(text), mtime: now, model,
          provenance: { originClass: "owner", sessionKind: "interactive", observedAt: now, curatedRoot: false } });
        const rows = db.prepare("SELECT id FROM memory_index_chunks WHERE path = ?").all(relative) as { id: string }[];
        assert.equal(rows.length, 1);
        storeVector({ db, chunkId: rows[0]!.id, model, vector: encode(text) });
      }
    }

    type Event = { sessionID: string; messageID?: string; prompt?: { text: string }; system?: { text: string }[] };
    const logs: string[] = [];
    const log = (message: string, detail?: unknown) => logs.push(`${message}: ${JSON.stringify(detail)}`);
    let serial = 0;
    for (const cosine of [null, 0, 0.8]) {
      similarity = cosine;
      const totals = { cosine, positiveHit: 0, positivePush: 0, negativeNonempty: 0, negativePush: 0, sameSource: 0 };
      for (const side of [0, 1] as const) {
        const workspaceDir = workspaces[side];
        healthChecks = 0;
        const foreign = side === 0 ? 1 : 0;
        const hooks = new Map<string, (event: Event) => Promise<void>>();
        const ctx = { session: { hook: async (name: string, cb: (event: Event) => Promise<void>) => {
          hooks.set(name, cb);
          return { dispose: async () => { hooks.delete(name); } };
        } } } as unknown as PluginContext;
        const manual = buildMemoryTools({ db, workspaceDir, model, service: null, log }).tools.find(t => t.name === "memory_search")!;
        const gate: string[] = [];
        const injection = await installMemoryInjection({ ctx, db, workspaceDir, log,
          intentEmbedGate: { prepare: async () => false, dispose: async () => {},
            evaluate: async message => { gate.push(message); return false; } },
          recallPush: createRecallPushLane({ service, model, options: {}, log }),
        });
        try {
          for (const [i, pair] of pairs.entries()) for (const [q, query] of pair.questions.entries()) {
            const sessionID = `ses_b3_${++serial}`, messageID = `msg_${serial}`;
            const system: { text: string }[] = [];
            logs.length = 0;
            await hooks.get("prompt")!({ sessionID, messageID, prompt: { text: query } });
            await hooks.get("context")!({ sessionID, system });
            assert.deepEqual(gate.splice(0), [query], logs.join("\n"));
            assert.deepEqual(inputs.splice(0), cosine === null ? [] : [query], logs.join("\n"));
            // Manual search runs last: its results cannot feed this turn's context.
            const result = await manual.execute({ query }, { sessionID, messageID, id: `call_${serial}`, agent: "probe",
              signal: new AbortController().signal, progress: async () => {} } as Parameters<MemoryTool["execute"]>[1]);
            const meta = result.metadata as { mode: string; chunks: { path: string }[] };
            assert.equal(meta.mode, "text", String(result.content));
            assert.doesNotMatch(String(result.content) + logs.join("\n"), /degraded|aborted|failed|unavailable/i);
            const paths = meta.chunks.map(h => h.path);
            const context = system.map(s => s.text).join("\n");
            const all = context + String(result.content);
            assert.ok(paths.every(p => sources[side]!.includes(p)));
            assert.ok(!all.includes(projectSlug(workspaces[foreign])) && pairs.every(p => !all.includes(p.markers[foreign])));
            const local = sources[side]![i]!;
            const rank = paths.indexOf(local) + 1;
            const pushed = context.includes(pair.markers[side]);
            if (rank) assert.ok(String(result.content).includes(pair.markers[side]));
            if (pushed) assert.ok(context.includes(local) && context.includes("by relevance"), context);
            if (cosine === null || cosine === 0) assert.equal(context, "");
            if (side === q) {
              totals.positiveHit += Number(rank > 0);
              totals.positivePush += Number(pushed);
            } else {
              totals.negativeNonempty += Number(paths.length > 0);
              totals.negativePush += Number(context.length > 0);
              totals.sameSource += Number(rank > 0 && pushed);
            }
            console.log(JSON.stringify({ cosine, project: path.basename(workspaceDir), query, answerable: side === q,
              manual: paths.map(p => path.basename(p)), localRank: rank, pushed, chars: context.length, logs }));
          }
          assert.ok(healthChecks > 0);
        } finally { await injection.dispose(); }
      }
      console.log("SUMMARY (6 positives, 6 negatives)", JSON.stringify(totals));
      // Reproducing a false push is a measurement, never a pass requirement.
      assert.ok(totals.positiveHit > 0 && totals.negativeNonempty > 0);
      if (cosine) assert.ok(totals.positivePush > 0);
    }
  } finally {
    await server.stop(true);
    db.close();
    await closeOpenClawAgentDatabasesAsync();
    await closeOpenClawStateDatabaseAsync();
  }
} finally {
  Date.now = clock;
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined) delete process.env[key]; else process.env[key] = value;
  }
  await rm(root, { recursive: true, force: true, maxRetries: 5 });
}

// bun qa/probes/probe-embed-reload.mts
// Two project instances share the index, but a successful query wakes only its own queue.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { MemoryTool, RetrievalDeps } from "../../plugin/src/memory-tools.js";

const scratch = process.platform === "win32" ? path.join(tmpdir(), "opencode") : tmpdir();
await mkdir(scratch, { recursive: true });
const root = await mkdtemp(path.join(scratch, "embed-reload-"));
const config = path.join(root, "config");
const state = path.join(config, "opencode", "mem-plus");
const isolated: Record<string, string | undefined> = {
  XDG_CONFIG_HOME: config, XDG_STATE_HOME: path.join(root, "state"),
  XDG_DATA_HOME: path.join(root, "data"), XDG_CACHE_HOME: path.join(root, "cache"),
  OPENCODE_CONFIG_DIR: undefined, OPENCODE_CONFIG: undefined, OPENCODE_CONFIG_CONTENT: undefined,
  OPENCLAW_STATE_DIR: state, OPENCLAW_CONFIG_PATH: undefined, OPENCLAW_HOME: root,
};
const previous = new Map(Object.keys(isolated).map(key => [key, process.env[key]]));
function setEnv(key: string, value: string | undefined) {
  if (value === undefined) delete process.env[key];
  else process.env[key] = value;
}
try {
  for (const [key, value] of Object.entries(isolated)) setEnv(key, value);
  await run();
} finally {
  for (const [key, value] of previous) setEnv(key, value);
  await rm(root, { recursive: true, force: true });
}

function context(): Parameters<MemoryTool["execute"]>[1] {
  type Context = Parameters<MemoryTool["execute"]>[1];
  return {
    sessionID: "ses_probe" as Context["sessionID"], agent: "probe" as Context["agent"],
    messageID: "msg_probe" as Context["messageID"], id: "call_probe" as Context["id"],
    signal: new AbortController().signal, progress: async () => {},
  };
}

async function run() {
  const { memoryHomeDir, projectSlug } = await import("../../plugin/src/paths.js");
  const home = memoryHomeDir();
  assert.equal(home, path.join(state, "workspace"));
  const { createAutoEmbedScheduler } = await import("../../plugin/src/auto-embed.js");
  const { indexDocument, openIndexAt } = await import("../../plugin/src/memory-index.js");
  const { buildMemoryTools } = await import("../../plugin/src/memory-tools.js");
  const file = path.join(root, "index.db");
  const model = "probe";
  const probes: string[] = [], sent: string[] = [], wakes: string[] = [];
  const projects = ["alpha", "beta"].map(name => {
    const workspaceDir = path.join(root, name);
    const text = `older ${name} content\n`.repeat(600) + `\nlatest ${name}`;
    return { name, workspaceDir, text, relative: `memory/${projectSlug(workspaceDir)}/2026-12-01.md` };
  });

  function reload({ name, workspaceDir }: typeof projects[number]) {
    const db = openIndexAt(file)!;
    const done = Promise.withResolvers<number>();
    const log = (message: string, detail?: unknown) => { if (detail) console.error(message, detail); };
    const retrieval = buildMemoryTools({ db, workspaceDir, model, log,
      service: { embed: async (text: string, _signal?: AbortSignal, options?: { autostart?: boolean }) => {
        if (options?.autostart === false) sent.push(`${name}:${text.trim()}`);
        return [1, 0, 0];
      } } as unknown as RetrievalDeps["service"],
      onQueryEmbedded: () => { wakes.push(name); auto.notifyModelReady(); },
    });
    const auto = createAutoEmbedScheduler({ enabled: true, debounceMs: 0, cooldownMs: 0, log,
      pending: { db, workspaceDir, model }, serviceReady: async () => { probes.push(name); return true; },
      embedMissing: async (budget, signal, paths, restored) => {
        const count = await retrieval.embedMissing(budget, signal, paths, { autostart: false }, restored);
        done.resolve(count);
        return count;
      },
    });
    return { db, auto, async query() {
      const search = retrieval.tools.find(tool => tool.name === "memory_search")!;
      await search.execute({ query: "probe", mode: "vector" }, context());
      const timer = setTimeout(() => done.reject(new Error(`${name}: query did not wake pending work`)), 3000);
      try { assert.equal(await done.promise, 1); } finally { clearTimeout(timer); }
    } };
  }

  const instances: ReturnType<typeof reload>[] = [];
  try {
    const db = openIndexAt(file)!;
    try {
      for (const { workspaceDir, relative, text } of projects) {
        await mkdir(workspaceDir);
        const source = path.join(home, relative);
        await mkdir(path.dirname(source), { recursive: true });
        await writeFile(source, text);
        indexDocument({ db, file: source, root: "home", text,
          bytes: text.length, mtime: Date.now(), model });
        const writer = createAutoEmbedScheduler({ enabled: true, pending: { db, workspaceDir, model },
          log: () => {}, embedMissing: async () => assert.fail("unexpected startup inference") });
        writer.schedule(relative);
        await writer.dispose();
      }
    } finally { db.close(); }

    for (const project of projects) instances.push(reload(project));
    const [a, b] = instances;
    const markers = () => a.db.prepare("SELECT key,value FROM memory_index_meta WHERE key GLOB 'mem-plus-pending-embed:*' ORDER BY rowid").all();
    const vectors = () => b.db.prepare("SELECT path FROM memory_index_chunks WHERE length(embedding)>0 ORDER BY path").all().map(row => row.path);
    const before = markers();
    assert.equal(before.length, 2);
    await Bun.sleep(25);
    assert.deepEqual(probes, []);
    assert.deepEqual(vectors(), []);
    await a.query();
    assert.deepEqual(markers(), [before[1]], "alpha must leave beta's original ticket intact");
    assert.deepEqual(vectors(), [projects[0].relative]);
    assert.deepEqual(probes, ["alpha"]);
    await b.query();
    assert.deepEqual(markers(), []);
    assert.deepEqual(vectors(), projects.map(p => p.relative).sort());
    assert.deepEqual(wakes, ["alpha", "beta"]);
    assert.deepEqual(probes, wakes);
    assert.equal(sent.length, 2);
    for (const [i, { name, relative, workspaceDir, text }] of projects.entries()) {
      assert.ok(sent[i].startsWith(`${name}:`) && sent[i].endsWith(`latest ${name}`));
      assert.ok(a.db.prepare("SELECT 1 FROM memory_index_chunks WHERE path=? AND length(embedding)=0").get(relative));
      // Both vectors are identical: only project scoping can exclude the other hit.
      const { tools } = buildMemoryTools({ db: instances[i].db, workspaceDir, model, log: () => {},
        service: { embed: async () => [1, 0, 0] } as unknown as RetrievalDeps["service"] });
      const search = tools.find(tool => tool.name === "memory_search")!;
      const get = tools.find(tool => tool.name === "memory_get")!;
      const result = await search.execute({ query: "unrelatedsemanticneedle", mode: "vector", scope: "project" }, context());
      const meta = result.metadata;
      assert.equal(meta.available, true);
      assert.equal(meta.error, undefined);
      assert.equal(meta.requestedMode, "vector");
      assert.equal(meta.mode, "vector");
      assert.deepEqual(meta.ranking, { lane: "vector" });
      assert.doesNotMatch(String(result.content), /Search degraded|Semantic search is not active/i);
      const hits = meta.chunks as { path: string; startLine: number; endLine: number; vectorScore: number }[];
      assert.deepEqual(hits.map(hit => hit.path), [relative]);
      const hit = hits[0];
      const original = text.split("\n");
      assert.ok(hit.vectorScore > 0.99 && hit.startLine > 1);
      assert.equal(hit.endLine, original.length);
      const lines = hit.endLine - hit.startLine + 1;
      const excerpt = await get.execute({ path: hit.path, from: hit.startLine, lines }, context());
      assert.equal(excerpt.metadata.error, undefined);
      assert.equal(excerpt.metadata.path, relative);
      assert.equal(excerpt.metadata.from, hit.startLine);
      assert.equal(excerpt.metadata.lines, lines);
      assert.ok(String(excerpt.content).endsWith("\n\n" + original.slice(hit.startLine - 1, hit.endLine).join("\n")));
    }
    assert.deepEqual(wakes, ["alpha", "beta"]);
    console.log("PASS shared index reload: markers 2 -> 1 -> 0, both project vector hits and exact memory_get excerpts");
  } finally {
    for (const { auto, db } of instances) { await auto.dispose(); db.close(); }
  }
}

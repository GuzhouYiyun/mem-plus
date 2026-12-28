// bun qa/probes/probe-a1-new-memory.mts (~65 seconds with production timers)
// Drive the source plugin with host events and a loopback inference service.
// Only the host, model responses and the calendar day change are simulated.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, unlink, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { mock } from "bun:test";
import type { MemoryTool } from "../../plugin/src/memory-tools.js";

if (process.argv[2] !== "--child") {
  const scratch = join(tmpdir(), "opencode");
  await mkdir(scratch, { recursive: true });
  const root = await mkdtemp(join(scratch, "a1-new-memory-"));
  let deadline: ReturnType<typeof setTimeout> | undefined;
  try {
    const child = Bun.spawn([process.execPath, import.meta.path, "--child"], {
      stdout: "inherit", stderr: "inherit", env: { ...process.env, A1_PROBE_ROOT: root },
    });
    deadline = setTimeout(() => { console.error("A1 child timed out"); child.kill(); }, 115_000);
    assert.equal(await child.exited, 0, "A1 child exit status");
  } finally {
    clearTimeout(deadline);
    await rm(root, { recursive: true, force: true });
  }
} else await run();

async function run() {
  const root = process.env.A1_PROBE_ROOT;
  assert.ok(root && /[/\\]a1-new-memory-[^/\\]+$/.test(root));
  for (const key of ["OPENCODE_CONFIG_DIR", "OPENCODE_CONFIG", "OPENCODE_CONFIG_CONTENT", "OPENCLAW_CONFIG_PATH"]) {
    delete process.env[key];
  }
  const config = join(root, "config");
  const state = join(config, "opencode", "mem-plus");
  Object.assign(process.env, {
    XDG_CONFIG_HOME: config, XDG_STATE_HOME: join(root, "state"),
    XDG_DATA_HOME: join(root, "data"), XDG_CACHE_HOME: join(root, "cache"),
    OPENCLAW_STATE_DIR: state, OPENCLAW_HOME: root,
  });
  const workspaceDir = join(root, "project");
  const modelPath = join(root, "a1-model.gguf");
  const model = `${modelPath}@llamacpp`;
  await mkdir(workspaceDir);
  await mkdir(state, { recursive: true });
  await writeFile(modelPath, "availability sentinel, never opened by an inference engine");

  const tokens = ["a1amberlanded", "a1violetlanded"];
  const raw = ["a1ambertranscript", "a1violettranscript"];
  const queries = ["a1semanticquestionone", "a1semanticquestiontwo"];
  const wikiToken = "a1wikiuntouched";
  const requests: { priority: string; input: string; loaded: boolean }[] = [];
  const serverErrors: unknown[] = [];
  let loaded = false;
  let healthCount = 0;
  const loopback = createServer(async (req, res) => {
    try {
      res.setHeader("content-type", "application/json");
      if (req.method === "GET" && req.url === "/health") {
        healthCount++;
        res.end(JSON.stringify({ ok: true, service: "mem-plus", loaded: { embed: loaded } }));
        return;
      }
      assert.equal(req.url, "/embed");
      assert.equal(req.method, "POST");
      let body = "";
      for await (const chunk of req) body += chunk;
      const { priority, input } = JSON.parse(body);
      assert.equal(typeof input, "string");
      requests.push({ priority, input, loaded });
      const slot = priority === "query" ? queries.indexOf(input) : tokens.findIndex(token => input.includes(token));
      assert.ok(loaded && slot >= 0, `unexpected ${priority} embedding: ${input}`);
      res.end(JSON.stringify({ vector: slot === 0 ? [1, 0, 0] : [0, 1, 0] }));
    } catch (error) {
      serverErrors.push(error);
      res.writeHead(500).end("{}");
    }
  });
  let dispose: (() => Promise<void>) | undefined;
  let db: DatabaseSync | undefined;
  const realNow = Date.now;
  const started = performance.now();
  let readLog = async () => "";
  try {
    await new Promise<void>((resolve, reject) => {
      loopback.once("error", reject);
      loopback.listen(0, "127.0.0.1", resolve);
    });
    const address = loopback.address();
    assert.ok(address && typeof address !== "string");
    const options = {
      model: { embed: true, embedPath: modelPath },
      service: { url: `http://127.0.0.1:${address.port}`, autostart: false, autoPrepareRuntime: false, pauseOnBattery: false },
      web: { host: "127.0.0.1", port: 0 }, wiki: { enabled: true }, archive: { enabled: false },
    };
    await writeFile(join(state, "config.jsonc"), JSON.stringify(options));

    const transcripts = new Map<string, { id: string; type: string; text?: string; content?: { type: string; text: string }[] }[]>();
    const parent = join(import.meta.dir, "..", "..", "plugin", "src");
    const hostClientPath = Bun.resolveSync("@opencode/client", parent);
    const hostServicePath = Bun.resolveSync("@opencode/client/service", parent);
    const actualClient = await import(hostClientPath);
    const actualService = await import(hostServicePath);
    mock.module(hostClientPath, () => ({ ...actualClient, OpenCode: { ...actualClient.OpenCode,
      make: () => ({ message: { list: async ({ sessionID }: { sessionID: string }) => ({
        data: (transcripts.get(sessionID) ?? []).toReversed(), cursor: {},
      }) } }),
    } }));
    mock.module(hostServicePath, () => ({ ...actualService, Service: { ...actualService.Service,
      discover: async () => ({ url: "http://127.0.0.1:0" }), headers: () => ({}),
    } }));

    // Import the production source directly so the package bootstrap is not asked
    // to repair repository dependencies or write under node_modules.
    const { default: plugin } = await import("../../plugin/src/index.js");
    const { dailyMemoryFile, dreamingMarker, logFile } = await import("../../plugin/src/paths.js");
    const { indexPath, memoryRelativePath, openIndexAt } = await import("../../plugin/src/memory-index.js");
    const { indexWrittenFile } = await import("../../plugin/src/memory-scan.js");
    const { formatMemoryDreamingDay } = await import("../../extensions/memory-core/src/capture/day.js");
    readLog = () => readFile(logFile(), "utf8").catch(() => "");
    const until = async <T>(label: string, check: () => T | undefined | Promise<T | undefined>, ms = 8000): Promise<T> => {
      const end = performance.now() + ms;
      for (;;) {
        if (serverErrors.length) throw serverErrors[0];
        const result = await check();
        if (result !== undefined) return result;
        assert.ok(performance.now() < end, `${label} timed out`);
        await Bun.sleep(25);
      }
    };

    const dayOne = Date.now();
    // Start shortly before midnight so a small clock step changes the daily
    // file without expiring the first marker's 24-hour TTL.
    const beforeMidnight = new Date(dayOne);
    beforeMidnight.setHours(23, 50, 0, 0);
    let shift = beforeMidnight.getTime() - dayOne;
    Date.now = () => realNow() + shift;
    const dayFor = async () => {
      const marker = dreamingMarker();
      await mkdir(dirname(marker), { recursive: true });
      await writeFile(marker, formatMemoryDreamingDay(Date.now()));
      return dailyMemoryFile(workspaceDir, Date.now());
    };
    const firstFile = await dayFor();
    const firstPath = memoryRelativePath(firstFile);
    const seedDb = openIndexAt(indexPath());
    assert.ok(seedDb);
    try {
      // The normal Wiki scan is FTS-only. Deliberately give a same-path Wiki
      // row the active model identity to exercise the automatic corpus fence.
      await mkdir(dirname(firstFile), { recursive: true });
      await writeFile(firstFile, `# Wiki fixture\n\n${wikiToken}\n`);
      assert.ok(await indexWrittenFile({ db: seedDb, file: firstFile, root: "wiki", project: "", model,
        log: (message, detail) => { if (message.includes("failed")) console.error(message, detail); } }));
      await unlink(firstFile);
    } finally { seedDb.close(); }

    const tools = new Map<string, MemoryTool>();
    const events: unknown[] = [];
    let wake: (() => void) | undefined;
    const send = (type: string, data: object) => { events.push({ type, data, directory: workspaceDir }); wake?.(); };
    const kv = new Map<string, unknown>();
    const modelCalls: number[] = [];
    const ctx = {
      location: { directory: workspaceDir }, options,
      storage: {
        get: async (key: string) => kv.get(key),
        set: async (key: string, value: unknown) => { kv.set(key, value); },
        remove: async (key: string) => { kv.delete(key); },
        scan: async ({ prefix, after, limit = 500 }: { prefix: string; after?: string; limit?: number }) => {
          const keys = [...kv.keys()].filter(key => key.startsWith(prefix) && (!after || key > after)).sort();
          const entries = keys.slice(0, limit).map(key => ({ key, value: kv.get(key) }));
          return { entries, ...(keys.length > limit ? { next: entries.at(-1)!.key } : {}) };
        },
      },
      session: {
        context: async ({ sessionID }: { sessionID: string }) => transcripts.get(sessionID),
        get: async ({ sessionID }: { sessionID: string }) => ({ id: sessionID, title: sessionID,
          location: { directory: workspaceDir }, time: { created: Date.now(), updated: Date.now() } }),
        hook: async () => ({ dispose: async () => {} }),
      },
      model: { default: async () => ({ data: undefined }), list: async () => ({ data: [] }) },
      generate: { text: async ({ prompt }: { prompt: string }) => {
        const slot = raw.findIndex(token => prompt.includes(token));
        assert.ok(slot >= 0 && prompt.includes('"required":["summary","type","tags"]'), "capture must extract this turn");
        modelCalls.push(slot);
        return { text: JSON.stringify({ summary: `## Request\nCheck the build output.\n\n## Outcome\n${tokens[slot]} with the source line intact.`,
          type: "bug-fix", tags: ["build"] }) };
      } },
      tool: { transform: async (edit: (editor: { add: (tool: MemoryTool) => void }) => void) =>
        edit({ add: tool => { tools.set(tool.name, tool); } }) },
      event: { subscribe: async function* ({ signal }: { signal: AbortSignal }) {
        const resume = () => wake?.();
        signal.addEventListener("abort", resume, { once: true });
        try {
          while (!signal.aborted) {
            if (events.length) yield events.shift();
            else await new Promise<void>(resolve => { wake = resolve; });
          }
        } finally { signal.removeEventListener("abort", resume); }
      } },
    };
    dispose = await plugin.setup(ctx as unknown as Parameters<typeof plugin.setup>[0]);
    await until("empty startup sweep", async () => (await readLog()).includes("startup sweep: no outcomes") ? true : undefined);
    db = new DatabaseSync(indexPath(), { readOnly: true });
    const view = db;
    const pending = () => Number(view.prepare("SELECT count(*) AS n FROM memory_index_meta WHERE key GLOB 'mem-plus-pending-embed:*'").get()!.n);
    const vectors = () => view.prepare("SELECT path,source,model FROM memory_index_chunks WHERE length(embedding)>0 ORDER BY path").all();
    const fts = (query: string) => view.prepare(`SELECT DISTINCT c.path,c.source FROM memory_index_chunks_fts
      JOIN memory_index_chunks c ON c.id=memory_index_chunks_fts.id WHERE memory_index_chunks_fts MATCH ?`).all(query);
    const call = async (name: string, args: Record<string, unknown>) => {
      const tool = tools.get(name);
      assert.ok(tool, `missing registered tool ${name}`);
      return tool.execute(args, { signal: AbortSignal.timeout(5000) } as Parameters<MemoryTool["execute"]>[1]);
    };
    type Hit = { path: string; source: string; startLine: number; endLine: number; vectorScore?: number };
    const hits = (metadata: Record<string, unknown>) => {
      assert.equal(metadata.error, undefined);
      assert.ok(Array.isArray(metadata.chunks));
      return metadata.chunks as Hit[];
    };
    async function capture(slot: number, file: string, expectedPending: number) {
      const sessionID = `a1-session-${slot}`;
      const id = `a1-prompt-${slot}`;
      const text = "Check the build output.";
      transcripts.set(sessionID, [{ id, type: "user", text },
        { id: `${id}-reply`, type: "assistant", content: [{ type: "text", text: raw[slot]! }] },
        { id: `${id}-idle`, type: "idle" }]);
      send("session.execution.started.1", { sessionID });
      send("session.inbox.enqueued.1", { sessionID, inboxID: id, item: { type: "user", payload: { text }, delivery: "queue" } });
      send("session.execution.succeeded.1", { sessionID });

      const path = memoryRelativePath(file);
      const token = tokens[slot]!;
      await until(`${token} queued`, () => pending() === expectedPending ? true : undefined);
      const markdown = await readFile(file, "utf8");
      const lines = markdown.split(/\r?\n/);
      const line = lines.findIndex(text => text.includes(token)) + 1;
      assert.ok(line > 1);
      assert.deepEqual(fts(token).map(row => [row.path, row.source]), [[path, "memory"]]);
      const snapshot = fts(raw[slot]!);
      assert.equal(snapshot.length, 1);
      assert.notEqual(snapshot[0]!.path, path);
      const textResult = await call("memory_search", { query: token, mode: "text" });
      assert.equal(textResult.metadata.mode, "text");
      assert.ok(hits(textResult.metadata).some(h => h.path === path && h.startLine <= line && line <= h.endLine));
      return { path, line, lines };
    }

    const wikiBefore = () => view.prepare("SELECT * FROM memory_index_chunks WHERE path=? AND source='wiki' ORDER BY id").all(firstPath);
    const wiki = wikiBefore();
    assert.ok(wiki.length > 0 && wiki.every(row => row.model === model));
    const first = await capture(0, firstFile, 1);
    await until("cold automatic readiness check", async () =>
      (await readLog()).includes("model not loaded, 1 document(s) queued") ? true : undefined, 40_000);
    assert.equal(healthCount > 0, true);
    assert.equal(pending(), 1);
    assert.deepEqual(requests, []);
    assert.deepEqual(vectors(), []);
    console.log("PASS event capture -> Markdown -> FTS; cold readiness leaves one marker and sends zero /embed requests");

    // A second captured day gives the same production scheduler two distinct
    // documents. No semantic query has been sent; the next write must wake it.
    shift += 20 * 60 * 1000;
    const secondFile = await dayFor();
    assert.notEqual(secondFile, firstFile);
    loaded = true;
    const second = await capture(1, secondFile, 2);
    assert.deepEqual(modelCalls, [0, 1]);
    assert.deepEqual(requests, []);
    await until("automatic batch embeds both captured documents", async () =>
      /auto-embed: 2 chunk\(s\) from new memory/.test(await readLog()) ? true : undefined, 40_000);
    assert.equal(pending(), 0);
    assert.deepEqual(requests.map(r => r.priority), ["background", "background"]);
    assert.deepEqual(requests.map(r => tokens.find(token => r.input.includes(token))).sort(), [...tokens].sort());
    assert.deepEqual(vectors().map(row => [row.path, row.source, row.model]),
      [first, second].map(({ path }) => [path, "memory", model]));
    assert.deepEqual(wikiBefore(), wiki);
    assert.deepEqual(fts(wikiToken).map(row => [row.path, row.source]), [[firstPath, "wiki"]]);

    const verified = [];
    for (const [slot, item] of [first, second].entries()) {
      const query = queries[slot]!;
      assert.deepEqual(fts(query), []);
      const result = await call("memory_search", { query, mode: "vector" });
      assert.equal(result.metadata.mode, "vector");
      assert.equal(result.metadata.requestedMode, "vector");
      assert.deepEqual(result.metadata.ranking, { lane: "vector" });
      assert.deepEqual(hits(result.metadata).map(hit => hit.path), [item.path]);
      const [hit] = hits(result.metadata);
      assert.ok(hit && hit.source === "memory" && (hit.vectorScore ?? 0) > 0.99);
      assert.ok(hit.startLine <= item.line && item.line <= hit.endLine);
      const count = hit.endLine - hit.startLine + 1;
      const excerpt = await call("memory_get", { path: hit.path, from: hit.startLine, lines: count });
      assert.equal(excerpt.metadata.path, item.path);
      assert.equal(excerpt.metadata.from, hit.startLine);
      assert.equal(excerpt.metadata.lines, count);
      const expected = [`# ${item.path}`, "", `\`lines ${hit.startLine}-${hit.endLine} of ${item.lines.length}\``, "",
        item.lines.slice(hit.startLine - 1, hit.endLine).join("\n")];
      if (hit.endLine < item.lines.length) {
        expected.push("", `_More content follows: memory_get { path: "${item.path}", from: ${hit.endLine + 1} }._`);
      }
      assert.equal(excerpt.content, expected.join("\n"));
      verified.push({ path: item.path, line: item.line, from: hit.startLine, to: hit.endLine, score: hit.vectorScore });
    }
    assert.deepEqual(requests.map(r => r.priority), ["background", "background", "query", "query"]);
    assert.deepEqual(serverErrors, []);
    console.log("PASS new-write wake, both queued documents served, same-path Wiki unchanged, vector hits and exact source excerpts");
    console.log(JSON.stringify({ model: `${modelPath.split(/[/\\]/).at(-1)}@llamacpp`, pending: [1, 2, 0],
      hits: verified, ms: Math.round(performance.now() - started) }));
  } catch (error) {
    console.error((await readLog()).split("\n").slice(-35).join("\n"));
    throw error;
  } finally {
    try { await dispose?.(); }
    finally {
      Date.now = realNow;
      db?.close();
      if (loopback.listening) {
        loopback.closeAllConnections();
        await new Promise<void>(resolve => loopback.close(() => resolve()));
      }
    }
  }
}

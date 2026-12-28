// bun qa/probes/probe-web-library.mts [isolated-package]
// Real index, on-disk sources, capture pipeline and HTTP server; simulated host, extraction and restart.
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

if (process.argv[2] !== "--child") {
  const root = await mkdtemp(path.join(tmpdir(), "opencode", "web-library-"));
  try {
    const child = Bun.spawn([process.execPath, import.meta.path, "--child", root, path.resolve(process.argv[2] ?? ".")],
      { stdout: "inherit", stderr: "inherit" });
    assert.equal(await child.exited, 0);
  } finally { await rm(root, { recursive: true, force: true }); }
} else {
const root = process.argv[3]!;
const pkg = process.argv[4]!;
const load = (file: string) => import(pathToFileURL(path.join(pkg, file)).href);
process.env.XDG_CONFIG_HOME = path.join(root, "config");
process.env.OPENCLAW_STATE_DIR = path.join(root, "state");
delete process.env.OPENCODE_CONFIG_DIR;
  const { startWebServer } = await load("plugin/src/web/server.ts");
  const { memoryHomeDir, stateRoot, projectSlug } = await load("plugin/src/paths.ts");
  const { openIndexAt, indexDocument } = await load("plugin/src/memory-index.ts");
  const { configureMemoryCoreDreamingState } = await load("extensions/memory-core/src/dreaming-state.ts");
  const { createStorageOpenKeyedStore } = await load("plugin/src/kv.ts");
  const { recordCapturePrompt, recordCaptureAttempt } = await load("extensions/memory-core/src/capture/landing.ts");
  const { performCapture, pauseDeletedCaptureSession } = await load("extensions/memory-core/src/capture/pipeline.ts");
  const { createCaptureDependencies, snapshotTurnReader } = await load("plugin/src/capture-deps.ts");
  const { getOrCreateAuthToken, AUTH_HEADER } = await load("plugin/src/web/auth-token.ts");
  const home = memoryHomeDir();
  assert.ok(home.startsWith(root + path.sep));
  const workspaceDir = path.join(root, "test_app");
  const current = projectSlug(workspaceDir), other = projectSlug(path.join(root, "else", "test_app"));
  const values = new Map<string, unknown>();
  configureMemoryCoreDreamingState(createStorageOpenKeyedStore({ storage: {
    get: async (key: string) => values.get(key), set: async (key: string, value: unknown) => values.set(key, value),
    remove: async (key: string) => { values.delete(key); },
    scan: async ({ prefix }: { prefix: string }) => ({ entries: [...values].filter(([k]) => k.startsWith(prefix)).map(([key, value]) => ({ key, value })) }),
  } }), { writeWorkspaceDir: home });
  const db = openIndexAt(path.join(root, "index.db")); assert.ok(db);
  async function index(relative: string, text: string, corpus = "home") {
    const file = path.join(home, relative);
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, text);
    indexDocument({ db, file, root: corpus, text, bytes: Buffer.byteLength(text), mtime: Date.now() });
    return file;
  }
  const local = await index(`memory/${current}/2026-12-12.md`, "## Decision\r\n\r\nSearchableMarker 索引先检查文件来源。\r\n");
  await index(`memory/${current}/2026-12-10-reply.md`, "SearchableMarker PRIVATE_SNAPSHOT");
  await index(`memory/${other}/2026-12-12.md`, "SearchableMarker OTHER_WORKSPACE");
  await index("MEMORY.md", "- SearchableMarker LONG_TERM\n");
  await index("reference.md", "SearchableMarker PRIVATE_WIKI", "wiki");
  for (let day = 1; day <= 11; day++) await index(`memory/${current}/2026-12-${String(day).padStart(2, "0")}.md`, `Note ${day} from the current project.`);
  const configFile = path.join(stateRoot(), "config.jsonc");
  await writeFile(configFile, '{ // keep\n "model": { "embed": false }\n}');
  await recordCapturePrompt({ workspaceDir, sessionId: "fixture", messageId: "first", content: "PRIVATE_QUESTION", nowMs: Date.now() });
  await recordCapturePrompt({ workspaceDir: root, sessionId: "other", messageId: "other", content: "OTHER_QUESTION", nowMs: Date.now() });
  for (const attempts of [1, 3]) {
    let pending = await recordCapturePrompt({ workspaceDir, sessionId: "fixture", messageId: String(attempts), content: "PRIVATE_QUESTION" });
    for (let i = 0; i < attempts; i++) pending = await recordCaptureAttempt(pending);
  }
  let calls = 0;
  const child = Object.assign(new EventEmitter(), { exitCode: null, signalCode: null });
  const server = await startWebServer({ host: "127.0.0.1", port: 0, dir: path.join(pkg, "web/dist"), authUser: "", authPassword: "" },
    { db, workspaceDir, restartHost: async (check: () => boolean) => { assert.ok(check()); calls++; return child; } }, () => {});
  assert.ok(server.url);
  const headers = { [AUTH_HEADER]: getOrCreateAuthToken(), "content-type": "application/json", origin: server.url };
  const call = async (route: string, body?: object, method = body ? "POST" : "GET", overrides = {}) => fetch(server.url + "/api/" + route,
    { method, headers: { ...headers, ...overrides }, ...(body ? { body: JSON.stringify(body) } : {}) });
  const data = async (route: string, body?: object) => {
    const response = await call(route, body);
    const value = await response.json() as any;
    assert.equal(response.status, 200, JSON.stringify({route, value}));
    return value.data;
  };
  try {
    const catalog = await data("library");
    assert.deepEqual(catalog.projects, [current, other]);
    // Check the entire envelope: no prompt, session/message IDs, provider errors or other workspace details.
    const baseline = { current, waiting: 0, retrying: 0, exhausted: 1, historyBackoff: 0, pausedDeleted: 0, pausedMissing: 0 };
    const checkQueue = async (counts: Partial<typeof baseline>) => {
      const response = await call("library/capture");
      assert.equal(response.status, 200);
      assert.deepEqual(await response.json(), { success: true, data: { ...baseline, ...counts } });
    };
    assert.equal((await call("library/capture", undefined, "GET", { [AUTH_HEADER]: "" })).status, 401);
    await checkQueue({ waiting: 1, retrying: 1 });
    assert.equal(await pauseDeletedCaptureSession(root, "other"), 1);
    await checkQueue({ waiting: 1, retrying: 1 });
    assert.equal(await pauseDeletedCaptureSession(workspaceDir, "fixture"), 2);
    await checkQueue({ pausedDeleted: 2 });

    const host = { location: { directory: workspaceDir }, session: { context: async () => [] } };
    const deps = createCaptureDependencies(host, async () => JSON.stringify({ type: "skip", summary: "", tags: [] }),
      async (sessionID: string) => {
        if (sessionID === "missing-session") throw { _tag: "SessionNotFoundError", sessionID, message: "PRIVATE_ERROR" };
        return { data: [] };
      });
    const restore = (sessionId: string, messageId: string, directory = workspaceDir) => {
      const restoredTurn = snapshotTurnReader(directory, sessionId, [
        { type: "user", id: messageId, text: "PRIVATE_QUESTION" },
        { type: "assistant", id: "answer", content: [{ type: "text", text: "PRIVATE_REPLY" }] },
        { type: "idle", id: "terminal", outcome: "succeeded" },
      ], new Set([messageId]));
      return performCapture({ sessionId, deps: { ...deps, restoredTurn } });
    };
    assert.deepEqual(await restore("fixture", "first", root), []);
    assert.deepEqual(await restore("fixture", "wrong-message"), []);
    await checkQueue({ pausedDeleted: 2 });
    assert.equal((await restore("fixture", "first"))[0]?.kind, "skipped");
    await checkQueue({ pausedDeleted: 1 });
    assert.equal((await restore("fixture", "1"))[0]?.kind, "skipped");
    await checkQueue({});

    for (const sessionId of ["missing-message", "missing-session"]) {
      const row = await recordCapturePrompt({ workspaceDir, sessionId, messageId: "anchor", content: "PRIVATE_QUESTION" });
      await recordCaptureAttempt(row);
      const sweep = (nowMs: number) => performCapture({ sessionId, nowMs, deps });
      const now = Date.now() + (sessionId === "missing-session" ? 60_000 : 0);
      // First missing message is immediately eligible; a missing session already backs off.
      assert.equal((await sweep(now))[0]?.kind, "failed");
      await checkQueue(sessionId === "missing-message" ? { retrying: 1 } : { historyBackoff: 1 });
      assert.equal((await sweep(now + 60_000))[0]?.kind, "failed");
      await checkQueue({ historyBackoff: 1 });
      assert.equal((await sweep(now + 360_000))[0]?.kind, "failed");
      await checkQueue({ pausedMissing: 1 });
      assert.deepEqual(await sweep(now + 86_400_000), []);
      if (sessionId === "missing-session") {
        assert.equal(await pauseDeletedCaptureSession(workspaceDir, sessionId), 1);
        await checkQueue({ pausedDeleted: 1 });
      }
      assert.equal((await restore(sessionId, "anchor"))[0]?.kind, "skipped");
      await checkQueue({});
    }
    console.log("PASS capture queue: exclusive counts, source backoff, deletion and missing-source pauses, exact recovery, scope and privacy");
    const first = await data("library/search", {project:current});
    const last = await data("library/search", {project:current,offset:first.limit});
    assert.equal(first.more,true); assert.equal(last.more,false);
    assert.equal(new Set([...first.items,...last.items].map(hit=>hit.id)).size,12);
    const find = async (project: string, query = "SearchableMarker", day = "") => (await data("library/search", {project,query,day})).items;
    const hits = await find(current); assert.equal(hits.length,1);
    assert.match(hits[0].preview,/索引先检查/);
    assert.equal((await find(current,"文件来源")).length,1);
    assert.equal((await find(current,"来源")).length,1);
    assert.equal((await find(current,"SearchableMarker","2026-12-01")).length,0);
    assert.match((await find(other))[0].preview,/OTHER_WORKSPACE/);
    assert.match((await find("longTerm"))[0].preview,/LONG_TERM/);
    assert.equal((await call("library/search",{project:"../"})).status,400);
    assert.equal((await call("library/search",{project:current},"POST",{[AUTH_HEADER]:""})).status,401);
    console.log("PASS catalog, capture counts, paging, Chinese and Latin keywords, project/day/global boundaries");
    const {id,hash,start,end}=hits[0];
    const source = {id,hash,project:current};
    assert.equal((await data("library/source",source)).text,(await readFile(local,"utf8")).split(/\r?\n/).slice(start-1,end).join("\n"));
    assert.equal((await call("library/source",{...source,project:other})).status,404);
    await writeFile(local,"Rewritten elsewhere.");
    assert.equal((await call("library/source",source)).status,409);
    assert.equal((await find(current)).length,0);
    await rm(local); assert.equal((await find(current)).length,0);
    console.log("PASS source excerpt, stale and missing files, no stale index preview");
    const config = await data("config");
    const restart = (sha256: string, custom = {}) => call("config/restart", {sha256, instance:config.restart.instance}, "POST", custom);
    assert.equal((await restart(config.sha256)).status,409);
    assert.equal((await call("config", {sha256:config.sha256,options:config.options}, "PUT")).status,200);
    assert.equal((await data("config")).restartNeeded,false);
    assert.equal((await call("config", {sha256:config.sha256,options:{model:{hostedModel:"fixture/test#high"}}}, "PUT")).status,200);
    const saved = await data("config"); assert.ok(saved.restartNeeded);
    assert.equal((await restart(config.sha256)).status,409);
    assert.equal((await restart(saved.sha256,{origin:"https://fixture.invalid"})).status,403);
    assert.equal((await restart(saved.sha256,{[AUTH_HEADER]:""})).status,401);
    assert.equal((await call("config/restart")).status,405);
    assert.equal(calls,0);
    assert.equal((await restart(saved.sha256)).status,202);
    assert.equal((await restart(saved.sha256)).status,409);
    assert.equal((await data("config")).restart.state,"pending");
    assert.equal(calls,1);
    child.emit("exit",1);
    assert.equal((await data("config")).restart.state,"failed");
    assert.equal((await data("config")).restartNeeded,true);
    assert.match(await readFile(configFile,"utf8"),/fixture\/test#high/);
    console.log("PASS real JSONC save, manual restart only, stale state, duplicate, origin and failed launch handling");
  } finally { await server.stop(); db.close(); }
}

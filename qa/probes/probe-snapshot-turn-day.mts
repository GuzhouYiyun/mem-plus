// bun qa/probes/probe-snapshot-turn-day.mts
// B3: check the public search/get contract against independently labelled source lines.
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { MemoryTool, RetrievalDeps } from "../../plugin/src/memory-tools.js";
import type { PluginContext } from "../../plugin/src/opencode.js";

const scratch = path.join(tmpdir(), "opencode");
await mkdir(scratch, { recursive: true });
// On Windows, Bun may hold a workspace handle until the tool process exits.
if (process.argv[2] !== "--child") {
  const temp = await mkdtemp(path.join(scratch, "snapshot-turn-day-"));
  try {
    const child = Bun.spawn([process.execPath, import.meta.path, "--child", temp], { stdout: "inherit", stderr: "inherit" });
    assert.equal(await child.exited, 0);
  } finally {
    await rm(temp, { recursive: true, force: true, maxRetries: 5 });
  }
  process.exit(0);
}
const root = process.argv[3]!;
const config = { XDG_CONFIG_HOME: path.join(root, "config"), OPENCLAW_STATE_DIR: path.join(root, "state"),
  OPENCODE_CONFIG_DIR: path.join(root, "opencode-config"), TZ: "Asia/Shanghai" };
const previous = Object.fromEntries(Object.keys(config).map(key => [key, process.env[key]]));
const clock = Date.now;
type Hit = { path: string; startLine: number; endLine: number; day: string | null; project: string;
  citation: string; vectorScore?: number; snapshotRole?: string };
type Window = { since?: string; until?: string };

try {
  Object.assign(process.env, config);
  Date.now = () => Date.parse("2026-08-08T04:00:00Z");
  const { memoryHomeDir, projectSlug } = await import("../../plugin/src/paths.js");
  const { openIndexAt, indexDocument, storeVector, search: searchIndex } = await import("../../plugin/src/memory-index.js");
  const { buildMemoryTools } = await import("../../plugin/src/memory-tools.js");
  const { renderSessionSnapshot } = await import("../../plugin/src/snapshot.js");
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
    scan: async ({ prefix }: { prefix: string }) => ({ entries: [...state].filter(([key]) => key.startsWith(prefix))
      .map(([key, value]) => ({ key, value })) }),
  } } as unknown as PluginContext));
  const workspaceDir = path.join(root, "pier"), other = path.join(root, "inland");
  await Promise.all([mkdir(workspaceDir), mkdir(other)]);
  const project = projectSlug(workspaceDir);
  const db = openIndexAt(path.join(root, "index.db"));
  assert.ok(db, "production SQLite driver required");
  try {
    const query = "tideledger", model = "turn-day-synthetic";
    // Every matching passage has the same vector, including foreign and undated controls.
    const encode = (text: string) => [Number(text.includes(query)), 0];
    const { tools } = buildMemoryTools({ db, workspaceDir, model,
      service: { embed: async (text: string) => encode(text) } as RetrievalDeps["service"], log: () => {} });
    const search = tools.find(t => t.name === "memory_search")!;
    const get = tools.find(t => t.name === "memory_get")!;
    let serial = 0;
    function context() {
      const id = ++serial;
      return { sessionID: `ses_turn_${id}`, messageID: `msg_turn_${id}`, id: `call_turn_${id}`, agent: "probe",
        signal: new AbortController().signal, progress: async () => {} } as Parameters<MemoryTool["execute"]>[1];
    }
    const files = new Map<string, string[]>();
    async function put(name: string, text: string, dir = workspaceDir) {
      const relative = `memory/${projectSlug(dir)}/${name}.md`;
      files.set(relative, text.split("\n"));
      const file = path.join(home, relative);
      await mkdir(path.dirname(file), { recursive: true });
      await writeFile(file, text);
      indexDocument({ db, file, root: "home", text, bytes: Buffer.byteLength(text), mtime: Date.now(), model });
      const rows = db.prepare("SELECT id, text FROM memory_index_chunks WHERE path = ?").all(relative) as
        { id: string; text: string }[];
      assert.ok(rows.some(row => row.text.includes(query)), relative);
      for (const row of rows) if (row.text.includes(query)) storeVector({ db, chunkId: row.id, model, vector: encode(row.text) });
      return relative;
    }

    const fileDay = "2026-08-05", early = "2026-08-06", late = "2026-08-07";
    const created = Date.parse(`${fileDay}T04:00:00Z`);
    // Both headings say Aug 6 UTC. Local times are 23:59 and 00:01.
    const before = Date.parse(`${early}T15:59:00Z`), after = Date.parse(`${early}T16:01:00Z`);
    assert.equal(new Date(after).getDate(), 7);
    const first = "tideledger 初始水位。", prior = "tideledger 夜班读数。", next = "tideledger 凌晨复测。";
    const fenced = "tideledger 示例内的读数。", tail = "tideledger 末尾校准值。";
    const body = [next, "", "```md", "## 2026-08-09T03:00:00.000Z · assistant", "", fenced, "```", "",
      ...Array.from({ length: 240 }, (_, i) => `测点 ${i}：复核刻度和浮标位置，记录潮差与风向。`), tail].join("\n");
    const text = renderSessionSnapshot({ workspaceDir,
      session: { id: "ses_pier", title: "Pier", time: { created, updated: after } },
      messages: [first, prior, body].map((value, i) => ({ id: `msg_pier_${i}`, type: "user" as const,
        time: { created: [created, before, after][i]! }, text: value })),
    });
    const snapshot = await put(`${fileDay}-pier`, text);
    const diary = await put(`${late}-shift`, "tideledger 日记记录。\n");
    const undated = await put("manual", "tideledger 常用手册。\n");
    await put(`${late}-foreign`, "tideledger 外项目读数。\n", other);
    const lines = files.get(snapshot)!;
    function line(value: string) {
      const n = lines.indexOf(value) + 1;
      assert.ok(n > 0 && n === lines.lastIndexOf(value) + 1, value);
      return n;
    }
    const header = (ms: number) => line(`## ${new Date(ms).toISOString()} · user`);
    const markers = [
      { name: "initial", path: snapshot, line: line(first), day: fileDay },
      { name: "before", path: snapshot, line: line(prior), day: early },
      { name: "after", path: snapshot, line: line(next), day: late },
      { name: "fenced", path: snapshot, line: line(fenced), day: late },
      { name: "tail", path: snapshot, line: line(tail), day: late },
      { name: "diary", path: diary, line: 1, day: late },
      { name: "manual", path: undated, line: 1, day: null },
    ];
    const windows: Window[] = [{}, { since: late }, { until: early }, { since: early, until: early },
      { since: late, until: late }, { until: fileDay }, { until: "2026-08-04" }, { since: "2026-08-08" }];
    const failures: string[] = [];
    for (const mode of ["text", "vector", "hybrid"]) for (const window of windows) {
      const result = await search.execute({ query, mode, ...window, explain: true, maxResults: 16 }, context());
      const meta = result.metadata as { mode: string; chunks: Hit[]; errors?: unknown; hits: number };
      assert.equal(meta.mode, mode, String(result.content));
      assert.equal(meta.hits, meta.chunks.length);
      assert.ok(!meta.errors, String(result.content));
      assert.doesNotMatch(String(result.content), /Search degraded|vector index is empty/i);
      const expected = markers.filter(m => (!window.since || (m.day && m.day >= window.since)) &&
        (!window.until || (m.day && m.day <= window.until)));
      const found = new Set<string>();
      const check = (ok: boolean, detail: string) => {
        if (!ok) failures.push(`${mode} ${JSON.stringify(window)} ${detail}`);
      };
      for (const hit of meta.chunks) {
        assert.equal(hit.project, project, hit.citation);
        const source = files.get(hit.path);
        assert.ok(source, hit.path);
        const { startLine: from, endLine: end } = hit;
        const citation = `${hit.path}#L${from}` + (from === end ? "" : `-L${end}`);
        assert.equal(hit.citation, citation);
        assert.ok(String(result.content).includes(citation));
        if (mode !== "text") assert.ok((hit.vectorScore ?? 0) > 0, citation);
        const read = await get.execute({ path: hit.path, from, lines: end - from + 1 }, context());
        assert.equal(read.metadata?.path, hit.path);
        assert.ok(String(read.content).includes(source.slice(from - 1, end).join("\n")), citation);
        const covered = markers.filter(m => m.path === hit.path && from <= m.line && m.line <= end);
        check(covered.length > 0, `unexpected ${citation}`);
        for (const m of covered) {
          found.add(m.name);
          check(hit.day === m.day, `${citation} ${m.name}: day=${hit.day} expected=${m.day}`);
        }
        if (hit.path === snapshot) {
          check(hit.snapshotRole === "user", `${citation} role=${hit.snapshotRole}`);
          for (const boundary of [header(before), header(after)]) {
            check(!(from < boundary && boundary <= end), `${citation} crosses L${boundary}`);
          }
          if (end >= line(tail)) check(from > header(after), `${citation} tail must be a continuation`);
        }
      }
      const want = expected.map(m => m.name).sort().join(","), got = [...found].sort().join(",");
      check(got === want, `expected [${want}] got [${got}]`);
    }
    assert.equal(failures.length, 0, failures.join("\n"));
    console.log(`snapshot-turn-day: 3 modes × ${windows.length} windows passed`);

    // Change only the heading. The tail has the same ID, citation and vector.
    const tailRow = () => db.prepare(`SELECT id, snapshot_day, hex(embedding) AS vector FROM memory_index_chunks
      WHERE path = ? AND instr(text, ?) > 0`).get(snapshot, tail)!;
    const old = tailRow();
    assert.equal(old.snapshot_day, late);
    assert.ok(old.vector);
    const moved = text.replace(`## ${new Date(after).toISOString()} · user`, "## 2026-08-08T01:00:00.000Z · user");
    assert.notEqual(moved, text);
    const fusion = () => searchIndex({ db, mode: "hybrid", model, query, queryVector: encode(query), limit: 16,
      filters: { corpus: "memory", project, since: late, until: late } });
    assert.ok((await fusion()).some(h => h.chunkId === old.id));
    const writer = openIndexAt(path.join(root, "index.db"))!;
    try {
      const pending = fusion();
      writeFileSync(path.join(home, snapshot), moved);
      indexDocument({ db: writer, file: path.join(home, snapshot), root: "home", text: moved, bytes: Buffer.byteLength(moved), mtime: Date.now(), model });
      const hits = await pending;
      assert.ok(!hits.some(h => h.path === snapshot));
      assert.ok(hits.some(h => h.path === diary));
    } finally { writer.close(); }
    assert.deepEqual({ ...tailRow() }, { ...old, snapshot_day: "2026-08-08" });
    const tailSearch = async (day: string) => (await search.execute({ query, mode: "vector", since: day, until: day }, context()))
      .metadata!.chunks as Hit[];
    assert.ok(!(await tailSearch(late)).some(h => h.path === snapshot));
    assert.ok((await tailSearch("2026-08-08")).some(h => h.path === snapshot && h.startLine <= line(tail) && h.endLine >= line(tail)));
    console.log("snapshot-turn-day: retained continuation changes day without losing its vector");
  } finally {
    db.close();
    await closeOpenClawAgentDatabasesAsync();
    await closeOpenClawStateDatabaseAsync();
  }
} finally {
  Date.now = clock;
  for (const [key, value] of Object.entries(previous)) {
    if (value === undefined) delete process.env[key]; else process.env[key] = value;
  }
}

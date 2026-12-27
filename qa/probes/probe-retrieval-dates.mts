// bun qa/probes/probe-retrieval-dates.mts
// Public memory_search, real temporary SQLite, synthetic vectors and recall storage.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { configureMemoryCoreDreamingState } from "../../extensions/memory-core/src/dreaming-state.js";
import { createStorageOpenKeyedStore } from "../../plugin/src/kv.js";
import { indexDocument, openIndexAt, storeVector } from "../../plugin/src/memory-index.js";
import { buildMemoryTools, type MemoryTool, type RetrievalDeps } from "../../plugin/src/memory-tools.js";
import type { PluginContext } from "../../plugin/src/opencode.js";
import { memoryHomeDir, projectSlug } from "../../plugin/src/paths.js";

const scratch = process.platform === "win32" ? path.join(tmpdir(), "opencode") : tmpdir();
await mkdir(scratch, { recursive: true });
const root = await mkdtemp(path.join(scratch, "retrieval-dates-"));
const previous = process.env.XDG_CONFIG_HOME;
const clock = Date.now;
const now = Date.UTC(2026, 2, 2); // exactly 30 days after January 31 UTC
const failures: string[] = [];
async function check(name: string, test: () => Promise<void>) {
  try {
    await test();
    console.log(`PASS ${name}`);
  } catch (error) {
    failures.push(name);
    console.error(`FAIL ${name}`, error);
  }
}

type Hit = { path: string; day: string | null; project: string; score: number; snapshotRole?: string };
type Window = { since?: string; until?: string };
let connection: ReturnType<typeof openIndexAt> | undefined;
try {
  process.env.XDG_CONFIG_HOME = path.join(root, "config");
  const home = memoryHomeDir();
  assert.ok(home.startsWith(root + path.sep));
  const workspace = path.join(root, "project");
  await mkdir(workspace);
  const slug = projectSlug(workspace);
  const here = `memory/${slug}/`;
  const other = `memory/${projectSlug(path.join(root, "other"))}/`;
  const state = new Map<string, unknown>();
  configureMemoryCoreDreamingState(createStorageOpenKeyedStore({ storage: {
    get: async (key: string) => state.get(key),
    set: async (key: string, value: unknown) => { state.set(key, value); },
    remove: async (key: string) => { state.delete(key); },
    scan: async ({ prefix }: { prefix: string }) => ({
      entries: [...state].filter(([key]) => key.startsWith(prefix)).map(([key, value]) => ({ key, value })),
    }),
  } } as unknown as PluginContext));
  connection = openIndexAt(path.join(root, "index.db"));
  assert.ok(connection);
  const db = connection;
  const model = "dates-probe";
  async function put(relative: string, text: string, mtime = now) {
    const file = path.join(home, relative);
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, text);
    indexDocument({ db, file, root: "home", text, bytes: Buffer.byteLength(text), mtime, model });
    // Embed only the body: snapshot headers have their own chunk.
    const rows = db.prepare("SELECT id FROM memory_index_chunks WHERE path = ? AND instr(text, ?) > 0")
      .all(relative, text.trim().split("\n").at(-1)!) as { id: string }[];
    assert.equal(rows.length, 1, relative);
    storeVector({ db, chunkId: rows[0]!.id, model, vector: [1, 0, 0] });
  }
  function tool(halfLifeDays?: number) {
    return buildMemoryTools({ db, workspaceDir: workspace, model, log: () => {},
      options: { search: { halfLifeDays } },
      service: { embed: async () => [1, 0, 0] } as unknown as RetrievalDeps["service"],
    }).tools.find(t => t.name === "memory_search")!;
  }
  const normal = tool();
  async function run(query: string, dates: Window, mode = "text", search = normal, maxResults = 20) {
    const result = await search.execute({ query, mode, maxResults, ...dates }, {
      sessionID: "ses_dates", agent: "probe", messageID: "msg_dates", id: "call_dates",
      signal: new AbortController().signal, progress: async () => {},
    } as Parameters<MemoryTool["execute"]>[1]);
    const meta = result.metadata as { mode: string; chunks: Hit[] };
    assert.equal(meta.mode, mode, String(result.content));
    assert.doesNotMatch(String(result.content), /Search degraded/);
    for (const hit of meta.chunks) {
      assert.equal(hit.project, slug);
      assert.equal(hit.day, path.basename(hit.path).match(/^\d{4}-\d{2}-\d{2}/)?.[0] ?? null);
      assert.ok(String(result.content).includes(hit.path));
    }
    return meta.chunks;
  }

  const jan = "2026-01-31", feb = "2026-02-01";
  const before = here + "2026-01-30.md", start = here + jan + ".md";
  const suffix = here + jan + "-复盘-alpha.md", end = here + feb + ".md";
  const after = here + "2026-02-02.md", timeless = here + "topic.md";
  const snapshot = here + jan + "-session.md";
  const token = "datequartz";
  const files = [before, start, suffix, end, after, timeless];
  for (const file of [...files, other + jan + ".md"]) await put(file, `${token} record\n`, file === timeless ? 1 : now);
  await put(snapshot, `<!-- mem-plus-session:ses_dates -->\n\n## unknown · user\n\n${token} record\n`);
  Date.now = () => now;
  const cases: [string, Window, string[]][] = [
    ["unbounded", {}, [...files, snapshot]],
    ["since", { since: jan }, [start, suffix, snapshot, end, after]],
    ["until", { until: feb }, [before, start, suffix, snapshot, end]],
    ["until before first dated source", { until: "2026-01-29" }, []],
    ["same day incl. suffix", { since: jan, until: jan }, [start, suffix, snapshot]],
    ["cross month", { since: jan, until: feb }, [start, suffix, snapshot, end]],
  ];
  for (const mode of ["text", "vector", "hybrid"]) {
    for (const [name, dates, expected] of cases) await check(`${mode}: ${name}`, async () => {
      const hits = await run(token, dates, mode);
      assert.deepEqual(hits.map(h => h.path).sort(), [...expected].sort());
    });
  }
  await check("hybrid: filename vs snapshot activity vs evergreen, fixed UTC clock", async () => {
    const ranked = await run(token, {}, "hybrid");
    const baseline = await run(token, {}, "hybrid", tool(1e12));
    for (const [file, expected] of [[start, 0.5], [suffix, 0.5], [snapshot, 1], [timeless, 1]] as const) {
      const score = (rows: Hit[]) => rows.find(h => h.path === file)!.score;
      const ratio = score(ranked) / score(baseline);
      assert.ok(Math.abs(ratio - expected) < 1e-8, `${file}: ${ratio} vs ${expected}`);
    }
    assert.ok(ranked.findIndex(h => h.path === snapshot) < ranked.findIndex(h => h.path === suffix));
  });
  Date.now = clock;

  // First leave only out-of-window and foreign daily answers. Then admit each
  // local answer separately so a broken or disabled supplement cannot pass.
  const question = "上次 helioqueue 超时后，采用了什么修复措施？";
  const quote = here + "2026-04-01-echo.md";
  const left = here + "2026-03-31.md", right = here + "2026-04-02.md";
  const day = "2026-04-01";
  const answer = "helioqueue 改为分批等待，确认通过。\n";
  await put(quote, `<!-- mem-plus-session:ses_echo -->\n\n## unknown · user\n\n${question}\n`);
  for (const file of [left, right, other + day + ".md"]) await put(file, answer);
  async function quoted(dates: Window, ...extra: string[]) {
    const hits = await run(question, dates, "text", normal, 2);
    assert.deepEqual(hits.map(h => h.path), [quote, ...extra]);
    assert.equal(hits[0]!.snapshotRole, "user");
  }
  await check("quote: no foreign or out-of-window daily answer", () => quoted({ since: day, until: day }));
  await check("quote: earlier answer at lower bound", () => quoted({ since: "2026-03-31", until: day }, left));
  await check("quote: later answer at upper bound", () => quoted({ since: day, until: "2026-04-02" }, right));
  await put(here + day + ".md", answer);
  await check("quote: same-day local evidence second", () => quoted({ since: day, until: day }, here + day + ".md"));
} finally {
  Date.now = clock;
  connection?.close();
  if (previous === undefined) delete process.env.XDG_CONFIG_HOME;
  else process.env.XDG_CONFIG_HOME = previous;
  await rm(root, { recursive: true, force: true, maxRetries: 3 });
}
assert.deepEqual(failures, [], "retrieval date regressions");

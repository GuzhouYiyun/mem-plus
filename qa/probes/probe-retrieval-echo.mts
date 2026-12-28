// bun qa/probes/probe-retrieval-echo.mts [--timing]
// Production writer, SQLite FTS and text reader on an isolated corpus.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { indexDocument, openIndexAt, search, searchText } from "../../plugin/src/memory-index.js";
import { memoryHomeDir } from "../../plugin/src/paths.js";
import { renderSessionSnapshot } from "../../plugin/src/snapshot.js";

const scratch = path.join(tmpdir(), "opencode");
await mkdir(scratch, { recursive: true });
const root = await mkdtemp(path.join(scratch, "retrieval-echo-"));
const previous = process.env.XDG_CONFIG_HOME;
process.env.XDG_CONFIG_HOME = path.join(root, "config");
const db = openIndexAt(path.join(root, "index.db"));
assert.ok(db);
const model = "echo-probe";
const mtime = Date.UTC(2026, 6, 17, 12);
const at = (slug: string, name: string) => `memory/${slug}/${name}.md`;
function put(relative: string, text: string) {
  indexDocument({ db: db!, file: path.join(memoryHomeDir(), relative), root: "home", text,
    bytes: Buffer.byteLength(text), mtime, model });
}
function snapshot(slug: string, name: string, text: string) {
  const id = `${slug}_${name.replaceAll("-", "_")}`;
  put(at(slug, name), renderSessionSnapshot({ workspaceDir: path.join(root, slug),
    session: { id: `ses_${id}`, title: "工位交接", time: { created: mtime, updated: mtime } },
    messages: [{ id: `msg_${id}`, type: "user", time: { created: mtime }, text }],
  }));
}
const query = "cinnabar 滤膜起皱之后最终选了哪种夹具？";
const answer = "cinnabar 滤膜起皱；换成了四爪夹具，复测通过。\n";
const options = (slug: string, limit = 8) => ({ db: db!, model, mode: "text" as const, currentProject: slug,
  query, limit, filters: { corpus: "memory" as const, currentProjectOnly: true },
  onError: (message: string) => assert.fail(message),
});

try {
  const cases = [
    { slug: "repeat", name: "2026-07-08", copies: 2 },
    { slug: "suffix", name: "2026-07-08-shift-log", copies: 1 },
  ];
  for (const { slug, name, copies } of cases) {
    const target = at(slug, name);
    put(target, answer);
    for (let i = 0; i < copies; i++) snapshot(slug, `2026-07-${11 + i}-check`, query);
    const opts = options(slug);
    const original = searchText(opts);
    assert.equal(original.length, copies);
    assert.ok(original.every(hit => hit.snapshotRole));
    const result = await search(opts);
    assert.equal(result[1]?.path, target, `${slug}: missing daily evidence`);
    assert.equal(result[1]?.day, "2026-07-08");
    assert.deepEqual(result.filter(hit => hit.path !== target), original);
    assert.deepEqual(await search({ ...opts, limit: copies }), original);
    const strictQuery = query.replace(/？$/u, "");
    assert.deepEqual(await search({ ...opts, query: strictQuery }), original);
    assert.deepEqual(await search({ ...opts, filters: { ...opts.filters, since: "2026-07-09", until: "2026-07-17" } }), original);
    const row = db.prepare("SELECT day FROM memory_index_sources WHERE path = ? AND source = 'memory'").get(target);
    assert.equal(row?.day, "2026-07-08");
  }

  const slug = "bounded";
  const opts = options(slug);
  snapshot(slug, "2026-07-11-check", query);
  // All have a matching basename date except the undated note. None is a daily
  // candidate for this project. The second snapshot only matches a keyword subset.
  snapshot(slug, "2026-07-10-handoff", answer);
  put(at(slug, "nested/2026-07-08-line-log"), answer);
  put(at(slug, "archive/2026-07-08"), answer);
  put(at(slug, "notes"), answer);
  put(at(slug, "2026-07-08-"), answer);
  put(`archive/${at(slug, "2026-07-08")}`, answer);
  put("MEMORY.md", answer);
  const original = searchText(opts);
  assert.equal(original.length, 1);
  assert.deepEqual(await search(opts), original);
  const target = at(slug, "2026-07-08-real-daily");
  put(target, answer);
  assert.deepEqual((await search(opts)).map(hit => hit.path), [original[0]!.path, target]);
  const explicitProject = { corpus: "memory" as const, project: slug };
  assert.deepEqual(await search({ ...opts, filters: explicitProject }), await search(opts));
  const browser = { ...opts, filters: { ...explicitProject, library: "daily" as const } };
  assert.deepEqual(await search(browser), []);
  const plain = at(slug, "2026-07-07");
  put(plain, answer);
  assert.deepEqual((await search(browser)).map(hit => hit.path), [plain]);
  assert.deepEqual(await search({ ...opts, filters: { ...opts.filters, curatedScope: { keys: [], automatic: true } } }), searchText(opts));
  const noVerbatim = query.slice(0, -1);
  snapshot(slug, "2026-07-12-near-copy", noVerbatim);
  assert.equal(searchText(opts).length, 2);
  assert.deepEqual(await search(opts), searchText(opts));
  put(at(slug, "2026-07-12-near-copy"), noVerbatim);
  assert.equal(searchText(opts).length, 2);
  assert.deepEqual(await search(opts), searchText(opts));

  console.log("Repeated snapshot echoes, indexed daily suffixes and scope boundaries: passed");

  if (process.argv.includes("--timing")) {
    const opts = options("repeat");
    const control = { ...opts, query: query.slice(0, -1) };
    const count = 1000;
    for (let i = 0; i < count; i++) {
      const date = new Date(mtime - (i + 1) * 86_400_000).toISOString().slice(0, 10);
      const project = i % 2 === 0 ? "repeat" : "foreign";
      put(at(project, date), i % 5 === 0 ? `cinnabar 滤膜起皱；第 ${i} 号样品等待复测。\n` :
        `样品 ${i}：存放区清点完毕，收好标签和记录表。\n`);
    }
    assert.deepEqual(searchText(opts), searchText(control));
    assert.equal((await search(opts)).length, 3);
    assert.equal((await search(control)).length, 2);
    for (let i = 0; i < 20; i++) { await search(opts); await search(control); }
    const supplement: number[] = [], baseline: number[] = [], differences: number[] = [];
    const measure = async (input: typeof opts) => {
      const start = performance.now();
      await search(input);
      return performance.now() - start;
    };
    for (let i = 0; i < 100; i++) {
      const a = await measure(i % 2 ? control : opts), b = await measure(i % 2 ? opts : control);
      const [extra, base] = i % 2 ? [b, a] : [a, b];
      supplement.push(extra); baseline.push(base); differences.push(extra - base);
    }
    const stats = (times: number[]) => {
      times.sort((a, b) => a - b);
      return { median: +times[49]!.toFixed(3), p95: +times[94]!.toFixed(3) };
    };
    console.log(JSON.stringify({ addedSources: count, pairs: 100, unit: "ms", supplement: stats(supplement),
      baseline: stats(baseline), pairedDelta: stats(differences) }));
  }
} finally {
  db.close();
  if (previous === undefined) delete process.env.XDG_CONFIG_HOME;
  else process.env.XDG_CONFIG_HOME = previous;
  await rm(root, { recursive: true, force: true });
}

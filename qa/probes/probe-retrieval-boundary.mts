// bun qa/probes/probe-retrieval-boundary.mts
// B3: measure source-line retrieval separately from answer quality. No embeddings.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

const scratch = path.join(tmpdir(), "opencode");
await mkdir(scratch, { recursive: true });
const root = await mkdtemp(path.join(scratch, "retrieval-boundary-"));
const previous = process.env.XDG_CONFIG_HOME;
type Window = { since?: string; until?: string };
const cases = [
  { project: "lower", topic: "cedarpress", question: "试印时的最终垫纸厚度？",
    source: "试印；底衬改为零点四毫米，墨迹均匀。", weak: "印刷车间的门禁卡换新。",
    edge: "2026-08-11", plan: "2026-08-12", checklist: "2026-08-13", outside: "2026-08-10",
    window: { since: "2026-08-11" } },
  { project: "upper", topic: "willowrack", question: "烘干检查后选定的托盘间距？",
    source: "烘干检查：相邻两层相隔八厘米，温差复测合格。", weak: "库房月末盘点了备用挂钩。",
    edge: "2026-08-21", plan: "2026-08-19", checklist: "2026-08-20", outside: "2026-08-22",
    window: { until: "2026-08-21" } },
];

try {
  process.env.XDG_CONFIG_HOME = path.join(root, "config");
  const { memoryHomeDir } = await import("../../plugin/src/paths.js");
  const { indexDocument, openIndexAt, search } = await import("../../plugin/src/memory-index.js");
  const home = memoryHomeDir();
  assert.ok(home.startsWith(root + path.sep));
  const db = openIndexAt(path.join(root, "index.db"));
  assert.ok(db, "production SQLite driver required");
  const model = "boundary-fts";
  const mtime = Date.UTC(2026, 7, 25, 12);
  try {
    for (const item of cases) {
      const { project, topic, question, edge, window } = item;
      const query = `${topic} ${question}`;
      const field = query.slice(0, -1);
      const fixtures = new Map<string, { day: string | null; role: string }>();
      function put(day: string | null, role: string, text: string, slug = project) {
        const relative = `memory/${slug}/${day ? `${day}-` : ""}${role}.md`;
        fixtures.set(relative, { day, role });
        indexDocument({ db: db!, root: "home", file: path.join(home, relative), text,
          bytes: Buffer.byteLength(text), mtime, model });
        return relative;
      }
      const plan = put(item.plan, "plan", `${field}将在下一轮核实。`);
      const checklist = put(item.checklist, "checklist", `${field}仍待从原始记录补填。`);
      put(edge, "foreign", `${field}已确认，见外组记录。`, "foreign");
      put(item.outside, "outside", `${field}已确认，见上批记录。`);
      put(null, "undated", `${field}已确认，见旧版手册。`);
      const weak = put(edge, "weak", `${topic} ${item.weak}`);
      const label = item.source.split(/[：；]/u)[0]!;
      put(edge, "expense", `${topic} ${label}餐费。`);
      const stamp = new Date(`${edge}T12:00:00`).toISOString();
      put(edge, "snapshot", `<!-- mem-plus-session:ses_probe -->\n\n## ${stamp} · user\n\n${topic} ${item.source}`);
      put(edge, "nested", `${topic} ${item.source}`, `${project}/nested`);
      const dayOnly = { since: edge, until: edge };
      let source: string | undefined;

      async function run(test: string, range: Window, limit = 8) {
        const opts = { db: db!, mode: "text" as const, model, currentProject: project, query, limit, allowBoundaryNote: true,
          filters: { corpus: "memory" as const, currentProjectOnly: true, ...range },
          onError: (message: string) => assert.fail(message) };
        // The same words without the question mark provide a paired ranking control.
        const baseline = await search({ ...opts, query: field });
        const hits = await search(opts);
        assert.ok(hits.length <= limit);
        assert.equal(new Set(hits.map(h => h.chunkId)).size, hits.length);
        for (const hit of hits) {
          const fixture = fixtures.get(hit.path);
          assert.ok(fixture, hit.path);
          assert.equal(hit.project, project);
          assert.ok(hit.path.startsWith(`memory/${project}/`));
          assert.equal(hit.day, fixture.day);
          if (range.since) assert.ok(hit.day && hit.day >= range.since);
          if (range.until) assert.ok(hit.day && hit.day <= range.until);
        }
        const rank = (file?: string) => hits.findIndex(h => h.path === file && h.startLine <= 1 && h.endLine >= 1) + 1 || null;
        console.log(JSON.stringify({ project, test, query, range, limit, spare: limit - hits.length,
          sourceRank: source ? rank(source) : null, weakRank: rank(weak),
          baseline: baseline.map(h => fixtures.get(h.path)?.role),
          hits: hits.map(h => ({ file: path.basename(h.path), score: h.score })) }));
        if (test !== "day-only") {
          assert.ok(rank(plan) && rank(checklist), test);
          assert.deepEqual(hits.filter(h => baseline.some(b => b.chunkId === h.chunkId)), baseline, test);
          if (baseline.length === limit) assert.deepEqual(hits, baseline, test);
          if (test === "one-sided" || test === "one-spare") {
            assert.deepEqual(hits.slice(0, -1), baseline);
            assert.equal(rank(source), 3);
            assert.equal(hits.at(-1)?.boundaryMatch, true);
            assert.equal(hits.at(-1)?.day, edge);
            assert.equal(rank(weak), null);
            assert.deepEqual(await search({ ...opts, allowBoundaryNote: false }), baseline);
            assert.deepEqual(await search({ ...opts, allowBoundaryNote: undefined, explicitHistory: true }), baseline);
            assert.deepEqual(await search({ ...opts, filters: { ...opts.filters, curatedScope: { keys: [], automatic: true } } }), baseline);
            assert.deepEqual(await search({ ...opts, filters: { ...opts.filters, library: "daily", project } }), []);
            const all = { ...opts, filters: { corpus: "memory" as const, ...range } };
            assert.deepEqual(await search(all), await search({ ...all, allowBoundaryNote: false }));
          } else assert.deepEqual(hits, baseline, test);
        }
        return { hits, sourceRank: rank(source) };
      }

      // Same topic, no in-scope answer yet. Keep the weak note for the positive runs.
      await run("no-answer", window);
      for (const [test, text] of [
        ["compound-label", `${topic} ${label}-餐费：报销两百元。`],
        ["compound-topic", `other-${topic} ${label}：外包商已付款。`],
        ["same-chunk-conflict", `${topic} ${label}：四毫米。\n${topic} ${label}：八毫米。`],
        ["same-line-conflict", `${topic} ${label}：四毫米。${topic} ${label}：八毫米。`],
        ["clipped-conflict", `${topic} ${label}：四毫米。${"补".repeat(620)}\n${topic} ${label}：八毫米。`],
      ] as const) {
        put(edge, "measurement", text);
        await run(test, window);
      }
      source = put(edge, "measurement", `${topic} ${item.source}`);
      await run("one-sided", window);
      await run("one-spare", window, 3);
      await run("full", window, 2);
      await run("unbounded", {});
      const control = await run("day-only", dayOnly);
      assert.ok(control.sourceRank, `${project}: source absent even on its own day`);
      if (process.argv.includes("--timing") && project === "lower") {
        for (let i = 0; i < 1000; i++) put(item.plan, `background-${i}`, `${topic} 交接记录第 ${i} 号。`);
        const opts = { db, mode: "text" as const, model, currentProject: project, query, limit: 8,
          filters: { corpus: "memory" as const, currentProjectOnly: true, ...window } };
        const measure = async (allowBoundaryNote: boolean) => {
          const start = performance.now();
          const hits = await search({ ...opts, allowBoundaryNote });
          const elapsed = performance.now() - start;
          assert.equal(hits.length, allowBoundaryNote ? 3 : 2);
          return elapsed;
        };
        const deltas: number[] = [];
        for (let i = 0; i < 110; i++) {
          const a = await measure(i % 2 === 0), b = await measure(i % 2 !== 0);
          if (i >= 10) deltas.push(i % 2 === 0 ? a - b : b - a);
        }
        deltas.sort((a, b) => a - b);
        console.log(JSON.stringify({ addedSources: 1000, pairs: deltas.length, medianDeltaMs: deltas[49], p95DeltaMs: deltas[94] }));
      }
      put(edge, "second", `${topic} ${label}：另一份同题记录，数值尚未核对。`);
      await run("ambiguous", window);
      put(edge, "second", `${topic} 另有一项采购记录。`);
      for (let i = 0; i < 7; i++) put(edge, `noise-${i}`, `${topic} 项目备忘第 ${i} 份。`);
      await run("truncated-pool", window);
    }
  } finally {
    db.close();
  }
} finally {
  if (previous === undefined) delete process.env.XDG_CONFIG_HOME;
  else process.env.XDG_CONFIG_HOME = previous;
  await rm(root, { recursive: true, force: true, maxRetries: 5 });
}

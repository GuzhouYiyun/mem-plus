// Run with bun. The live index is read only through VACUUM INTO; all schema
// reconciliation and searches use the snapshot. Embeddings reuse a warm service.
import { DatabaseSync } from "node:sqlite";
import fs from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import { search, openIndexAt, indexPath, searchText, searchVector, fuseRankings, RANKING } from "../plugin/src/memory-index.ts";
import { memoryHomeDir } from "../plugin/src/paths.ts";

const { values } = parseArgs({ options: {
  snapshot: { type: "string" }, output: { type: "string" }, cache: { type: "string" },
  prepare: { type: "boolean", default: false },
  service: { type: "string", default: "http://127.0.0.1:4748" },
} });
if (!values.snapshot || !values.output || !values.cache) {
  throw new Error("Required: --snapshot <db> --output <json> --cache <json> [--prepare]");
}
const home = memoryHomeDir();
const snapshot = path.resolve(values.snapshot);
if (snapshot === path.resolve(indexPath())) throw new Error("Refusing the live index");
fs.mkdirSync(path.dirname(snapshot), { recursive: true });
if (values.prepare) {
  if (fs.existsSync(snapshot)) throw new Error("Snapshot already exists");
  const live = new DatabaseSync(indexPath(), { readOnly: true });
  try { live.exec(`VACUUM INTO '${snapshot.replaceAll("'", "''")}'`); }
  finally { live.close(); }
}
const db = openIndexAt(snapshot, console.error);
if (!db) throw new Error("Could not open snapshot");
try {
  const models = db.prepare(`SELECT model, count(*) AS n FROM memory_index_chunks
    WHERE length(embedding) > 0 GROUP BY model ORDER BY n DESC`).all() as { model: string; n: number }[];
  const model = models[0]?.model;
  if (!model) throw new Error("No vectors in snapshot; cannot measure hybrid");
  const truth = JSON.parse(fs.readFileSync(new URL("../docs/benchmarks/companion-truth.json", import.meta.url), "utf8")) as {
    query: string; expected: string[]; kind: string;
  }[];
  const cached = fs.existsSync(values.cache) ? JSON.parse(fs.readFileSync(values.cache, "utf8")) : {};
  const vectors: Record<string, number[]> = cached.model === model ? cached.vectors : {};
  if (truth.some(item => !vectors[item.query])) {
    const healthResponse = await fetch(`${values.service}/health`, { signal: AbortSignal.timeout(3000) });
    const health = await healthResponse.json() as { ok?: boolean; loaded?: { embed?: boolean }; models?: { embed?: string } };
    if (!healthResponse.ok || !health.ok || !health.loaded?.embed) throw new Error("Embedding service is not warm");
    if (health.models?.embed && !model.startsWith(health.models.embed)) throw new Error("Snapshot model differs from warm service");
  }
  const cases = [];
  for (const item of truth) {
    if (!vectors[item.query]) {
      const response = await fetch(`${values.service}/embed`, {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ input: item.query }), signal: AbortSignal.timeout(15000),
      });
      const body = await response.json() as { vector?: number[] };
      if (!response.ok || !body.vector?.length) throw new Error(`Embedding failed: ${response.status}`);
      vectors[item.query] = body.vector;
    }
    const indexed = item.expected.some(file => db.prepare("SELECT 1 FROM memory_index_chunks WHERE path = ?").get(file));
    const sourcePresent = item.expected.some(file => fs.existsSync(path.join(home, file)));
    const modes: Record<string, unknown> = {};
    for (const mode of ["text", "hybrid", "vector"] as const) {
      const errors: string[] = [];
      const hits = await search({ db, query: item.query, mode, filters: { corpus: "memory" },
        limit: 8, model, queryVector: vectors[item.query], nowMs: Date.UTC(2026, 10, 20),
        onError: error => errors.push(error) });
      if (errors.length) throw new Error(errors.join("; "));
      modes[mode] = {
        rank: hits.findIndex(hit => item.expected.includes(hit.path)) + 1,
        hits: hits.map(hit => ({ path: hit.path, from: hit.startLine, score: hit.score,
          textScore: hit.textScore, vectorScore: hit.vectorScore, importance: hit.importance })),
      };
    }
    // Ablation only: keep production weights/MMR/floor and make decay negligible.
    // No config is written, and these results are not the measured production mode.
    const laneParams = { db, filters: { corpus: "memory" as const }, limit: RANKING.topKPerLane };
    const text = searchText({ ...laneParams, query: item.query });
    const vector = searchVector({ ...laneParams, query: vectors[item.query]!, model });
    const noDecay = await fuseRankings({ text, vector, limit: 8,
      halfLifeDays: 1e12, nowMs: Date.UTC(2026, 10, 20) });
    const rankWithoutDecay = noDecay.findIndex(hit => item.expected.includes(hit.path)) + 1;
    cases.push({ ...item, indexed, sourcePresent, modes, rankWithoutDecay });
  }
  const summarize = (items: typeof cases) => Object.fromEntries(["text", "hybrid", "vector"].map(mode => {
    const ranks = items.map(item => (item.modes[mode] as { rank: number }).rank);
    return [mode, { total: items.length, recallAt1: ranks.filter(rank => rank === 1).length,
      recallAt8: ranks.filter(rank => rank > 0).length,
      mrr: ranks.reduce((sum, rank) => sum + (rank ? 1 / rank : 0), 0) / (items.length || 1) }];
  }));
  const report = { snapshot, model, nowMs: Date.UTC(2026, 10, 20),
    diagnosticWithoutDecay: (() => {
      const measured = cases.filter(item => item.indexed);
      const ranks = measured.map(item => item.rankWithoutDecay);
      return { total: measured.length,
        recallAt1: ranks.filter(rank => rank === 1).length,
        recallAt8: ranks.filter(rank => rank > 0).length,
        mrr: ranks.reduce((sum, rank) => sum + (rank ? 1 / rank : 0), 0) / (measured.length || 1) };
    })(),
    sourceMissing: cases.filter(item => !item.sourcePresent).length,
    indexMissing: cases.filter(item => !item.indexed).length,
    all: summarize(cases), indexedOnly: summarize(cases.filter(item => item.indexed)), cases };
  fs.writeFileSync(values.cache, JSON.stringify({ model, vectors }));
  fs.writeFileSync(values.output, JSON.stringify(report, null, 2));
  console.log(JSON.stringify({ sourceMissing: report.sourceMissing, indexMissing: report.indexMissing,
    all: report.all, indexedOnly: report.indexedOnly,
    diagnosticWithoutDecay: report.diagnosticWithoutDecay }, null, 2));
} finally { db.close(); }

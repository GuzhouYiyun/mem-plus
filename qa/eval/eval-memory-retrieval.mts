// Run with bun. The live index is read only through VACUUM INTO; searches open
// an existing production-schema snapshot read-only. Embeddings reuse a warm service.
// Truth labels accept relative paths or path#Lx-Ly. Optional sourceHashes bind
// labels to reviewed UTF-8 source hashes in both the snapshot and source home.
// A no-answer case uses noAnswer: true and expected: []; rejection is reported
// separately and never changes positive recall denominators. Synthetic negative
// probes verify the evaluator, not the real embedding model's rejection quality.
import { DatabaseSync } from "node:sqlite";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import { fileURLToPath, pathToFileURL } from "node:url";
import { search, indexPath, RANKING, type SearchFilters, type SearchHit } from "../../plugin/src/memory-index.ts";
import { memoryHomeDir, projectSlug } from "../../plugin/src/paths.ts";
import { resolveProjectKey } from "../../plugin/src/project-key.ts";

type TruthCase = {
  query: string; expected: string[]; kind: string; activeProjectKeys?: string[];
  /** Ranking context and SQL scope are separate; a project key does not isolate retrieval. */
  workspace?: string;
  filters?: Omit<SearchFilters, "corpus">;
  /** Explicit no-answer labels are scored separately from positive recall. */
  noAnswer?: boolean;
  /** Bind passage labels to the reviewed source version, without changing old truth sets. */
  sourceHashes?: Record<string, string>;
  /** Optional closed-corpus audit for no-answer labels with explicit project/date bounds. */
  reviewedScope?: Record<string, string>;
};
type Expected = { path: string; from?: number; to?: number };
export type EvalOptions = {
  snapshot: string; output: string; cache: string; prepare?: boolean; textOnly?: boolean;
  diagnoseText?: boolean;
  truth?: string; home?: string; workspace?: string; service?: string;
  nowMs?: number; halfLifeDays?: number; sweep?: number[]; activeProjectKeys?: string[];
};
const MODES = ["text", "hybrid", "vector"] as const;
const hash = (text: string) => createHash("sha256").update(text).digest("hex");
const summarizeRanks = (ranks: number[]) => ({
  total: ranks.length, recallAt1: ranks.filter(rank => rank === 1).length,
  recallAt8: ranks.filter(rank => rank > 0).length,
  mrr: ranks.length ? ranks.reduce((sum, rank) => sum + (rank ? 1 / rank : 0), 0) / ranks.length : null,
});

function parseExpected(value: string): Expected {
  const match = /^([^#]+?)(?:#L([1-9]\d*)(?:-L?([1-9]\d*))?)?$/.exec(value);
  const file = match?.[1]?.replaceAll("\\", "/");
  if (!file || path.isAbsolute(file) || /^[A-Za-z]:/.test(file) || file.split("/").includes("..")) {
    throw new Error(`Invalid expected source: ${value}`);
  }
  const from = match?.[2] ? Number(match[2]) : undefined;
  const to = match?.[3] ? Number(match[3]) : from;
  if (from !== undefined && (!Number.isSafeInteger(from) || !Number.isSafeInteger(to) || to! < from)) {
    throw new Error(`Invalid expected range: ${value}`);
  }
  return { path: file.replace(/^\.\//, ""), from, to };
}

function readTruth(text: string): TruthCase[] {
  const truth: unknown = JSON.parse(text);
  if (!Array.isArray(truth) || !truth.length) throw new Error("Truth set must be a non-empty array");
  for (const item of truth) {
    if (!item || typeof item.query !== "string" || !item.query.trim() || typeof item.kind !== "string" ||
      !Array.isArray(item.expected) || item.expected.some((file: unknown) => typeof file !== "string") ||
      (item.noAnswer !== undefined && typeof item.noAnswer !== "boolean") ||
      (item.noAnswer === true ? item.expected.length !== 0 : item.expected.length === 0) ||
      (item.activeProjectKeys !== undefined && (!Array.isArray(item.activeProjectKeys) ||
        item.activeProjectKeys.some((key: unknown) => typeof key !== "string" || !key.trim())))) {
      throw new Error("Invalid truth case: query, expected sources and kind are required");
    }
    if (item.workspace !== undefined && (typeof item.workspace !== "string" || !path.isAbsolute(item.workspace))) {
      throw new Error("Invalid case workspace: use an absolute path");
    }
    if (item.filters !== undefined) {
      const filters = item.filters;
      const validDay = (day: unknown) => typeof day === "string" && /^\d{4}-\d{2}-\d{2}$/.test(day) &&
        Number.isFinite(Date.parse(day)) && new Date(day).toISOString().slice(0, 10) === day;
      if (!filters || typeof filters !== "object" || Array.isArray(filters) ||
        Object.keys(filters).some(key => !["project", "since", "until", "currentProjectOnly"].includes(key)) ||
        (filters.project !== undefined && (typeof filters.project !== "string" || !filters.project.trim() || /[\\/]/.test(filters.project) || [".", ".."].includes(filters.project))) ||
        (filters.currentProjectOnly !== undefined && typeof filters.currentProjectOnly !== "boolean") ||
        (filters.project !== undefined && filters.currentProjectOnly === true) ||
        (filters.since !== undefined && !validDay(filters.since)) || (filters.until !== undefined && !validDay(filters.until)) ||
        (filters.since !== undefined && filters.until !== undefined && filters.since > filters.until)) {
        throw new Error("Invalid case filters: use a project slug, currentProjectOnly or ISO date bounds");
      }
    }
    item.expected.forEach(parseExpected);
    if (item.sourceHashes !== undefined) {
      const paths = new Set(item.expected.map((value: string) => parseExpected(value).path));
      if (!item.sourceHashes || typeof item.sourceHashes !== "object" || Array.isArray(item.sourceHashes) ||
        Object.entries(item.sourceHashes).some(([file, digest]) => !paths.has(file) || typeof digest !== "string" || !/^[a-f0-9]{64}$/.test(digest))) {
        throw new Error("Invalid source hashes: use expected paths and lowercase SHA-256 digests");
      }
    }
    if (item.reviewedScope !== undefined) {
      if (item.noAnswer !== true || !item.filters?.project || !item.filters.since || !item.filters.until ||
        !item.reviewedScope || typeof item.reviewedScope !== "object" || Array.isArray(item.reviewedScope) ||
        !Object.keys(item.reviewedScope).length ||
        Object.entries(item.reviewedScope).some(([file, digest]) => parseExpected(file).path !== file ||
          typeof digest !== "string" || !/^[a-f0-9]{64}$/.test(digest))) {
        throw new Error("Invalid reviewed scope: no-answer labels need explicit project/date bounds and source hashes");
      }
    }
  }
  return truth;
}

function presentFile(root: string, relative: string): boolean {
  try {
    const file = fs.realpathSync(path.join(root, relative));
    const resolved = path.relative(fs.realpathSync(root), file);
    return !path.isAbsolute(resolved) && resolved !== ".." && !resolved.startsWith(`..${path.sep}`) && fs.statSync(file).isFile();
  } catch { return false; }
}

// Resolve aliases before opening a DB or writing artifacts. An output/cache that
// aliases the snapshot or live index would otherwise truncate the database.
function identity(file: string): string {
  const absolute = path.resolve(file);
  let resolved: string;
  try { resolved = fs.realpathSync(absolute); }
  catch {
    const parent = path.dirname(absolute);
    resolved = parent === absolute ? absolute : path.join(identity(parent), path.basename(absolute));
  }
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

function validVector(value: unknown, dimensions: number): value is number[] {
  return Array.isArray(value) && value.length === dimensions &&
    value.every(component => typeof component === "number" && Number.isFinite(component)) &&
    value.some(component => component !== 0);
}

export async function evaluateMemoryRetrieval(options: EvalOptions) {
  const snapshot = path.resolve(options.snapshot);
  const truthPath = path.resolve(options.truth ?? fileURLToPath(new URL("../../docs/benchmarks/companion-truth.json", import.meta.url)));
  const artifacts = [indexPath(), snapshot, options.output, options.cache, truthPath];
  if (new Set(artifacts.map(identity)).size !== artifacts.length) throw new Error("Refusing overlapping evaluation paths or the live index");
  const inodes = artifacts.flatMap(file => {
    try {
      const stat = fs.statSync(file, { bigint: true });
      return stat.ino ? [`${stat.dev}:${stat.ino}`] : [];
    } catch { return []; }
  });
  if (new Set(inodes).size !== inodes.length) throw new Error("Refusing overlapping evaluation files (hard link)");
  const truthText = fs.readFileSync(truthPath, "utf8");
  const truth = readTruth(truthText);
  const nowMs = options.nowMs ?? Date.now();
  const halfLifeDays = options.halfLifeDays ?? RANKING.halfLifeDays;
  const sweep = [...new Set(options.sweep ?? [])];
  if (!Number.isFinite(nowMs) || !Number.isFinite(new Date(nowMs).getTime())) throw new Error("Invalid evaluation time");
  if ([halfLifeDays, ...sweep].some(days => !Number.isFinite(days) || days <= 0)) throw new Error("Half-lives must be finite positive days");
  const home = path.resolve(options.home ?? memoryHomeDir());
  const workspace = path.resolve(options.workspace ?? process.cwd());
  const activeProjectKeys = options.activeProjectKeys ?? [await resolveProjectKey(workspace)];
  if (options.prepare) {
    if (fs.existsSync(snapshot)) throw new Error("Snapshot already exists");
    fs.mkdirSync(path.dirname(snapshot), { recursive: true });
    const live = new DatabaseSync(indexPath(), { readOnly: true });
    try { live.exec(`VACUUM INTO '${snapshot.replaceAll("'", "''")}'`); }
    finally { live.close(); }
  }
  if (!fs.existsSync(snapshot)) throw new Error("Snapshot does not exist; use --prepare to create it");
  // Production opening performs date backfills even on undated sources, which
  // fires revision/FTS triggers. Evaluation must not reconcile its frozen input.
  const db = new DatabaseSync(snapshot, { readOnly: true });
  try {
    const modelRow = db.prepare(`SELECT model, count(*) AS n, min(length(embedding)) AS minBytes,
      max(length(embedding)) AS maxBytes FROM memory_index_chunks WHERE source = 'memory'
      AND length(embedding) > 0 GROUP BY model ORDER BY n DESC, model`).get() as
      { model: string; n: number; minBytes: number; maxBytes: number } | undefined;
    if (!options.textOnly && !modelRow) throw new Error("No memory vectors in snapshot; cannot measure hybrid");
    const model = options.textOnly ? "fts-only" : modelRow!.model;
    const dimensions = options.textOnly ? 0 : modelRow!.minBytes / Float64Array.BYTES_PER_ELEMENT;
    if (!options.textOnly && (!Number.isInteger(dimensions) || modelRow!.minBytes !== modelRow!.maxBytes)) throw new Error("Inconsistent snapshot vector dimensions");
    // This audits the entire explicitly bounded source set, not just returned hits.
    // A new/removed/changed source invalidates a no-answer label before retrieval.
    // It cannot prove semantic absence or human review; those remain label judgments.
    for (const item of truth) {
      if (!item.reviewedScope) continue;
      const filters = item.filters!;
      const prefix = `memory/${filters.project}/`.replaceAll("\\", "\\\\").replaceAll("%", "\\%").replaceAll("_", "\\_");
      const sources = (db.prepare(`SELECT path, hash FROM memory_index_sources
        WHERE source = 'memory' AND day >= ? AND day <= ? AND path LIKE ? ESCAPE '\\'`)
        .all(filters.since!, filters.until!, `${prefix}%`) as { path: string; hash: string }[]);
      if (sources.length !== Object.keys(item.reviewedScope).length || sources.some(source => item.reviewedScope![source.path] !== source.hash)) {
        throw new Error(`Reviewed scope differs from snapshot: ${item.query}`);
      }
      for (const source of sources) {
        if (!presentFile(home, source.path) || hash(fs.readFileSync(path.join(home, source.path), "utf8")) !== source.hash) {
          throw new Error(`Reviewed scope differs from file: ${source.path}`);
        }
      }
    }
    const entries = truth.map(item => ({ ...item, sources: item.expected.map(value => {
      const expected = parseExpected(value);
      // Chain §5: file and range identity belong to the memory corpus. A wiki
      // row at the same path cannot make a missing memory source measurable.
      const indexed = !!db.prepare(`SELECT 1 FROM memory_index_chunks WHERE source = 'memory'
        AND path = ? AND (? IS NULL OR (end_line >= ? AND start_line <= ?))`).get(
        expected.path, expected.from ?? null, expected.from ?? null, expected.to ?? null);
      const sourcePresent = presentFile(home, expected.path);
      const sourceHash = item.sourceHashes?.[expected.path];
      if (sourceHash !== undefined) {
        const row = db.prepare("SELECT hash FROM memory_index_sources WHERE source = 'memory' AND path = ?").get(expected.path) as { hash: string } | undefined;
        if ((row && row.hash !== sourceHash) || (indexed && !row)) throw new Error(`Expected source hash differs from snapshot: ${expected.path}`);
        if (sourcePresent && hash(fs.readFileSync(path.join(home, expected.path), "utf8")) !== sourceHash) {
          throw new Error(`Expected source hash differs from file: ${expected.path}`);
        }
      }
      return { ...expected, indexed, sourcePresent,
        archived: presentFile(home, `archive/${expected.path}`) };
    }) }));
    const cached = !options.textOnly && fs.existsSync(options.cache) ? JSON.parse(fs.readFileSync(options.cache, "utf8")) : {};
    const vectors: Record<string, number[]> = Object.create(null);
    if (cached?.model === model && cached.vectors && typeof cached.vectors === "object") {
      for (const [query, vector] of Object.entries(cached.vectors)) {
        if (validVector(vector, dimensions)) vectors[query] = vector;
      }
    }
    const service = (options.service ?? "http://127.0.0.1:4748").replace(/\/+$/, "");
    const needsVector = entries.some(item => (item.noAnswer || item.sources.some(source => source.indexed)) && !vectors[item.query]);
    if (!options.textOnly && needsVector) {
      const response = await fetch(`${service}/health`, { signal: AbortSignal.timeout(3000) });
      const health = await response.json() as { ok?: boolean; loaded?: { embed?: boolean }; models?: { embed?: string } };
      if (!response.ok || !health.ok || !health.loaded?.embed) throw new Error("Embedding service is not warm");
      if (health.models?.embed && model !== health.models.embed && !model.startsWith(`${health.models.embed}@`)) {
        throw new Error("Snapshot model differs from warm service");
      }
    }
    type EvalCase = typeof entries[number] & {
      workspace: string; currentProject: string; filters: SearchFilters;
      activeProjectKeys: string[]; indexed: boolean; sourcePresent: boolean; available: boolean; evaluated: boolean;
      modes: Record<typeof MODES[number], { rank: number; availableRank: number;
        hits: (Pick<SearchHit, "path" | "score" | "textScore" | "vectorScore" | "importance" | "projectKey"> & { from: number; to: number })[] }>;
      rankWithoutDecay: number; halfLifeRanks: Record<string, number>;
      textDiagnostic?: { copies: number; files: number; dailyRank: number; balancedRank: number; dailyHits: number };
    };
    const cases: EvalCase[] = [];
    for (const item of entries) {
      const indexed = item.sources.some(source => source.indexed);
      const sourcePresent = item.sources.some(source => source.sourcePresent);
      const available = item.sources.some(source => source.indexed && source.sourcePresent);
      const evaluated = indexed || item.noAnswer === true;
      const caseWorkspace = item.workspace ? path.resolve(item.workspace) : workspace;
      const currentProject = projectSlug(caseWorkspace);
      const keys = item.activeProjectKeys ?? options.activeProjectKeys ??
        (item.workspace ? [await resolveProjectKey(caseWorkspace)] : activeProjectKeys);
      const filters: SearchFilters = { ...item.filters, corpus: "memory" };
      if (!options.textOnly && evaluated && !vectors[item.query]) {
        const response = await fetch(`${service}/embed`, {
          method: "POST", headers: { "content-type": "application/json" },
          body: JSON.stringify({ input: item.query }), signal: AbortSignal.timeout(15000),
        });
        const body = await response.json() as { vector?: unknown };
        if (!response.ok || !validVector(body.vector, dimensions)) throw new Error(`Invalid embedding (${response.status}); expected ${dimensions} finite nonzero dimensions`);
        vectors[item.query] = body.vector;
      }
      const expectedRank = (hits: SearchHit[], availableOnly = false) => hits.findIndex(hit => item.sources.some(source =>
        source.indexed && (!availableOnly || source.sourcePresent) && hit.path === source.path &&
        (source.from === undefined || (hit.endLine >= source.from && hit.startLine <= source.to!)))) + 1;
      // All diagnostics call the production entry point with the same project,
      // mtimes, filters and time. Only the stated half-life differs (§5 lane 1b).
      // This avoids mistaking an omitted adapter argument for a decay effect.
      const run = async (mode: typeof MODES[number], days = halfLifeDays, scope = filters) => {
        if (!evaluated) return [];
        const errors: string[] = [];
        const hits = await search({ db, query: item.query, mode, filters: scope,
          currentProject, activeProjectKeys: keys,
          limit: 8, model, queryVector: vectors[item.query], nowMs, halfLifeDays: days,
          onError: error => errors.push(error) });
        if (errors.length) throw new Error(errors.join("; "));
        return hits;
      };
      const modes = {} as EvalCase["modes"];
      let textDiagnostic: EvalCase["textDiagnostic"];
      for (const mode of MODES) {
        if (options.textOnly && mode !== "text") continue;
        const hits = await run(mode);
        if (options.diagnoseText && mode === "text" && evaluated) {
          // Count verbatim question echoes only among the returned rows. A quote
          // can be legitimate evidence, so never discard it or change truth here.
          const contains = db.prepare("SELECT instr(text, ?) AS pos FROM memory_index_chunks WHERE id = ?");
          const copies = hits.filter(h => Number(contains.get(item.query, h.chunkId)?.pos) > 0).length;
          // The library reader requires a directory slug. Use the caller's
          // project unless explicitly scoped; never infer it from truth labels.
          const daily = await run("text", halfLifeDays, { ...filters, project: filters.project ?? currentProject, library: "daily" });
          // Diagnostic only: alternate unrestricted and daily hits, cap at eight.
          // Two reads cost more than the production single-query path.
          const balanced = new Map<string, SearchHit>();
          for (let i = 0; i < 8; i++) {
            for (const hit of [hits[i], daily[i]]) if (hit && balanced.size < 8) balanced.set(hit.chunkId, hit);
          }
          textDiagnostic = { copies, files: new Set(hits.map(h => h.path)).size, dailyHits: daily.length,
            dailyRank: expectedRank(daily), balancedRank: expectedRank([...balanced.values()]) };
        }
        modes[mode] = { rank: expectedRank(hits), availableRank: expectedRank(hits, true), hits: hits.map(hit => ({
          path: hit.path, from: hit.startLine, to: hit.endLine, score: hit.score,
          textScore: hit.textScore, vectorScore: hit.vectorScore, importance: hit.importance, projectKey: hit.projectKey,
        })) };
      }
      // Ablation only: keep production weights/MMR/floor and make decay negligible.
      // No config is written, and these results are not the measured production mode.
      const rankWithoutDecay = options.textOnly || item.noAnswer ? 0 : expectedRank(await run("hybrid", 1e12), true);
      const halfLifeRanks: Record<string, number> = {};
      if (!options.textOnly) for (const days of sweep) halfLifeRanks[String(days)] = item.noAnswer ? 0 : expectedRank(await run("hybrid", days), true);
      cases.push({ ...item, workspace: caseWorkspace, currentProject, filters, activeProjectKeys: keys, indexed, sourcePresent, available,
        evaluated, modes, rankWithoutDecay, halfLifeRanks, textDiagnostic });
    }
    const summarize = (items: EvalCase[], availableOnly = false) => {
      const modeSummary = (mode: typeof MODES[number]) => summarizeRanks(items.map(item =>
        availableOnly ? item.modes[mode].availableRank : item.modes[mode].rank));
      return { text: modeSummary("text"), ...(!options.textOnly && { hybrid: modeSummary("hybrid"), vector: modeSummary("vector") }) };
    };
    const positives = cases.filter(item => !item.noAnswer);
    const negatives = cases.filter(item => item.noAnswer);
    const summarizeNegatives = (mode: typeof MODES[number]) => {
      const rejected = negatives.filter(item => item.modes[mode].hits.length === 0).length;
      return { total: negatives.length, rejected, falsePositiveQueries: negatives.length - rejected,
        rejectionRate: negatives.length ? rejected / negatives.length : null };
    };
    const indexed = cases.filter(item => item.indexed);
    const available = cases.filter(item => item.available);
    const report = {
      snapshot, model, dimensions, nowMs, evaluatedAt: new Date().toISOString(),
      truth: { path: truthPath, sha256: hash(truthText),
        positiveCases: positives.length, negativeCases: negatives.length,
        scopeBoundNegativeCases: negatives.filter(item => item.reviewedScope).length,
        hashBoundCases: entries.filter(item => item.sources.length && item.sources.every(source => item.sourceHashes?.[source.path])).length,
        uniqueExpectedFiles: new Set(entries.flatMap(item => item.sources.map(source => source.path))).size,
        availableExpectedFiles: new Set(available.flatMap(item => item.sources.filter(source => source.indexed && source.sourcePresent).map(source => source.path))).size,
        rangeLabeledCases: entries.filter(item => item.sources.length && item.sources.every(source => source.from !== undefined)).length },
      home, workspace, activeProjectKeys,
      ranking: { ...RANKING, halfLifeDays, limit: 8, source: "index defaults plus explicit evaluation overrides" },
      notes: ["Source availability is checked against home at evaluation time, not frozen by the index snapshot.",
        "Unindexed positive cases are not searched or embedded; all includes their zero ranks as coverage failures.",
        "File-only labels measure file retrieval, not whether the returned passage answers the query.",
        "No-answer cases are searched and scored separately; an empty result measures retrieval rejection, not assistant abstention.",
        "Each case reports its actual workspace, directory slug, SQL filters and ranking keys; ranking keys alone do not isolate projects.",
        "Reviewed scopes bind every source in an explicit project/date slice; this validates versions, not semantic absence or independent human review.",
        "Available-only ranks cannot claim a hit from a missing alternative source.",
        "Negligible-decay and half-life sweeps are diagnostics; they do not change production defaults."],
      sourceMissing: positives.filter(item => !item.sourcePresent).length,
      indexMissing: positives.filter(item => !item.indexed).length,
      archivedCases: cases.filter(item => item.sources.some(source => source.archived)).length,
      unavailable: positives.filter(item => !item.available).map(item => ({ query: item.query, sources: item.sources })),
      all: summarize(positives), indexedOnly: summarize(indexed), availableOnly: summarize(available, true),
      negatives: { text: summarizeNegatives("text"), ...(!options.textOnly && { hybrid: summarizeNegatives("hybrid"), vector: summarizeNegatives("vector") }) },
      diagnosticWithoutDecay: options.textOnly ? undefined : summarizeRanks(available.map(item => item.rankWithoutDecay)),
      diagnosticHalfLives: options.textOnly ? undefined : Object.fromEntries(sweep.map(days =>
        [String(days), summarizeRanks(available.map(item => item.halfLifeRanks[String(days)]!))])), cases,
    };
    for (const file of options.textOnly ? [options.output] : [options.cache, options.output]) fs.mkdirSync(path.dirname(path.resolve(file)), { recursive: true });
    if (!options.textOnly) fs.writeFileSync(options.cache, JSON.stringify({ model, vectors }));
    fs.writeFileSync(options.output, JSON.stringify(report, null, 2));
    return report;
  } finally { db.close(); }
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  const { values } = parseArgs({ options: {
    snapshot: { type: "string" }, output: { type: "string" }, cache: { type: "string" },
    prepare: { type: "boolean", default: false }, truth: { type: "string" }, home: { type: "string" },
    "text-only": { type: "boolean", default: false },
    "diagnose-text": { type: "boolean", default: false },
    workspace: { type: "string" }, service: { type: "string" }, now: { type: "string" },
    "half-life-days": { type: "string" }, sweep: { type: "string" },
    "project-key": { type: "string", multiple: true }, unscoped: { type: "boolean", default: false },
  } });
  if (!values.snapshot || !values.output || !values.cache) {
    throw new Error("Required: --snapshot <db> --output <json> --cache <json> [--prepare] [--now <ISO date>] [--sweep 60,90,180]");
  }
  if (values.unscoped && values["project-key"]) throw new Error("Choose --unscoped or --project-key, not both");
  if (values.now && !/^\d{4}-\d{2}-\d{2}(?:T.*(?:Z|[+-]\d{2}:\d{2}))?$/.test(values.now)) throw new Error("--now requires an ISO date or timestamp with timezone");
  const report = await evaluateMemoryRetrieval({ ...values, snapshot: values.snapshot, output: values.output, cache: values.cache,
    nowMs: values.now ? Date.parse(values.now) : undefined,
    textOnly: values["text-only"],
    diagnoseText: values["diagnose-text"],
    halfLifeDays: values["half-life-days"] === undefined ? undefined : Number(values["half-life-days"]),
    sweep: values.sweep?.split(",").map(Number),
    activeProjectKeys: values.unscoped ? [] : values["project-key"],
  });
  console.log(JSON.stringify({ nowMs: report.nowMs, activeProjectKeys: report.activeProjectKeys,
    truth: report.truth, sourceMissing: report.sourceMissing, indexMissing: report.indexMissing,
    archivedCases: report.archivedCases, all: report.all, availableOnly: report.availableOnly, negatives: report.negatives,
    diagnosticWithoutDecay: report.diagnosticWithoutDecay, diagnosticHalfLives: report.diagnosticHalfLives }, null, 2));
}

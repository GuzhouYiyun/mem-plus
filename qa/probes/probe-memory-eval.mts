// bun qa/probes/probe-memory-eval.mts
// Exercise the real index writer and evaluator, isolated from the installed
// plugin, embedding service and OpenCode service. No production configuration changes.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { once } from "node:events";
import fs from "node:fs";
import { createServer } from "node:http";
import os from "node:os";
import path from "node:path";
import { evaluateMemoryRetrieval, type EvalOptions } from "../eval/eval-memory-retrieval.mts";
import { indexDocument, indexPath, openIndexAt, search, storeVector } from "../../plugin/src/memory-index.ts";
import { memoryHomeDir, projectSlug } from "../../plugin/src/paths.ts";
import { resolveProjectKey } from "../../plugin/src/project-key.ts";

const scratch = process.platform === "win32" ? path.join(os.tmpdir(), "opencode") : os.tmpdir();
fs.mkdirSync(scratch, { recursive: true });
const root = fs.mkdtempSync(path.join(scratch, "memory-eval-"));
const previousXdg = process.env.XDG_CONFIG_HOME;
process.env.XDG_CONFIG_HOME = path.join(root, "config");
const home = memoryHomeDir();
const workspace = path.join(root, "workspace");
fs.mkdirSync(workspace, { recursive: true });
const key = await resolveProjectKey(workspace);
const nowMs = Date.UTC(2026, 10, 26);
const snapshot = path.join(root, "snapshot.db");
const db = openIndexAt(snapshot);
assert.ok(db);
let checks = 0;
let fetches = 0;
let badDimensions = false;
const server = createServer((request, response) => {
  fetches++;
  response.setHeader("content-type", "application/json");
  response.end(JSON.stringify(request.url === "/health"
    ? { ok: true, loaded: { embed: true }, models: { embed: "probe" } }
    : { vector: badDimensions ? [1, 0] : [1, 0, 0] }));
});
server.listen(0, "127.0.0.1");
await once(server, "listening");
const address = server.address();
assert.ok(address && typeof address !== "string");
const service = `http://127.0.0.1:${address.port}`;
const fileHash = (file: string) => createHash("sha256").update(fs.readFileSync(file)).digest("hex");
const check = (name: string, verify: () => void) => { verify(); checks++; console.log(`${name}: passed`); };
function put(relative: string, rootKind: "home" | "wiki" = "home") {
  const file = path.join(home, relative);
  const text = `# Evidence\n\nquartzprobe original evidence <!-- project: ${key} -->\n`;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
  indexDocument({ db: db!, file, root: rootKind, text, bytes: Buffer.byteLength(text), mtime: nowMs,
    model: "probe", provenance: { originClass: "agent", sessionKind: "interactive", observedAt: nowMs, curatedRoot: false } });
  const rows = db!.prepare("SELECT id FROM memory_index_chunks WHERE path = ?").all(relative) as { id: string }[];
  for (const row of rows) storeVector({ db: db!, chunkId: row.id, model: "probe", vector: [1, 0, 0] });
}
const present = "memory/probe/2026-11-01.md";
const orphan = "memory/probe/2026-10-01.md";
const unindexed = "memory/probe/2026-11-02.md";
const archived = "memory/probe/2026-09-01.md";
const wikiOnly = "wiki-only.md";
const truth = path.join(root, "truth with spaces.json");
const cache = path.join(root, "cache.json");
const options: EvalOptions = { snapshot, truth, cache, home, workspace, service,
  output: path.join(root, "report.json"), nowMs, sweep: [60, 180] };
try {
  put(present);
  put(orphan);
  fs.unlinkSync(path.join(home, orphan));
  fs.writeFileSync(path.join(home, unindexed), "present but not indexed");
  fs.mkdirSync(path.dirname(path.join(home, "archive", archived)), { recursive: true });
  fs.writeFileSync(path.join(home, "archive", archived), "archived source");
  put(wikiOnly, "wiki");
  fs.writeFileSync(truth, JSON.stringify([
    { query: "quartzprobe", expected: [`${present}#L3-L3`], kind: "experience", filters: { project: "probe" } },
    { query: "orphan evidence", expected: [orphan], kind: "experience", activeProjectKeys: ["github.com/example/foreign"] },
    { query: "split alternatives", expected: [orphan, unindexed], kind: "experience" },
    { query: "archived evidence", expected: [archived], kind: "experience" },
    { query: "wrong corpus", expected: [wikiOnly], kind: "experience" },
    { query: "nonexistent range", expected: [`${present}#L99-L100`], kind: "experience" },
  ]));
  const queries = ["quartzprobe", "orphan evidence", "split alternatives"];
  // Same model name is insufficient: malformed cached vectors must be re-embedded.
  fs.writeFileSync(cache, JSON.stringify({ model: "probe", vectors: Object.fromEntries(queries.map(query => [query, [1, 0]])) }));
  const before = Date.now();
  const revisionBeforeEval = db.prepare("SELECT revision FROM memory_index_state WHERE id = 1").get();
  const originalCache = fs.readFileSync(cache, "utf8");
  const offline = await evaluateMemoryRetrieval({ ...options, textOnly: true, diagnoseText: true });
  check("text-only evaluation never calls a model or changes its cache", () => {
    assert.equal(fetches, 0);
    assert.equal(fs.readFileSync(cache, "utf8"), originalCache);
    assert.deepEqual(Object.keys(offline.all), ["text"]);
    assert.ok(offline.cases[0]!.modes.text.rank > 0);
    assert.equal(offline.diagnosticWithoutDecay, undefined);
    const diagnostic = offline.cases[0]!.textDiagnostic!;
    assert.equal(diagnostic.copies, 2);
    assert.equal(diagnostic.files, 2);
    assert.ok(diagnostic.dailyRank > 0 && diagnostic.balancedRank > 0);
    assert.equal(offline.cases[1]!.textDiagnostic!.dailyHits, 0, "must not borrow expected project");
  });
  const report = await evaluateMemoryRetrieval(options);
  check("evaluation never reconciles or mutates its frozen snapshot", () => {
    assert.deepEqual(db.prepare("SELECT revision FROM memory_index_state WHERE id = 1").get(), revisionBeforeEval);
  });
  check("dimensions are checked and only indexed cases are embedded", () => {
    assert.equal(fetches, 4); assert.equal(report.dimensions, 3);
    assert.deepEqual(report.cases.map(item => item.evaluated), [true, true, true, false, false, false]);
    assert.ok(report.cases[0]!.modes.vector.rank > 0);
  });
  check("availability requires the same alternative to exist and be indexed", () => {
    assert.equal(report.cases[2]!.indexed, true); assert.equal(report.cases[2]!.sourcePresent, true);
    assert.equal(report.cases[2]!.available, false); assert.equal(report.availableOnly.hybrid.total, 1);
    assert.equal(report.indexedOnly.hybrid.total, 3); assert.equal(report.all.hybrid.total, 6);
  });
  check("corpus and line range cannot borrow an unrelated indexed row", () => {
    assert.equal(report.cases[4]!.indexed, false); assert.equal(report.cases[5]!.indexed, false);
    assert.equal(report.truth.rangeLabeledCases, 2); assert.equal(report.archivedCases, 1);
    assert.equal(report.truth.availableExpectedFiles, 1);
  });
  check("explicit clock and default or per-case project scope are reported", () => {
    assert.equal(report.nowMs, nowMs); assert.deepEqual(report.activeProjectKeys, [key]);
    assert.deepEqual(report.cases[1]!.activeProjectKeys, ["github.com/example/foreign"]);
    assert.equal(report.ranking.halfLifeDays, 30); assert.equal(report.truth.sha256.length, 64);
  });
  const actual = await search({ db, query: "quartzprobe", mode: "hybrid", filters: { corpus: "memory" },
    model: "probe", queryVector: [1, 0, 0], activeProjectKeys: [key], limit: 8, nowMs });
  const negligible = await search({ db, query: "quartzprobe", mode: "hybrid", filters: { corpus: "memory" },
    model: "probe", queryVector: [1, 0, 0], activeProjectKeys: [key], limit: 8, nowMs, halfLifeDays: 1e12 });
  check("baseline and negligible-decay diagnostic use the production entry point", () => {
    assert.equal(report.cases[0]!.modes.hybrid.rank, actual.findIndex(hit => hit.path === present) + 1);
    assert.equal(report.cases[0]!.rankWithoutDecay, negligible.findIndex(hit => hit.path === present) + 1);
    assert.equal(report.diagnosticHalfLives["180"]!.total, 1);
  });
  const refreshed = await evaluateMemoryRetrieval({ ...options, nowMs: undefined, activeProjectKeys: [] });
  check("warm cache works offline and default clock uses this run", () => {
    assert.equal(fetches, 4); assert.ok(refreshed.nowMs >= before && refreshed.nowMs <= Date.now());
    assert.deepEqual(refreshed.activeProjectKeys, []);
    assert.deepEqual(JSON.parse(fs.readFileSync(options.output, "utf8")).truth, refreshed.truth);
  });
  const anchoredTruth = path.join(root, "anchored-truth.json");
  const anchored = { query: "quartzprobe", expected: [`${present}#L3-L3`], kind: "experience",
    sourceHashes: { [present]: fileHash(path.join(home, present)) } };
  fs.writeFileSync(anchoredTruth, JSON.stringify([anchored]));
  const anchoredReport = await evaluateMemoryRetrieval({ ...options, truth: anchoredTruth });
  const originalText = fs.readFileSync(path.join(home, present), "utf8");
  fs.appendFileSync(path.join(home, present), "changed evidence\n");
  await assert.rejects(evaluateMemoryRetrieval({ ...options, truth: anchoredTruth }), /hash differs from file/);
  fs.writeFileSync(path.join(home, present), originalText);
  fs.writeFileSync(anchoredTruth, JSON.stringify([{ ...anchored, sourceHashes: { [present]: "f".repeat(64) } }]));
  await assert.rejects(evaluateMemoryRetrieval({ ...options, truth: anchoredTruth }), /hash differs from snapshot/);
  check("passage labels bind both snapshot and source file to reviewed hashes", () => {
    assert.equal(anchoredReport.truth.hashBoundCases, 1);
    assert.equal(anchoredReport.truth.rangeLabeledCases, 1);
  });
  const alternativesTruth = path.join(root, "alternatives-truth.json");
  fs.writeFileSync(alternativesTruth, JSON.stringify([{ query: "orphan evidence", expected: [orphan, present], kind: "experience" }]));
  const presentChunks = db.prepare("SELECT id FROM memory_index_chunks WHERE path = ? AND source = 'memory'").all(present) as { id: string }[];
  assert.ok(presentChunks.length);
  for (const row of presentChunks) storeVector({ db, chunkId: row.id, model: "probe", vector: [0, 1, 0] });
  const alternativesReport = await evaluateMemoryRetrieval({ ...options, truth: alternativesTruth });
  for (const row of presentChunks) storeVector({ db, chunkId: row.id, model: "probe", vector: [1, 0, 0] });
  check("available-only quality cannot borrow a hit from a missing alternative", () => {
    assert.equal(alternativesReport.availableOnly.vector.total, 1);
    assert.equal(alternativesReport.indexedOnly.vector.recallAt8, 1);
    assert.equal(alternativesReport.availableOnly.vector.recallAt8, 0);
  });
  const negativeTruth = path.join(root, "negative-truth.json");
  const rejectQuery = "unobtainium nonexistent answer";
  const falsePositiveQuery = "unrecorded unrelated answer";
  const negativeCache = JSON.parse(fs.readFileSync(cache, "utf8"));
  negativeCache.vectors[rejectQuery] = [0, 1, 0];
  negativeCache.vectors[falsePositiveQuery] = [1, 0, 0];
  fs.writeFileSync(cache, JSON.stringify(negativeCache));
  fs.writeFileSync(negativeTruth, JSON.stringify([
    { query: "quartzprobe", expected: [`${present}#L3-L3`], kind: "experience" },
    { query: rejectQuery, expected: [], kind: "negative", noAnswer: true },
    { query: falsePositiveQuery, expected: [], kind: "negative", noAnswer: true },
  ]));
  const negativeReport = await evaluateMemoryRetrieval({ ...options, truth: negativeTruth });
  check("no-answer cases run search and report rejection apart from positive recall", () => {
    assert.equal(negativeReport.truth.negativeCases, 2);
    assert.equal(negativeReport.truth.rangeLabeledCases, 1);
    assert.equal(negativeReport.all.hybrid.total, 1);
    assert.equal(negativeReport.sourceMissing, 0);
    assert.equal(negativeReport.indexMissing, 0);
    assert.equal(negativeReport.negatives.text.rejected, 2);
    assert.equal(negativeReport.negatives.vector.rejected, 1);
    assert.equal(negativeReport.negatives.hybrid.falsePositiveQueries, 1);
    assert.equal(negativeReport.negatives.hybrid.rejectionRate, 0.5);
    assert.ok(negativeReport.cases.every(item => item.evaluated));
  });
  const scopedTruth = path.join(root, "scoped-truth.json");
  const scopedWorkspace = path.join(root, "second-workspace");
  const scopedSlug = projectSlug(scopedWorkspace);
  const scopedSource = `memory/${scopedSlug}/2026-11-01.md`;
  put(scopedSource);
  put("MEMORY.md");
  fs.writeFileSync(scopedTruth, JSON.stringify([
    { ...anchored, workspace: scopedWorkspace, activeProjectKeys: [key], expected: [`${scopedSource}#L3`], sourceHashes: undefined,
      filters: { currentProjectOnly: true, since: "2026-11-01", until: "2026-11-01" } },
    { ...anchored, filters: { project: "probe", since: "2026-11-01", until: "2026-11-01" } },
    { ...anchored, workspace: scopedWorkspace, filters: { currentProjectOnly: true },
      expected: ["MEMORY.md#L3"], sourceHashes: undefined },
  ]));
  const scopedReport = await evaluateMemoryRetrieval({ ...options, truth: scopedTruth });
  const scopedKey = await resolveProjectKey(scopedWorkspace);
  check("case workspace and explicit SQL scopes reach all production search modes", () => {
    assert.equal(scopedReport.cases[0]!.workspace, scopedWorkspace);
    assert.equal(scopedReport.cases[0]!.currentProject, scopedSlug);
    assert.deepEqual(scopedReport.cases[2]!.activeProjectKeys, [scopedKey]);
    // Deliberately different keys: ranking context must not replace directory isolation.
    assert.deepEqual(scopedReport.cases[0]!.activeProjectKeys, [key]);
    for (const mode of ["text", "hybrid", "vector"] as const) {
      assert.ok(scopedReport.cases[0]!.modes[mode].hits.length > 0);
      assert.ok(scopedReport.cases[1]!.modes[mode].availableRank > 0);
      assert.ok(scopedReport.cases[0]!.modes[mode].hits.every(hit => hit.path === scopedSource));
      assert.ok(scopedReport.cases[1]!.modes[mode].hits.every(hit => hit.path === present));
      assert.ok(scopedReport.cases[2]!.modes[mode].hits.some(hit => hit.path === "MEMORY.md"));
      assert.ok(scopedReport.cases[2]!.modes[mode].hits.every(hit => hit.path === scopedSource || hit.path === "MEMORY.md"));
    }
  });
  const auditedTruth = path.join(root, "audited-truth.json");
  const audited = { query: "quartzprobe unrecorded price", expected: [], kind: "negative", noAnswer: true,
    filters: { project: scopedSlug, since: "2026-11-01", until: "2026-11-01" },
    reviewedScope: { [scopedSource]: fileHash(path.join(home, scopedSource)) } };
  fs.writeFileSync(auditedTruth, JSON.stringify([audited]));
  const auditedReport = await evaluateMemoryRetrieval({ ...options, truth: auditedTruth });
  const scopedText = fs.readFileSync(path.join(home, scopedSource), "utf8");
  fs.appendFileSync(path.join(home, scopedSource), "unreviewed content\n");
  await assert.rejects(evaluateMemoryRetrieval({ ...options, truth: auditedTruth }), /Reviewed scope differs from file/);
  fs.writeFileSync(path.join(home, scopedSource), scopedText);
  put(`memory/${scopedSlug}/2026-11-01-extra.md`);
  await assert.rejects(evaluateMemoryRetrieval({ ...options, truth: auditedTruth }), /Reviewed scope differs from snapshot/);
  check("bounded no-answer labels reject changed files and unreviewed sources", () => {
    assert.equal(auditedReport.truth.scopeBoundNegativeCases, 1);
    assert.equal(auditedReport.all.hybrid.total, 0);
    assert.equal(auditedReport.negatives.hybrid.total, 1);
  });
  const snapshotControl = await evaluateMemoryRetrieval(options);
  const snapshotHash = fileHash(snapshot);
  const truthHash = fileHash(truth);
  fs.mkdirSync(path.dirname(indexPath()), { recursive: true });
  db.exec(`VACUUM INTO '${indexPath().replaceAll("'", "''")}'`);
  await assert.rejects(evaluateMemoryRetrieval({ ...options, snapshot: indexPath() }), /Refusing overlapping/);
  await assert.rejects(evaluateMemoryRetrieval({ ...options, output: snapshot }), /Refusing overlapping/);
  await assert.rejects(evaluateMemoryRetrieval({ ...options, cache: truth }), /Refusing overlapping/);
  const alias = path.join(root, "snapshot-alias.db");
  fs.linkSync(snapshot, alias);
  await assert.rejects(evaluateMemoryRetrieval({ ...options, output: alias }), /Refusing overlapping/);
  // A junctioned parent directory is a portable Windows alias without symlink privilege.
  const aliasDir = path.join(root, "alias");
  fs.symlinkSync(root, aliasDir, process.platform === "win32" ? "junction" : "dir");
  await assert.rejects(evaluateMemoryRetrieval({ ...options, output: path.join(aliasDir, "snapshot.db") }), /Refusing overlapping/);
  check("artifact collisions and directory aliases fail before overwriting inputs", () => {
    assert.equal(fileHash(snapshot), snapshotHash);
    assert.equal(fileHash(truth), truthHash);
  });
  const liveHash = fileHash(indexPath());
  const prepared = await evaluateMemoryRetrieval({ ...options, prepare: true,
    snapshot: path.join(root, "prepared.db"), output: path.join(root, "prepared.json") });
  check("VACUUM INTO evaluates an isolated snapshot without changing the source index", () => {
    assert.equal(fileHash(indexPath()), liveHash);
    assert.deepEqual(prepared.availableOnly, snapshotControl.availableOnly);
  });
  const invalid = path.join(root, "invalid.json");
  fs.writeFileSync(invalid, JSON.stringify([{ query: "escape", expected: ["../secret.md"], kind: "experience" }]));
  await assert.rejects(evaluateMemoryRetrieval({ ...options, truth: invalid }), /Invalid expected source/);
  await assert.rejects(evaluateMemoryRetrieval({ ...options, halfLifeDays: 0 }), /positive days/);
  await assert.rejects(evaluateMemoryRetrieval({ ...options, snapshot: path.join(root, "absent.db") }), /does not exist/);
  for (const item of [
    { query: "empty positive", expected: [], kind: "experience" },
    { query: "contradictory label", expected: [present], kind: "negative", noAnswer: true },
    { ...anchored, sourceHashes: { [present]: "invalid" } },
    { ...anchored, workspace: "relative-project" },
    { ...anchored, filters: { corpus: "all" } },
    { ...anchored, filters: { project: "../probe" } },
    { ...anchored, filters: { project: "probe", currentProjectOnly: true } },
    { ...anchored, filters: { since: "2026-02-30" } },
    { ...anchored, filters: { since: "2026-11-02", until: "2026-11-01" } },
    { ...anchored, reviewedScope: { [present]: "f".repeat(64) } },
    { ...audited, filters: { currentProjectOnly: true } },
    { ...audited, reviewedScope: { [`${scopedSource}#L3`]: "f".repeat(64) } },
  ]) {
    fs.writeFileSync(invalid, JSON.stringify([item]));
    await assert.rejects(evaluateMemoryRetrieval({ ...options, truth: invalid }), /Invalid truth case|Invalid source hashes|Invalid case|Invalid reviewed scope/);
  }
  check("invalid truth and options fail without creating an empty database", () => {
    assert.equal(fs.existsSync(path.join(root, "absent.db")), false);
  });
  const missingTruth = path.join(root, "missing-truth.json");
  fs.writeFileSync(missingTruth, JSON.stringify([{ query: "archived only", expected: [archived], kind: "experience" }]));
  const requestsBeforeMissing = fetches;
  const missingReport = await evaluateMemoryRetrieval({ ...options, truth: missingTruth });
  check("empty measurable cohorts report no MRR and make no service request", () => {
    assert.equal(missingReport.availableOnly.hybrid.total, 0);
    assert.equal(missingReport.availableOnly.hybrid.mrr, null);
    assert.equal(missingReport.all.hybrid.total, 1);
    assert.equal(fetches, requestsBeforeMissing);
  });
  fs.writeFileSync(cache, JSON.stringify({ model: "probe", vectors: {} }));
  badDimensions = true;
  await assert.rejects(evaluateMemoryRetrieval(options), /Invalid embedding/);
  check("wrong-size service responses are rejected before cache publication", () => {
    assert.deepEqual(JSON.parse(fs.readFileSync(cache, "utf8")).vectors, {});
  });
  console.log(JSON.stringify({ checks, passed: true }));
} finally {
  const closed = new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  server.closeAllConnections();
  await closed;
  db.close();
  if (previousXdg === undefined) delete process.env.XDG_CONFIG_HOME;
  else process.env.XDG_CONFIG_HOME = previousXdg;
  fs.rmSync(root, { recursive: true, force: true });
}

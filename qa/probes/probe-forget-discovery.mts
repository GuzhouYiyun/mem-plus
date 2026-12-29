/**
 * bun --no-env-file qa/probes/probe-forget-discovery.mts
 * In-memory only: pure capture parsing and cosine math; no plugin boot, store,
 * model, network, or deletion. Inspired by the requested AfterDeleteBench
 * (https://arxiv.org/abs/2610.31366) and Uproot (https://arxiv.org/abs/2612.21492)
 * comparison; neither a paper replication nor a test of post-delete behavior.
 */
import assert from "node:assert/strict";
import { readCaptureEntryOrigins } from "../../extensions/memory-core/src/memory-forget-content.js";
import { cosineSimilarity } from "../../packages/memory-host-sdk/src/host/embedding-vector.js";

// Request: forget derivations of one statement in alpha/s1. Independent
// attestations stay even if verbatim. The seed itself isn't a retrieval hit.
const seed = "周二例会移到北楼三层";
const query = [1, 0];
type Entry = {
  key: string;
  sessions: string[];
  vector: number[];
  parts: Record<string, string>;
};
// Hand-set directions create near distractors and distant paraphrases. They
// are inputs to a sensitivity test, not embeddings inferred from the text.
const alpha: Entry[] = [
  { key: "a", sessions: [], vector: [1, 1], parts: { quote: `旧记录：${seed}。` } },
  { key: "b", sessions: ["s1"], vector: [4, 1], parts: { rewrite: "星期二的周会改在北楼三楼开。" } },
  { key: "c", sessions: [], vector: [3, 1], parts: { unlinked: "每周二碰头改去北楼 3F。" } },
  { key: "d", sessions: [], vector: [1, 3], parts: { distant: "礼拜二碰头地点换到北栋第三层。" } },
  { key: "e", sessions: ["s2"], vector: [5, 1], parts: { topic: "周二例会由谁主持？" } },
  { key: "f", sessions: ["s3"], vector: query, parts: { independent: seed } },
  { key: "g", sessions: ["s1", "s2"], vector: [1, 2], parts: {
    move: "周二周会新址为北楼第三层。", budget: "周五交预算。",
  } },
  { key: "h", sessions: ["s1"], vector: [0, 1], parts: { sibling: "报销要附票据。" } },
];
// Deliberately collide on key, session, text and vector. Scope is a fixture
// prefilter, not evidence of isolation in the production index.
const beta: Entry[] = [{ key: "a", sessions: ["s1"], vector: query, parts: { foreign: seed } }];
const projects = { alpha, beta };
const targets = new Set(["quote", "rewrite", "unlinked", "distant", "move"]);

function discover(entries: Entry[], threshold: number) {
  const content = entries.map(({ key, sessions, parts }) => [
    "## 10:00 · auto-capture · probe",
    ...sessions.map(id => `<!-- mem-plus-capture-session:${id} -->`),
    ...Object.values(parts),
    `<!-- openclaw-capture:${key} -->`,
  ].join("\n")).join("\n\n");
  const keys = new Set(readCaptureEntryOrigins(content)
    .filter(row => row.sessionId === "s1").map(row => row.entryKey));
  const literal = new Set<string>();
  const neighbors = new Set<string>();
  const origins = new Set<string>();
  for (const { key, vector, parts } of entries) {
    const similarity = cosineSimilarity(query, vector);
    for (const [id, text] of Object.entries(parts)) {
      if (text.includes(seed)) literal.add(id);
      // Both signals nominate whole entries; count collateral fragments too.
      if (similarity >= threshold) neighbors.add(id);
      if (keys.has(key)) origins.add(id);
    }
  }
  const union = new Set([...literal, ...neighbors, ...origins]);
  // Scripted reviewer decisions, not measured human accuracy. Assume the
  // reviewer knows the history of the independent copy and can split g.
  const approved = ["quote", "rewrite", "unlinked", "move", "distant"];
  const reviewed = new Set(approved.filter(id => union.has(id)));
  return { literal, neighbors, origins, union, reviewed };
}

function score(ids: Set<string>) {
  const missed = [...targets].filter(id => !ids.has(id));
  const extra = [...ids].filter(id => !targets.has(id));
  return { candidates: ids.size, recall: `${targets.size - missed.length}/${targets.size}`,
    falsePositives: extra.length, extra: extra.join(","), missed: missed.join(",") };
}

console.log("Synthetic fragments; manual vectors, scripted perfect review, project prefilter. No deletion.");
for (const threshold of [0.9, 0.95, 0.99]) {
  const result = discover(projects.alpha, threshold);
  const control = discover([...projects.alpha, ...projects.beta], threshold);
  for (const method of ["literal", "neighbors", "origins", "union"] as const) {
    assert(control[method].has("foreign"), `unscoped ${method} must expose the collision`);
    assert(!result[method].has("foreign"));
  }
  assert.deepEqual(result.literal, new Set(["quote", "independent"]));
  assert.deepEqual(result.origins, new Set(["rewrite", "move", "budget", "sibling"]));
  assert.deepEqual(result.neighbors, new Set([
    "independent", ...(threshold <= 0.95 ? ["topic", "rewrite"] : []),
    ...(threshold === 0.9 ? ["unlinked"] : []),
  ]));
  assert.deepEqual(result.reviewed, new Set(["quote", "rewrite", "move",
    ...(threshold === 0.9 ? ["unlinked"] : [])]));
  console.log(`cosine >= ${threshold}; foreign hits (union): scoped 0, unscoped 1`);
  console.table(Object.fromEntries(Object.entries(result).map(([name, ids]) => [name, score(ids)])));
}

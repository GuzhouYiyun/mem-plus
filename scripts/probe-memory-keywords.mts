// bun scripts/probe-memory-keywords.mts
// Real writer -> strict FTS -> production search, without a running service.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { indexDocument, openIndexAt, search, searchText, storeVector } from "../plugin/src/memory-index.ts";
import { memoryHomeDir, projectSlug } from "../plugin/src/paths.ts";

const scratch = process.platform === "win32" ? path.join(tmpdir(), "opencode") : tmpdir();
await mkdir(scratch, { recursive: true });
const root = await mkdtemp(path.join(scratch, "memory-keywords-"));
const previousXdg = process.env.XDG_CONFIG_HOME;
process.env.XDG_CONFIG_HOME = path.join(root, "config");
const home = memoryHomeDir();
const workspace = path.join(root, "project");
const slug = projectSlug(workspace);
const nowMs = Date.UTC(2026, 10, 26);
const db = openIndexAt(path.join(root, "index.db"));
assert.ok(db);
let checks = 0;
const check = (name: string, verify: () => void) => { verify(); checks++; console.log(`${name}: passed`); };
async function put(relative: string, text: string, corpus: "home" | "wiki" = "home") {
  const file = path.join(home, relative);
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, text);
  indexDocument({ db: db!, file, root: corpus, text, bytes: Buffer.byteLength(text), mtime: nowMs, model: "probe" });
  const rows = db!.prepare("SELECT id FROM memory_index_chunks WHERE path = ?").all(relative) as { id: string }[];
  for (const row of rows) storeVector({ db: db!, chunkId: row.id, model: "probe", vector: [1, 0] });
}
const target = `memory/${slug}/2026-11-26.md`;
const filters = { corpus: "memory" as const, currentProjectOnly: true };
const shared = { db, filters, currentProject: slug, limit: 8, model: "probe", nowMs };
try {
  await put(target, "# Retry\n\nheliotrope retry uses exponential backoff.\n");
  await put("memory/foreign/2026-11-26.md", "# Other project\n\nheliotrope retry details.\n");
  await put(`memory/${slug}/2026-11-25.md`, "# Old note\n\nheliotrope retry old details.\n");
  await put("wiki-only.md", "# Wiki\n\nheliotrope retry wiki details.\n", "wiki");
  const query = "How did heliotrope retry behave?";
  const strict = searchText({ ...shared, query });
  check("conversational query reproduces an empty strict lane", () => assert.equal(strict.length, 0));
  const expanded = await search({ ...shared, query, mode: "text" });
  check("production text search recovers known evidence from conversational terms", () => {
    assert.ok(expanded.some(hit => hit.path === target));
    assert.ok(expanded.every(hit => hit.source === "memory" && hit.path.startsWith(`memory/${slug}/`)));
    assert.equal(new Set(expanded.map(hit => hit.chunkId)).size, expanded.length);
  });
  const hybrid = await search({ ...shared, query, mode: "hybrid", queryVector: [1, 0] });
  check("hybrid retains strict keyword scores after the fallback regression", () => {
    const hit = hybrid.find(hit => hit.path === target);
    assert.ok(hit && hit.textScore === 0 && hit.vectorScore === 1);
  });
  const dated = await search({ ...shared, query, mode: "text", filters: { ...filters, since: "2026-11-26", until: "2026-11-26" } });
  check("fallback retains corpus project and date filters", () => {
    assert.ok(dated.length > 0);
    assert.ok(dated.every(hit => hit.path === target && hit.source === "memory"));
  });
  await put(`memory/${slug}/2026-11-26-single.md`, "# Partial\n\nheliotrope alone.\n");
  const strictKeywords = searchText({ ...shared, query: "heliotrope retry" });
  const keywordQuery = await search({ ...shared, query: "heliotrope retry", mode: "text" });
  check("already matching keyword queries keep strict AND results", () => {
    assert.deepEqual(keywordQuery.map(hit => hit.chunkId), strictKeywords.map(hit => hit.chunkId));
    assert.ok(keywordQuery.every(hit => !hit.path.endsWith("-single.md")));
  });
  const limited = await search({ ...shared, query, mode: "text", limit: 1 });
  check("merged fallback results respect the caller limit", () => assert.equal(limited.length, 1));
  await put(`memory/${slug}/2026-11-26-cap.md`, "# Probe cap\n\nginkgo hazel only.\n");
  const capped = await search({ ...shared, query: "how did amber birch cedar dogwood elm fir ginkgo hazel behave", mode: "text" });
  check("long prompts do not probe keywords beyond the upstream six-term cap", () => assert.deepEqual(capped, []));
  const operators = await search({ ...shared, query: "OR NEAR *", mode: "text" });
  check("operator-only queries never broaden into a corpus scan", () => assert.deepEqual(operators, []));
  const vector = await search({ ...shared, query, mode: "vector", queryVector: [1, 0] });
  check("vector-only search retains its independent lane", () => assert.ok(vector.every(hit => hit.textScore === undefined)));
  console.log(JSON.stringify({ checks, passed: true }));
} finally {
  db.close();
  if (previousXdg === undefined) delete process.env.XDG_CONFIG_HOME;
  else process.env.XDG_CONFIG_HOME = previousXdg;
  await rm(root, { recursive: true, force: true });
}

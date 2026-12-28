// bun qa/probes/probe-retrieval-history-conflict.mts
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { indexDocument, openIndexAt, search, storeVector } from "../../plugin/src/memory-index.js";
import { memoryHomeDir } from "../../plugin/src/paths.js";

const scratch = path.join(tmpdir(), "opencode");
mkdirSync(scratch, { recursive: true });
const root = mkdtempSync(path.join(scratch, "history-conflict-"));
const previous = process.env.XDG_CONFIG_HOME;
process.env.XDG_CONFIG_HOME = root;
const nowMs = Date.parse("2026-12-28T12:00:00Z");
const notes = {
  old: ["2024-01-01", "AtlasPort = 7100"],
  current: ["2026-12-18", "Owner correction: Atlas now listens on 8200. All previous settings are revoked."],
  other: ["2026-12-28", "Atlas deployment checklist: verify the listener before rollout."],
} as const;
type Key = keyof typeof notes;
const file = (key: Key) => `memory/atlas/${notes[key][0]}.md`;

async function probe(first: "old" | "current", tied: boolean) {
  const db = openIndexAt(path.join(root, `${first}-${tied}.db`));
  assert.ok(db);
  try {
    const order: Key[] = [first, first === "old" ? "current" : "old", "other"];
    for (const key of order) {
      const text = notes[key][1];
      indexDocument({ db, file: path.join(memoryHomeDir(), file(key)), root: "home", text,
        bytes: text.length, mtime: nowMs, model: "probe" });
      const { id } = db.prepare("SELECT id FROM memory_index_chunks WHERE path=?").get(file(key)) as { id: string };
      const cosine = key === "other" ? 0.95 : key === "current" && !tied ? 0.98 : 1;
      storeVector({ db, chunkId: id, model: "probe", vector: [cosine, Math.sqrt(1 - cosine ** 2)] });
    }
    const filters = { corpus: "memory" as const, currentProjectOnly: true };
    const q = { db, filters, currentProject: "atlas", query: "AtlasPort", queryVector: [1, 0],
      model: "probe", mode: "hybrid" as const, limit: 2, nowMs };
    const paths = (hits: Awaited<ReturnType<typeof search>>) => hits.map(h => h.path);
    assert.deepEqual(paths(await search({ ...q, mode: "text" })), [file("old")]);
    const vector = await search({ ...q, mode: "vector" });
    assert.deepEqual(paths(vector).sort(), [file("old"), file("current")]);
    assert.deepEqual(vector.map(h => h.score), tied ? [1, 1] : [1, 0.98]);
    if (!tied) assert.equal(vector[0]?.path, file("old"));
    const raw = await search({ ...q, halfLifeDays: 0, limit: 3 });
    assert.equal(raw.length, 3);
    assert.equal(raw[0]?.path, file("old"));
    assert.ok(raw.slice(1).every(h => h.score < raw[0]!.score));

    const ordinary = await search(q);
    assert.deepEqual(paths(ordinary), [file("other"), file("current")]);
    assert.deepEqual([ordinary[1]!.startLine, ordinary[1]!.endLine], [1, 1]);
    assert.match(ordinary[1]!.snippet, /8200/);
    const manual = { ...q, explicitHistory: true };
    assert.deepEqual(await search({ ...manual, filters: { ...filters, curatedScope: { keys: [], automatic: true } } }), ordinary);
    assert.deepEqual(await search({ ...manual, limit: 1 }), ordinary.slice(0, 1));
    const hits = await search(manual);
    assert.deepEqual(hits[0], ordinary[0]);
    const displaced = hits[1]?.hybridAdmission === "history";
    if (tied) assert.deepEqual(hits, ordinary, "tied vectors must not reserve a history slot");
    else {
      assert.ok(displaced, "unique vector and fusion leader should be retained");
      assert.equal(hits[1]?.path, file("old"));
    }
    console.log({ first, tied, vectorFirst: vector[0]?.path, displaced, last: hits[1]?.snippet });
  } finally {
    db.close();
  }
}

try {
  assert.ok(memoryHomeDir().startsWith(root + path.sep));
  for (const first of ["old", "current"] as const) {
    await probe(first, true);
    await probe(first, false);
  }
} finally {
  if (previous === undefined) delete process.env.XDG_CONFIG_HOME;
  else process.env.XDG_CONFIG_HOME = previous;
  rmSync(root, { recursive: true, force: true });
}

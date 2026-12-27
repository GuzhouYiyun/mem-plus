// bun qa/probes/probe-index-chunk-conflicts.mts
// Exercise repeated chunk identities through the production writer and schema.
// Every database and source file is isolated; no host or embedding service runs.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

if (process.argv[2] !== "--child") {
  const scratch = path.join(tmpdir(), "opencode");
  await mkdir(scratch, { recursive: true });
  const root = await mkdtemp(path.join(scratch, "index-chunk-conflicts-"));
  try {
    const child = Bun.spawn([process.execPath, import.meta.path, "--child", root], { stdout: "inherit", stderr: "inherit" });
    assert.equal(await child.exited, 0);
  } finally { await rm(root, { recursive: true, force: true }); }
} else {
  const root = process.argv[3]!;
  process.env.XDG_CONFIG_HOME = path.join(root, "config");
  process.env.OPENCLAW_STATE_DIR = path.join(root, "state");
  delete process.env.OPENCODE_CONFIG_DIR;
  const { configureMemoryCoreDreamingState } = await import("../../extensions/memory-core/src/dreaming-state.js");
  const { createStorageOpenKeyedStore } = await import("../../plugin/src/kv.js");
  const { indexDocument, openIndexAt, search, searchText, storeVector } = await import("../../plugin/src/memory-index.js");
  const { chunkMemorySource, chunkingIdentity, chunkingMetadataKey } = await import("../../plugin/src/memory-chunking.js");
  const { memoryHomeDir } = await import("../../plugin/src/paths.js");
  const { CJK_FTS_TABLE } = await import("../../plugin/src/memory-index-schema.js");
  const state = new Map<string, unknown>();
  configureMemoryCoreDreamingState(createStorageOpenKeyedStore({ storage: {
    get: async (key: string) => state.get(key),
    set: async (key: string, value: unknown) => { state.set(key, value); },
    remove: async (key: string) => { state.delete(key); },
    scan: async ({ prefix }: { prefix: string }) => ({ entries: [...state]
      .filter(([key]) => key.startsWith(prefix)).map(([key, value]) => ({ key, value })) }),
  } } as never), { writeWorkspaceDir: memoryHomeDir() });
  const home = memoryHomeDir();
  const relative = "memory/probe--conflicts/2026-12-06.md";
  const file = path.join(home, relative);
  await mkdir(path.dirname(file), { recursive: true });
  const repeated = "x".repeat(10_000);
  const now = Date.UTC(2026, 11, 6);
  let passed = 0, failed = 0, caseId = 0;
  type Db = NonNullable<ReturnType<typeof openIndexAt>>;
  async function put(db: Db, text: string, model = "probe-a", sourceRoot: "home" | "wiki" = "home") {
    await writeFile(file, text);
    return indexDocument({ db, file, root: sourceRoot, text, bytes: Buffer.byteLength(text), mtime: now, model,
      provenance: { originClass: "agent", sessionKind: "interactive", observedAt: now, curatedRoot: false } });
  }
  function rows(db: Db) {
    return db.prepare("SELECT id, path, source, start_line, end_line, hash, model, text, hex(embedding) AS vector FROM memory_index_chunks ORDER BY id").all() as {
      id: string; path: string; source: string; start_line: number; end_line: number;
      hash: string; model: string; text: string; vector: string;
    }[];
  }
  function assertPublished(db: Db, text: string, result: { written: number }) {
    const chunks = chunkMemorySource({ content: text, source: "memory", relativePath: relative });
    const distinct = new Set(chunks.map(chunk => `${chunk.startLine}:${chunk.endLine}:${chunk.hash}`));
    assert.ok(chunks.length > distinct.size, "fixture must produce repeated production identities");
    const actual = rows(db);
    assert.equal(actual.length, distinct.size);
    assert.equal(result.written, distinct.size, "written counts physical rows, not repeated fragments");
    assert.deepEqual(new Set(actual.map(row => `${row.start_line}:${row.end_line}:${row.hash}`)), distinct);
    for (const table of ["memory_index_chunks_fts", CJK_FTS_TABLE]) {
      assert.equal((db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n, actual.length);
      db.exec(`INSERT INTO ${table} (${table}, rank) VALUES ('integrity-check', 1)`);
    }
    for (const table of ["memory_index_chunk_provenance", "memory_index_chunk_recall_metadata"]) {
      assert.equal((db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n, actual.length);
    }
    assert.equal((db.prepare("SELECT value FROM memory_index_meta WHERE key = ?")
      .get(chunkingMetadataKey("memory", relative)) as { value: string }).value, chunkingIdentity());
    assert.equal(db.isTransaction, false);
  }
  async function check(name: string, task: (db: Db, dbFile: string) => Promise<void>) {
    const dbFile = path.join(root, `case-${++caseId}.db`);
    const db = openIndexAt(dbFile);
    assert.ok(db);
    try { await task(db, dbFile); passed++; console.log(`PASS ${name}`); }
    catch (error) { failed++; console.error(`FAIL ${name}: ${error}`); }
    finally { if (db.isTransaction) db.exec("ROLLBACK"); db.close(); }
  }
  await check("repeated ASCII fragments publish once per stable ID with complete FTS metadata", async db => {
    const text = `${repeated} tailneedle`;
    assertPublished(db, text, await put(db, text));
    assert.ok(searchText({ db, query: "tailneedle", filters: { corpus: "memory" }, limit: 10 }).length > 0);
  });
  await check("repeated CJK fragments preserve physical citation and trigram search", async db => {
    const text = "记忆".repeat(5000);
    assertPublished(db, text, await put(db, text));
    const hits = await search({ db, query: "记忆记", mode: "text", model: "probe-a", filters: { corpus: "memory" }, limit: 10 });
    assert.ok(hits.length > 0);
    assert.ok(hits.every(hit => hit.startLine === 1 && hit.endLine === 1));
  });
  await check("identical fragments on different source lines remain separate identities", async db => {
    const text = `${repeated}\n${repeated}`;
    assertPublished(db, text, await put(db, text));
    for (const line of [1, 2]) assert.ok(rows(db).some(row => row.start_line === line && row.end_line === line));
  });
  await check("snapshot tool projection retains repeated prose and original physical lines", async db => {
    const text = `<!-- mem-plus-session:ses_repeated -->\n# Snapshot\n\n## unknown · assistant\n\n${repeated}\n\n### tool \`probe\`\n\`\`\`json\n{}\n\`\`\`\n\`\`\`\nDROPPED_TOOL_NEEDLE\n\`\`\`\n\n---\n`;
    assertPublished(db, text, await put(db, text));
    assert.ok(rows(db).some(row => row.start_line === 6 && row.end_line === 6));
    assert.ok(rows(db).every(row => !row.text.includes("DROPPED_TOOL_NEEDLE")));
  });
  await check("only top-level headers change roles; nested and ambiguous tools survive", async () => {
    for (const newline of ["\n", "\r\n"]) {
      const content = ["<!-- mem-plus-session:ses_blocks -->", "", "## unknown · assistant", "",
        "> ## unknown · user", "", "- ### tool `nested`", "", "~~~", "## unknown · user", "~~~", "",
        "<pre>", "## unknown · user", "</pre>", "", "assistantneedle", "", "### tool `demo`", "```",
        "ambiguousneedle", "```", "", "[reference]: https://example.invalid", "", "## unknown · user", "",
        "userneedle"].join(newline);
      const chunks = chunkMemorySource({ content, source: "memory", relativePath: "memory/test.md" });
      assert.equal(chunks.find(c => c.text.includes("assistantneedle"))?.snapshotRole, "assistant");
      assert.equal(chunks.find(c => c.text.includes("ambiguousneedle"))?.snapshotRole, "tool");
      const user = chunks.find(c => c.text.includes("userneedle"));
      assert.equal(user?.snapshotRole, "user");
      assert.equal(user?.endLine, 28);
    }
  });
  await check("stable snapshot text changes role without losing its vector or stale role cleanup", async db => {
    const text = `<!-- mem-plus-session:ses_role -->\n\n## unknown · assistant\n\n${repeated}\n\noldtailneedle`;
    await put(db, text);
    const stable = rows(db).find(row => row.start_line === 5 && row.end_line === 5)!;
    const role = () => (db.prepare("SELECT value FROM memory_index_meta WHERE key=?").get(`mem-plus-role:${stable.id}`) as {value:string}).value;
    assert.equal(role(), "assistant");
    storeVector({ db, chunkId: stable.id, model: "probe-a", vector: [1, 0, 0] });
    const changed = text.replace("· assistant", "· user").replace("oldtailneedle", "newtailneedle");
    assertPublished(db, changed, await put(db, changed));
    assert.equal(role(), "user");
    assert.ok(rows(db).find(row => row.id === stable.id)?.vector);
    assert.equal((db.prepare("SELECT count(*) n FROM memory_index_meta WHERE key LIKE 'mem-plus-role:%'").get() as {n:number}).n, rows(db).length);
    assertPublished(db, changed, await put(db, changed, "probe-b"));
    assert.ok(rows(db).every(row => row.model === "probe-b" && !row.vector));
  });
  await check("repeated publication preserves same-ID vectors and removes changed fragments", async db => {
    await put(db, `${repeated} oldtailneedle`);
    const first = rows(db);
    for (const row of first) storeVector({ db, chunkId: row.id, model: "probe-a", vector: [0.25, 0.5, 0.75] });
    const seeded = new Map(rows(db).map(row => [row.id, row.vector]));
    const text = `${repeated} newtailneedle`;
    assertPublished(db, text, await put(db, text));
    let preserved = 0;
    for (const row of rows(db)) {
      if (seeded.has(row.id)) { assert.equal(row.vector, seeded.get(row.id)); preserved++; }
      else assert.equal(row.vector, "");
    }
    assert.ok(preserved > 0);
    assert.equal(searchText({ db, query: "oldtailneedle", filters: { corpus: "memory" }, limit: 10 }).length, 0);
    assert.ok(searchText({ db, query: "newtailneedle", filters: { corpus: "memory" }, limit: 10 }).length > 0);
  });
  await check("model changes cannot reuse repeated chunks from a different embedding model", async db => {
    await put(db, repeated);
    const first = rows(db);
    for (const row of first) storeVector({ db, chunkId: row.id, model: "probe-a", vector: [1, 0, 0] });
    const old = new Set(first.map(row => row.id));
    const result = await put(db, repeated, "probe-b");
    assertPublished(db, repeated, result);
    assert.ok(rows(db).every(row => row.model === "probe-b" && row.vector === "" && !old.has(row.id)));
  });
  await check("shifted transcript chunks reuse vectors only for identical text in the same model and source", async db => {
    const snapshot = "<!-- mem-plus-session:ses_moved -->\n# Snapshot\n\n## unknown · user\n\nUnchanged transcript sentence.\n\n## unknown · assistant\n\nOriginal assistant reply.\n";
    await put(db, snapshot);
    const before = rows(db).find(row => row.text.includes("Unchanged transcript sentence"))!;
    const reply = rows(db).find(row => row.text.includes("Original assistant reply"))!;
    storeVector({ db, chunkId: before.id, model: "probe-a", vector: [1, 0, 0] });
    storeVector({ db, chunkId: reply.id, model: "probe-a", vector: [0, 1, 0] });
    const expected = rows(db).find(row => row.id === before.id)!.vector;
    const shifted = snapshot.replace("# Snapshot\n", "# Snapshot\n\nExtra header line.\n")
      .replace("Original assistant reply", "Updated assistant reply");
    await put(db, shifted);
    const moved = rows(db).find(row => row.text === before.text)!;
    assert.notEqual(moved.id, before.id);
    assert.equal(moved.start_line, before.start_line + 2);
    assert.equal(moved.vector, expected);
    assert.equal(rows(db).find(row => row.text.includes("Updated assistant reply"))!.vector, "");
    await put(db, shifted, "probe-a", "wiki");
    assert.ok(rows(db).filter(row => row.source === "wiki").every(row => row.vector === ""));
    await put(db, shifted, "probe-b");
    assert.ok(rows(db).filter(row => row.source === "memory").every(row => row.vector === ""));
  });
  await check("equal repeated content in two corpora cannot overwrite the other corpus", async db => {
    await put(db, repeated);
    const memory = rows(db);
    await put(db, repeated, "probe-a", "wiki");
    const all = rows(db);
    assert.equal(all.length, memory.length * 2);
    assert.deepEqual(all.filter(row => row.source === "memory"), memory);
    assert.equal(new Set(all.map(row => row.id)).size, all.length);
  });
  await check("unrelated SQL failure rolls back the entire replacement and its FTS generation", async db => {
    await put(db, "OLD_GENERATION_NEEDLE");
    const before = rows(db);
    const sourceBefore = db.prepare("SELECT * FROM memory_index_sources").all();
    const identityBefore = db.prepare("SELECT * FROM memory_index_meta ORDER BY key").all();
    db.exec("CREATE TRIGGER reject_controlled_chunk BEFORE INSERT ON memory_index_chunks WHEN instr(new.text, 'FAIL_PUBLICATION_NEEDLE') > 0 BEGIN SELECT RAISE(ABORT, 'controlled publication failure'); END");
    await assert.rejects(put(db, `${repeated} FAIL_PUBLICATION_NEEDLE`), /controlled publication failure/);
    assert.deepEqual(rows(db), before);
    assert.deepEqual(db.prepare("SELECT * FROM memory_index_sources").all(), sourceBefore);
    assert.deepEqual(db.prepare("SELECT * FROM memory_index_meta ORDER BY key").all(), identityBefore);
    assert.ok(searchText({ db, query: "OLD_GENERATION_NEEDLE", filters: { corpus: "memory" }, limit: 10 }).length > 0);
    assert.equal(db.isTransaction, false);
  });
  await check("caller-owned transaction retains rollback control over repeated publication", async db => {
    await put(db, "OLD_CALLER_GENERATION");
    const before = rows(db);
    db.exec("BEGIN");
    await put(db, repeated);
    assert.equal(db.isTransaction, true);
    assert.ok(rows(db).some(row => row.text.length === 1600));
    db.exec("ROLLBACK");
    assert.deepEqual(rows(db), before);
  });
  await check("independent WAL reader sees only the old or complete repeated generation", async (db, dbFile) => {
    await put(db, "OLD_READER_GENERATION");
    const reader = openIndexAt(dbFile);
    assert.ok(reader);
    try {
      const before = rows(reader);
      db.exec("BEGIN");
      await put(db, repeated);
      assert.deepEqual(rows(reader), before);
      db.exec("COMMIT");
      assert.deepEqual(rows(reader), rows(db));
      assert.ok(rows(reader).every(row => !row.text.includes("OLD_READER_GENERATION")));
    } finally { reader.close(); }
  });
  console.log(`index chunk conflicts: ${passed} passed, ${failed} failed`);
  if (failed) process.exitCode = 1;
}

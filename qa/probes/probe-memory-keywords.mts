// bun qa/probes/probe-memory-keywords.mts
// Real writer -> strict FTS -> production search, without a running service.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { indexDocument, openIndexAt, search, searchText, storeVector } from "../../plugin/src/memory-index.ts";
import { CJK_FTS_TABLE, ensureCjkFtsSchema } from "../../plugin/src/memory-index-schema.ts";
import { clearSource } from "../../plugin/src/memory-index-write.ts";
import { searchKeyword } from "../../plugin/src/memory-keyword.ts";
import { memoryHomeDir, projectSlug } from "../../plugin/src/paths.ts";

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

  const echoed = "上次 heliotrope retry 遇到连接超时，最后怎样处理？";
  const transcript = `memory/${slug}/2026-11-26-quoted.md`;
  const stamp = new Date(2026, 10, 26, 12).toISOString();
  await put(transcript, `<!-- mem-plus-session:ses_quoted -->\n\n## ${stamp} · user\n\n${echoed}\n`);
  const quoted = { ...shared, mode: "text" as const, query: echoed, filters: { ...filters, since: "2026-11-26" } };
  const results = await search(quoted);
  check("a verbatim question in one transcript leaves room for a scoped daily source", () => {
    assert.deepEqual(results.map(h => h.path), [transcript, target]);
    assert.ok(results[1]!.snippet.includes("exponential backoff"));
  });
  for (const [label, override] of [
    ["single slot", { limit: 1 }], ["automatic recall", { filters: { ...quoted.filters, curatedScope: { keys: [], automatic: true } } }],
    ["short literal", { query: "连接超时" }], ["cross-project search", { filters: { corpus: "memory" as const } }],
  ] as const) {
    const rows = await search({ ...quoted, ...override });
    check(`question supplement leaves ${label} unchanged`, () => assert.deepEqual(rows.map(r => r.path), [transcript]));
  }
  clearSource(db, transcript, "memory");
  const toolHeader = `<!-- mem-plus-session:ses_tool -->\n\n## ${stamp} · assistant\n\n### tool \`inspect\`\n\n`;
  const partial = echoed.slice(0, -1);
  await put(transcript, `${toolHeader}${partial}\n${"padding text\n".repeat(250)}${echoed}\n`);
  const repeated = await search(quoted);
  check("tool fragments with partial copies preserve the first hit and admit one daily result", () => {
    assert.ok(repeated.length >= 3);
    assert.equal(repeated[0]!.snapshotRole, "tool");
    assert.equal(repeated[1]!.path, target);
    assert.ok(repeated.slice(2).every(h => h.path === transcript));
  });
  const full = await search({ ...quoted, limit: 2 });
  check("daily evidence never displaces a full window", () => assert.deepEqual(full.map(h => h.path), [transcript, transcript]));
  await put(transcript, `${toolHeader}${partial}\n`);
  const literal = await search(quoted);
  check("tool matches without a verbatim question keep the strict pool", () => assert.deepEqual(literal.map(h => h.path), [transcript]));
  clearSource(db, transcript, "memory");

  const cjkProject = "cjk_probe_%";
  const cjkKey = "github.com/example/cjk";
  const cjkPath = `memory/${cjkProject}/2026-11-26.md`;
  const cjkText = `# Chinese evidence\n\n回滚校验采用原子发布 celadon <!-- importance: 8 --> <!-- trigger: 原子 --> <!-- project: ${cjkKey} -->\n`;
  const cjk = { ...shared, currentProject: cjkProject, activeProjectKeys: [cjkKey],
    filters: { corpus: "memory" as const, project: cjkProject, since: "2026-11-26", until: "2026-11-26" } };
  await put(cjkPath, cjkText);
  await put("memory/cjkXprobeXwild/2026-11-26.md", cjkText);
  await put(`memory/${cjkProject}/2026-11-25.md`, cjkText);
  await put("wiki-cjk.md", cjkText, "wiki");
  const strictCjkQuery = "原子发布 回滚";
  const strictCjk = await search({ ...cjk, query: strictCjkQuery, mode: "text" });
  check("trigram recovers Chinese substrings without changing canonical unicode61 scores", () => {
    assert.deepEqual(searchText({ ...cjk, query: strictCjkQuery }), []);
    assert.equal(strictCjk.length, 1); assert.equal(strictCjk[0]!.path, cjkPath);
    assert.ok(strictCjk[0]!.textScore! > 0);
    assert.equal(strictCjk[0]!.textScore, strictCjk[0]!.score);
  });
  check("Chinese fallback keeps source spans annotations and provenance", () => {
    const hit = strictCjk[0]!;
    assert.equal(hit.source, "memory"); assert.equal(hit.day, "2026-11-26");
    assert.equal(hit.projectKey, cjkKey); assert.equal(hit.importance, undefined);
    assert.equal(hit.provenance?.originClass, "untrusted");
    assert.equal(hit.triggers, undefined);
    const sourceSpan = cjkText.split("\n").slice(hit.startLine - 1, hit.endLine).join("\n");
    assert.ok(sourceSpan.replace(/<!--[\s\S]*?-->/gu, "").includes(hit.snippet.trimEnd()));
    assert.equal(hit.citation, `${cjkPath}#L${hit.startLine}-L${hit.endLine}`);
  });
  const short = await search({ ...cjk, query: "原子", mode: "text" });
  const shortHybrid = await search({ ...cjk, query: "原子", mode: "hybrid", queryVector: [1, 0] });
  const vectorControl = await search({ ...cjk, query: "absentword", mode: "hybrid", queryVector: [1, 0] });
  check("short substring recall contributes zero BM25 and preserves hybrid vector weight", () => {
    assert.equal(short.length, 1); assert.equal(short[0]!.textScore, 0); assert.equal(short[0]!.score, 0);
    assert.equal(shortHybrid[0]!.textScore, 0); assert.equal(shortHybrid[0]!.vectorScore, 1);
    assert.ok(Math.abs(shortHybrid[0]!.score - 0.7 * 1.15) < 1e-12);
    assert.equal(shortHybrid[0]!.score, vectorControl[0]!.score);
  });
  const conversationQuery = "之前 celadon 原子 回滚 如何处理";
  const conversation = await search({ ...cjk, query: conversationQuery, mode: "text" });
  const conversationHybrid = await search({ ...cjk, query: conversationQuery, mode: "hybrid", queryVector: [1, 0] });
  check("conversational probes merge independent BM25 and original-query ranking signals", () => {
    assert.equal(conversation.length, 1); assert.equal(conversation[0]!.path, cjkPath);
    assert.ok(conversation[0]!.textScore! > 0);
    assert.ok(conversation[0]!.score > conversation[0]!.textScore!);
    assert.ok(conversation[0]!.score < 1, "fallback relevance must not saturate at 1");
    assert.equal(conversationHybrid[0]!.textScore, conversation[0]!.textScore);
    assert.equal(conversationHybrid[0]!.vectorScore, 1);
  });
  const shortConversation = await search({ ...cjk, query: "之前 原子 回滚 如何处理", mode: "text" });
  const shortConversationHybrid = await search({ ...cjk, query: "之前 原子 回滚 如何处理", mode: "hybrid", queryVector: [1, 0] });
  check("substring lexical boost ranks recall without inflating hybrid confidence", () => {
    assert.equal(shortConversation.length, 1); assert.equal(shortConversation[0]!.textScore, 0);
    assert.ok(shortConversation[0]!.score > 0);
    assert.equal(shortConversationHybrid[0]!.textScore, 0);
    assert.equal(shortConversationHybrid[0]!.score, vectorControl[0]!.score);
  });
  const cjkCurrent = await search({ ...cjk, query: conversationQuery, mode: "text",
    filters: { ...cjk.filters, project: undefined, currentProjectOnly: true } });
  const cjkCorpus = await search({ ...cjk, query: conversationQuery, mode: "text",
    filters: { corpus: "wiki" } });
  check("all Chinese probes retain escaped project current-project date and corpus predicates", () => {
    assert.deepEqual(cjkCurrent.map(hit => hit.path), [cjkPath]);
    assert.deepEqual(cjkCorpus.map(hit => [hit.source, hit.path]), [["wiki", "wiki-cjk.md"]]);
    assert.deepEqual(conversation.map(hit => hit.path), [cjkPath]);
  });
  await put("MEMORY.md", `# Curated evidence\n\n- 策展核对采用原子发布 chrysoprase <!-- importance: 8 --> <!-- trigger: 策展 --> <!-- project: ${cjkKey} -->\n`);
  const curatedOptions = { ...cjk, filters: { corpus: "memory" as const }, query: "策展" };
  const curatedText = await search({ ...curatedOptions, mode: "text" });
  const curatedHybrid = await search({ ...curatedOptions, mode: "hybrid", queryVector: [1, 0] });
  check("curated Chinese hits retain importance triggers provenance and the upstream multipliers", () => {
    const hit = curatedText.find(hit => hit.path === "MEMORY.md")!;
    const hybrid = curatedHybrid.find(candidate => candidate.chunkId === hit?.chunkId)!;
    assert.ok(hit && hybrid); assert.equal(hit.textScore, 0);
    assert.equal(hit.importance, 8); assert.equal(hit.triggers, "策展");
    assert.equal(hit.projectKey, cjkKey); assert.equal(hit.provenance?.originClass, "untrusted");
    assert.equal(hybrid.textScore, 0); assert.equal(hybrid.vectorScore, 1);
    assert.ok(Math.abs(hybrid.score - 0.7 * 1.15 * 1.15) < 1e-12);
  });
  await put(`memory/${cjkProject}/2026-11-26-partial.md`, "# Partial\n\n原子发布旁支\n");
  const strictAfterPartial = await search({ ...cjk, query: strictCjkQuery, mode: "text" });
  check("a nonempty strict trigram AND pool never admits relaxed partial hits", () => {
    assert.deepEqual(strictAfterPartial.map(hit => hit.path), [cjkPath]);
  });
  const canonicalPath = `memory/${cjkProject}/2026-11-26-canonical.md`;
  await put(canonicalPath, "# Exact\n\n中文查询 提交\n");
  await put(`memory/${cjkProject}/2026-11-26-canonical-partial.md`, "# Partial\n\n中文查询\n");
  const canonicalQuery = "中文查询 提交";
  const canonical = searchText({ ...cjk, query: canonicalQuery });
  const canonicalSearch = await search({ ...cjk, query: canonicalQuery, mode: "text" });
  check("a nonempty canonical AND pool keeps its exact rows order and BM25 scores", () => {
    assert.equal(canonical.length, 1); assert.equal(canonical[0]!.path, canonicalPath);
    assert.deepEqual(canonicalSearch, canonical);
  });
  const cappedPath = `memory/${cjkProject}/2026-11-26-cap.md`;
  await put(cappedPath, "# Probe cap\n\nginkgo hazel 记忆\n");
  const cjkCapped = await search({ ...cjk, query: "amber birch cedar dogwood elm fir ginkgo hazel 记忆", mode: "text" });
  const cjkCapControl = await search({ ...cjk, query: "ginkgo hazel", mode: "text" });
  check("Chinese conversational fallback never probes beyond the first six useful terms", () => {
    assert.deepEqual(cjkCapped, []);
    assert.deepEqual(cjkCapControl.map(hit => hit.path), [cappedPath]);
  });
  const pending = search({ ...cjk, query: conversationQuery, mode: "text" });
  clearSource(db, cjkPath, "memory");
  const beforeForget = await pending;
  const afterForget = await search({ ...cjk, query: conversationQuery, mode: "text" });
  check("all synchronous probes and metadata finish before host forget and the next search observes deletion", () => {
    const hit = beforeForget.find(hit => hit.path === cjkPath)!;
    assert.ok(hit); assert.equal(hit.projectKey, cjkKey); assert.equal(hit.importance, undefined);
    assert.equal(hit.provenance?.originClass, "untrusted");
    assert.ok(afterForget.every(hit => hit.path !== cjkPath));
    assert.equal(db.prepare(`SELECT 1 FROM ${CJK_FTS_TABLE} WHERE path = ?`).get(cjkPath), undefined);
  });

  const phrasePath = `memory/${cjkProject}/2026-11-26-phrase.md`;
  await put(phrasePath, "用户建议禁用滚动并提供打印功能。\n");
  await put(`memory/${cjkProject}/2026-11-26-noise.md`, "查看方法和打印选项。\n");
  await put("memory/foreign/2026-11-26-phrase.md", "我提出禁用滚动并提供打印功能。\n");
  const phraseHits = await search({ ...cjk, mode: "text", query: "我提出禁用滚动，另外希望哪种查看方式？" });
  check("empty conversational search recovers four consecutive characters within scope only", () => {
    assert.deepEqual(phraseHits.map(hit => hit.path), [phrasePath]);
    assert.ok(phraseHits[0]!.sourceVersion);
  });
  const annotation = `<!-- project: ${cjkKey} --> <!-- importance: 8 -->`;
  const fact = "交付前核对版本。 Source: memory/test/2026-11-26.md#L1-L2";
  const memory = ["# Memory", "- 手工保留的结论", `- ${fact} ${annotation}`,
    "<!-- openclaw-memory-promotion:memory:memory/test/2026-11-26.md:3:4 -->",
    `- Tags: tagonlyprobe Source: memory/test/2026-11-26.md#L3-L4 ${annotation}`,
    `- ## 2026-11-26T00:00:00Z · auto-capture · feature ## Request oldenvelope ## Outcome old ${annotation}`,
    "- 外部项目 <!-- project: github.com/example/other -->"].join("\n");
  const memoryPath = path.join(home, "MEMORY.md");
  await writeFile(memoryPath, memory);
  indexDocument({ db, file: memoryPath, root: "home", text: memory, bytes: Buffer.byteLength(memory), mtime: nowMs,
    provenance: { originClass: "owner", sessionKind: "interactive", observedAt: nowMs, curatedRoot: true } });
  const { prepareProjectMemoryBootstrap } = await import("../../plugin/src/project-memory.js");
  const { filterProjectScopedCuratedContext } = await import("../../plugin/src/project-key.js");
  const { renderCuratedContext } = await import("../../plugin/src/curated-context.js");
  const project = prepareProjectMemoryBootstrap({ db, activeProjectKeys: [cjkKey], log: console.error });
  const scoped = filterProjectScopedCuratedContext(memory, [cjkKey]);
  const fileContext = renderCuratedContext(scoped, [{ text: project }]);
  check("legacy capture noise stays searchable and project facts are delivered once", () => {
    assert.ok(project.includes(fact));
    assert.ok(!fileContext.includes(fact) && fileContext.includes("手工保留的结论"));
    assert.ok(renderCuratedContext(scoped, []).includes(fact));
    assert.doesNotMatch(project + fileContext, /tagonlyprobe|oldenvelope|openclaw-memory-promotion|外部项目/);
    for (const query of ["tagonlyprobe", "oldenvelope"]) {
      assert.ok(searchText({ db, query, filters: {}, limit: 8 }).some(hit => hit.path === "MEMORY.md"));
    }
  });
  const schemaDb = openIndexAt(path.join(root, "schema.db"))!;
  try {
    const schemaPath = `memory/${cjkProject}/2026-11-26-schema.md`;
    indexDocument({ db: schemaDb, file: path.join(home, schemaPath), root: "home", text: cjkText,
      bytes: Buffer.byteLength(cjkText), mtime: nowMs, model: "probe" });
    const schemaChunk = schemaDb.prepare("SELECT id FROM memory_index_chunks").get() as { id: string };
    storeVector({ db: schemaDb, chunkId: schemaChunk.id, model: "probe", vector: [1, 0] });
    const canonicalTables = ["memory_index_sources", "memory_index_chunks", "memory_index_chunk_recall_metadata",
      "memory_index_chunk_provenance", "memory_index_meta", "memory_index_state", "memory_index_chunks_fts", "memory_index_paths_fts"];
    const canonicalState = () => canonicalTables.map(table => schemaDb.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all());
    const beforeSchema = canonicalState();
    const cjkTriggers = ["insert", "update", "delete"].map(event => `${CJK_FTS_TABLE}_after_${event}`);
    const dropCjkTriggers = () => { for (const trigger of cjkTriggers) schemaDb.exec(`DROP TRIGGER IF EXISTS ${trigger}`); };
    const cjkRows = () => schemaDb.prepare(`SELECT rowid, * FROM ${CJK_FTS_TABLE} ORDER BY rowid`).all();
    const matchingRows = () => schemaDb.prepare("SELECT chunk_rowid AS rowid, text, id, path, source, model, start_line, end_line FROM memory_index_chunks ORDER BY chunk_rowid").all();
    const logs: string[] = [];
    dropCjkTriggers();
    schemaDb.exec(`DROP TABLE ${CJK_FTS_TABLE}`);
    ensureCjkFtsSchema(schemaDb, message => logs.push(message));
    check("legacy-index migration backfills trigram rowids without changing canonical rows or vectors", () => {
      assert.deepEqual(logs, []); assert.deepEqual(cjkRows(), matchingRows());
      assert.deepEqual(canonicalState(), beforeSchema);
    });
    schemaDb.exec(`DROP TRIGGER ${cjkTriggers[1]}; UPDATE ${CJK_FTS_TABLE} SET rowid = rowid + 100000`);
    ensureCjkFtsSchema(schemaDb, message => logs.push(message));
    check("missing maintenance repairs matching-count indexes with unrelated rowids", () => {
      assert.deepEqual(cjkRows(), matchingRows()); assert.deepEqual(canonicalState(), beforeSchema);
    });
    dropCjkTriggers();
    schemaDb.exec(`UPDATE ${CJK_FTS_TABLE} SET rowid = rowid + 100000`);
    const beforeFailure = cjkRows();
    const schemaBeforeFailure = schemaDb.prepare("SELECT type,name,sql FROM sqlite_schema ORDER BY name").all();
    const originalExec = schemaDb.exec;
    schemaDb.exec = function(sql: string) {
      if (sql.includes(`CREATE TRIGGER IF NOT EXISTS main.${cjkTriggers[1]}`)) throw new Error("probe CJK trigger install failure");
      return originalExec.call(this, sql);
    };
    schemaDb.exec("BEGIN");
    try {
      ensureCjkFtsSchema(schemaDb, message => logs.push(message));
      check("failed derived migration rolls back rebuilt rows and partial triggers inside a caller transaction", () => {
        assert.ok(schemaDb.isTransaction);
        assert.match(logs.at(-1)!, /probe CJK trigger install failure/);
        assert.deepEqual(cjkRows(), beforeFailure);
        assert.deepEqual(schemaDb.prepare("SELECT type,name,sql FROM sqlite_schema ORDER BY name").all(), schemaBeforeFailure);
        assert.deepEqual(canonicalState(), beforeSchema);
      });
    } finally { schemaDb.exec = originalExec; schemaDb.exec("ROLLBACK"); }
    ensureCjkFtsSchema(schemaDb);
    check("a rolled-back migration retries successfully", () => assert.deepEqual(cjkRows(), matchingRows()));
    schemaDb.prepare("UPDATE memory_index_chunks SET chunk_rowid = chunk_rowid + 1000, text = ? WHERE id = ?")
      .run("更新完成的回滚策略", schemaChunk.id);
    const updated = await search({ ...cjk, db: schemaDb, query: "完成的回滚", mode: "text" });
    check("rowid and body updates maintain both derived indexes", () => {
      assert.deepEqual(cjkRows(), matchingRows());
      assert.deepEqual(schemaDb.prepare("SELECT rowid, * FROM memory_index_chunks_fts ORDER BY rowid").all(), matchingRows());
      assert.deepEqual(updated.map(hit => hit.path), [schemaPath]);
      assert.deepEqual(searchText({ ...cjk, db: schemaDb, query: "celadon" }), []);
    });
    schemaDb.prepare(`INSERT INTO ${CJK_FTS_TABLE} (text,id,path,source,model,start_line,end_line) VALUES (?,?,?,?,?,?,?)`)
      .run("孤立候选必须拒绝", "orphan", schemaPath, "memory", "probe", 1, 1);
    const orphan = searchKeyword({ db: schemaDb, ftsTable: CJK_FTS_TABLE, query: "孤立候选", ftsTokenizer: "trigram",
      limit: 8, snippetMaxChars: 600, sourceFilter: { sql: "", params: [] } });
    check("orphaned trigram rows cannot claim live evidence", () => assert.deepEqual(orphan, []));
    ensureCjkFtsSchema(schemaDb);
    check("cardinality drift repairs without changing canonical chunks", () => assert.deepEqual(cjkRows(), matchingRows()));
    dropCjkTriggers();
    schemaDb.exec(`DROP TABLE ${CJK_FTS_TABLE}; CREATE TABLE ${CJK_FTS_TABLE} (value TEXT); INSERT INTO ${CJK_FTS_TABLE} VALUES ('caller data')`);
    ensureCjkFtsSchema(schemaDb, message => logs.push(message));
    const unavailable = await search({ ...cjk, db: schemaDb, query: "更新完成的回滚策略", mode: "text" });
    const unavailableVector = await search({ ...cjk, db: schemaDb, query: "回滚", mode: "vector", queryVector: [1, 0] });
    check("an unavailable derived index preserves a colliding table and canonical text and vector search", () => {
      assert.match(logs.at(-1)!, /collides with a non-FTS table/);
      assert.equal(schemaDb.prepare(`SELECT value FROM ${CJK_FTS_TABLE}`).get()?.value, "caller data");
      assert.deepEqual(unavailable.map(hit => hit.path), [schemaPath]);
      assert.deepEqual(unavailableVector.map(hit => hit.path), [schemaPath]);
    });
    schemaDb.exec(`DROP TABLE ${CJK_FTS_TABLE}; CREATE VIRTUAL TABLE ${CJK_FTS_TABLE} USING fts5(
      text, id UNINDEXED, path UNINDEXED, source UNINDEXED, model UNINDEXED,
      start_line UNINDEXED, end_line UNINDEXED, tokenize='unicode61'
    ); INSERT INTO ${CJK_FTS_TABLE} (rowid,text,id,path,source,model,start_line,end_line)
      SELECT chunk_rowid,'原子',id,path,source,model,start_line,end_line
      FROM memory_index_chunks WHERE id='${schemaChunk.id}'`);
    const validExec = schemaDb.exec;
    schemaDb.exec = function(sql: string) {
      if (sql.includes(`CREATE VIRTUAL TABLE IF NOT EXISTS ${CJK_FTS_TABLE}`)) throw new Error("probe trigram unavailable");
      return validExec.call(this, sql);
    };
    try { ensureCjkFtsSchema(schemaDb, message => logs.push(message)); }
    finally { schemaDb.exec = validExec; }
    const wrongTokenizer = await search({ ...cjk, db: schemaDb, query: "原子", mode: "text" });
    check("a stale non-trigram FTS table cannot masquerade as the CJK fallback", () => {
      assert.match(logs.at(-1)!, /probe trigram unavailable/);
      assert.deepEqual(wrongTokenizer, []);
    });
  } finally { schemaDb.close(); }
  console.log(JSON.stringify({ checks, passed: true }));
} finally {
  db.close();
  if (previousXdg === undefined) delete process.env.XDG_CONFIG_HOME;
  else process.env.XDG_CONFIG_HOME = previousXdg;
  await rm(root, { recursive: true, force: true });
}

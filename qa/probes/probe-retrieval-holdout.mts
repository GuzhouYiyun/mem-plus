// bun qa/probes/probe-retrieval-holdout.mts
// Independent B3 fixtures: production SQLite/indexer, snapshots and public tools.
// LongMemEval §3.3 / Appendix E.5 motivate separate evidence and answer metrics.
// This probe reports ranks for labeled physical lines and independently labeled
// equivalent evidence. There is no reader model or answer accuracy measurement.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { MemoryTool, RetrievalDeps } from "../../plugin/src/memory-tools.js";
import type { PluginContext } from "../../plugin/src/opencode.js";

const scratch = path.join(tmpdir(), "opencode");
await mkdir(scratch, { recursive: true });
const root = await mkdtemp(path.join(scratch, "retrieval-holdout-"));
const config = { XDG_CONFIG_HOME: path.join(root, "config"), OPENCLAW_STATE_DIR: path.join(root, "state"),
  OPENCODE_CONFIG_DIR: path.join(root, "opencode-config"), TZ: "UTC" };
const previous = Object.fromEntries(Object.keys(config).map(key => [key, process.env[key]]));
const clock = Date.now;
const time = (day: string) => Date.parse(`${day}T12:00:00Z`);
const initial = time("2026-07-17");
const topics = ["reedkiln", "amberloom", "inkbarge", "plumgraft", "orbitfolio", "micaarchive", "glazebench"];
// Vectors are orthogonal across topics. For the decay fixture a small extra
// component models one near-tie: a code-shaped token adds a feature absent in
// the query. No project, age, ranking score or evidence labels are input.
const encode = (text: string) => [...topics.map(topic => Number(text.includes(topic))),
  text.includes("micaarchive") && /\b[A-Z]\d[A-Z]\d{2}\b/u.test(text) ? 0.02 : 0];
type Side = "north" | "south";
type Evidence = { path: string; line: number; text: string };
type Window = { since?: string; until?: string };
type Mode = "text" | "hybrid" | "vector";
type Hit = { path: string; startLine: number; endLine: number; citation: string; day: string | null;
  project: string; score: number; vectorScore?: number; textScore?: number; snapshotRole?: string;
  hybridAdmission?: string; boundaryMatch?: boolean };

try {
  Object.assign(process.env, config);
  Date.now = () => initial;
  const { memoryHomeDir, projectSlug } = await import("../../plugin/src/paths.js");
  const { openIndexAt, indexDocument, storeVector } = await import("../../plugin/src/memory-index.js");
  const { buildMemoryTools } = await import("../../plugin/src/memory-tools.js");
  const { renderSessionSnapshot } = await import("../../plugin/src/snapshot.js");
  const { configureMemoryCoreDreamingState } = await import("../../extensions/memory-core/src/dreaming-state.js");
  const { createStorageOpenKeyedStore } = await import("../../plugin/src/kv.js");
  const { closeOpenClawAgentDatabasesAsync } = await import("../../src/state/openclaw-agent-db.js");
  const { closeOpenClawStateDatabaseAsync } = await import("../../src/state/openclaw-state-db.js");

  const home = memoryHomeDir();
  assert.ok(home.startsWith(root + path.sep));
  const state = new Map<string, unknown>();
  configureMemoryCoreDreamingState(createStorageOpenKeyedStore({ storage: {
    get: async (key: string) => state.get(key),
    set: async (key: string, value: unknown) => { state.set(key, value); },
    remove: async (key: string) => { state.delete(key); },
    scan: async ({ prefix }: { prefix: string }) => ({ entries: [...state].filter(([key]) => key.startsWith(prefix))
      .map(([key, value]) => ({ key, value })) }),
  } } as unknown as PluginContext));
  const dirs = { north: path.join(root, "north"), south: path.join(root, "south") };
  await Promise.all(Object.values(dirs).map(dir => mkdir(dir)));
  const slugs = { north: projectSlug(dirs.north), south: projectSlug(dirs.south) };
  const database = openIndexAt(path.join(root, "index.db"));
  assert.ok(database, "production SQLite driver required");
  const db = database;
  const model = "holdout-synthetic";
  const tools = new Map<Side, Map<string, MemoryTool>>();
  const logs: string[] = [];
  let serial = 0;
  const fixtures = new Map<string, string[]>();

  function context(): Parameters<MemoryTool["execute"]>[1] {
    const id = ++serial;
    return { sessionID: `ses_holdout_${id}`, messageID: `msg_holdout_${id}`, id: `call_holdout_${id}`, agent: "probe",
      signal: new AbortController().signal, progress: async () => {} } as Parameters<MemoryTool["execute"]>[1];
  }

  function tool(side: Side, name: string) {
    if (!tools.has(side)) {
      const { tools: list } = buildMemoryTools({ db, workspaceDir: dirs[side], model,
        service: { embed: async (query: string) => encode(query) } as RetrievalDeps["service"],
        log: message => logs.push(message) });
      tools.set(side, new Map(list.map(t => [t.name, t])));
    }
    const result = tools.get(side)?.get(name);
    assert.ok(result, name);
    return result;
  }

  async function put(side: Side, name: string, text: string, evidenceLine: string, mtime = initial): Promise<Evidence> {
    const relative = `memory/${slugs[side]}/${name}.md`;
    const file = path.join(home, relative);
    const lines = text.split("\n");
    assert.ok(!fixtures.has(relative), relative);
    assert.equal(lines.filter(line => line === evidenceLine).length, 1, relative);
    const line = lines.indexOf(evidenceLine) + 1;
    fixtures.set(relative, lines);
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, text);
    indexDocument({ db, file, root: "home", text, bytes: Buffer.byteLength(text), mtime, model });
    const rows = db.prepare("SELECT id, start_line, end_line, text FROM memory_index_chunks WHERE path = ?")
      .all(relative) as { id: string; start_line: number; end_line: number; text: string }[];
    assert.ok(rows.some(row => row.start_line <= line && row.end_line >= line && row.text.includes(evidenceLine)), relative);
    for (const row of rows) {
      const vector = encode(row.text);
      if (vector.some(Boolean)) storeVector({ db, chunkId: row.id, model, vector });
    }
    return { path: relative, line, text: evidenceLine };
  }

  const note = (side: Side, name: string, line: string) => put(side, name, `${line}\n`, line);
  async function snapshot(side: Side, name: string, body: string, createdDay: string, messageDay = createdDay) {
    const created = time(createdDay), timestamp = time(messageDay);
    const id = `${side}_${name.replaceAll("-", "_")}`;
    const text = renderSessionSnapshot({ workspaceDir: dirs[side],
      session: { id: `ses_${id}`, title: "Shift handoff", time: { created, updated: timestamp } },
      messages: [
        { id: `msg_${id}_start`, type: "user", time: { created }, text: "交接从这里开始。" },
        { id: `msg_${id}_topic`, type: "user", time: { created: timestamp + 1 }, text: body },
      ],
    });
    return put(side, `${createdDay}-${name}`, text, body, timestamp + 1);
  }

  const address = ({ path: relative, line }: Evidence) => `${relative.split("/").at(-1)}#L${line}`;
  const covers = (hit: Hit, ref: Evidence) => hit.path === ref.path && hit.startLine <= ref.line && hit.endLine >= ref.line;
  const rank = (hits: Hit[], refs: Evidence[]) => {
    const index = hits.findIndex(hit => refs.some(ref => covers(hit, ref)));
    return index === -1 ? null : index + 1;
  };
  async function readback(side: Side, relative: string, from: number, lines: number) {
    const source = await tool(side, "memory_get").execute({ path: relative, from, lines }, context());
    assert.equal(source.metadata?.path, relative);
    assert.equal(source.metadata?.from, from);
    assert.equal(source.metadata?.lines, lines);
    const expected = fixtures.get(relative)!.slice(from - 1, from - 1 + lines).join("\n");
    const label = `\`lines ${from}-${from + lines - 1} of ${source.metadata?.totalLines}\`\n\n`;
    assert.ok(String(source.content).includes(label + expected), `${relative}#L${from}: incorrect source excerpt`);
  }

  const rows: { test: string; run: string; mode: Mode; sourceRank: number | null; equivalentRank: number | null;
    evidenceRank: number | null; hits: number; answerable: boolean }[] = [];
  async function search(args: { test: string; run: string; side: Side; query: string; original?: Evidence;
    equivalents?: Evidence[]; mode?: Mode; window?: Window; maxResults?: number; now?: number; positiveControl?: true;
    outsideWindow?: Evidence }) {
    const { test, run, side, query, original, equivalents = [], mode = "text", window = {}, maxResults, now = initial } = args;
    assert.ok(encode(query).some(Boolean), query);
    Date.now = () => now;
    logs.length = 0;
    const started = performance.now();
    const result = await tool(side, "memory_search").execute({ query, mode, ...window,
      ...(maxResults === undefined ? {} : { maxResults }), explain: true }, context());
    const ms = Math.round((performance.now() - started) * 100) / 100;
    const meta = result.metadata as { mode: string; chunks: Hit[]; limit: number; errors?: unknown; hits: number };
    assert.equal(meta.mode, mode, String(result.content));
    assert.equal(meta.limit, maxResults ?? 8);
    assert.equal(meta.hits, meta.chunks.length);
    assert.ok(meta.hits <= meta.limit && !meta.errors, String(result.content));
    assert.doesNotMatch(String(result.content), /Search degraded|vector index is empty/i);
    for (const hit of meta.chunks) {
      assert.equal(hit.project, slugs[side], `${test}/${run} leaked ${hit.path}`);
      assert.ok(hit.path.startsWith(`memory/${slugs[side]}/`));
      const range = hit.startLine === hit.endLine ? `#L${hit.startLine}` : `#L${hit.startLine}-L${hit.endLine}`;
      assert.equal(hit.citation, hit.path + range);
      assert.ok(String(result.content).includes(hit.citation), hit.citation);
      if (window.since) assert.ok(hit.day && hit.day >= window.since, hit.citation);
      if (window.until) assert.ok(hit.day && hit.day <= window.until, hit.citation);
      await readback(side, hit.path, hit.startLine, hit.endLine - hit.startLine + 1);
    }
    const sourceRank = rank(meta.chunks, original ? [original] : []);
    if (run === "since-inclusive" || run === "until-inclusive") {
      assert.equal(sourceRank, 3);
      assert.deepEqual(meta.chunks.map(hit => !!hit.boundaryMatch), [false, false, true]);
      assert.match(String(result.content), /partial match on date boundary/u);
      assert.match(String(result.content), /topic-only score/u);
      // Guard checks do not contribute additional rows to the fixed evaluation.
      const manual = tool(side, "memory_search");
      const automatic = buildMemoryTools({ db, model, workspaceDir: dirs[side], automaticRecall: true,
        log: () => {} }).tools.find(t => t.name === "memory_search")!;
      for (const [reader, options] of [[manual, { minScore: 0 }], [manual, { scope: "all", project: slugs[side] }], [automatic, {}]] as const) {
        const control = await reader.execute({ query, ...window, ...options }, context());
        assert.deepEqual(control.metadata?.chunks, meta.chunks.slice(0, 2));
        assert.doesNotMatch(String(control.content), /partial match on date boundary/u);
      }
    } else assert.ok(meta.chunks.every(hit => !hit.boundaryMatch));
    const equivalentRank = rank(meta.chunks, equivalents);
    const evidenceRank = rank(meta.chunks, [...(original ? [original] : []), ...equivalents]);
    if (args.positiveControl) assert.ok(sourceRank, `fixture/control did not recover ${test}: ${result.content}`);
    if (args.outsideWindow) {
      assert.equal(rank(meta.chunks, [args.outsideWindow]), null);
      assert.ok(!String(result.content).includes(args.outsideWindow.text));
      assert.equal(meta.hits, 0);
    }
    rows.push({ test, run, mode, sourceRank, equivalentRank, evidenceRank, hits: meta.hits, answerable: !!original });
    console.log(JSON.stringify({ test, run, side, query, mode, window, maxResults: meta.limit, now: new Date(now).toISOString(),
      original: original ? address(original) : null, equivalents: equivalents.map(address),
      originalInSearchOutput: !!original && sourceRank !== null && String(result.content).includes(original.text),
      equivalentInSearchOutput: equivalents.some(ref => rank(meta.chunks, [ref]) !== null && String(result.content).includes(ref.text)),
      sourceRank, equivalentRank, evidenceRank, hits: meta.chunks.map(hit => ({
        citation: hit.citation.split("/").at(-1), day: hit.day, role: hit.snapshotRole,
        score: Number(hit.score.toFixed(6)), vector: hit.vectorScore, text: hit.textScore, admission: hit.hybridAdmission,
      })), derived: logs.filter(log => log.startsWith("time window")), searchMs: ms }));
  }

  try {
    // 1. Actual snapshots of the same question, with spare slots. North has the
    // capture pipeline's plain daily filename; south has an ordinary dated note.
    const echoQuery = "reedkiln 陶片裂开后最终改用哪种窑门垫料？";
    const echoOriginal = await note("north", "2026-07-01", "reedkiln 陶片裂开；窑门垫料换成莫来石毡，复烧通过。");
    const suffixed = await note("south", "2026-07-01-kiln-log", "reedkiln 陶片裂开；窑门垫料换成氧化铝纸，复烧通过。");
    await snapshot("north", "kiln-check", echoQuery, "2026-07-03");
    const echo = { test: "repeated-question", side: "north", query: echoQuery, original: echoOriginal } as const;
    await search({ ...echo, run: "single-snapshot-plain-day" });
    await snapshot("north", "kiln-handoff", echoQuery, "2026-07-04");
    await search({ ...echo, run: "two-snapshots" });
    await search({ ...echo, run: "source-day-control", window: { since: "2026-07-01", until: "2026-07-01" }, positiveControl: true });
    await snapshot("south", "kiln-check", echoQuery, "2026-07-03");
    const suffixedEcho = { ...echo, side: "south", original: suffixed } as const;
    await search({ ...suffixedEcho, run: "single-snapshot-suffixed-day" });
    await search({ ...suffixedEcho, run: "suffixed-source-day-control", window: { since: "2026-07-01", until: "2026-07-01" }, positiveControl: true });

    // 2. Reworded handoff preserves the answer. Its stronger lexical overlap can
    // hide the raw measurement while leaving sufficient answer evidence.
    const synOriginal = await note("south", "2026-07-05-loom-measurement", "amberloom 卷边复测：纱束预拉力降至 18 牛，纱面保持平整。");
    const synCopy = await note("south", "2026-07-06-loom-recap", "amberloom 卷边异常后的最终张力设定值已确认：18 N。");
    await note("north", "2026-07-05-loom-measurement", "amberloom 卷边复测：纱束预拉力降至 24 牛，纱面保持平整。");
    const synonyms = { test: "synonymous-summary", side: "south", query: "amberloom 卷边异常后的最终张力设定值？",
      original: synOriginal, equivalents: [synCopy] } as const;
    await search({ ...synonyms, run: "default" });
    await search({ ...synonyms, run: "source-day-control", window: { since: "2026-07-05", until: "2026-07-05" }, positiveControl: true });

    // 3/4. The source is exactly at the supplied endpoint. Two lexical matches
    // elsewhere in the open interval can suppress partial text matching; the
    // other bound is an oracle used only to isolate that mechanism.
    const lowerQuery = "inkbarge 试航时的最终配重位置？";
    const lower = await note("north", "2026-07-08-ballast-trial", "inkbarge 试航；压舱块锁在靠艉第二格，通过倾斜复验。");
    await note("north", "2026-07-09-ballast-plan", "inkbarge 试航时的最终配重位置将在下一轮填表。");
    await note("north", "2026-07-10-ballast-checklist", "inkbarge 试航时的最终配重位置仍待从试航原表录入。");
    await note("south", "2026-07-08-ballast-trial", "inkbarge 试航；压舱块锁在靠艏第一格，通过倾斜复验。");
    const low = { test: "at-lower-bound", side: "north", query: lowerQuery, original: lower } as const;
    await search({ ...low, run: "since-inclusive", window: { since: "2026-07-08" } });
    await search({ ...low, run: "both-bounds-control", window: { since: "2026-07-08", until: "2026-07-08" }, positiveControl: true });

    const upperQuery = "plumgraft 愈合检查后保留的支撑高度？";
    const upper = await note("south", "2026-07-12-graft-inspection", "plumgraft 愈合检查：托杆离苗床六厘米，两株均通过复测。");
    await note("south", "2026-07-10-graft-plan", "plumgraft 愈合检查后保留的支撑高度将在复测时确认。");
    await note("south", "2026-07-11-graft-checklist", "plumgraft 愈合检查后保留的支撑高度仍是表格空栏。");
    await note("north", "2026-07-12-graft-inspection", "plumgraft 愈合检查：托杆离苗床九厘米，两株均通过复测。");
    const high = { test: "at-upper-bound", side: "south", query: upperQuery, original: upper } as const;
    await search({ ...high, run: "until-inclusive", window: { until: "2026-07-12" } });
    await search({ ...high, run: "both-bounds-control", window: { since: "2026-07-12", until: "2026-07-12" }, positiveControl: true });

    // 5. A valid late turn lives in a snapshot filed under the creation day.
    const late = await snapshot("north", "folio-handoff", "orbitfolio 定稿归入鹭纹夹第三层，封面已经签收。", "2026-07-11", "2026-07-16");
    await note("south", "2026-07-16-folio", "orbitfolio 定稿归入云纹夹第一层，封面已经签收。");
    for (const mode of ["text", "vector", "hybrid"] as const) {
      const item = { test: "snapshot-turn-date", side: "north", query: "orbitfolio", mode } as const;
      await search({ ...item, run: "late-turn-lower-bound", window: { since: "2026-07-16" }, original: late, positiveControl: true });
      // The same source line was a positive control under filename semantics.
      // Keep the exact fixture and queries, but score this as a date exclusion.
      await search({ ...item, run: "earlier-file-upper-bound", window: { until: "2026-07-11" }, outsideWindow: late });
    }

    // 6. Fixed corpus, clocks only. Eight undated references intentionally stress
    // the public default window. They are related, but none names the checksum.
    const dated = await note("south", "2026-07-16-film-measurement", "micaarchive 校验码 K7Q19。");
    for (const subject of ["取片防护手套与入库通道", "封套编号待补规则", "恒湿柜门巡检与例行记录", "底片数字化检视工位",
      "标签打印机耗材申购", "检查周转盒与干燥剂", "登记退片周期和调阅范围", "清洁缓冲区台面与抽屉"]) {
      await note("south", `film-guide-${subject}`, `micaarchive 校验码：此页维护${subject}，具体校验结果另见验收原始记录。`);
    }
    await note("north", "2026-07-16-film-measurement", "micaarchive 校验码 W6P28。");
    const decay = { test: "decay-vs-undated", side: "south", query: "micaarchive 校验码", original: dated } as const;
    const later = time("2026-11-17");
    await search({ ...decay, run: "early", mode: "hybrid", now: Date.UTC(2026, 6, 16), positiveControl: true });
    await search({ ...decay, run: "late", mode: "hybrid", now: later });
    await search({ ...decay, run: "late-expanded-window", mode: "hybrid", now: later, maxResults: 12 });
    await search({ ...decay, run: "late-text-control", now: later });
    await search({ ...decay, run: "late-dated-only-control", mode: "hybrid", now: later, window: { until: "2026-07-16" }, positiveControl: true });

    // 7. Pre-fix evidence at 2026-07-17T12:00Z: the log derived "yesterday"
    // -> 2026-07-16..2026-07-16 and returned only the 5-layer row (16th#L1-L2).
    // The original 7-layer row on the 15th had no rank; both controls ranked it first.
    const exactDay = await note("north", "2026-07-15-glaze-trial", "glazebench glaze approved with 7 layers.");
    await note("north", "2026-07-16-glaze-trial", "glazebench glaze approved with 5 layers.");
    await note("south", "2026-07-15-glaze-trial", "glazebench glaze approved with 2 layers.");
    const calendar = { test: "relative-day-phrase", side: "north", original: exactDay } as const;
    await search({ ...calendar, run: "derived", query: "glazebench day before yesterday", positiveControl: true });
    assert.deepEqual(logs.filter(log => log.startsWith("time window")), [
      'time window "day before yesterday" -> 2026-07-15..2026-07-15',
    ]);
    await search({ ...calendar, run: "explicit-day-control", query: "glazebench day before yesterday", window: { since: "2026-07-15", until: "2026-07-15" }, positiveControl: true });
    await search({ ...calendar, run: "chinese-phrase-control", query: "glazebench 前天", positiveControl: true });

    // 8. Same-topic retrieval in a project with no answer to this field.
    await note("north", "2026-07-06-loom-handoff", "amberloom 卷边异常后的最终张力设定值尚待另一组原始记录核验。");
    await search({ test: "no-answer-in-project-window", run: "same-day", side: "north",
      query: synonyms.query, window: { since: "2026-07-06", until: "2026-07-06" } });

    const positives = rows.filter(row => row.answerable);
    const negatives = rows.filter(row => !row.answerable && row.test !== "snapshot-turn-date");
    const exclusions = rows.filter(row => !row.answerable && row.test === "snapshot-turn-date");
    console.log(JSON.stringify({ summary: { runs: rows.length, projects: Object.keys(dirs).length, indexedFiles: fixtures.size,
      // Runs include paired controls and multiple modes on the same topic.
      answerableRuns: positives.length,
      sourceHits: positives.filter(row => row.sourceRank !== null).length,
      evidenceHits: positives.filter(row => row.evidenceRank !== null).length,
      sourceMisses: positives.filter(row => row.sourceRank === null).map(({ test, run, mode }) => ({ test, run, mode })),
      equivalentOnly: positives.filter(row => row.sourceRank === null && row.equivalentRank !== null).map(({ test, run }) => ({ test, run })),
      noAnswerRuns: negatives.length,
      dateExclusionRuns: exclusions.length, dateExclusionNonempty: exclusions.filter(row => row.hits > 0).length,
      noAnswerNonempty: negatives.filter(row => row.hits > 0).length,
      answerAccuracy: "not measured" } }));
  } finally {
    db.close();
    await closeOpenClawAgentDatabasesAsync();
    await closeOpenClawStateDatabaseAsync();
  }
} finally {
  Date.now = clock;
  for (const [key, value] of Object.entries(previous)) {
    if (value === undefined) delete process.env[key]; else process.env[key] = value;
  }
  await rm(root, { recursive: true, force: true, maxRetries: 5 });
}

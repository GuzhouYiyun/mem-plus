// bun qa/probes/probe-semantic-preference-injection.mts [live-MEMORY.md]
// Model responses are controlled. Files, FTS, vector/hybrid and context hooks are real;
// the optional original is read only and copied into an isolated child home.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

if (process.argv[2] !== "--child") {
  const scratch = path.join(tmpdir(), "opencode");
  await mkdir(scratch, { recursive: true });
  const root = await mkdtemp(path.join(scratch, "semantic-preferences-"));
  try {
    const source = process.argv[2] ? [path.resolve(process.argv[2])] : [];
    const child = Bun.spawn([process.execPath, import.meta.path, "--child", root, ...source], { stdout: "inherit", stderr: "inherit" });
    assert.equal(await child.exited, 0);
  } finally { await rm(root, { recursive: true, force: true }); }
} else {
  const root = process.argv[3]!;
  process.env.XDG_CONFIG_HOME = path.join(root, "config");
  process.env.OPENCLAW_STATE_DIR = path.join(root, "state");
  delete process.env.OPENCODE_CONFIG_DIR;
  const scope = await import("../../plugin/src/semantic-preference-scope.js");
  const { memoryHomeDir, projectSlug } = await import("../../plugin/src/paths.js");
  const { openIndexAt, indexDocument, searchText, search, storeVector } = await import("../../plugin/src/memory-index.js");
  const { resolveProjectKey } = await import("../../plugin/src/project-key.js");
  const { buildMemoryTools } = await import("../../plugin/src/memory-tools.js");
  const { createContextHooks } = await import("../../plugin/src/context-hooks.js");
  const home = memoryHomeDir();
  await mkdir(home, { recursive: true });
  const workspace = path.join(root, "coding");
  await mkdir(workspace, { recursive: true });
  const temporal = "- 用户偏好（2026-12-15）：每次收到消息先核对发送时间和当前本地时间。看不到发送时间时，查询本地时钟作参考。结合用户明确的日期、时段和上下文判断事情何时发生，区分计划、已完成和事后补报。跨日时核对日期，未确认的计划不记为已完成。";
  const original = process.argv[4] ? await readFile(process.argv[4], "utf8") : undefined;
  const memory = original ?? ["# Long-Term Memory", "", temporal, "", "## sports 工作区 · 2026-12-14", "",
    `- 在 \`${path.join(root, "sports")}\` 管理减重计划、饮食和训练。`, "", "## Shared", "",
    "- Ordinary surviving fact: source contents remain searchable.", "- 用户偏好：代码修改前先查可靠资料与标准。"].join("\n");
  const file = path.join(home, "MEMORY.md");
  await writeFile(file, memory);
  const keys = [await resolveProjectKey(workspace)];
  const log = () => {};
  const prompts: string[] = [];
  let relevant = false;
  let invalid: string | undefined;
  let afterGenerate: (() => Promise<void>) | undefined;
  const ctx = {
    session: { context: async () => [] },
    model: { default: async () => ({ data: undefined }) },
    generate: { text: async ({ prompt }: { prompt: string }) => {
      prompts.push(prompt);
      const input = JSON.parse(prompt.slice(prompt.indexOf("\n\n") + 2));
      const decisions = input.entries.map((entry: { id: number; text: string }) => ({
        id: entry.id, scope: entry.text.includes("发送时间") ? "scoped" : "global", subject: "减重", relevant,
      }));
      await afterGenerate?.();
      return { text: invalid ?? JSON.stringify({ decisions }) };
    } },
  };
  const messages = (text: string, id = text) => [
    { role: "user", id, content: [{ type: "text", text }] },
    { role: "assistant", content: [{ type: "reasoning", text: "HIDDEN_REASONING" }] },
    { role: "tool", content: [{ type: "text", text: "TOOL_INJECTION" }] },
  ];
  const classify = (sessionID: string, text: string, source = memory) => scope.classifyLegacyPreferences({
    ctx: ctx as never, sessionID, workspaceDir: workspace, memory: source, messages: messages(text), log,
  });
  let checks = 0;
  const check = async (name: string, run: () => unknown | Promise<unknown>) => {
    await run(); checks++; console.log(`PASS ${name}`);
  };

  const denied = await classify("coding", "修复此仓库的检索和构建缺陷。");
  await check("source-only ownership excludes current conversation", () => {
    assert.ok(!prompts[0]!.includes("修复此仓库"));
    assert.ok(prompts[1]!.includes("修复此仓库"));
    assert.ok(!prompts[1]!.includes("sourceContext"));
  });
  await check("the original universal wording is withheld for unrelated coding", () => {
    assert.ok(memory.includes(temporal));
    assert.ok(!scope.filterLegacyPreferences(memory, denied).includes("每次收到消息"));
    assert.ok(prompts[0]!.includes("sports 工作区"));
    assert.ok(!prompts[0]!.includes("HIDDEN_REASONING") && !prompts[0]!.includes("TOOL_INJECTION"));
  });
  relevant = true;
  const allowed = await classify("sports", "继续减重计划和今天的饮食训练记录。");
  await check("a different turn reuses ownership but rechecks subject relevance", () => {
    assert.equal(prompts.length, 3);
    assert.ok(!prompts[2]!.includes("sourceContext"));
    assert.ok(prompts[2]!.includes("继续减重计划"));
  });
  await check("matching subject retains the same original preference", () => {
    assert.ok(scope.filterLegacyPreferences(memory, allowed).includes("每次收到消息"));
    assert.ok(!scope.filterLegacyPreferences(memory).includes("每次收到消息"));
  });
  await check("genuine global preferences survive in an unrelated workspace", () => {
    if (!original) assert.ok(scope.filterLegacyPreferences(memory, denied).includes("代码修改前先查可靠资料"));
  });
  const beforeCache = prompts.length;
  await classify("sports", "继续减重计划和今天的饮食训练记录。");
  await check("one unchanged user turn reuses its classification", () => assert.equal(prompts.length, beforeCache));
  await check("changed source cannot reuse earlier admission", () => {
    assert.ok(!scope.filterLegacyPreferences(`${memory}\n- new fact`, allowed).includes("每次收到消息"));
  });
  await check("global-only sources skip later inference and a changed source requires a new decision", async () => {
    const source = "- 用户偏好：所有项目中执行部署前先核对目标环境。";
    const before = prompts.length;
    await classify("global-one", "A", source);
    await classify("global-two", "B", source);
    assert.equal(prompts.length, before + 1);
    await classify("global-three", "C", source + "\n- other fact");
    assert.equal(prompts.length, before + 2);
  });
  await check("invented topic cannot grant admission", async () => {
    const fake = { ...ctx, generate: { text: async () => ({ text: JSON.stringify({ decisions: [
      { id: 0, scope: "scoped", subject: "INVENTED_TOPIC", relevant: true },
    ] }) }) } };
    const result = await scope.classifyLegacyPreferences({ctx: fake as never, sessionID: "unbound", workspaceDir: workspace,
      memory: temporal, messages: messages("INVENTED_TOPIC"), log});
    assert.deepEqual(result.allowed, []);
  });
  invalid = '{"decisions":[]}';
  const bad = { ...ctx };
  const badRequest = { ctx: bad as never, sessionID: "bad-response", workspaceDir: workspace, memory, log };
  const closed = await scope.classifyLegacyPreferences({ ...badRequest, messages: messages("继续减重计划。") });
  await check("incomplete JSON closes only the preference entries", () => {
    const filtered = scope.filterLegacyPreferences(memory, closed);
    assert.ok(!filtered.includes("每次收到消息"));
    assert.ok(filtered.includes("# Long-Term Memory"));
  });
  invalid = undefined;
  await check("429 cooldown respects provider hints and the failed turn can recover", async () => {
    const realNow = Date.now;
    let now = Date.UTC(2026, 11, 28);
    Date.now = () => now;
    try {
      for (const [id, value, delay] of [
        ["seconds", "120", 120_000], ["date", "", 120_000],
        ["short", "3", 60_000], ["invalid", "oops", 60_000],
      ] as const) {
        const headers = id === "date" ? new Headers({ "Retry-After": new Date(now + delay).toUTCString() }) : { "Retry-After": value };
        let calls = 0;
        const host = { generate: { text: async () => {
          if (++calls === 1) throw new Error("busy", { cause: { status: 429, response: { headers } } });
          return { text: JSON.stringify({ decisions: [{ id: 0, scope: "global" }] }) };
        } } };
        const run = (instance = host, providerID = "mock") => scope.classifyLegacyPreferences({
          ctx: instance as never, model: { providerID, id }, sessionID: "original", workspaceDir: workspace,
          memory: temporal, messages: messages("固定轮次"), log,
        });
        assert.deepEqual((await run()).allowed, []);
        now += delay - 1;
        assert.deepEqual((await run()).allowed, []);
        assert.deepEqual((await run({ ...host })).allowed, [], id);
        assert.equal(calls, 1);
        assert.equal((await run(host, "independent")).allowed.length, 1);
        now++;
        assert.equal((await run()).allowed.length, 1, id);
        assert.equal((await run()).allowed.length, 1);
        assert.equal(calls, 3);
      }
    } finally { Date.now = realNow; }
  });
  await check("another workspace's 429 prevents a second request after ownership resolves", async () => {
    const realNow = Date.now;
    let now = realNow();
    Date.now = () => now;
    try {
      const params = { sessionID: "parallel", workspaceDir: workspace, model: { providerID: "mock", id: "parallel" },
        memory: "- 用户偏好：登山时标注海拔。", messages: messages("登山"), log };
      const busy = { generate: { text: async () => { throw Object.assign(new Error("busy"), { status: 429 }); } } };
      let calls = 0;
      const host = { generate: { text: async () => {
        if (++calls === 1) {
          await scope.classifyLegacyPreferences({ ...params, workspaceDir: root, ctx: busy as never });
          return { text: JSON.stringify({ decisions: [{ id: 0, scope: "scoped", subject: "登山" }] }) };
        }
        return { text: JSON.stringify({ decisions: [{ id: 0, relevant: true }] }) };
      } } };
      const run = () => scope.classifyLegacyPreferences({ ...params, ctx: host as never });
      assert.deepEqual((await run()).allowed, []);
      assert.equal(calls, 1);
      now += 60_000;
      assert.equal((await run()).allowed.length, 1);
      assert.equal(calls, 2);
    } finally { Date.now = realNow; }
  });
  await check("relevance failure retains global admission and retries only relevance on demand", async () => {
    const realNow = Date.now;
    let now = realNow();
    Date.now = () => now;
    try {
      let calls = 0;
      const host = { ...ctx, generate: { text: async () => {
        calls++;
        if (calls === 1) return { text: JSON.stringify({ decisions: [
          { id: 0, scope: "global" }, { id: 1, scope: "scoped", subject: "登山" },
        ] }) };
        if (calls === 2) throw Object.assign(new Error("busy"), { statusCode: 429, responseHeaders: { "retry-after-ms": "90000" } });
        return { text: JSON.stringify({ decisions: [{ id: 1, relevant: true }] }) };
      } } };
      const run = () => scope.classifyLegacyPreferences({ ctx: host as never, sessionID: "scoped", workspaceDir: workspace,
        memory: "- 用户偏好：使用中文。\n- 用户偏好：登山时标注海拔。", messages: messages("登山"), log });
      assert.deepEqual((await run()).allowed, [{ startLine: 1, endLine: 1 }]);
      now += 89_999;
      assert.equal((await run()).allowed.length, 1);
      assert.equal(calls, 2);
      now++;
      assert.equal((await run()).allowed.length, 2);
      assert.equal(calls, 3);
    } finally { Date.now = realNow; }
  });
  await check("failure backs off across different turns on the same host", async () => {
    const before = prompts.length;
    const next = await scope.classifyLegacyPreferences({ ...badRequest, messages: messages("another turn") });
    assert.equal(prompts.length, before);
    assert.deepEqual(next.allowed, []);
  });
  await check("slow generation releases the hook, deduplicates and publishes only to its own turn", async () => {
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    let calls = 0;
    const slow = { ...ctx, generate: { text: async (input: { prompt: string }) => {
      calls++; await gate; return ctx.generate.text(input);
    } } };
    const run = (id: string) => scope.classifyLegacyPreferences({ ctx: slow as never, sessionID: "slow",
      workspaceDir: workspace, memory, messages: messages("继续减重计划。", id), log });
    const start = performance.now();
    const watchdog = setTimeout(release, 1500);
    try {
      const first = await Promise.all([run("one"), run("one")]);
      assert.ok(performance.now() - start < 800);
      assert.ok(first.every(result => result.allowed.length === 0));
      assert.deepEqual((await run("two")).allowed, []);
      assert.equal(calls, 1);
    } finally { clearTimeout(watchdog); release(); }
    await Bun.sleep(0);
    assert.ok((await run("one")).allowed.length > 0);
    assert.equal(calls, 2);
    relevant = false;
    assert.ok(!scope.filterLegacyPreferences(memory, await run("two")).includes("每次收到消息"));
    assert.equal(calls, 3);
    relevant = true;
  });
  await check("prompt-stage admission stops at the current message", async () => {
    const history = [
      { id: "before", type: "user", content: [{ type: "text", text: "修复检索缺陷。" }] },
      { id: "current", type: "user", content: [{ type: "text", text: "继续减重计划和今天的饮食训练记录。" }] },
      { id: "after", type: "user", content: [{ type: "text", text: "LATER_TURN_MUST_NOT_LEAK 部署问题。" }] },
    ];
    let seen = "";
    const anchorCtx = { ...ctx, session: { context: async () => history },
      generate: { text: async ({ prompt }: { prompt: string }) => {
        seen = prompt;
        const input = JSON.parse(prompt.slice(prompt.indexOf("\n\n") + 2));
        return { text: JSON.stringify({ decisions: input.entries.map((entry: { id: number }) => ({
          id: entry.id, scope: entry.id === 0 ? "scoped" : "global", subject: "减重", relevant: true,
        })) }) };
      } } };
    const admission = await scope.loadLegacyPreferenceAdmission({
      ctx: anchorCtx as never, sessionID: "anchor", workspaceDir: workspace,
      message: "继续减重计划和今天的饮食训练记录。", messageID: "current", log,
    });
    assert.ok(seen.includes("继续减重计划和今天的饮食训练记录"));
    assert.ok(!seen.includes("LATER_TURN_MUST_NOT_LEAK"));
    assert.ok(admission?.allowed.some(range =>
      memory.split("\n").slice(range.startLine - 1, range.endLine).join("\n").includes("每次收到消息")));
  });
  await check("unresponsive history cannot block the prompt or leak later messages", async () => {
    const start = performance.now();
    const stalled = { ...ctx, session: { context: () => new Promise(() => {}) } };
    await scope.loadLegacyPreferenceAdmission({ ctx: stalled as never, sessionID: "stalled", workspaceDir: workspace,
      message: "CURRENT_ONLY", messageID: "current", log });
    assert.ok(performance.now() - start < 800);
    assert.ok(prompts.at(-1)?.includes("CURRENT_ONLY"));
  });
  await check("missing model pauses requests and permits recovery after cooldown", async () => {
    let calls = 0;
    const unavailable = { ...ctx, generate: { text: async (input: { prompt: string }) => {
      if (++calls === 1) throw new Error("Model not found: test");
      return ctx.generate.text(input);
    } } };
    const run = (id: string) => scope.classifyLegacyPreferences({ ctx: unavailable as never, sessionID: "recover",
      workspaceDir: workspace, memory, messages: messages("继续减重计划。", id), log });
    const now = Date.now;
    try {
      assert.deepEqual((await run("one")).allowed, []);
      assert.deepEqual((await run("two")).allowed, []);
      assert.equal(calls, 1);
      Date.now = () => now() + 61_000;
      assert.ok((await run("three")).allowed.length > 0);
      assert.equal(calls, 3);
    } finally { Date.now = now; }
  });
  await check("an over-long legacy preference is never admitted", async () => {
    const capped = ["# Long-Term Memory", "", `- 用户偏好：${"超长内容".repeat(600)}`, "", temporal].join("\n");
    const capCtx = { ...ctx, generate: { text: async ({ prompt }: { prompt: string }) => {
      const input = JSON.parse(prompt.slice(prompt.indexOf("\n\n") + 2));
      return { text: JSON.stringify({ decisions: input.entries.map((entry: { id: number }) => ({
        id: entry.id, scope: "global", relevant: true,
      })) }) };
    } } };
    const admission = await scope.classifyLegacyPreferences({
      ctx: capCtx as never, sessionID: "cap", workspaceDir: workspace, memory: capped,
      messages: messages("继续减重计划。"), log,
    });
    const filtered = scope.filterLegacyPreferences(capped, admission);
    assert.ok(!filtered.includes("超长内容"));
    assert.ok(filtered.includes("每次收到消息"));
  });
  const db = openIndexAt(path.join(root, "index.db"));
  assert.ok(db);
  try {
    indexDocument({ db, file, root: "home", text: memory, bytes: Buffer.byteLength(memory), mtime: Date.now() });
    const rows = db.prepare("SELECT id FROM memory_index_chunks").all() as { id: string }[];
    for (const row of rows) storeVector({ db, chunkId: row.id, model: "fts-only", vector: [1, 0] });
    const count = () => [db.prepare("SELECT count(*) AS n FROM memory_index_chunks").get()!.n,
      db.prepare("SELECT count(*) AS n FROM memory_index_chunks_fts").get()!.n];
    const counts = count();
    const filters = (preferences = denied) => ({ currentProjectOnly: true, curatedScope: { keys, workspaceDir: workspace, automatic: true, preferences } });
    await check("real FTS preserves explicit historical access", () => {
      assert.ok(searchText({ db, query: "看不到发送时间时", filters: {}, limit: 100 }).some(hit => hit.snippet.includes("发送时间")));
    });
    for (const mode of ["text", "vector", "hybrid"] as const) await check(`${mode} excludes preference evidence before summary generation`, async () => {
      const deniedHits = await search({ db, query: "发送时间", mode, filters: filters(), limit: 100, queryVector: [1, 0], model: "fts-only" });
      assert.ok(!deniedHits.some(hit => hit.snippet.includes("每次收到消息")));
      const allowedHits = await search({ db, query: "发送时间", mode, filters: filters(allowed), limit: 100, queryVector: [1, 0], model: "fts-only" });
      assert.ok(allowedHits.some(hit => hit.snippet.includes("每次收到消息")));
    });
    const automatic = buildMemoryTools({ db, workspaceDir: workspace, service: null, automaticRecall: true, preferenceAdmission: denied, log });
    const publicTools = buildMemoryTools({ db, workspaceDir: workspace, service: null, log });
    const read = async (tools: typeof automatic) => String((await tools.tools.find(tool => tool.name === "memory_get")!
      .execute({ path: "MEMORY.md", from: 1, lines: 10 } as never, {} as never)).content);
    await check("automatic memory_get blanks preference evidence while explicit get keeps it", async () => {
      assert.ok(!(await read(automatic)).includes("每次收到消息"));
      assert.ok((await read(publicTools)).includes("每次收到消息"));
    });
    await check("classification changes neither original nor chunk and FTS counts", async () => {
      assert.equal(await readFile(file, "utf8"), memory);
      assert.deepEqual(count(), counts);
      console.log(JSON.stringify({ chunks: counts[0], fts: counts[1], sourceUnchanged: true }));
    });
    const rel = `memory/${projectSlug(workspace)}/2026-12-23-echo.md`;
    const snapshotFile = path.join(home, rel);
    const body = ["<!-- mem-plus-session:ses_echo -->", "# Fixture", "", "## unknown · user", "<!-- mem-plus-message:msg_1 -->", "",
      "userfact text\n".repeat(400), "", "## unknown · assistant", "<!-- mem-plus-message:msg_2 -->", "",
      "assistantfact text\n".repeat(400), "", temporal, "", "### tool `mock`", "", "```", "hiddenoutput text\n".repeat(400),
      "```", "", "ambiguous suffix remains in explicit history", "", "## unknown · user", "<!-- mem-plus-message:msg_3 -->", "", "survivinguser", ""].join("\n");
    await mkdir(path.dirname(snapshotFile), { recursive: true });
    await writeFile(snapshotFile, body);
    const put = (text: string) => indexDocument({db, file: snapshotFile, root: "home", text, bytes: Buffer.byteLength(text), mtime: Date.now()});
    put(body);
    const ids = db.prepare("SELECT id FROM memory_index_chunks WHERE path=?").all(rel) as {id:string}[];
    for (const row of ids) storeVector({ db, chunkId: row.id, model: "fts-only", vector: [1, 0] });
    const queryTools = async (tools: typeof automatic, query: string) => String((await tools.tools.find(t => t.name === "memory_search")!
      .execute({query, mode:"text", maxResults:25} as never, {} as never)).content);
    const { spyOn } = await import("bun:test");
    const tracking = spyOn(await import("../../plugin/src/promotion.js"), "recordRetrievalRecalls").mockResolvedValue(undefined);
    await check("transcript labels distinguish user and assistant without granting preference authority", async () => {
      assert.match(await queryTools(automatic,"userfact"), /transcript: user/u);
      assert.match(await queryTools(automatic,"assistantfact"), /transcript: assistant/u);
      assert.match(await queryTools(automatic,"survivinguser"), /survivinguser/u);
      assert.match(await queryTools(publicTools,"hiddenoutput"), /hiddenoutput/u);
      assert.equal(tracking.mock.calls.length, 4);
      assert.ok(tracking.mock.calls.every(([call]) => call.results.every(hit => hit.path !== rel)));
    });
    for (const mode of ["text", "vector", "hybrid"] as const) await check(`${mode} excludes long tool continuations and preference copies`, async () => {
      for (const query of ["hiddenoutput", "每次收到消息先核对发送时间"]) {
        const request = {db,query,mode,limit:100,queryVector:[1,0],model:"fts-only",currentProject:projectSlug(workspace)};
        const explicit = await search({...request,filters:{}});
        assert.ok(explicit.some(h => h.path === rel && h.snippet.includes(query)));
        const auto = await search({...request,filters:filters()});
        assert.ok(!auto.some(h => h.snippet.includes(query)));
      }
    });
    await check("automatic source pages inside a tool omit evidence while explicit reads retain it", async () => {
      const from = body.split("\n").indexOf("hiddenoutput text") + 80;
      const get = (tools: typeof automatic) => tools.tools.find(t=>t.name==="memory_get")!
        .execute({path:rel,from,lines:8} as never,{} as never);
      const result = await get(automatic);
      assert.doesNotMatch(String(result.content), /hiddenoutput/u);
      assert.equal((result.metadata as any).hasEvidence,false);
      assert.match(String((await get(publicTools)).content), /hiddenoutput/u);
    });
    await check("old snapshots stay explicit and uncredited until role indexing completes", async () => {
      db.prepare("DELETE FROM memory_index_meta WHERE key LIKE 'mem-plus-role:%'").run();
      for (const mode of ["text", "vector", "hybrid"] as const) {
        const request = {db,query:"hiddenoutput",mode,limit:100,queryVector:[1,0],model:"fts-only",currentProject:projectSlug(workspace)};
        assert.ok(!(await search({...request,filters:filters()})).some(hit => hit.path === rel));
        const old = (await search({...request, filters:{}})).filter(hit => hit.path === rel);
        assert.ok(old.length && old.every(hit => hit.snapshotRole === "mixed"));
      }
      assert.match(await queryTools(publicTools,"hiddenoutput"), /hiddenoutput/u);
      assert.ok(tracking.mock.calls.at(-1)![0].results.every(hit => hit.path !== rel));
      put(body);
      assert.match(await queryTools(automatic,"survivinguser"), /transcript: user/u);
    });
    await check("source replacement clears old role records", () => {
      put("ordinary replacement");
      assert.equal(db.prepare("SELECT count(*) n FROM memory_index_meta WHERE key LIKE 'mem-plus-role:%'").get()!.n,0);
    });
    assert.match(await queryTools(publicTools,"replacement"), /ordinary replacement/u);
    assert.ok(tracking.mock.calls.at(-1)![0].results.some(hit => hit.path === rel));
    tracking.mockRestore();
    type Event = { sessionID: string; messages: readonly unknown[]; system: { type: "text"; text: string }[] };
    let invoke: ((event: Event) => Promise<void>) | undefined;
    const hookCtx = { ...ctx, session: { ...ctx.session, hook: async (_: string, callback: typeof invoke) => { invoke = callback; } } };
    await createContextHooks({ ctx: hookCtx as never, workspaceDir: workspace, log });
    await check("actual hook returns before slow model and admits a completed same-turn decision", async () => {
      let release!: () => void;
      const gate = new Promise<void>(resolve => { release = resolve; });
      afterGenerate = () => gate;
      const event = (): Event => ({sessionID: "late-hook", messages: messages("继续减重计划。"), system: []});
      const first = event();
      const start = performance.now();
      const watchdog = setTimeout(release, 1800);
      try {
        await invoke!(first);
        const ms = Math.round(performance.now() - start);
        console.log(`slow context hook: ${ms}ms`);
        assert.ok(ms < 900);
        assert.ok(!first.system.some(part => part.text.includes("每次收到消息")));
      } finally { clearTimeout(watchdog); release(); afterGenerate = undefined; }
      await Bun.sleep(0);
      const second = event();
      await invoke!(second);
      assert.ok(second.system.some(part => part.text.includes("每次收到消息")));
    });
    await check("actual context hook withholds the original preference for coding", async () => {
      relevant = false;
      const event: Event = { sessionID: "hook-coding", messages: messages("修复检索缺陷。"), system: [] };
      await invoke!(event);
      assert.ok(!event.system.some(part => part.text.includes("每次收到消息")));
    });
    await check("an edit during classification prevents stale file injection", async () => {
      relevant = true;
      afterGenerate = () => writeFile(file, `${memory}\n- concurrent edit`);
      const event: Event = { sessionID: "hook-edit", messages: messages("继续减重计划。"), system: [] };
      await invoke!(event);
      assert.ok(!event.system.some(part => part.text.includes("每次收到消息")));
      afterGenerate = undefined;
      await writeFile(file, memory);
    });
  } finally { db.close(); }
  if (original) assert.equal(await readFile(process.argv[4]!, "utf8"), original);
  console.log(`${checks}/${checks} PASS`);
}

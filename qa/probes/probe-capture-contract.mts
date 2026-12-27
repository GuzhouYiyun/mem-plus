// bun qa/probes/probe-capture-contract.mts [offline-host-messages.json]
// Exercise host transport -> extraction -> landing state -> real writer -> real index.
// Only host messages, model replies and the host KV API are controlled. All writes
// stay in a disposable child-process home; optional host replay never calls OpenCode.
import assert from "node:assert/strict";
import { appendFile, mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { CaptureOutcome, CapturePromptRecord } from "../../extensions/memory-core/src/capture/types.js";
import type { SessionMessageView } from "../../plugin/src/opencode.js";

if (process.argv[2] !== "--child") {
  const scratch = join(tmpdir(), "opencode");
  await mkdir(scratch, { recursive: true });
  const root = await mkdtemp(join(scratch, "capture-contract-"));
  try {
    const replay = process.argv[2] ? [resolve(process.argv[2])] : [];
    const child = Bun.spawn([process.execPath, import.meta.path, "--child", root, ...replay], {
      stdout: "inherit", stderr: "inherit",
    });
    assert.equal(await child.exited, 0);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
} else {
  const root = process.argv[3]!;
  process.env.OPENCLAW_STATE_DIR = join(root, "state");
  process.env.XDG_CONFIG_HOME = join(root, "config");
  const { configureMemoryCoreDreamingState } = await import("../../extensions/memory-core/src/dreaming-state.js");
  const { createStorageOpenKeyedStore } = await import("../../plugin/src/kv.js");
  const { createCaptureDependencies, hostedComplete, loadAssistantTurn, logCaptureOutcomes, retryStartupCaptureLocks } = await import("../../plugin/src/capture-deps.js");
  const { buildBoundedSummaryPrompt } = await import("../../extensions/memory-core/src/capture/context.js");
  const { captureUtf8ByteLength } = await import("../../extensions/memory-core/src/capture/context-limit.js");
  const { CAPTURE_SUMMARY_ANALYSIS_SUFFIX, CAPTURE_SUMMARY_REQUEST_OVERHEAD_BYTES,
    CAPTURE_SUMMARY_OUTPUT_RESERVE_BYTES, CAPTURE_DEFAULT_MAX_RETRIES } = await import("../../extensions/memory-core/src/capture/constants.js");
  const { CAPTURE_SUMMARY_JSON_SCHEMA, extractCaptureSummary, parseCaptureSummary,
    resolveCaptureSystemPrompt } = await import("../../extensions/memory-core/src/capture/extract.js");
  const { createMemoryCapture, performCapture, listPendingCapturePrompts,
    captureEntryKey, captureEntryMarker, deleteCapturePrompt } = await import("../../extensions/memory-core/src/capture/index.js");
  const { openIndexAt, searchText } = await import("../../plugin/src/memory-index.js");
  const { createIndexWrites } = await import("../../plugin/src/index-writes.js");
  const { dailyMemoryFile, projectSlug } = await import("../../plugin/src/paths.js");
  const { unwrapEvent, userPromptFromEvent, eventBelongsToWorkspace } = await import("../../plugin/src/event-compat.js");
  const { maybeCapturePreferences } = await import("../../plugin/src/preference-capture.js");

  const state = new Map<string, unknown>();
  let failNextScan = false;
  let captureStateFault: ((record: CapturePromptRecord, phase: "before" | "after") => void) | undefined;
  let captureDeleteFault: ((phase: "before" | "after") => void) | undefined;
  let provenanceStateFault: ((phase: "before" | "after") => void) | undefined;
  configureMemoryCoreDreamingState(createStorageOpenKeyedStore({ storage: {
    get: async (key: string) => state.get(key),
    set: async (key: string, value: unknown) => {
      const record = (value as { v?: { value?: CapturePromptRecord } })?.v?.value;
      if (record?.sessionId) captureStateFault?.(record, "before");
      if (key.startsWith("mem-plus/workspace-files/")) provenanceStateFault?.("before");
      state.set(key, value);
      if (key.startsWith("mem-plus/workspace-files/")) provenanceStateFault?.("after");
      if (record?.sessionId) captureStateFault?.(record, "after");
    },
    remove: async (key: string) => {
      const capture = key.startsWith("mem-plus/") && key.includes("capture-prompts/");
      if (capture) captureDeleteFault?.("before");
      state.delete(key);
      if (capture) captureDeleteFault?.("after");
    },
    scan: async ({ prefix }: { prefix: string }) => {
      if (failNextScan) {
        failNextScan = false;
        throw new Error("Test capture storage failure");
      }
      return { entries: [...state]
        .filter(([key]) => key.startsWith(prefix)).map(([key, value]) => ({ key, value })) };
    },
  } } as never));

  let passed = 0;
  async function check(name: string, run: () => unknown | Promise<unknown>) {
    await run();
    passed++;
    console.log(`${name}: passed`);
  }
  const nowMs = Date.parse("2026-11-28T08:00:00Z");
  const workspaceDir = join(root, "project-alpha");
  await mkdir(workspaceDir, { recursive: true });
  const record: CapturePromptRecord = {
    version: 1, id: "capture-probe", sessionId: "session-alpha", messageId: "user-alpha",
    workspaceDir, content: "Fix capture completion matching.", createdAt: nowMs,
    captured: 0, captureAttempts: 0, claimedAt: null, linkedMemoryId: null,
    providerId: null, modelId: null, projectKey: null,
  };
  const systemPrompt = resolveCaptureSystemPrompt(record);
  const summary = {
    summary: "## Request\nFix capture completion matching.\n\n## Outcome\nCAPTURE_FINAL: capture-deps.ts retains the complete reply.",
    type: "bug-fix", tags: ["capture", "turns"],
  };
  const schema = JSON.stringify(CAPTURE_SUMMARY_JSON_SCHEMA);

  await check("output contract survives UTF-8 truncation and fits request reserve", () => {
    const total = 8192;
    const prompt = buildBoundedSummaryPrompt("上下文🙂".repeat(50_000), systemPrompt, CAPTURE_SUMMARY_JSON_SCHEMA, total);
    assert.ok(prompt.endsWith(schema));
    assert.ok(prompt.includes(CAPTURE_SUMMARY_ANALYSIS_SUFFIX));
    assert.match(prompt, /JSON/);
    assert.ok(!prompt.includes("\ufffd"));
    const reserve = Math.min(CAPTURE_SUMMARY_OUTPUT_RESERVE_BYTES, Math.floor(total * 0.125));
    assert.ok(captureUtf8ByteLength(systemPrompt) + captureUtf8ByteLength(prompt)
      + reserve + CAPTURE_SUMMARY_REQUEST_OVERHEAD_BYTES <= total);
  });
  await check("impossible contract budget fails explicitly", () => {
    assert.throws(() => buildBoundedSummaryPrompt("context", systemPrompt, CAPTURE_SUMMARY_JSON_SCHEMA, 256), /budget/i);
  });
  await check("JSON parsing remains strict and preserves supported envelopes", () => {
    assert.deepEqual(parseCaptureSummary(JSON.stringify(summary)), summary);
    assert.deepEqual(parseCaptureSummary("```json\n" + JSON.stringify(summary) + "\n```"), summary);
    assert.deepEqual(parseCaptureSummary(JSON.stringify({ tool_calls: [{ function: { arguments: JSON.stringify(summary) } }] })), summary);
    assert.equal(parseCaptureSummary(summary.summary), null);
    assert.equal(parseCaptureSummary('{"summary":"missing type"}'), null);
  });
  await check("structured extraction precedes text and retains fallback", async () => {
    let calls = 0;
    const complete = async () => { calls++; return JSON.stringify(summary); };
    const params = { record, systemPrompt, context: "Completed work.", complete };
    assert.deepEqual(await extractCaptureSummary({ ...params, completeStructured: async () => summary }), summary);
    assert.equal(calls, 0);
    assert.deepEqual(await extractCaptureSummary({ ...params, completeStructured: async () => { throw new Error("offline"); } }), summary);
    assert.equal(calls, 1);
  });

  const messages: SessionMessageView[] = [
    { id: "older", type: "assistant", time: { created: nowMs }, content: [{ type: "text", text: "OLDER_TURN" }] },
    { id: record.messageId, type: "user", time: { created: nowMs }, text: record.content },
    { id: "progress", type: "assistant", time: { created: nowMs + 1 }, content: [
      { type: "text", text: "PROGRESS_ONLY" },
      { type: "tool", name: "read", state: { input: { path: "capture-deps.ts", detail: "x".repeat(200) } } },
    ] },
    { id: "reasoning", type: "assistant", time: { created: nowMs + 2 }, content: [{ type: "reasoning", text: "not a memory" }] },
    { id: "synthetic", type: "synthetic", text: "host notice" },
    { id: "final", type: "assistant", time: { created: nowMs + 3 }, content: [{ type: "text", text: "CAPTURE_FINAL" }] },
    { id: "next-user", type: "user", time: { created: nowMs + 4 }, text: record.content },
    { id: "next-assistant", type: "assistant", time: { created: nowMs + 5 }, content: [{ type: "text", text: "NEXT_TURN" }] },
    { id: "terminal", type: "idle", time: { created: nowMs + 6 } },
  ];
  const transcripts = new Map<string, readonly SessionMessageView[]>([[record.sessionId, messages]]);
  let modelReply = JSON.stringify(summary);
  let modelCalls = 0;
  const ctx = {
    location: { directory: workspaceDir },
    session: { context: async ({ sessionID }: { sessionID: string }) => {
      const settled = transcripts.get(sessionID);
      return settled ? [...settled, { type: "idle" }] : [];
    } },
    model: { default: async () => ({ data: undefined }) },
    generate: { text: async ({ prompt }: { prompt: string }) => {
      modelCalls++;
      assert.ok(prompt.includes(schema), "plain host transport receives the schema");
      assert.ok(prompt.includes("CAPTURE_FINAL"), "plain host transport receives the final answer");
      assert.ok(!prompt.includes("NEXT_TURN"), "next user's answer never enters extraction");
      return { text: modelReply };
    } },
  };
  await check("message ID anchors all assistant steps within one user turn", async () => {
    const turn = await loadAssistantTurn(ctx as never, { ...record, createdAt: nowMs + 100 });
    assert.deepEqual(turn?.textResponses, ["PROGRESS_ONLY", "CAPTURE_FINAL"]);
    assert.deepEqual(turn?.toolCalls.map(call => call.name), ["read"]);
    assert.equal(turn?.toolCalls[0]?.input.length, 103);
  });
  await check("missing anchor, absent reply and unreadable session stay pending", async () => {
    assert.equal(await loadAssistantTurn(ctx as never, { ...record, messageId: "missing" }), null);
    transcripts.set("unanswered", [messages[1]!, messages[6]!, messages[7]!]);
    assert.equal(await loadAssistantTurn(ctx as never, { ...record, sessionId: "unanswered" }), null);
    assert.equal(await loadAssistantTurn({ session: { context: async () => { throw new Error("gone"); } } } as never, record), null);
  });
  await check("durable pages recover the exact turn omitted by compacted context", async () => {
    const calls: (string | undefined)[] = [];
    const compacted = { session: { context: async () => [{ type: "compaction", text: "summary" }] } };
    const readPage = async (_sessionID: string, cursor?: string) => {
      calls.push(cursor);
      return cursor === undefined
        ? { data: messages.slice(4).toReversed(), cursor: { next: "older" } }
        : { data: messages.slice(0, 4).toReversed(), cursor: {} };
    };
    const turn = await loadAssistantTurn(compacted as never, record, readPage);
    assert.deepEqual(turn?.textResponses, ["PROGRESS_ONLY", "CAPTURE_FINAL"]);
    assert.deepEqual(turn?.toolCalls.map(call => call.name), ["read"]);
    assert.deepEqual(calls, [undefined, "older"]);
  });
  await check("durable fallback never borrows a different user's answer", async () => {
    let calls = 0;
    const compacted = { session: { context: async () => [{ type: "compaction" }] } };
    const readPage = async () => {
      calls++;
      return { data: [messages[7]!, messages[6]!, messages[5]!, messages[4]!, messages[0]!], cursor: {} };
    };
    await assert.rejects(loadAssistantTurn(compacted as never, record, readPage), { code: "CAPTURE_PROMPT_NOT_FOUND" });
    assert.equal(calls, 1);
  });
  await check("durable read failure and repeated cursors report distinct retryable source errors", async () => {
    const compacted = { session: { context: async () => [] } };
    let failedPages = 0;
    const failed = async () => {
      if (++failedPages > 1) throw new Error("history unavailable");
      return { data: messages.slice(2).toReversed(), cursor: { next: "older" } };
    };
    await assert.rejects(loadAssistantTurn(compacted as never, record, failed), { code: "CAPTURE_HISTORY_UNAVAILABLE" });
    assert.equal(failedPages, 2);
    let repeatedPages = 0;
    const repeated = async () => {
      assert.ok(++repeatedPages <= 2, "repeated cursors must not loop");
      return { data: [messages[5]!], cursor: { next: "older" } };
    };
    await assert.rejects(loadAssistantTurn(compacted as never, record, repeated), { code: "CAPTURE_HISTORY_CURSOR_CYCLE" });
    assert.equal(repeatedPages, 2);
  });
  if (process.argv[4]) {
    await check("offline host replay keeps complete text and tool order", async () => {
      const replay = JSON.parse(await readFile(process.argv[4]!, "utf8")) as SessionMessageView[];
      let checked = 0;
      for (let i = 0; i < replay.length; i++) {
        const user = replay[i]!;
        if (user.type !== "user" || !user.id) continue;
        const next = replay.findIndex((message, index) => index > i && message.type === "user");
        if (next < 0) continue;
        const parts = replay.slice(i + 1, next).filter(message => message.type === "assistant")
          .flatMap(message => message.content ?? []);
        const expectedText = parts.filter(part => part.type === "text" && part.text?.trim()).map(part => part.text);
        const expectedTools = parts.filter(part => part.type === "tool" && part.name).map(part => part.name);
        transcripts.set("replay", replay);
        const actual = await loadAssistantTurn(ctx as never, { ...record, sessionId: "replay",
          messageId: user.id, createdAt: user.time?.created ?? 0 });
        assert.deepEqual(actual?.textResponses ?? [], expectedText);
        assert.deepEqual(actual?.toolCalls.map(call => call.name) ?? [], expectedTools);
        checked++;
      }
      assert.ok(checked > 0);
      console.log(`offline host replay: ${checked} complete user windows`);
    });
  }

  const deps = createCaptureDependencies(ctx as never, hostedComplete(ctx as never));
  deps.delay = async () => {};
  const capture = createMemoryCapture(deps);
  const lifecycle: CaptureOutcome[] = [];
  const land = (sessionId: string, messageId: string) => capture.onUserPrompt({
    sessionId, messageId, content: record.content, nowMs,
  });
  // Drive index.ts's shared admission path into both production consumers.
  const dispatchInbox = async (raw: unknown) => {
    const event = unwrapEvent(raw);
    if (!event || !(await eventBelongsToWorkspace(ctx as never, raw, event))) return null;
    const prompt = userPromptFromEvent(event);
    if (!prompt) return null;
    const stored = await capture.onUserPrompt({ ...prompt, nowMs });
    await maybeCapturePreferences({ ctx: ctx as never, workspaceDir, text: prompt.content, log: () => {} });
    return stored;
  };
  await check("inbox admission excludes notifications before capture or preference extraction", async () => {
    const before = state.size;
    const calls = modelCalls;
    for (const type of ["synthetic", "compaction", "move", "future-kind", undefined]) {
      const stored = await dispatchInbox({ directory: workspaceDir, type: "session.inbox.enqueued.1", data: {
        sessionID: "notice-session", inboxID: "notice-message",
        item: { type, payload: { text: "以后都使用 notification-only-tool" }, delivery: "queue" },
      } });
      assert.equal(stored, null, `inbox kind ${type} must never be treated as user input`);
    }
    assert.equal(state.size, before);
    assert.equal(modelCalls, calls);
  });
  await check("user inbox envelopes preserve canonical text, workspace routing and idempotency", async () => {
    const content = "  Fix capture completion matching.\nKeep canonical spacing.  ";
    let landed: CapturePromptRecord | undefined;
    const before = state.size;
    for (const delivery of ["queue", "steer"]) {
      const inner = { type: "session.inbox.enqueued.1", data: {
        sessionID: "inbox-user", inboxID: "inbox-message", item: { type: "user", payload: { text: content }, delivery },
      } };
      for (const envelope of [inner, { payload: inner }, { payload: { type: "sync", syncEvent: inner } }]) {
        const event = unwrapEvent(envelope);
        assert.ok(event);
        assert.equal(await eventBelongsToWorkspace(ctx as never, { ...envelope, directory: workspaceDir }, event), true);
        assert.equal(await eventBelongsToWorkspace(ctx as never, { ...envelope, directory: join(root, "project-beta") }, event), false);
        const prompt = userPromptFromEvent(event);
        assert.deepEqual(prompt, { sessionId: "inbox-user", messageId: "inbox-message", content });
        const stored = await capture.onUserPrompt({ ...prompt!, nowMs });
        assert.equal(stored.content, content);
        if (landed) assert.equal(stored.id, landed.id);
        landed = stored;
      }
    }
    assert.ok(landed);
    assert.equal(state.size, before + 1);
    await deleteCapturePrompt(landed);
    for (const data of [undefined, {}, { sessionID: "x", inboxID: "x" },
      { sessionID: "", inboxID: "x", item: { type: "user", payload: { text: "x" } } },
      { sessionID: "x", inboxID: "", item: { type: "user", payload: { text: "x" } } },
      { sessionID: "x", inboxID: "x", item: { type: "user", payload: { text: "" } } }]) {
      assert.equal(userPromptFromEvent(unwrapEvent({ type: "session.inbox.enqueued", data })!), null);
    }
    const lookup = { location: ctx.location, session: { get: async () => ({ location: { directory: workspaceDir } }) } };
    const event = unwrapEvent({ type: "session.inbox.enqueued", data: { sessionID: "inbox-user" } })!;
    assert.equal(await eventBelongsToWorkspace(lookup as never, {}, event), true);
    assert.equal(await eventBelongsToWorkspace(ctx as never, {}, event), false);
  });
  async function checkCaptureConfirmationRecovery(
    phase: "before" | "after",
    options: { tainted?: boolean; failRelease?: boolean } = {},
  ) {
    const suffix = options.tainted ? "-tainted" : options.failRelease ? "-orphaned" : "";
    const directory = join(root, `confirmation-${phase}${suffix}`);
    await mkdir(directory, { recursive: true });
    const sessionId = `confirmation-${phase}${suffix}`;
    transcripts.set(sessionId, messages);
    let calls = 0;
    const dependencies = createCaptureDependencies({ ...ctx, location: { directory } } as never, async () => {
      calls++;
      return calls === 1 ? JSON.stringify(summary) : JSON.stringify({ summary: "", type: "skip", tags: [] });
    });
    dependencies.delay = async () => {};
    const localCapture = createMemoryCapture(dependencies);
    const prompt = { sessionId, messageId: record.messageId, content: record.content, nowMs };
    const landed = await localCapture.onUserPrompt(prompt);
    let failures = 0;
    captureStateFault = (next, stage) => {
      if (next.id === landed.id && next.captured === 1 && stage === phase && failures === 0) {
        failures++;
        throw new Error(`Test capture confirmation ${phase} commit`);
      }
      if (options.failRelease && next.id === landed.id && next.captured === 0 && stage === "before") {
        throw new Error("Test capture claim release failure");
      }
    };
    let first: CaptureOutcome[];
    try {
      first = await performCapture({ deps: dependencies, sessionId, nowMs, maxRetries: 1 });
    } finally {
      captureStateFault = undefined;
    }
    assert.equal(failures, 1);
    assert.deepEqual(first!.map(outcome => outcome.kind), ["failed"]);
    assert.equal(first![0]?.error, `Test capture confirmation ${phase} commit`);
    const pending = await localCapture.onUserPrompt(prompt);
    assert.equal(pending.captured, options.failRelease ? 2 : 0);
    assert.equal(pending.captureAttempts, 0, "a failed acknowledgement is not a failed extraction");
    assert.equal(pending.writeStartedAt, nowMs);
    const file = dailyMemoryFile(directory, nowMs);
    if (options.tainted) await appendFile(file, "\nHUMAN_EDIT: retain untrusted provenance.\n");
    const text = await readFile(file, "utf8");
    assert.equal(text.split(captureEntryMarker(captureEntryKey(landed))).length - 1, 1);
    transcripts.delete(sessionId);
    const recovered = await localCapture.runSweep({ sessionId, nowMs: nowMs + 86_400_000 });
    assert.deepEqual(recovered.map(outcome => outcome.kind), ["captured"]);
    assert.equal(recovered[0]?.relativePath, `memory/${file.split(/[\\/]/).at(-1)}`);
    assert.equal(calls, 1, "recovery must use the written marker even without the original transcript");
    const stored = await localCapture.onUserPrompt(prompt);
    assert.equal(stored.captured, 1);
    assert.equal(stored.captureAttempts, 0);
    assert.equal(stored.linkedMemoryId, captureEntryKey(landed));
    assert.equal(await readFile(file, "utf8"), text);
    await assert.rejects(readFile(dailyMemoryFile(directory, nowMs + 86_400_000)), { code: "ENOENT" });
    const db = openIndexAt(join(root, `confirmation-${phase}${suffix}.db`));
    assert.ok(db);
    try {
      const writer = createIndexWrites({ db, embedderId: "fts-only", workspaceDir: directory,
        log: () => {}, queueEmbed: () => {} });
      await writer.indexCapturedOutcomes(recovered);
      const hits = searchText({ db, query: "CAPTURE_FINAL", filters: { currentProjectOnly: true },
        currentProject: projectSlug(directory), limit: 8 });
      assert.ok(hits.length > 0);
      for (const hit of hits) {
        assert.equal(hit.projectKey, stored.projectKey);
        assert.equal(hit.provenance?.originClass, options.tainted ? "untrusted" : "agent");
        assert.ok(text.split("\n").slice(hit.startLine - 1, hit.endLine).join("\n").includes("CAPTURE_FINAL"));
      }
    } finally {
      db.close();
    }
  }
  await check("capture confirmation failure before commit recovers across days without extraction", () =>
    checkCaptureConfirmationRecovery("before"));
  await check("capture confirmation failure after commit recovers across days without extraction", () =>
    checkCaptureConfirmationRecovery("after"));
  await check("capture recovery retains the original file's untrusted provenance after a human edit", () =>
    checkCaptureConfirmationRecovery("before", { tainted: true }));
  await check("an orphaned confirmation claim recovers by TTL without repeating extraction", () =>
    checkCaptureConfirmationRecovery("before", { failRelease: true }));
  await check("the default capture writer also confirms its original file across days", async () => {
    const directory = join(root, "default-confirmation");
    await mkdir(directory, { recursive: true });
    let calls = 0;
    let reads = 0;
    const localCapture = createMemoryCapture({ workspaceDir: directory,
      loadTurn: async () => { reads++; return { textResponses: ["CAPTURE_FINAL"], toolCalls: [] }; },
      complete: async () => { calls++; return JSON.stringify(summary); },
      delay: async () => {},
    });
    const prompt = { sessionId: "default-confirmation", messageId: record.messageId, content: record.content, nowMs };
    const landed = await localCapture.onUserPrompt(prompt);
    captureStateFault = (next, phase) => {
      if (next.id === landed.id && next.captured === 1 && phase === "before") {
        throw new Error("Test default capture confirmation failure");
      }
    };
    try {
      assert.deepEqual((await localCapture.runSweep({ sessionId: prompt.sessionId, nowMs }))
        .map(outcome => outcome.kind), ["failed"]);
    } finally {
      captureStateFault = undefined;
    }
    const file = join(directory, "memory", dailyMemoryFile(directory, nowMs).split(/[\\/]/).at(-1)!);
    const before = await readFile(file, "utf8");
    const recovered = await localCapture.runSweep({ sessionId: prompt.sessionId, nowMs: nowMs + 86_400_000 });
    assert.deepEqual(recovered.map(outcome => outcome.kind), ["captured"]);
    assert.equal(calls, 1);
    assert.equal(reads, 1);
    assert.equal(await readFile(file, "utf8"), before);
    assert.equal((await localCapture.onUserPrompt(prompt)).linkedMemoryId, captureEntryKey(landed));
  });
  for (const phase of ["before", "after"] as const) {
    await check(`a write checkpoint failure ${phase} commit cannot report a capture without a file`, async () => {
      const directory = join(root, `checkpoint-${phase}`);
      await mkdir(directory, { recursive: true });
      const sessionId = `checkpoint-${phase}`;
      transcripts.set(sessionId, messages);
      let calls = 0;
      const dependencies = createCaptureDependencies({ ...ctx, location: { directory } } as never, async () => {
        calls++;
        return JSON.stringify(summary);
      });
      dependencies.delay = async () => {};
      const localCapture = createMemoryCapture(dependencies);
      const prompt = { sessionId, messageId: record.messageId, content: record.content, nowMs };
      const landed = await localCapture.onUserPrompt(prompt);
      let failures = 0;
      captureStateFault = (next, stage) => {
        if (next.id === landed.id && next.writeStartedAt !== undefined && stage === phase && failures === 0) {
          failures++;
          throw new Error(`Test write checkpoint ${phase} commit`);
        }
      };
      try {
        const failed = await performCapture({ deps: dependencies, sessionId, nowMs, maxRetries: 1 });
        assert.deepEqual(failed.map(outcome => outcome.kind), ["failed"]);
        assert.equal(failed[0]?.error, `Test write checkpoint ${phase} commit`);
      } finally {
        captureStateFault = undefined;
      }
      assert.equal(failures, 1);
      assert.equal((await localCapture.onUserPrompt(prompt)).captureAttempts, 0);
      await assert.rejects(readFile(dailyMemoryFile(directory, nowMs)), { code: "ENOENT" });
      const recovered = await localCapture.runSweep({ sessionId, nowMs: nowMs + 86_400_000 });
      assert.deepEqual(recovered.map(outcome => outcome.kind), ["captured"]);
      assert.equal(calls, 2, "a missing entry must still be extracted and written");
      assert.ok((await readFile(dailyMemoryFile(directory, nowMs + 86_400_000), "utf8"))
        .includes(captureEntryMarker(captureEntryKey(landed))));
    });
    await check(`a provenance failure ${phase} commit retains the written entry without spending extraction retries`, async () => {
      const directory = join(root, `provenance-${phase}`);
      await mkdir(directory, { recursive: true });
      const sessionId = `provenance-${phase}`;
      const seedSession = `${sessionId}-seed`;
      transcripts.set(sessionId, messages);
      transcripts.set(seedSession, messages);
      let calls = 0;
      const dependencies = createCaptureDependencies({ ...ctx, location: { directory } } as never, async () => {
        calls++;
        return JSON.stringify(summary);
      });
      dependencies.delay = async () => {};
      const localCapture = createMemoryCapture(dependencies);
      const prompt = { sessionId, messageId: record.messageId, content: record.content, nowMs };
      await localCapture.onUserPrompt({ ...prompt, sessionId: seedSession });
      assert.deepEqual((await localCapture.runSweep({ sessionId: seedSession, nowMs })).map(outcome => outcome.kind), ["captured"]);
      const landed = await localCapture.onUserPrompt(prompt);
      let failures = 0;
      provenanceStateFault = stage => {
        if (stage === phase && failures === 0) {
          failures++;
          throw new Error(`Test provenance ${phase} commit`);
        }
      };
      try {
        const failed = await performCapture({ deps: dependencies, sessionId, nowMs, maxRetries: 1 });
        assert.deepEqual(failed.map(outcome => outcome.kind), ["failed"]);
        assert.equal(failed[0]?.error, `Test provenance ${phase} commit`);
      } finally {
        provenanceStateFault = undefined;
      }
      assert.equal(failures, 1);
      assert.equal((await localCapture.onUserPrompt(prompt)).captureAttempts, 0);
      const file = dailyMemoryFile(directory, nowMs);
      const text = await readFile(file, "utf8");
      assert.equal(text.split(captureEntryMarker(captureEntryKey(landed))).length - 1, 1);
      transcripts.delete(sessionId);
      const recovered = await localCapture.runSweep({ sessionId, nowMs: nowMs + 86_400_000 });
      assert.deepEqual(recovered.map(outcome => outcome.kind), ["captured"]);
      assert.equal(calls, 2);
      assert.equal(await readFile(file, "utf8"), text);
      assert.equal((await localCapture.onUserPrompt(prompt)).linkedMemoryId, captureEntryKey(landed));
      const db = openIndexAt(join(root, `provenance-${phase}.db`));
      assert.ok(db);
      try {
        const writer = createIndexWrites({ db, embedderId: "fts-only", workspaceDir: directory,
          log: () => {}, queueEmbed: () => {} });
        await writer.indexCapturedOutcomes(recovered);
        const hits = searchText({ db, query: "CAPTURE_FINAL", filters: { currentProjectOnly: true },
          currentProject: projectSlug(directory), limit: 8 });
        assert.ok(hits.length > 0);
        for (const hit of hits) {
          assert.equal(hit.provenance?.originClass, phase === "before" ? "untrusted" : "agent");
        }
      } finally {
        db.close();
      }
    });
  }
  for (const useDefaultWriter of [false, true]) {
    await check(`an unreadable ${useDefaultWriter ? "default" : "host"} capture target retains extraction retries`, async () => {
      const directory = join(root, `unreadable-${useDefaultWriter ? "default" : "host"}`);
      await mkdir(directory, { recursive: true });
      const sessionId = `unreadable-${useDefaultWriter ? "default" : "host"}`;
      transcripts.set(sessionId, messages);
      let calls = 0;
      const dependencies = createCaptureDependencies({ ...ctx, location: { directory } } as never, async () => {
        calls++;
        return JSON.stringify(summary);
      });
      if (useDefaultWriter) {
        delete dependencies.writeEntry;
        delete dependencies.hasEntry;
      }
      dependencies.delay = async () => {};
      const localCapture = createMemoryCapture(dependencies);
      const prompt = { sessionId, messageId: record.messageId, content: record.content, nowMs };
      const landed = await localCapture.onUserPrompt(prompt);
      const target = useDefaultWriter
        ? join(directory, "memory", dailyMemoryFile(directory, nowMs).split(/[\\/]/).at(-1)!)
        : dailyMemoryFile(directory, nowMs);
      // A real filesystem failure before extraction, not a throwing replacement reader.
      await mkdir(target, { recursive: true });
      try {
        for (let sweep = 0; sweep < CAPTURE_DEFAULT_MAX_RETRIES; sweep++) {
          const failed = await performCapture({ deps: dependencies, sessionId, nowMs, maxRetries: 1 });
          assert.deepEqual(failed.map(outcome => outcome.kind), ["failed"]);
          const pending = await localCapture.onUserPrompt(prompt);
          assert.equal(pending.captureAttempts, 0);
          assert.equal(pending.captured, 0);
          assert.equal(pending.writeStartedAt, undefined);
        }
        assert.equal(calls, 0, "failed target reads never invoke the model");
      } finally {
        await rm(target, { recursive: true, force: true });
      }
      const recovered = await localCapture.runSweep({ sessionId, nowMs });
      assert.deepEqual(recovered.map(outcome => outcome.kind), ["captured"]);
      assert.equal(calls, 1);
      assert.equal((await localCapture.onUserPrompt(prompt)).linkedMemoryId, captureEntryKey(landed));
      assert.equal((await readFile(target, "utf8")).split(captureEntryMarker(captureEntryKey(landed))).length - 1, 1);
    });
  }
  for (const phase of ["before", "after"] as const) {
    await check(`a skip deletion failure ${phase} commit retains extraction retries`, async () => {
      const directory = join(root, `skip-delete-${phase}`);
      await mkdir(directory, { recursive: true });
      const sessionId = `skip-delete-${phase}`;
      transcripts.set(sessionId, messages);
      const dependencies = createCaptureDependencies({ ...ctx, location: { directory } } as never, async () =>
        JSON.stringify({ summary: "", type: "skip", tags: [] }));
      dependencies.delay = async () => {};
      const localCapture = createMemoryCapture(dependencies);
      const prompt = { sessionId, messageId: record.messageId, content: record.content, nowMs };
      await localCapture.onUserPrompt(prompt);
      let failures = 0;
      captureDeleteFault = stage => {
        if (stage === phase) {
          failures++;
          throw new Error(`Test skip deletion ${phase} commit`);
        }
      };
      try {
        const failed = await performCapture({ deps: dependencies, sessionId, nowMs, maxRetries: 1 });
        assert.equal(failures, 1);
        assert.deepEqual(failed.map(outcome => outcome.kind), ["failed"]);
        assert.equal(failed[0]?.error, `Test skip deletion ${phase} commit`);
      } finally {
        captureDeleteFault = undefined;
      }
      const pending = await localCapture.onUserPrompt(prompt);
      assert.equal(pending.captureAttempts, 0);
      assert.equal(pending.captured, 0);
      await assert.rejects(readFile(dailyMemoryFile(directory, nowMs)), { code: "ENOENT" });
      const recovered = await localCapture.runSweep({ sessionId, nowMs });
      assert.deepEqual(recovered.map(outcome => outcome.kind), ["skipped"]);
      assert.deepEqual(await listPendingCapturePrompts({ workspaceDir: directory, maxRetries: 1 }), []);
    });
  }
  await check("real capture writer, provenance, source lines and project-scoped index", async () => {
    const landed = await dispatchInbox({ directory: workspaceDir, type: "session.inbox.enqueued", data: {
      sessionID: record.sessionId, inboxID: record.messageId,
      item: { type: "user", payload: { text: record.content }, delivery: "queue" },
    } });
    assert.ok(landed);
    const outcomes = await capture.runSweep({ sessionId: record.sessionId, nowMs });
    lifecycle.push(...outcomes);
    assert.deepEqual(outcomes.map(outcome => outcome.kind), ["captured"]);
    const stored = await land(record.sessionId, record.messageId);
    assert.equal(stored.captured, 1);
    assert.equal(stored.captureAttempts, 0);
    assert.equal(stored.linkedMemoryId, captureEntryKey(landed));
    assert.equal(stored.writeStartedAt, nowMs);
    assert.ok(stored.projectKey);
    const file = dailyMemoryFile(workspaceDir, nowMs);
    const content = await readFile(file, "utf8");
    assert.ok(content.includes(captureEntryMarker(captureEntryKey(landed))));
    assert.ok(content.includes(stored.projectKey!));
    assert.ok(content.includes("CAPTURE_FINAL"));
    const db = openIndexAt(join(root, "index.db"));
    assert.ok(db);
    try {
      const queued: string[] = [];
      const writer = createIndexWrites({ db, embedderId: "fts-only", workspaceDir,
        log: () => {}, queueEmbed: file => { queued.push(file); } });
      await writer.indexCapturedOutcomes(outcomes);
      assert.deepEqual(queued, [file]);
      const currentProject = projectSlug(workspaceDir);
      const hits = searchText({ db, query: "CAPTURE_FINAL", filters: { currentProjectOnly: true }, currentProject, limit: 8 });
      assert.ok(hits.length > 0);
      const lines = content.split("\n");
      for (const hit of hits) {
        assert.equal(hit.project, currentProject);
        assert.equal(hit.projectKey, stored.projectKey);
        assert.equal(hit.provenance?.originClass, "agent");
        assert.ok(hit.startLine > 0 && hit.endLine >= hit.startLine);
        assert.ok(lines.slice(hit.startLine - 1, hit.endLine).join("\n").includes("CAPTURE_FINAL"));
      }
      assert.deepEqual(searchText({ db, query: "CAPTURE_FINAL", filters: { currentProjectOnly: true },
        currentProject: projectSlug(join(root, "project-beta")), limit: 8 }), []);
    } finally {
      db.close();
    }
    const calls = modelCalls;
    assert.deepEqual(await capture.runSweep({ sessionId: record.sessionId, nowMs }), []);
    assert.equal(modelCalls, calls);
    assert.equal(await readFile(file, "utf8"), content);
  });
  await check("concurrent inbox redelivery keeps one original capture record", async () => {
    const entries = await Promise.all(Array.from({ length: 4 }, () => land("duplicate-landing", "duplicate-message")));
    assert.equal(new Set(entries.map(item => item.id)).size, 1);
    await deleteCapturePrompt(entries[0]!);
  });
  await check("landing retries only contention, once, and cancels its wait on shutdown", async () => {
    const { landCapturePrompt } = await import("../../plugin/src/capture-deps.js");
    const busy = new Error("file lock timeout for C:/isolated/.mem-plus-workspace");
    const controller = new AbortController();
    const calls: boolean[] = [];
    const handle = setTimeout(() => {}, 2000);
    try {
      await assert.rejects(landCapturePrompt(async retry => { calls.push(retry); throw busy; }, controller.signal, 0), busy);
      assert.deepEqual(calls, [false, true]);
      calls.length = 0;
      await assert.rejects(landCapturePrompt(async retry => { calls.push(retry); throw new Error("storage error"); }, controller.signal, 0), /storage error/);
      assert.deepEqual(calls, [false]);
      calls.length = 0;
      const pending = landCapturePrompt(async retry => { calls.push(retry); throw busy; }, controller.signal, 1000);
      await Bun.sleep(10);
      controller.abort();
      await assert.rejects(pending, busy);
      assert.deepEqual(calls, [false]);
    } finally { clearTimeout(handle); }
  });
  await check("startup retries only workspace lock failures and stops on shutdown", async () => {
    const dir = join(root, "startup-lock");
    const deps = createCaptureDependencies({ ...ctx, location: { directory: dir } } as never,
      async () => JSON.stringify({ summary: "A durable note.", type: "project", tags: [] }));
    const original = deps.writeEntry!;
    let locked = true;
    deps.writeEntry = async input => {
      if (locked) throw new Error("file lock timeout for C:/isolated/.mem-plus-workspace");
      await original(input);
    };
    const local = createMemoryCapture(deps);
    const target = { sessionId: "startup-locked", messageId: record.messageId, content: record.content, nowMs };
    transcripts.set(target.sessionId, messages);
    const pending = await local.onUserPrompt(target);
    const first = await local.runSweep({ sessionId: target.sessionId, nowMs });
    assert.equal(first[0]?.retryableWorkspaceLock, true);
    assert.equal((await local.onUserPrompt(target)).captureAttempts, 0);
    const signal = new AbortController();
    const canceled = retryStartupCaptureLocks({ outcomes: first, signal: signal.signal, delayMs: 1000, sweep: assert.fail });
    signal.abort();
    assert.equal(await canceled, undefined);
    locked = false;
    const sweep = async (ids: ReadonlySet<string>) => {
      assert.deepEqual([...ids], [pending.id]);
      return local.runSweep({ promptIds: ids, nowMs });
    };
    // Keep an active handle for the deliberately unref'ed retry timer.
    const handle = setTimeout(() => {}, 1000);
    try {
      const result = await retryStartupCaptureLocks({ outcomes: [...first, { kind: "failed", promptId: "other", error: "upstream" }],
        signal: new AbortController().signal, delayMs: 0, sweep });
      assert.deepEqual(result?.map(item => item.kind), ["captured"]);
      assert.equal((await local.onUserPrompt(target)).captured, 1);
    } finally { clearTimeout(handle); }
  });
  await check("host status survives without logging the response or changing models", async () => {
    const { completeThroughHost } = await import("../../plugin/src/llm.js");
    const logs: string[] = [];
    const model = { providerID: "test-provider", id: "test-model" };
    let requests = 0;
    const result = await completeThroughHost({ generate: { text: async ({ model: selected }) => {
      requests++;
      assert.deepEqual(selected, model);
      throw new Error("Upstream request failed", { cause: { statusCode: 503, responseBody: "PRIVATE_RESPONSE" } });
    } } } as never, { prompt: "fixture", purpose: "probe", model }, message => logs.push(message));
    assert.equal(requests, 1);
    assert.deepEqual(result, { text: null, reason: "Upstream request failed", statusCode: 503 });
    assert.match(logs.join("\n"), /HTTP 503/u);
    assert.doesNotMatch(logs.join("\n"), /PRIVATE_RESPONSE/u);
  });
  await check("pending prompt spends no retries and cannot borrow the next reply", async () => {
    await land("unanswered", record.messageId);
    const calls = modelCalls;
    const outcomes = await capture.runSweep({ sessionId: "unanswered", nowMs });
    lifecycle.push(...outcomes);
    assert.deepEqual(outcomes.map(outcome => outcome.kind), ["pending"]);
    assert.equal(modelCalls, calls);
    const [pending] = await listPendingCapturePrompts({ workspaceDir, sessionId: "unanswered", maxRetries: 3 });
    assert.equal(pending?.captureAttempts, 0);
    assert.equal(pending?.captured, 0);
    assert.equal(pending?.writeStartedAt, undefined, "unanswered prompts must not fix a write date");
  });
  await check("legacy synthetic landing cannot use a nearby user's answer", async () => {
    const landed = await land(record.sessionId, "synthetic");
    const file = dailyMemoryFile(workspaceDir, nowMs);
    const before = await readFile(file, "utf8");
    const calls = modelCalls;
    const outcomes = await capture.runSweep({ sessionId: record.sessionId, nowMs });
    assert.deepEqual(outcomes.map(outcome => outcome.kind), ["pending"]);
    assert.equal(modelCalls, calls);
    const [pending] = await listPendingCapturePrompts({ workspaceDir, sessionId: record.sessionId, maxRetries: 3 });
    assert.equal(pending?.captureAttempts, 0);
    assert.equal(pending?.captured, 0);
    assert.equal(await readFile(file, "utf8"), before);
    await deleteCapturePrompt(landed);
  });
  await check("skip remains a non-writing outcome", async () => {
    transcripts.set("skip", messages);
    await land("skip", record.messageId);
    const file = dailyMemoryFile(workspaceDir, nowMs);
    const before = await readFile(file, "utf8");
    modelReply = JSON.stringify({ summary: "", type: "skip", tags: [] });
    const outcomes = await capture.runSweep({ sessionId: "skip", nowMs });
    lifecycle.push(...outcomes);
    assert.deepEqual(outcomes.map(outcome => outcome.kind), ["skipped"]);
    assert.equal(await readFile(file, "utf8"), before);
    assert.deepEqual(await listPendingCapturePrompts({ workspaceDir, sessionId: "skip", maxRetries: 3 }), []);
  });
  await check("invalid output releases claim, preserves file and recovers on retry", async () => {
    transcripts.set("retry", messages);
    await land("retry", record.messageId);
    const file = dailyMemoryFile(workspaceDir, nowMs);
    const before = await readFile(file, "utf8");
    modelReply = summary.summary;
    const failed = await performCapture({ deps, sessionId: "retry", nowMs, maxRetries: 1 });
    lifecycle.push(...failed);
    assert.equal(failed[0]?.kind, "exhausted");
    assert.equal(failed[0]?.error, "Auto-capture extraction returned no parseable summary");
    const [pending] = await listPendingCapturePrompts({ workspaceDir, sessionId: "retry", maxRetries: 3 });
    assert.equal(pending?.captureAttempts, 1);
    assert.equal(pending?.captured, 0);
    assert.equal(await readFile(file, "utf8"), before);
    modelReply = JSON.stringify(summary);
    assert.deepEqual((await capture.runSweep({ sessionId: "retry", nowMs })).map(outcome => outcome.kind), ["captured"]);
    assert.equal((await land("retry", record.messageId)).captureAttempts, 1);
  });
  await check("startup and settled sweeps report every persistence outcome and error", () => {
    assert.deepEqual(lifecycle.map(outcome => outcome.kind), ["captured", "pending", "skipped", "exhausted"]);
    for (const source of ["startup", "settle"] as const) {
      const logs: { message: string; detail: unknown }[] = [];
      const log = (message: string, detail?: unknown) => { logs.push({ message, detail }); };
      logCaptureOutcomes(lifecycle, log, source);
      const label = source === "startup" ? "startup sweep" : "sweep";
      for (const outcome of lifecycle) {
        const line = logs.find(item => item.message.startsWith(`${label}: ${outcome.kind} ${outcome.promptId}`));
        assert.ok(line);
        if (outcome.kind === "captured") assert.ok(line.message.includes(outcome.relativePath!));
        if (outcome.kind === "exhausted") assert.equal(line.detail, outcome.error);
      }
      assert.equal(logs.at(-1)?.message,
        `${label}: processed 4 prompt(s) (captured=1, pending=1, skipped=1, exhausted=1)`);
      assert.ok(!JSON.stringify(logs).includes(summary.summary));
      logs.length = 0;
      logCaptureOutcomes([], log, source);
      assert.deepEqual(logs.map(item => item.message),
        [`${label}: no outcomes (no eligible prompts)`]);
    }
  });

  // Hold the first real extraction after its pending-list snapshot, then land
  // another completed turn. No clock sleeps or replacement capture writer.
  async function checkOverlappingSweeps(
    scenario: string,
    options: { sameSession?: boolean; otherProject?: boolean; failFirst?: boolean } = {},
  ) {
    const firstDir = join(root, `overlap-${scenario}-alpha`);
    const secondDir = options.otherProject ? join(root, `overlap-${scenario}-beta`) : firstDir;
    await mkdir(firstDir, { recursive: true });
    await mkdir(secondDir, { recursive: true });
    const firstSession = `overlap-${scenario}-first`;
    const secondSession = options.sameSession ? firstSession : `overlap-${scenario}-second`;
    const firstMessage = `${firstSession}-user`;
    const secondMessage = `${firstSession}-next-user`;
    const firstToken = `OVERLAP${scenario.replace(/[^a-z]/g, "")}FIRST`;
    const secondToken = `OVERLAP${scenario.replace(/[^a-z]/g, "")}SECOND`;
    const trace = (messageId: string, token: string): SessionMessageView[] => [
      { id: messageId, type: "user", text: "Fix overlapping capture sweeps." },
      { id: `${messageId}-reply`, type: "assistant", content: [{ type: "text", text: token }] },
    ];
    transcripts.set(firstSession, trace(firstMessage, firstToken));
    if (secondSession === firstSession) {
      transcripts.set(firstSession, [...trace(firstMessage, firstToken), ...trace(secondMessage, secondToken)]);
    } else {
      transcripts.set(secondSession, trace(secondMessage, secondToken));
    }
    let releaseFirst!: () => void;
    let markStarted!: () => void;
    const blocked = new Promise<void>(resolve => { releaseFirst = resolve; });
    const started = new Promise<void>(resolve => { markStarted = resolve; });
    let active = 0;
    let peak = 0;
    const calls = [0, 0];
    const makeCapture = (directory: string, token: string, ordinal: number) => {
      const host = { ...ctx, location: { directory }, generate: { text: async ({ prompt }: { prompt: string }) => {
        assert.ok(prompt.includes(token));
        active++;
        peak = Math.max(peak, active);
        calls[ordinal] = calls[ordinal]! + 1;
        try {
          if (ordinal === 0 && calls[ordinal] === 1) {
            markStarted();
            await blocked;
          }
          return { text: ordinal === 0 && options.failFirst ? summary.summary : JSON.stringify({
            ...summary, summary: `## Request\nFix overlapping capture sweeps.\n\n## Outcome\n${token}`,
          }) };
        } finally {
          active--;
        }
      } } };
      const dependencies = createCaptureDependencies(host as never, hostedComplete(host as never));
      dependencies.delay = async () => {};
      return createMemoryCapture(dependencies);
    };
    const firstCapture = makeCapture(firstDir, firstToken, 0);
    const secondCapture = makeCapture(secondDir, secondToken, 1);
    const firstPrompt = { sessionId: firstSession, messageId: firstMessage, content: record.content, nowMs };
    const secondPrompt = { sessionId: secondSession, messageId: secondMessage, content: record.content, nowMs };
    const firstRecord = await firstCapture.onUserPrompt(firstPrompt);
    const firstRun = firstCapture.runSweep({ sessionId: firstSession, nowMs });
    await started;
    let secondRecord: CapturePromptRecord;
    let results: CaptureOutcome[][];
    try {
      secondRecord = await secondCapture.onUserPrompt(secondPrompt);
      const secondRun = secondCapture.runSweep({ sessionId: secondSession, nowMs });
      const repeatedRun = secondCapture.runSweep({ sessionId: secondSession, nowMs });
      releaseFirst();
      results = await Promise.all([firstRun, secondRun, repeatedRun]);
    } finally {
      releaseFirst();
      await firstRun;
    }
    assert.deepEqual(results[0]!.map(outcome => outcome.kind), [options.failFirst ? "exhausted" : "captured"]);
    assert.deepEqual(results[1]!.map(outcome => outcome.kind), ["captured"], "overlapping trigger must drain its own pending turn");
    assert.deepEqual(results[2], [], "a queued repeat must not capture the same prompt twice");
    assert.equal(peak, 1, "capture model calls remain serialized");
    assert.deepEqual(calls, [options.failFirst ? CAPTURE_DEFAULT_MAX_RETRIES : 1, 1]);
    const storedFirst = await firstCapture.onUserPrompt(firstPrompt);
    const storedSecond = await secondCapture.onUserPrompt(secondPrompt);
    assert.equal(storedFirst.captureAttempts, options.failFirst ? CAPTURE_DEFAULT_MAX_RETRIES : 0);
    assert.equal(storedFirst.captured, options.failFirst ? 0 : 1);
    assert.equal(storedSecond.captureAttempts, 0);
    assert.equal(storedSecond.captured, 1);
    const secondFile = dailyMemoryFile(secondDir, nowMs);
    const secondText = await readFile(secondFile, "utf8");
    assert.equal(secondText.split(captureEntryMarker(captureEntryKey(secondRecord!))).length - 1, 1);
    if (!options.failFirst) {
      const firstText = await readFile(dailyMemoryFile(firstDir, nowMs), "utf8");
      assert.equal(firstText.split(captureEntryMarker(captureEntryKey(firstRecord))).length - 1, 1);
      if (options.otherProject) {
        assert.ok(!firstText.includes(secondToken));
        assert.ok(!secondText.includes(firstToken));
      }
    }
    const db = openIndexAt(join(root, `overlap-${scenario}.db`));
    assert.ok(db);
    try {
      for (const [index, directory] of [firstDir, secondDir].entries()) {
        const writer = createIndexWrites({ db, embedderId: "fts-only", workspaceDir: directory,
          log: () => {}, queueEmbed: () => {} });
        await writer.indexCapturedOutcomes(results[index]!);
      }
      const hits = searchText({ db, query: secondToken, filters: { currentProjectOnly: true },
        currentProject: projectSlug(secondDir), limit: 8 });
      assert.ok(hits.length > 0);
      for (const hit of hits) {
        assert.equal(hit.projectKey, storedSecond.projectKey);
        assert.equal(hit.provenance?.originClass, "agent");
        assert.ok(hit.startLine > 0 && hit.endLine >= hit.startLine);
        assert.ok(secondText.split("\n").slice(hit.startLine - 1, hit.endLine).join("\n").includes(secondToken));
      }
      if (options.otherProject) {
        assert.deepEqual(searchText({ db, query: secondToken, filters: { currentProjectOnly: true },
          currentProject: projectSlug(firstDir), limit: 8 }), []);
      }
    } finally {
      db.close();
    }
  }
  await check("overlapping sweeps retain a later prompt in the same session", () =>
    checkOverlappingSweeps("same-session", { sameSession: true }));
  await check("overlapping sweeps retain another session in the same project", () =>
    checkOverlappingSweeps("same-project"));
  await check("overlapping projects keep their own capture files and indexes", () =>
    checkOverlappingSweeps("other-project", { otherProject: true }));
  await check("an exhausted model call releases the next queued sweep", () =>
    checkOverlappingSweeps("exhausted", { otherProject: true, failFirst: true }));
  await check("a storage scan rejection cannot poison the next sweep", async () => {
    transcripts.set("after-storage-failure", messages);
    await land("after-storage-failure", record.messageId);
    failNextScan = true;
    const failed = capture.runSweep({ nowMs });
    const next = capture.runSweep({ sessionId: "after-storage-failure", nowMs });
    const [failure, recovered] = await Promise.allSettled([failed, next]);
    assert.equal(failure.status, "rejected");
    if (failure.status === "rejected") assert.match(String(failure.reason), /Test capture storage failure/);
    assert.equal(recovered.status, "fulfilled");
    if (recovered.status === "fulfilled") assert.deepEqual(recovered.value.map(outcome => outcome.kind), ["captured"]);
  });
  console.log(`capture contract: ${passed} checks passed`);
}

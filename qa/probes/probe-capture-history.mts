// bun qa/probes/probe-capture-history.mts
// Real capture claims, writers and sweeps; synthetic paged host history and model.
// Missing source identities are never repaired by time or equal prompt text.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

if (process.argv[2] !== "--child") {
  const scratch = path.join(tmpdir(), "opencode");
  await mkdir(scratch, { recursive: true });
  const root = await mkdtemp(path.join(scratch, "capture-history-"));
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
  const { createCaptureDependencies, hostedComplete, loadAssistantTurn, logCaptureOutcomes } = await import("../../plugin/src/capture-deps.js");
  const { recordCapturePrompt, listAllCapturePrompts } = await import("../../extensions/memory-core/src/capture/landing.js");
  const { performCapture, pauseDeletedCaptureSession } = await import("../../extensions/memory-core/src/capture/pipeline.js");
  const { memoryHomeDir } = await import("../../plugin/src/paths.js");
  const state = new Map<string, unknown>();
  configureMemoryCoreDreamingState(createStorageOpenKeyedStore({ storage: {
    get: async (key: string) => state.get(key),
    set: async (key: string, value: unknown) => { state.set(key, value); },
    remove: async (key: string) => { state.delete(key); },
    scan: async ({ prefix }: { prefix: string }) => ({ entries: [...state]
      .filter(([key]) => key.startsWith(prefix)).map(([key, value]) => ({ key, value })) }),
  } } as never), { writeWorkspaceDir: memoryHomeDir() });
  const workspace = path.join(root, "project");
  await mkdir(workspace, { recursive: true });
  const now = Date.now();
  let context: unknown[] = [];
  let contextOffline = false;
  const ctx = { location: { directory: workspace }, session: { context: async () => {
    if (contextOffline) throw new Error("controlled model context outage");
    return context;
  } } };
  let passed = 0, failed = 0, caseId = 0, modelCalls = 0;
  const user = (id: string) => ({ type: "user", id, text: "Repeated prompt text", time: { created: now } });
  const assistant = (id: string) => ({ type: "assistant", id, content: [{ type: "text", text: `FINAL_${id}` }] });
  const idle = { type: "idle", id: "terminal", outcome: "succeeded" };
  const record = (id: string, offset = 0) => recordCapturePrompt({ workspaceDir: workspace,
    sessionId: `history-case-${caseId}`, messageId: id, content: "Repeated prompt text", nowMs: now + offset });
  const build = (reader: Parameters<typeof createCaptureDependencies>[2]) => createCaptureDependencies(ctx as never, async () => {
    modelCalls++;
    return JSON.stringify({ type: "decision", summary: `CONTROLLED_SUMMARY_${caseId}_${modelCalls}`, tags: ["history"] });
  }, reader);
  const pending = async (id: string) => {
    const stored = (await listAllCapturePrompts()).find(row => row.id === id);
    assert.ok(stored); assert.equal(stored.captured, 0); assert.equal(stored.captureAttempts, 0);
  };
  async function check(name: string, task: () => Promise<void>) {
    state.clear(); context = []; contextOffline = false; modelCalls = 0; caseId++;
    try { await task(); passed++; console.log(`PASS ${name}`); }
    catch (error) { failed++; console.error(`FAIL ${name}: ${error}`); }
  }
  for (const reason of ["HTTP 503", "ECONNREFUSED"]) for (const recover of [true, false]) await check(`${reason} defers across sweeps, recovery=${recover}`, async () => {
    const wakes: [string, number][] = [];
    const row = await record("offline");
    context = [user("offline"), assistant("offline"), idle];
    const host = { ...ctx, generate: { text: async () => {
      modelCalls++;
      if (!recover || modelCalls < 3) {
        if (reason === "HTTP 503") throw new Error("temporary", { cause: { statusCode: 503 } });
        if (modelCalls === 1) throw new Error("ECONNREFUSED: Unable to connect. Is the computer able to access the url?");
        throw new Error("fetch failed", { cause: { code: "ECONNREFUSED" } });
      }
      return { text: JSON.stringify({ type: "decision", summary: "RESTORED_CAPTURE", tags: ["history"] }) };
    } } };
    const sweep = (nowMs: number) => performCapture({ nowMs, deps: {
      ...createCaptureDependencies(host as never, hostedComplete(host as never), async () => ({ data: [] })),
      scheduleModelLookup: (id, after) => wakes.push([id, after]),
      delay: async () => {},
    } });
    let clock = now;
    for (const attempt of [1, 2]) {
      const [result] = await sweep(clock);
      assert.equal(result?.kind, "failed"); assert.ok(result!.error!.startsWith(`${reason} retryAfter=`));
      const [stored] = await listAllCapturePrompts();
      assert.equal(stored!.id, row.id); assert.equal(stored!.captureAttempts, attempt); assert.equal(stored!.captured, 0);
      assert.ok(stored!.modelRetryAfter! >= clock + (attempt === 1 ? 180000 : 900000));
      clock = stored!.modelRetryAfter!;
      const expected = reason === "HTTP 503" ? [] : [[row.id, clock]];
      assert.deepEqual(wakes.splice(0), expected);
      assert.deepEqual(await sweep(clock - 1), []); assert.equal(modelCalls, attempt);
      assert.deepEqual(wakes.splice(0), expected);
    }
    assert.equal((await sweep(clock))[0]?.kind, recover ? "captured" : "exhausted");
    assert.deepEqual(await sweep(clock + 3600000), []); assert.equal(modelCalls, 3);
    assert.equal((await listAllCapturePrompts())[0]!.modelRetryAfter, undefined);
    assert.deepEqual(wakes, []);
  });
  for (const recover of [true, false]) await check(`502, 503 then missing pinned model preserves last attempt, recovery=${recover}`, async () => {
    await record("model-outage");
    context = [user("model-outage"), assistant("model-outage"), idle];
    const model = { providerID: "probe", id: "pinned" };
    const seen: unknown[] = [];
    const wakes: [string, number][] = [];
    const host = { ...ctx, generate: { text: async (request: { model: unknown }) => {
      seen.push(request.model);
      modelCalls++;
      if (modelCalls <= 2) throw Object.assign(new Error("temporary"), { statusCode: 501 + modelCalls });
      if (!recover || modelCalls === 3) throw new Error("Model not found: probe/pinned");
      return { text: JSON.stringify({ type: "decision", summary: "RESTORED_CAPTURE", tags: ["history"] }) };
    } } };
    const sweep = (nowMs: number) => performCapture({ nowMs, deps: {
      ...createCaptureDependencies(host as never, hostedComplete(host as never, model), async () => ({ data: [] })),
      scheduleModelLookup: (id, after) => wakes.push([id, after]),
      delay: async () => {},
    } });
    assert.match((await sweep(now))[0]!.error!, /HTTP 503/);
    assert.deepEqual(wakes, []);
    let clock = (await listAllCapturePrompts())[0]!.modelRetryAfter!;
    for (let i = 1; i <= (recover ? 1 : 2); i++) {
      const [outcome] = await sweep(clock);
      assert.equal(outcome?.kind, "failed");
      assert.match(outcome!.error!, /Model not found: probe\/pinned.*retryAfter=/);
      const [stored] = await listAllCapturePrompts();
      assert.equal(stored!.captureAttempts, 2);
      assert.equal(stored!.captured, 0);
      assert.ok(stored!.modelRetryAfter! >= clock + (i === 1 ? 180000 : 900000));
      clock = stored!.modelRetryAfter!;
      assert.deepEqual(wakes.splice(0), [[stored!.id, clock]]);
      assert.deepEqual(await sweep(clock - 1), []);
      assert.deepEqual(wakes.splice(0), [[stored!.id, clock]], "fresh sweep restores pending wake without generation");
    }
    assert.equal((await sweep(clock))[0]?.kind, recover ? "captured" : "exhausted");
    assert.deepEqual(await sweep(clock + 3600000), []);
    assert.equal(modelCalls, recover ? 4 : 5);
    assert.deepEqual(wakes, []);
    for (const ref of seen) assert.deepEqual(ref, model);
  });
  await check("refusal classification excludes HTTP errors and incidental mentions", async () => {
    for (const error of [new Error("provider reported ECONNREFUSED"),
      Object.assign(new Error("ECONNREFUSED: unavailable"), { cause: { statusCode: 403 } })]) {
      const host = { generate: { text: async () => { throw error; } } };
      await assert.rejects(hostedComplete(host as never)({ systemPrompt: "test", prompt: "test" }),
        (err: Error & { connectionRefused?: boolean }) => err.message === error.message && !err.connectionRefused);
    }
  });
  await check("model lookup grace excludes unrelated models and provider HTTP errors", async () => {
    const model = { providerID: "probe", id: "pinned" };
    for (const error of [new Error("Model not found: probe/other"),
      Object.assign(new Error("Model not found: probe/pinned"), { statusCode: 404 })]) {
      const host = { generate: { text: async () => { throw error; } } };
      const complete = hostedComplete(host as never, model);
      await assert.rejects(async () => complete({ systemPrompt: "test", prompt: "test" } as never),
        (err: Error & { modelNotFound?: boolean }) => err.message === error.message && !err.modelNotFound);
    }
  });
  await check("missing durable anchor reports failure without borrowing equal text or consuming retries", async () => {
    const missing = await record("missing");
    context = [user("different-user"), assistant("different-answer"), idle];
    const outcomes = await performCapture({ deps: build(async () => ({ data: context.toReversed() })) });
    assert.equal(outcomes[0]?.kind, "failed");
    assert.match(outcomes[0]!.error!, /CAPTURE_PROMPT_NOT_FOUND/);
    assert.equal(modelCalls, 0); await pending(missing.id);
    const logged: string[] = [];
    logCaptureOutcomes(outcomes, (message, detail) => logged.push(`${message} ${detail ?? ""}`), "startup");
    assert.ok(logged.some(line => line.includes("CAPTURE_PROMPT_NOT_FOUND")));
  });
  await check("history request failure remains retryable and does not expose provider details", async () => {
    const missing = await record("outage");
    const outcomes = await performCapture({ deps: build(async () => { throw new Error("PRIVATE_PROVIDER_SENTINEL"); }) });
    assert.equal(outcomes[0]?.kind, "failed");
    assert.match(outcomes[0]!.error!, /CAPTURE_HISTORY_UNAVAILABLE/);
    assert.ok(!outcomes[0]!.error!.includes("PRIVATE_PROVIDER_SENTINEL"));
    assert.equal(modelCalls, 0); await pending(missing.id);
  });
  await check("cursor cycle is a visible incomplete read, not proof of missing source", async () => {
    const missing = await record("cursor");
    const outcomes = await performCapture({ deps: build(async () => ({ data: [], cursor: { next: "repeat" } })) });
    assert.equal(outcomes[0]?.kind, "failed");
    assert.match(outcomes[0]!.error!, /CAPTURE_HISTORY_CURSOR_CYCLE/);
    assert.equal(modelCalls, 0); await pending(missing.id);
  });
  await check("anchored streaming reply remains ordinary pending without a failed extraction", async () => {
    const active = await record("streaming");
    context = [user("streaming"), assistant("partial")];
    const outcomes = await performCapture({ deps: build(async () => ({ data: context.toReversed() })) });
    assert.equal(outcomes[0]?.kind, "pending"); assert.equal(outcomes[0]?.error, undefined);
    assert.equal(modelCalls, 0); await pending(active.id);
  });
  await check("three missing prompts share one paged scan and do not block a valid prompt", async () => {
    for (let n = 0; n < 3; n++) await record(`absent-${n}`, n);
    const valid = await record("latest", 3);
    context = [user("latest"), assistant("latest"), idle];
    let pages = 0;
    const deps = build(async (_sid, cursor) => {
      pages++;
      return cursor ? { data: [user("unrelated")] } : { data: context.toReversed(), cursor: { next: "older" } };
    });
    const outcomes = await performCapture({ deps });
    assert.equal(pages, 2, "one scan, not one full transcript per missing prompt");
    assert.equal(outcomes.filter(row => row.kind === "failed").length, 3);
    assert.equal(outcomes.find(row => row.promptId === valid.id)?.kind, "captured");
    assert.equal(modelCalls, 1);
  });
  await check("completed target survives an older page failure within the shared scan", async () => {
    const old = await record("older-missing");
    const valid = await record("available", 1);
    let pages = 0;
    const outcomes = await performCapture({ deps: build(async (_sid, cursor) => {
      pages++;
      if (cursor) throw new Error("older page unavailable");
      return { data: [idle, assistant("available"), user("available")], cursor: { next: "older" } };
    }) });
    assert.equal(pages, 2);
    assert.equal(outcomes.find(row => row.promptId === old.id)?.kind, "failed");
    assert.equal(outcomes.find(row => row.promptId === valid.id)?.kind, "captured");
    assert.equal(modelCalls, 1); await pending(old.id);
  });
  await check("next sweep discards missing-source results and captures a restored source once", async () => {
    const old = await record("restored");
    let history: unknown[] = [];
    let pages = 0;
    const deps = build(async () => { pages++; return { data: history.toReversed() }; });
    const first = await performCapture({ deps });
    assert.equal(first[0]?.kind, "failed"); await pending(old.id);
    history = [user("restored"), assistant("restored"), idle];
    const second = await performCapture({ deps });
    assert.equal(second[0]?.kind, "captured"); assert.equal(modelCalls, 1);
    assert.equal(pages, 2); assert.deepEqual(await performCapture({ deps }), []);
  });
  await check("repeated history gaps survive reader recreation, spare new turns and recover once due", async () => {
    const old = await record("old-gap");
    let pages = 0;
    const reader = async () => { pages++; return { data: [] }; };
    for (const offset of [0, 1]) {
      const result = await performCapture({ deps: build(reader), nowMs: now + offset });
      assert.equal(result[0]?.kind, "failed");
    }
    const fresh = await record("new-turn", 2);
    context = [user("new-turn"), assistant("new-turn"), idle];
    const result = await performCapture({ deps: build(reader), nowMs: now + 3 });
    assert.equal(result.find(o => o.promptId === fresh.id)?.kind, "captured");
    assert.equal(pages, 2); await pending(old.id);
    const due = (await listAllCapturePrompts()).find(row => row.id === old.id)!.historyRetry!.after;
    assert.ok(due > now + 3 && due <= now + 300001);
    context = [user("old-gap"), assistant("recovered"), idle];
    assert.equal((await performCapture({ deps: build(reader), nowMs: due }))[0]?.kind, "captured");
    assert.deepEqual(await performCapture({ deps: build(reader), nowMs: due + 1 }), []);
    assert.equal(modelCalls, 2);
  });
  await check("deleted session pauses only local pending rows and requires exact snapshot restoration", async () => {
    const old = await record("deleted");
    assert.equal(await pauseDeletedCaptureSession(path.join(root, "other"), old.sessionId), 0);
    assert.equal(await pauseDeletedCaptureSession(workspace, "another-session"), 0);
    assert.equal(await pauseDeletedCaptureSession(workspace, old.sessionId), 1);
    assert.equal(await pauseDeletedCaptureSession(workspace, old.sessionId), 0);
    assert.equal((await record("deleted")).id, old.id);
    await pending(old.id);
    const deps = build(async () => { throw new Error("unexpected source read"); });
    assert.deepEqual(await performCapture({ deps, nowMs: now + 86400000 }), []);
    const { writeSessionSnapshot } = await import("../../plugin/src/snapshot.js");
    const host = { ...ctx, session: { ...ctx.session, get: async () => ({ id: old.sessionId,
      location: ctx.location, time: { created: now, updated: now } }) } };
    for (const id of ["different-id", old.messageId]) {
      const snapshot = await writeSessionSnapshot(host as never, old.sessionId, async () => ({
        data: [idle, assistant("recovered"), user(id)],
      }));
      const results = await performCapture({ deps: { ...deps, restoredTurn: snapshot?.restoredTurn } });
      if (id === old.messageId) assert.equal(results[0]?.kind, "captured");
      else assert.deepEqual(results, []);
    }
    assert.equal(await pauseDeletedCaptureSession(workspace, old.sessionId), 0);
    assert.equal(modelCalls, 1);
    assert.equal((await listAllCapturePrompts())[0]?.historyRetry, undefined);
  });
  for (const reason of ["session", "message"]) {
    await check(`repeated missing ${reason} parks across sweeps and exact snapshot recovers once`, async () => {
      const old = await record("missing-source");
      let reads = 0, clock = now;
      const reader = async (sessionID: string) => {
        reads++;
        if (reason === "session") throw { _tag: "SessionNotFoundError", sessionID, message: "private" };
        return { data: [] };
      };
      for (let i = 0; i < 3; i++) {
        const [result] = await performCapture({ deps: build(reader), nowMs: clock });
        assert.match(result!.error!, reason === "session" ? /CAPTURE_SESSION_NOT_FOUND/ : /CAPTURE_PROMPT_NOT_FOUND/);
        if (i === 0 && reason === "session") {
          assert.match(result!.error!, /retryAfter=/);
          assert.deepEqual(await performCapture({ deps: build(reader), nowMs: clock + 9000 }), []);
          assert.equal(reads, 1);
        }
        if (i === 2) assert.match(result!.error!, /historyPaused/);
        clock = (await listAllCapturePrompts())[0]!.historyRetry!.after + 1;
      }
      await pending(old.id);
      assert.deepEqual(await performCapture({ deps: build(reader), nowMs: clock + 86400000 }), []);
      assert.equal(reads, 3); assert.equal(modelCalls, 0);
      const { writeSessionSnapshot } = await import("../../plugin/src/snapshot.js");
      const host = { ...ctx, session: { ...ctx.session, get: async () => ({ id: old.sessionId,
        location: ctx.location, time: { created: now, updated: now } }) } };
      const snapshot = await writeSessionSnapshot(host as never, old.sessionId, async () => ({
        data: [idle, assistant("recovered"), user(old.messageId)],
      }));
      const deps = { ...build(reader), restoredTurn: snapshot?.restoredTurn };
      assert.equal((await performCapture({ deps }))[0]?.kind, "captured");
      assert.deepEqual(await performCapture({ deps }), []);
      assert.equal(reads, 3); assert.equal(modelCalls, 1);
      assert.equal((await listAllCapturePrompts())[0]?.historyRetry, undefined);
    });
  }
  await check("partial failures and unrelated session errors break the missing-source streak", async () => {
    await record("intermittent");
    let clock = now;
    for (const kind of ["missing", "missing", "offline", "cycle", "other", "missing", "missing"]) {
      const [result] = await performCapture({ nowMs: clock, deps: build(async () => {
        if (kind === "offline") throw new Error("404 SessionNotFoundError");
        if (kind === "other") throw { _tag: "SessionNotFoundError", sessionID: "different" };
        return { data: [], cursor: kind === "cycle" ? { next: "loop" } : undefined };
      }) });
      assert.equal(result?.kind, "failed");
      assert.doesNotMatch(result!.error!, /historyPaused|CAPTURE_SESSION_NOT_FOUND/);
      clock = (await listAllCapturePrompts())[0]!.historyRetry!.after + 1;
    }
    context = [user("intermittent"), assistant("ok"), idle];
    assert.equal((await performCapture({ deps: build(async () => ({ data: [] })), nowMs: clock }))[0]?.kind, "captured");
  });
  await check("a complete snapshot bypasses backoff only for the exact settled turn", async () => {
    const { writeSessionSnapshot } = await import("../../plugin/src/snapshot.js");
    const old = await record("exact");
    let pages = 0;
    const deps = build(async () => { pages++; throw new Error("offline"); });
    for (const offset of [0, 1]) await performCapture({ deps, nowMs: now + offset });
    const host = { ...ctx, session: { ...ctx.session, get: async () => ({ id: old.sessionId,
      location: ctx.location, time: { created: now, updated: now } }) } };
    const collision = await writeSessionSnapshot(host as never, old.sessionId, async () => ({
      data: [idle, assistant("exact"), user("exact")],
    }));
    assert.equal(collision?.restoredTurn?.(old), undefined);
    const streaming = await record("next", 1);
    const result = await writeSessionSnapshot(host as never, old.sessionId, async () => ({
      data: [assistant("streaming"), user("next"), idle, assistant("exact-reply"), user("exact")],
    }));
    const read = result?.restoredTurn;
    assert.ok(read);
    assert.equal(read({ ...old, workspaceDir: root }), undefined);
    assert.equal(read({ ...old, sessionId: "other" }), undefined);
    assert.equal(read(streaming), undefined);
    const { deleteCapturePrompt } = await import("../../extensions/memory-core/src/capture/landing.js");
    await deleteCapturePrompt(streaming);
    assert.deepEqual(read(old)?.textResponses, ["FINAL_exact-reply"]);
    const sweep = { deps: { ...deps, restoredTurn: read }, nowMs: now + 2 };
    assert.equal((await performCapture(sweep))[0]?.kind, "captured");
    assert.deepEqual(await performCapture(sweep), []);
    assert.equal(modelCalls, 1); assert.equal(pages, 2);
    assert.equal((await listAllCapturePrompts())[0]?.historyRetry, undefined);
  });
  await check("equal message IDs in different sessions keep separate history scans", async () => {
    for (const sessionId of ["history-session-a", "history-session-b"]) {
      await recordCapturePrompt({ workspaceDir: workspace, sessionId, messageId: "same-id",
        content: "Repeated prompt text", nowMs: now });
    }
    const pages = new Map<string, number>();
    const outcomes = await performCapture({ deps: build(async (sessionId) => {
      pages.set(sessionId, (pages.get(sessionId) ?? 0) + 1);
      return { data: [idle, assistant(sessionId), user("same-id")] };
    }) });
    assert.equal(outcomes.filter(row => row.kind === "captured").length, 2);
    assert.deepEqual([...pages.values()], [1, 1]); assert.equal(modelCalls, 2);
  });
  await check("context outage can recover from durable history with an idle marker", async () => {
    await record("durable"); contextOffline = true;
    const outcomes = await performCapture({ deps: build(async () => ({ data: [idle, assistant("durable"), user("durable")] })) });
    assert.equal(outcomes[0]?.kind, "captured"); assert.equal(modelCalls, 1);
  });
  await check("complete context does not request durable history", async () => {
    await record("in-context"); context = [user("in-context"), assistant("in-context"), idle];
    let pages = 0;
    const outcomes = await performCapture({ deps: build(async () => { pages++; throw new Error("unused history"); }) });
    assert.equal(outcomes[0]?.kind, "captured"); assert.equal(pages, 0); assert.equal(modelCalls, 1);
  });
  await check("steered user boundary preserves the first prompt's own response slice", async () => {
    const first = await record("steered-first");
    const history = [user("steered-first"), assistant("first-own-answer"), user("steering"), assistant("second-answer"), idle];
    const turn = await loadAssistantTurn(ctx as never, first, async () => ({ data: history.toReversed() }));
    assert.deepEqual(turn?.textResponses, ["FINAL_first-own-answer"]);
  });
  console.log(`capture history: ${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
}

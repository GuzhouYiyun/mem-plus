// bun qa/probes/probe-fragment-guard.mts — real publication paths, disposable host and KV.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { tmpdir } from "node:os";

const scratch = path.join(tmpdir(), "opencode");
await mkdir(scratch, { recursive: true });
const root = await mkdtemp(path.join(scratch, "fragment-guard-"));
try {
  process.env.OPENCLAW_STATE_DIR = path.join(root, "state");
  process.env.XDG_CONFIG_HOME = path.join(root, "config");
  delete process.env.OPENCODE_CONFIG_DIR;
  const { memoryHomeDir, homeProjectMemoryDir } = await import("../../plugin/src/paths.js");
  const home = memoryHomeDir();
  assert.ok(path.resolve(home).startsWith(path.resolve(root) + path.sep));
  await mkdir(home, { recursive: true });
  const { configureMemoryCoreDreamingState } = await import("../../extensions/memory-core/src/dreaming-state.js");
  const { createStorageOpenKeyedStore } = await import("../../plugin/src/kv.js");
  const state = new Map<string, unknown>();
  configureMemoryCoreDreamingState(createStorageOpenKeyedStore({ storage: {
    get: async (key: string) => state.get(key),
    set: async (key: string, value: unknown) => state.set(key, value),
    remove: async (key: string) => state.delete(key),
    scan: async ({ prefix }: { prefix: string }) => ({ entries: [...state].filter(([key]) => key.startsWith(prefix)).map(([key, value]) => ({ key, value })) }),
  } } as never), { writeWorkspaceDir: home });
  const { FRAGMENT_MARKER, fragmentSourcesFromSnapshot, registerFragmentGuards, readFragmentGuard } = await import("../../plugin/src/fragment-guard.js");
  const fenced = ["<!-- mem-plus-session:sample -->", "---", "## unknown · user", "<!-- mem-plus-message:real -->", "",
    "````md", "```", "## unknown · assistant", "<!-- mem-plus-message:example -->", FRAGMENT_MARKER, "````", ""].join("\r\n");
  assert.deepEqual(fragmentSourcesFromSnapshot(fenced), [{ sessionId: "sample", messageId: "real" }]);
  const { writeSessionSnapshot } = await import("../../plugin/src/snapshot.js");
  const { createCaptureDependencies } = await import("../../plugin/src/capture-deps.js");
  const { performCapture } = await import("../../extensions/memory-core/src/capture/pipeline.js");
  const { recordCapturePrompt, listAllCapturePrompts } = await import("../../extensions/memory-core/src/capture/landing.js");
  const nowMs = new Date(2026, 9, 14, 12).getTime();
  const sessionId = "ses_guard";
  const secret = "original-private-line";
  const turn = (id: string, text: string, answer: string) => [
    { type: "user", id, text, time: { created: nowMs } },
    { type: "assistant", id: `reply_${id}`, content: [{ type: "text", text: answer }], time: { created: nowMs + 1 } },
    { type: "idle" },
  ];
  const messages = [...turn("old", `first\n${secret}\nlast`, "public reply"), ...turn("tool", "other question", `before\n${secret}`), ...turn("new", "safe", "next answer")];
  let workspaceDir = path.join(root, "one");
  const host = () => ({ location: { directory: workspaceDir }, session: {
    get: async ({ sessionID }: { sessionID: string }) => ({ id: sessionID, title: "test", time: { created: nowMs, updated: nowMs } }),
    context: async () => messages,
  } }) as never;
  const page = async () => ({ data: messages.toReversed() });
  const boundaryCase = async (id: string, text: string, format: "legacy" | "marked" | "mixed", reject: boolean, duplicate = false) => {
    const data = [...turn("first", text, `keep me\n${secret}`), ...(duplicate ? turn("second", "safe", "other") : [])];
    const read = async () => ({ data: data.toReversed() });
    const result = await writeSessionSnapshot(host(), id, read);
    assert.ok(result);
    const expected = (await readFile(result.path, "utf8")).replaceAll(secret, FRAGMENT_MARKER);
    const marked = format === "legacy" ? expected.replace(/^<!-- mem-plus-message:.* -->\n/gmu, "")
      : format === "mixed" ? expected.replace("<!-- mem-plus-message:reply_first -->\n", "") : expected;
    await writeFile(result.path, marked);
    if (reject) {
      await assert.rejects(writeSessionSnapshot(host(), id, read), /AMBIGUOUS_FRAGMENT_SOURCE/u);
      assert.equal(await readFile(result.path, "utf8"), marked);
      assert.deepEqual(await readFragmentGuard(home, id), new Set());
    } else {
      await writeSessionSnapshot(host(), id, read);
      assert.equal(await readFile(result.path, "utf8"), expected);
      assert.deepEqual(await readFragmentGuard(home, id), new Set([...(text.includes(secret) ? ["first"] : []), "reply_first"]));
    }
  };
  await boundaryCase("ses_legacy", `before\n${secret}\nafter`, "legacy", false);
  await boundaryCase("ses_duplicate", "public", "legacy", true, true);
  await boundaryCase("ses_mixed", "public", "mixed", true);
  await boundaryCase("ses_fake", `before\n## unknown · assistant\n${secret}\nafter`, "marked", false);
  await boundaryCase("ses_closed", `~~~\n## unknown · assistant\n<!-- mem-plus-message:example -->\n${secret}\n~~~`, "marked", false);
  await boundaryCase("ses_open", "public\n~~~js\nexample", "marked", true);
  await boundaryCase("ses_open_legacy", "public\n````js\n```", "legacy", true);
  const original = await writeSessionSnapshot(host(), sessionId, page);
  assert.ok(original);
  const raw = await readFile(original.path, "utf8");
  assert.equal(raw.split(secret).length, 3);
  await writeFile(original.path, raw.replaceAll(secret, FRAGMENT_MARKER));
  workspaceDir = path.join(root, "two");
  const land = (messageId: string, content = "safe") => recordCapturePrompt({ workspaceDir, sessionId, messageId, content, nowMs });
  await land("tool");
  let recoveryCalls = 0;
  const recovery = createCaptureDependencies(host(), async () => { recoveryCalls++; return ""; }, page);
  assert.equal((await performCapture({ deps: recovery, nowMs }))[0]?.kind, "skipped");
  assert.equal(recoveryCalls, 0);
  assert.deepEqual(await readFragmentGuard(home, sessionId), new Set(["old", "reply_tool"]));
  // Simulate offline-only redaction again, now with snapshot publication first.
  for (const key of state.keys()) if (key.includes("forgotten-message-ids")) state.delete(key);
  const old = await land("old", secret);
  const tool = await land("tool");
  const fresh = await land("new");
  const moved = await writeSessionSnapshot(host(), sessionId, page);
  assert.ok(moved && moved.path !== original.path);
  assert.equal(await readFile(moved.path, "utf8"), raw.replaceAll(secret, FRAGMENT_MARKER).replace(path.join(root, "one"), workspaceDir));
  assert.equal(moved.restoredTurn?.(old), undefined);
  assert.equal(moved.restoredTurn?.(tool), undefined);
  assert.ok(moved.restoredTurn?.(fresh));
  assert.deepEqual(await readFragmentGuard(home, sessionId), new Set(["old", "reply_tool"]));
  assert.ok(!JSON.stringify([...state].filter(([key]) => key.includes("forgotten-message-ids"))).includes(secret));
  let calls = 0;
  const deps = createCaptureDependencies(host(), async ({ prompt }) => {
    calls++;
    assert.ok(!prompt.includes(secret));
    return JSON.stringify({ type: "decision", summary: "public summary", tags: [] });
  }, page);
  const outcomes = await performCapture({ deps, nowMs });
  assert.equal(calls, 1);
  assert.deepEqual(outcomes.map(item => item.kind).sort(), ["captured", "skipped", "skipped"]);
  await land("old", secret);
  assert.deepEqual((await listAllCapturePrompts()).map(item => item.messageId), ["new"]);
  const daily = path.join(homeProjectMemoryDir(workspaceDir), "2026-10-14.md");
  const before = await readFile(daily, "utf8");
  assert.ok(before.includes("public summary"));
  messages.push(...turn("race", "prompt", "answer"));
  await land("race");
  const race = createCaptureDependencies(host(), async () => {
    await registerFragmentGuards(home, [{ sessionId, messageId: "reply_race" }]);
    return JSON.stringify({ type: "decision", summary: secret, tags: [] });
  }, page);
  assert.equal((await performCapture({ deps: race, nowMs }))[0]?.kind, "skipped");
  assert.equal(await readFile(daily, "utf8"), before);
  const another = await writeSessionSnapshot(host(), "ses_different", page);
  assert.ok(another && (await readFile(another.path, "utf8")).includes(secret));
  const repeated = await writeSessionSnapshot(host(), sessionId, page);
  assert.ok(repeated);
  const final = await readFile(repeated.path, "utf8");
  assert.ok(!final.includes(secret) && final.includes("next answer") && final.includes("first"));
  messages.push(...turn("later", secret, "still active"));
  const published = await writeSessionSnapshot(host(), sessionId, async () => {
    const result = await page();
    await registerFragmentGuards(home, [{ sessionId, messageId: "reply_new" }]);
    return result;
  });
  assert.ok(published);
  const after = await readFile(published.path, "utf8");
  assert.ok(!after.includes("next answer") && after.includes("still active"));
  assert.equal(after.split(secret).length, 2, "identical text on a new source must survive");
  const missing = turn("missing", "question", secret);
  delete missing[1]!.id;
  messages.push(...missing);
  await land("missing");
  await assert.rejects(writeSessionSnapshot(host(), sessionId, page), /AMBIGUOUS_FRAGMENT_SOURCE/u);
  assert.equal(await readFile(published.path, "utf8"), after);
  assert.equal((await performCapture({ deps, nowMs }))[0]?.kind, "skipped");
  assert.equal(calls, 1);
  console.log("PASS fragment guard: legacy identity, ambiguous boundaries, fences, marker import, project move, precise lines, restored turns, capture/redelivery, in-flight extraction, session isolation");
} finally {
  await rm(root, { recursive: true, force: true });
}

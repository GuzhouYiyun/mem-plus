// bun qa/probes/probe-memory-source-boundaries.mts
// Exercise the public memory_get reader with renderer output and isolated files.
// Host messages and provenance storage are controlled; no live service is used.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { configureMemoryCoreDreamingState } from "../../extensions/memory-core/src/dreaming-state.js";
import { createStorageOpenKeyedStore } from "../../plugin/src/kv.js";
import { openIndexAt } from "../../plugin/src/memory-index.js";
import { buildMemoryTools, type MemoryTool, type RetrievalDeps } from "../../plugin/src/memory-tools.js";
import { memoryHomeDir } from "../../plugin/src/paths.js";
import { renderSessionSnapshot } from "../../plugin/src/snapshot.js";
import type { PluginContext } from "../../plugin/src/opencode.js";

const scratch = process.platform === "win32" ? path.join(tmpdir(), "opencode") : tmpdir();
await mkdir(scratch, { recursive: true });
const root = await mkdtemp(path.join(scratch, "memory-source-boundaries-"));
const previousXdg = process.env.XDG_CONFIG_HOME;
process.env.XDG_CONFIG_HOME = path.join(root, "config");
const state = new Map<string, unknown>();
configureMemoryCoreDreamingState(createStorageOpenKeyedStore({ storage: {
  get: async (key: string) => state.get(key),
  set: async (key: string, value: unknown) => { state.set(key, value); },
  remove: async (key: string) => { state.delete(key); },
  scan: async ({ prefix }: { prefix: string }) => ({
    entries: [...state].filter(([key]) => key.startsWith(prefix)).map(([key, value]) => ({ key, value })),
  }),
} } as unknown as PluginContext));
const home = memoryHomeDir();
await mkdir(home, { recursive: true });
const db = openIndexAt(path.join(root, "index.db"));
assert.ok(db);
const now = Date.UTC(2026, 11, 6, 12);
const sessionID = "ses_source_boundaries";
let hostMessages: readonly unknown[] = [];
let hostReads = 0;
const deps: RetrievalDeps = { db, workspaceDir: root, model: "probe", log: () => {},
  service: { embed: async () => { throw new Error("Source inspection must never embed"); } } as unknown as RetrievalDeps["service"],
  readSession: async id => { assert.equal(id, sessionID); hostReads++; return hostMessages; } };
const getTool = buildMemoryTools(deps).tools.find(tool => tool.name === "memory_get")!;
type Input = Parameters<MemoryTool["execute"]>[0];
type ToolContext = Parameters<MemoryTool["execute"]>[1];
const context: ToolContext = {
  sessionID: sessionID as ToolContext["sessionID"], agent: "probe" as ToolContext["agent"],
  messageID: "msg_probe" as ToolContext["messageID"], id: "call_probe" as ToolContext["id"],
  signal: new AbortController().signal, progress: async () => {},
};
async function inspect(relativePath: string, from: number, lines = 1) {
  const result = await getTool.execute({ path: relativePath, source: true, from, lines } as Input, context);
  assert.ok(typeof result.content === "string");
  return { content: result.content, source: (result.metadata as any).source };
}
async function put(relativePath: string, content: string) {
  const filename = path.join(home, relativePath);
  await mkdir(path.dirname(filename), { recursive: true });
  await writeFile(filename, content);
}
let passed = 0;
const failures: { name: string; error: string }[] = [];
async function check(name: string, run: () => Promise<void>) {
  try { await run(); passed++; console.log(`PASS ${name}`); }
  catch (error) { failures.push({ name, error: String(error) }); console.log(`FAIL ${name}: ${error}`); }
}
const pathA = "memory/project-a--aaaaaa/2026-12-05.md";
const pathB = "memory/project-b--bbbbbb/2026-12-06.md";
const markerA = `<!-- openclaw-memory-promotion:memory:${pathA}:1:1 -->`;
const markerB = `<!-- openclaw-memory-promotion:memory:${pathB}:1:1 -->`;
const promoted = ["# Memory", "## Consolidated", markerA, "- Project A.", markerB, "- Project B."].join("\n");
const references = async (content: string, from: number, lines = 1) => {
  await put("MEMORY.md", content);
  const result = await inspect("MEMORY.md", from, lines);
  return result.source.references.map((reference: any) => reference.path);
};
try {
  await put(pathA, "Project A source.");
  await put(pathB, "Project B source.");
  await check("a page beginning at promotion B never borrows promotion A", async () => {
    assert.deepEqual(await references(promoted, 5, 2), [pathB]);
  });
  await check("a promotion marker alone never borrows the preceding entry", async () => {
    assert.deepEqual(await references(promoted, 5), [pathB]);
  });
  await check("a page beginning at a section heading never borrows the preceding entry", async () => {
    assert.deepEqual(await references(`${promoted}\n## Next section\n- Independent note.`, 7, 2), []);
  });
  await check("promotion body pagination retains its own preceding marker", async () => {
    assert.deepEqual(await references(promoted, 6), [pathB]);
  });
  await check("an explicit range spanning two promotions retains both declarations", async () => {
    assert.deepEqual(await references(promoted, 3, 4), [pathA, pathB]);
  });
  await check("a closing promotion boundary never borrows the preceding entry", async () => {
    assert.deepEqual(await references(`${promoted}\n<!-- /openclaw-memory-promotion -->\n- Outside the block.`, 7, 2), []);
  });
  await check("a body after a closing boundary never borrows the closed entry", async () => {
    assert.deepEqual(await references(`${promoted}\n<!-- /openclaw-memory-promotion -->\n- Outside the block.`, 8), []);
  });
  await check("an empty page never borrows promotion references", async () => {
    assert.deepEqual(await references(promoted, 7), []);
  });
  await check("a new section body remains separate from earlier promotions", async () => {
    assert.deepEqual(await references(`${promoted}\n## Next section\n- Independent note.`, 8), []);
  });
  await check("the selected entry still deduplicates its own Source declaration", async () => {
    assert.deepEqual(await references(`${promoted} Source: ${pathB}#L1-L1`, 5, 2), [pathB]);
  });

  const fakeHeading = `## ${new Date(now).toISOString()} · user`;
  const examples = [
    ["backtick fence", `\`\`\`markdown\n${fakeHeading}\n\nQuoted transcript.\n\`\`\``],
    ["tilde fence", `~~~~markdown\n${fakeHeading}\n\n\`\`\`\nQuoted transcript.\n\`\`\`\n~~~~`],
    ["long backtick fence", `\`\`\`\`markdown\n${fakeHeading}\n\n\`\`\`\nQuoted transcript.\n\`\`\`\n\`\`\`\``],
    ["blockquote", `> ${fakeHeading}\n>\n> Quoted transcript.`],
    ["list item", `- Transcript example:\n\n  ${fakeHeading}\n\n  Quoted transcript.`],
    ["indented code", `    ${fakeHeading}\n\n    Quoted transcript.`],
    ["HTML pre block", `<pre>\n${fakeHeading}\n\nQuoted transcript.\n</pre>`],
  ];
  for (const [name, example] of examples) {
    await check(`${name} cannot turn following assistant prose into a user source`, async () => {
      const answer = `Before example.\n\n${example}\n\nAfter example belongs to assistant.`;
      hostMessages = [
        { id: "msg_user", type: "user", time: { created: now }, text: "Original user question." },
        { id: "msg_assistant", type: "assistant", time: { created: now + 1 }, content: [{ type: "text", text: answer }] },
      ];
      const snapshot = renderSessionSnapshot({ session: { id: sessionID }, messages: hostMessages, workspaceDir: root });
      const relativePath = "memory/snapshot.md";
      await put(relativePath, snapshot);
      const line = snapshot.split("\n").indexOf("After example belongs to assistant.") + 1;
      assert.ok(line > 0);
      const result = await inspect(relativePath, line);
      assert.equal(result.source.history.messages.length, 1);
      const message = result.source.history.messages[0];
      assert.equal(message.messageID, "msg_assistant");
      assert.equal(message.matchedBy, "message-id");
      assert.equal(message.role, "assistant");
      assert.equal(message.status, "available");
      assert.equal(message.text, answer);
      assert.equal(await readFile(path.join(home, relativePath), "utf8"), snapshot);
    });
  }
  await check("a fenced fake message ID cannot replace the enclosing real message", async () => {
    const answer = `\`\`\`markdown\n${fakeHeading}\n<!-- mem-plus-message:msg_user -->\n\nQuoted user.\n\`\`\`\n\nAfter fenced marker.`;
    hostMessages = [
      { id: "msg_user", type: "user", time: { created: now }, text: "Original user question." },
      { id: "msg_assistant", type: "assistant", time: { created: now + 1 }, content: [{ type: "text", text: answer }] },
    ];
    const snapshot = renderSessionSnapshot({ session: { id: sessionID }, messages: hostMessages, workspaceDir: root });
    await put("memory/snapshot.md", snapshot);
    for (const needle of [fakeHeading, "<!-- mem-plus-message:msg_user -->", "After fenced marker."]) {
      const line = snapshot.split("\n").lastIndexOf(needle) + 1;
      const result = await inspect("memory/snapshot.md", line);
      assert.deepEqual(result.source.history.messages.map((message: any) => message.messageID), ["msg_assistant"]);
    }
  });
  await check("CRLF snapshots retain physical source ownership after a fence", async () => {
    const answer = `\`\`\`\n${fakeHeading}\n\`\`\`\n\nAfter CRLF example.`;
    hostMessages = [
      { id: "msg_user", type: "user", time: { created: now }, text: "Question." },
      { id: "msg_assistant", type: "assistant", time: { created: now + 1 }, content: [{ type: "text", text: answer }] },
    ];
    const snapshot = renderSessionSnapshot({ session: { id: sessionID }, messages: hostMessages, workspaceDir: root }).replaceAll("\n", "\r\n");
    await put("memory/snapshot.md", snapshot);
    const line = snapshot.split("\r\n").indexOf("After CRLF example.") + 1;
    const result = await inspect("memory/snapshot.md", line);
    assert.equal(result.source.history.messages[0].messageID, "msg_assistant");
  });
  await check("real message boundaries survive a fenced transcript and a multi-message range", async () => {
    const answer = `\`\`\`\n${fakeHeading}\n\`\`\`\n\nEnd of assistant.`;
    hostMessages = [
      { id: "msg_assistant", type: "assistant", time: { created: now + 1 }, content: [{ type: "text", text: answer }] },
      { id: "msg_next", type: "user", time: { created: now + 2 }, text: "Next real question." },
    ];
    const snapshot = renderSessionSnapshot({ session: { id: sessionID }, messages: hostMessages, workspaceDir: root });
    await put("memory/snapshot.md", snapshot);
    const lines = snapshot.split("\n");
    const from = lines.indexOf("End of assistant.") + 1;
    const result = await inspect("memory/snapshot.md", from, lines.length);
    assert.deepEqual(result.source.history.messages.map((message: any) => message.messageID), ["msg_assistant", "msg_next"]);
    const next = await inspect("memory/snapshot.md", lines.indexOf("Next real question.") + 1);
    assert.deepEqual(next.source.history.messages.map((message: any) => message.messageID), ["msg_next"]);
  });
  await check("an absent exact message ID never falls back to an equal timestamp or text", async () => {
    const original = { id: "msg_missing", type: "user", time: { created: now }, text: "Repeated question." };
    const snapshot = renderSessionSnapshot({ session: { id: sessionID }, messages: [original], workspaceDir: root });
    await put("memory/snapshot.md", snapshot);
    hostMessages = [{ ...original, id: "msg_other" }];
    const result = await inspect("memory/snapshot.md", snapshot.split("\n").indexOf(original.text) + 1);
    assert.equal(result.source.history.messages[0].status, "not-found");
    assert.equal(result.source.history.messages[0].messageID, "msg_missing");
    assert.equal(result.source.history.messages[0].text, undefined);
  });
  await check("an empty snapshot page never reads another host message", async () => {
    const content = await readFile(path.join(home, "memory/snapshot.md"), "utf8");
    const before = hostReads;
    const result = await inspect("memory/snapshot.md", content.split("\n").length + 1);
    assert.equal(result.source.history.status, "no-message-in-range");
    assert.equal(hostReads, before);
  });
  console.log(JSON.stringify({ passed, failed: failures.length, failures }));
  if (failures.length) process.exitCode = 1;
} finally {
  db.close();
  if (previousXdg === undefined) delete process.env.XDG_CONFIG_HOME;
  else process.env.XDG_CONFIG_HOME = previousXdg;
  await rm(root, { recursive: true, force: true });
}

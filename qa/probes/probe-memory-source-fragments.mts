// bun qa/probes/probe-memory-source-fragments.mts
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { configureMemoryCoreDreamingState } from "../../extensions/memory-core/src/dreaming-state.js";
import { registerFragmentGuards } from "../../plugin/src/fragment-guard.js";
import { createStorageOpenKeyedStore } from "../../plugin/src/kv.js";
import { openIndexAt } from "../../plugin/src/memory-index.js";
import { buildMemoryTools, type RetrievalDeps } from "../../plugin/src/memory-tools.js";
import type { PluginContext } from "../../plugin/src/opencode.js";
import { memoryHomeDir } from "../../plugin/src/paths.js";
import { renderSessionSnapshot } from "../../plugin/src/snapshot.js";

const scratch = process.platform === "win32" ? path.join(tmpdir(), "opencode") : tmpdir();
await mkdir(scratch, { recursive: true });
const root = await mkdtemp(path.join(scratch, "source-fragments-"));
const previous = process.env.XDG_CONFIG_HOME;
process.env.XDG_CONFIG_HOME = path.join(root, "config");
const state = new Map<string, unknown>();
configureMemoryCoreDreamingState(createStorageOpenKeyedStore({ storage: {
  get: async (key: string) => state.get(key),
  set: async (key: string, value: unknown) => { state.set(key, value); },
  remove: async (key: string) => { state.delete(key); },
} } as unknown as PluginContext));
const db = openIndexAt(path.join(root, "index.db"));
try {
  assert.ok(db);
  const home = memoryHomeDir();
  assert.ok(home.startsWith(root + path.sep));
  await mkdir(path.join(home, "memory"), { recursive: true });
  const relative = "memory/snapshot.md";
  const sessionID = "ses_fragment_source";
  const now = Date.UTC(2026, 11, 28);
  const secret = "HOST_ONLY_FORGOTTEN_PROSE";
  const marker = "<!-- mem-plus-fragment-forgotten -->";
  const messages = [
    { id: "msg_before", type: "user", time: { created: now }, text: "First original." },
    { id: "msg_hidden", type: "assistant", time: { created: now + 1 }, content: [
      { type: "text", text: `Before omission.\n${secret}\nAfter omission.` },
    ] },
    { id: "msg_after", type: "user", time: { created: now + 2 }, text: "Last original." },
  ];
  const snapshot = renderSessionSnapshot({ session: { id: sessionID }, messages, workspaceDir: root });
  assert.ok(snapshot.includes(secret));
  let reads = 0;
  const deps: RetrievalDeps = { db, workspaceDir: root, model: "probe", log: () => {},
    service: { embed: async () => { throw new Error("Unexpected embedding"); } } as unknown as RetrievalDeps["service"],
    readSession: async id => { assert.equal(id, sessionID); reads++; return messages; } };
  const get = buildMemoryTools(deps).tools.find(tool => tool.name === "memory_get")!;
  async function inspect(text: string, needle?: string) {
    await writeFile(path.join(home, relative), text.replaceAll("\n", "\r\n"));
    const from = needle ? text.split("\n").indexOf(needle) + 1 : 1;
    assert.ok(from > 0);
    const result = await get.execute({ path: relative, source: true, from, lines: needle ? 1 : 100 } as Parameters<typeof get.execute>[0],
      { sessionID, signal: new AbortController().signal, progress: async () => {} } as Parameters<typeof get.execute>[1]);
    assert.ok(!JSON.stringify(result).includes(secret), "host prose leaked through content or metadata");
    assert.ok(String(result.content).includes(needle ?? "After omission."));
    return (result.metadata as any).source.history;
  }
  const marked = snapshot.replace(secret, `prefix ${marker} suffix`);
  const legacy = (text: string) => text.replace("<!-- mem-plus-message:msg_hidden -->", "");
  for (const text of [marked, legacy(marked)]) {
    const before = reads;
    for (const needle of ["Before omission.", `prefix ${marker} suffix`, "After omission."]) {
      assert.equal((await inspect(text, needle)).status, "no-message-in-range");
    }
    assert.equal(reads, before);
    const mixed = await inspect(text);
    assert.deepEqual(mixed.messages.map((m: any) => m.text), ["First original.", "Last original."]);
  }
  await registerFragmentGuards(home, [{ sessionId: sessionID, messageId: "msg_hidden" }]);
  const unmarked = snapshot.replace(secret, "");
  for (const text of [unmarked, legacy(unmarked)]) {
    const mixed = await inspect(text);
    assert.deepEqual(mixed.messages.map((m: any) => m.text).filter(Boolean), ["First original.", "Last original."]);
  }
  console.log("PASS memory_get: marked pages, mixed ranges, durable guards, exact and legacy matches");
} finally {
  db?.close();
  if (previous === undefined) delete process.env.XDG_CONFIG_HOME;
  else process.env.XDG_CONFIG_HOME = previous;
  await rm(root, { recursive: true, force: true });
}

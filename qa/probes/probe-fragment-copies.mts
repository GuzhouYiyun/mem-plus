// bun qa/probes/probe-fragment-copies.mts
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

const scratch = path.join(tmpdir(), "opencode");
await mkdir(scratch, { recursive: true });
const root = await mkdtemp(path.join(scratch, "fragment-copies-"));
try {
  process.env.OPENCLAW_STATE_DIR = path.join(root, "state");
  process.env.XDG_CONFIG_HOME = path.join(root, "config");
  delete process.env.OPENCODE_CONFIG_DIR;
  const { memoryHomeDir } = await import("../../plugin/src/paths.js");
  const home = memoryHomeDir();
  assert.ok(path.resolve(home).startsWith(path.resolve(root) + path.sep));
  await mkdir(home, { recursive: true });
  const state = await import("../../extensions/memory-core/src/dreaming-state.js");
  const { createStorageOpenKeyedStore } = await import("../../plugin/src/kv.js");
  const kv = new Map<string, unknown>();
  let rejectWrite = false;
  state.configureMemoryCoreDreamingState(createStorageOpenKeyedStore({ storage: {
    get: async (k: string) => kv.get(k),
    set: async (k: string, v: unknown) => {
      if (rejectWrite && k.includes("capture-prompts")) throw new Error("TEST_WRITE_FAILURE");
      kv.set(k, structuredClone(v));
    },
    remove: async (k: string) => { kv.delete(k); },
    scan: async ({ prefix }: { prefix: string }) => ({ entries: [...kv].filter(([k]) => k.startsWith(prefix)).map(([key, value]) => ({ key, value })) }),
  } } as never), { writeWorkspaceDir: home });
  const landing = await import("../../extensions/memory-core/src/capture/landing.js");
  const { storeMemoryPreimage, readMemoryPreimages } = await import("../../extensions/memory-core/src/dreaming-consolidation-artifacts.js");
  const { planFragmentCopies } = await import("../../plugin/src/fragment-copies.js");
  const { FRAGMENT_MARKER, readFragmentGuard } = await import("../../plugin/src/fragment-guard.js");
  const term = "样本原文";
  const plan = () => planFragmentCopies(home, [term], text => ({
    lines: text.split("\n").filter(line => line.includes(term)).length,
    content: text.replaceAll(term, FRAGMENT_MARKER),
  }));
  const workspaceDir = path.join(root, "project");
  const source = { sessionId: "ses_probe", messageId: "msg_first" };
  const input = { workspaceDir, ...source, content: `保留\r\n${term}\r\n<!-- project:${term} -->\n末尾` };
  const original = await landing.recordCapturePrompt(input);
  await landing.recordCapturePrompt({ ...input, messageId: "msg_other", content: "相邻" });
  await storeMemoryPreimage({ workspaceDir: home, content: `备份\n${term}`, nowMs: 1000, agentIds: [], retainedEntryKeys: new Set() });
  const recall = { workspaceDir: home, namespace: state.SHORT_TERM_RECALL_NAMESPACE, key: "recall" };
  const phase = { workspaceDir: home, namespace: state.SHORT_TERM_PHASE_SIGNAL_NAMESPACE, key: "signal" };
  await state.writeMemoryCoreWorkspaceEntry({ ...recall, value: { key: "signal", snippet: term } });
  await state.writeMemoryCoreWorkspaceEntry({ ...phase, value: { key: "signal", lightHits: 1 } });
  await state.writeMemoryCoreWorkspaceEntry({ ...recall, workspaceDir, value: { key: "signal", snippet: term } });
  const before = structuredClone(kv);
  const preview = await plan();
  assert.deepEqual(kv, before);
  assert.deepEqual(preview.sources, [source]);
  assert.deepEqual(preview.files, [{ path: "[短期召回]", lines: 1 }, { path: "[整合备份]", lines: 1 }, { path: "[捕获原文]", lines: 2 }]);
  assert.match(preview.digest, /^[a-f0-9]{64}$/u);
  assert.equal((await plan()).digest, preview.digest);
  await state.writeMemoryCoreWorkspaceEntry({ ...phase, value: { key: "signal", lightHits: 2 } });
  await assert.rejects(preview.apply, /SOURCE_CHANGED/u);
  assert.equal((await readFragmentGuard(home, source.sessionId)).size, 0);
  const stale = await plan();
  await landing.recordCapturePrompt({ ...input, workspaceDir: path.join(root, "second"), messageId: "msg_new", content: term });
  await assert.rejects(stale.apply, /SOURCE_CHANGED/u);
  assert.ok(await state.readMemoryCoreWorkspaceEntry(recall));
  const fresh = await plan();
  assert.equal(fresh.files.find(file => file.path === "[捕获原文]")?.lines, 3);
  rejectWrite = true;
  await assert.rejects(fresh.apply, /TEST_WRITE_FAILURE/u);
  assert.equal((await readFragmentGuard(home, source.sessionId)).size, 0);
  rejectWrite = false;
  await (await plan()).apply();
  assert.deepEqual((await plan()).files, []);
  assert.equal(await state.readMemoryCoreWorkspaceEntry(recall), undefined);
  assert.equal(await state.readMemoryCoreWorkspaceEntry(phase), undefined);
  assert.ok(await state.readMemoryCoreWorkspaceEntry({ ...recall, workspaceDir }));
  const backup = (await readMemoryPreimages(home))[0]!.value;
  assert.equal(backup.content, `备份\n${FRAGMENT_MARKER}`);
  assert.equal(backup.contentHash, createHash("sha256").update(backup.content).digest("hex"));
  assert.deepEqual(await readFragmentGuard(home, source.sessionId), new Set([source.messageId, "msg_new"]));
  const replay = await landing.recordCapturePrompt(input);
  assert.equal(replay.id, original.id);
  assert.equal(replay.content, `保留\r\n${FRAGMENT_MARKER}\r\n${FRAGMENT_MARKER}\n末尾`);
  assert.deepEqual((await landing.listPendingCapturePrompts({ workspaceDir, maxRetries: 3 })).map(row => row.content), ["相邻"]);
  await landing.deleteCapturePrompt(original);
  await landing.recordCapturePrompt(input);
  assert.ok(!(await landing.listAllCapturePrompts()).some(row => row.messageId === source.messageId));
  console.log("PASS fragment copies: preview, conflict, landing, guard, recall, phase, backup, isolation");
} finally {
  await rm(root, { recursive: true, force: true });
}

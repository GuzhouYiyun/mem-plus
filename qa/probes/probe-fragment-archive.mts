// bun qa/probes/probe-fragment-archive.mts
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

if (!process.argv.includes("--child")) {
  const root = await mkdtemp(path.join(tmpdir(), "opencode", "fragment-archive-"));
  try {
    const child = Bun.spawn([process.execPath, import.meta.path, "--child", root], { stdout: "inherit", stderr: "inherit" });
    assert.equal(await child.exited, 0);
  } finally { await rm(root, { recursive: true, force: true }); }
} else {
  const root = process.argv[3]!;
  process.env.OPENCLAW_STATE_DIR = path.join(root, "state");
  process.env.XDG_CONFIG_HOME = path.join(root, "config");
  delete process.env.OPENCODE_CONFIG_DIR;
  const { memoryHomeDir, projectSlug } = await import("../../plugin/src/paths.js");
  const home = memoryHomeDir();
  assert.ok(path.resolve(home).startsWith(root + path.sep));
  const { configureMemoryCoreDreamingState, readMemoryCoreWorkspaceEntry, writeMemoryCoreWorkspaceEntry } =
    await import("../../extensions/memory-core/src/dreaming-state.js");
  const { createStorageOpenKeyedStore } = await import("../../plugin/src/kv.js");
  const values = new Map<string, unknown>();
  configureMemoryCoreDreamingState(createStorageOpenKeyedStore({ storage: {
    get: async (key: string) => values.get(key),
    set: async (key: string, value: unknown) => { values.set(key, value); },
    remove: async (key: string) => { values.delete(key); },
    scan: async ({ prefix }: { prefix: string }) => ({ entries: [...values]
      .filter(([key]) => key.startsWith(prefix)).map(([key, value]) => ({ key, value })) }),
  } } as never), { writeWorkspaceDir: home });
  const archive = await import("../../plugin/src/memory-archive.js");
  const { recordMemoryArtifactWriteProvenance, readMemoryArtifactProvenance } = await import("../../plugin/src/memory-artifact-provenance.js");
  const { renderCaptureEntry } = await import("../../extensions/memory-core/src/capture/render.js");
  const { openIndexAt } = await import("../../plugin/src/memory-index.js");
  const db = openIndexAt(path.join(root, "index.db"));
  assert.ok(db);
  const hash = (text: string) => createHash("sha256").update(text).digest("hex");
  const project = projectSlug(root);
  const time = Date.parse("2026-01-01T01:00:00Z");
  for (const layer of ["L0", "L1"] as const) {
    const relative = `memory/${project}/2026-01-01-${layer}.md`;
    const cold = `archive/${relative}`;
    const active = { workspaceDir: home, namespace: "memory-archive", key: `active:${relative}` };
    const archived = { ...active, key: `archive:${relative}` };
    const file = path.join(home, cold);
    await mkdir(path.dirname(file), { recursive: true });
    const blocks = layer === "L0" ? ["<!-- mem-plus-session:s0 -->\nsecret\nretain\n"] :
      ["secret", "retain"].map((summary, i) => renderCaptureEntry({ nowMs: time, sessionId: `s${i}`,
        projectKey: "example", entryKey: `s${i}`, summary: { type: "decision", summary, tags: [] } }));
    const before = blocks.join("");
    const after = before.replace("secret", "<!-- mem-plus-fragment-forgotten -->");
    const meta = { version: 1, project, layer, path: relative, hash: hash(before), ingestedHash: hash(before),
      records: blocks.map((block, i) => ({ id: `s${i}`, sessionId: `s${i}`, time, hash: hash(layer === "L0" ? block : block.trim()) })),
      originClass: "untrusted", sessionKind: "unknown" };
    const provenance = { workspaceDir: home, relativePath: relative };
    await recordMemoryArtifactWriteProvenance({ ...provenance, contentBefore: "", contentAfter: before,
      observedAt: time, originClass: "untrusted", sessionKind: "unknown" });
    await writeMemoryCoreWorkspaceEntry({ ...active, value: meta });
    if (layer === "L1") await writeMemoryCoreWorkspaceEntry({ ...archived, value: meta });
    await writeFile(file, after);
    await assert.rejects(archive.readArchivedMemory(home, relative), /CONTENT_CONFLICT/);
    console.log(`${layer}: reproduced stale hash rejection`);
    await writeFile(file, before);
    const plan = () => archive.planFragmentArchive(home, cold, before, after);
    await assert.rejects(archive.planFragmentArchive(home, cold, before, after.replace("s0", "s9")));
    const apply = await plan();
    await assert.rejects(apply);
    await writeFile(file, after);
    await apply();
    const result = await archive.readArchivedMemory(home, relative);
    assert.equal(result.text, after);
    assert.equal(result.meta.hash, hash(after));
    assert.equal(result.meta.ingestedHash, undefined);
    assert.equal(result.meta.originClass, "untrusted");
    assert.equal(result.meta.sessionKind, "unknown");
    assert.equal(result.meta.records[0]!.hash, hash(layer === "L0" ? after : after.slice(0, -blocks[1]!.length).trim()));
    if (layer === "L1") assert.deepEqual(result.meta.records[1], meta.records[1]);
    await archive.restoreArchivedMemory({ home, db, project, path: relative, hash: hash(after), config: { retentionDays: 3, runAt: "03:00" } });
    const hot = path.join(home, relative);
    assert.equal(await readFile(hot, "utf8"), after);
    const next = after.replace("retain", "<!-- mem-plus-fragment-forgotten -->");
    const finish = await archive.planFragmentArchive(home, relative, after, next);
    await writeFile(hot, next);
    await finish();
    assert.equal((await readMemoryCoreWorkspaceEntry<typeof meta>(active))?.hash, hash(next));
    assert.equal((await readMemoryArtifactProvenance(provenance))?.fileHash, hash(next));
    assert.equal((await readMemoryCoreWorkspaceEntry<typeof meta>(archived))?.hash, hash(after));
    await writeFile(hot, before);
    await assert.rejects(archive.planFragmentArchive(home, relative, before, after));
    await writeMemoryCoreWorkspaceEntry({ ...active, value: { ...meta, records: [{ ...meta.records[0], hash: hash("bad") }, ...meta.records.slice(1)] } });
    await assert.rejects(archive.planFragmentArchive(home, relative, before, after));
    await writeMemoryCoreWorkspaceEntry({ ...active, value: meta });
    const stale = await archive.planFragmentArchive(home, relative, before, after);
    await writeFile(hot, after);
    await writeMemoryCoreWorkspaceEntry({ ...active, value: { ...meta, restoredUntilDay: "2027-01-01" } });
    await assert.rejects(stale);
    console.log(`${layer}: restore, active rekey, independent copies and conflicts passed`);
  }
  const ordinary = `memory/${project}/2026-01-02.md`;
  await writeFile(path.join(home, ordinary), "notes");
  const size = values.size;
  await (await archive.planFragmentArchive(home, ordinary, "notes", "edited"))();
  assert.equal(values.size, size);
  await assert.rejects(archive.planFragmentArchive(home, "../outside.md", "a", "b"));
  db.close();
}

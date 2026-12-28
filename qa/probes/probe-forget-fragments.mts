// bun qa/probes/probe-forget-fragments.mts
import assert from "node:assert/strict";
import { link, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

const scratch = path.join(tmpdir(), "opencode");
await mkdir(scratch, { recursive: true });
const root = await mkdtemp(path.join(scratch, "forget-fragments-"));
try {
  process.env.OPENCLAW_STATE_DIR = path.join(root, "state");
  process.env.XDG_CONFIG_HOME = path.join(root, "config");
  delete process.env.OPENCODE_CONFIG_DIR;
  const { memoryHomeDir } = await import("../../plugin/src/paths.js");
  const home = memoryHomeDir();
  assert.ok(path.resolve(home).startsWith(path.resolve(root) + path.sep));
  await mkdir(home, { recursive: true });
  const { configureMemoryCoreDreamingState } = await import("../../extensions/memory-core/src/dreaming-state.js");
  const { createStorageOpenKeyedStore } = await import("../../plugin/src/kv.js");
  const kv = new Map<string, unknown>();
  let onRegister: (() => Promise<void>) | undefined;
  configureMemoryCoreDreamingState(createStorageOpenKeyedStore({ storage: {
    get: async (k: string) => kv.get(k), set: async (k: string, v: unknown) => {
      if (k.includes("forgotten-message-ids/")) await onRegister?.();
      kv.set(k, v);
    },
    remove: async (k: string) => { kv.delete(k); },
    scan: async ({ prefix }: { prefix: string }) => ({ entries: [...kv].filter(([k]) => k.startsWith(prefix)).map(([key, value]) => ({ key, value })) }),
  } } as never), { writeWorkspaceDir: home });
  const { forgetFragments } = await import("../../plugin/src/forget-fragments.js");
  const { openIndexAt, indexDocument, storeVector, vectorCount } = await import("../../plugin/src/memory-index.js");
  const db = openIndexAt(path.join(root, "index.db"));
  assert.ok(db);
  try {
    const put = async (relative: string, text: string, index = false) => {
      const file = path.join(home, relative);
      await mkdir(path.dirname(file), { recursive: true });
      await writeFile(file, text);
      if (index) indexDocument({ db, file, root: "home", model: "probe", text, bytes: Buffer.byteLength(text), mtime: Date.now() });
      return file;
    };
    const erased = "<!-- mem-plus-fragment-forgotten -->";
    const marker = "<!-- mem-plus-session:EraseMe -->";
    const original = [marker, "- session: `EraseMe`", "---", "## 2026-12-28T00:00:00Z · user", "<!-- mem-plus-message:m1 -->", "",
      "EraseMe hidden", "keep", "lit.*eral", "litXXeral", "## 2026-12-28T00:00:20Z · assistant", "<!-- mem-plus-message:m2 -->", "keep reply", ""].join("\r\n");
    const daily = await put("memory/local/2026-12-28.md", original, true);
    const curated = await put("MEMORY.md", "- EraseMe <!-- project: local -->\nkept\n", true);
    const archive = await put("archive/memory/local/old.md", "\uFEFFEraseMe\n\nkeep");
    const wiki = await put("wiki/page.md", "EraseMe");
    await put("DREAMS.md", "EraseMe");
    await put("USER.md", "EraseMe");
    await put("memory/local/survivor.md", "unaffected", true);
    for (const row of db.prepare("SELECT id FROM memory_index_chunks").all() as { id: string }[]) {
      storeVector({ db, model: "probe", chunkId: row.id, vector: [1, 0] });
    }
    const count = vectorCount(db);
    assert.ok(count >= 3);
    const input = { db, home, terms: ["EraseMe", "lit.*eral"], dryRun: true };
    for (const bad of ["", "a", "ab", "。！？", "你", "abc\nxyz"]) {
      assert.deepEqual((await forgetFragments({ ...input, terms: [...input.terms, bad] })).refusals, ["UNSAFE_TERMS"]);
    }
    const preview = await forgetFragments(input);
    assert.deepEqual(preview.refusals, []);
    assert.equal(preview.files.length, 5);
    assert.equal(preview.files.reduce((n, file) => n + file.lines, 0), 6);
    assert.equal(preview.changed, 0);
    assert.doesNotMatch(JSON.stringify(preview), /EraseMe|hidden|lit\.\*eral/u);
    assert.equal(await readFile(daily, "utf8"), original);
    assert.equal(vectorCount(db), count);
    const apply = { ...input, dryRun: false, token: preview.token };
    assert.deepEqual((await forgetFragments({ ...apply, token: undefined })).refusals, ["CONFIRMATION_REQUIRED"]);
    assert.deepEqual((await forgetFragments({ ...apply, terms: ["EraseMe"] })).refusals, ["PREVIEW_CHANGED"]);
    await writeFile(daily, original.replace("keep", "edit"));
    assert.deepEqual((await forgetFragments(apply)).refusals, ["PREVIEW_CHANGED"]);
    const { readFragmentGuard } = await import("../../plugin/src/fragment-guard.js");
    const mixedInput = { ...input, terms: ["MixedTerm"] };
    const mixedPath = "memory/local/mixed.md";
    const mixed = "<!-- mem-plus-session:mixed -->\r\n---\n## unknown · user\r\n<!-- mem-plus-message:real -->\n" +
      "keep\rintact\r\n\n````md\r\n```\n## unknown · assistant\n<!-- mem-plus-message:fake -->\r\n" +
      "MixedTerm\rMixedTerm\r\n<!-- project: MixedTerm -->\n````\r\n" +
      "## unknown · assistant\n<!-- mem-plus-message:next -->\r\n" +
      "prefix\r## unknown · user\n<!-- mem-plus-message:fake2 -->\nMixedTerm\rtail";
    const mixedFile = await put(mixedPath, mixed);
    const first = await forgetFragments(mixedInput);
    assert.deepEqual(first.files, [{ path: mixedPath, lines: 3 }]);
    assert.deepEqual([...await readFragmentGuard(home, "mixed")], []);
    assert.equal((await forgetFragments({ ...mixedInput, dryRun: false, token: first.token })).changed, 1);
    const cleaned = mixed.replace("MixedTerm\rMixedTerm", erased).replace("<!-- project: MixedTerm -->", erased).replace("MixedTerm\rtail", erased);
    assert.equal(await readFile(mixedFile, "utf8"), cleaned);
    assert.deepEqual([...await readFragmentGuard(home, "mixed")].sort(), ["next", "real"]);
    const invalid = [
      "<!-- mem-plus-session:badSession -->\r---\n## unknown · user\n<!-- mem-plus-message:bad -->\nMixedTerm",
      "<!-- mem-plus-session:badMessage -->\n---\n## unknown · user\n<!-- mem-plus-message:bad -->\rmore\nMixedTerm",
      "<!-- mem-plus-session:badHeading -->\n---\n## unknown · user\r<!-- mem-plus-message:bad -->\nMixedTerm",
    ];
    for (const [i, text] of invalid.entries()) await put(`memory/local/invalid-${i}.md`, text);
    const invalidPreview = await forgetFragments(mixedInput);
    assert.equal((await forgetFragments({ ...mixedInput, dryRun: false, token: invalidPreview.token })).changed, 3);
    for (const id of ["badSession", "badMessage", "badHeading"]) assert.deepEqual([...await readFragmentGuard(home, id)], []);
    const repeat = await forgetFragments(mixedInput);
    assert.deepEqual(repeat.files, []);
    const noop = await forgetFragments({ ...mixedInput, dryRun: false, token: repeat.token });
    assert.deepEqual(noop.refusals, []);
    assert.equal(noop.changed, 0);
    assert.equal(await readFile(mixedFile, "utf8"), cleaned);
    assert.deepEqual([...await readFragmentGuard(home, "mixed")].sort(), ["next", "real"]);
    await writeFile(daily, original);
    const outside = path.join(root, "outside");
    await mkdir(outside);
    await writeFile(path.join(outside, "secret.md"), "EraseMe");
    const alias = path.join(home, "memory", "alias");
    await symlink(outside, alias, process.platform === "win32" ? "junction" : "dir");
    assert.deepEqual((await forgetFragments(apply)).refusals, ["INVENTORY_FAILED"]);
    await rm(alias, { recursive: true });
    const hard = path.join(outside, "hard.md");
    await link(daily, hard);
    assert.deepEqual((await forgetFragments(apply)).refusals, ["INVENTORY_FAILED"]);
    await rm(hard);
    assert.equal(await readFile(path.join(outside, "secret.md"), "utf8"), "EraseMe");
    db.exec("CREATE TEMP TRIGGER deny_delete BEFORE DELETE ON memory_index_sources BEGIN SELECT RAISE(ABORT,'test'); END");
    assert.deepEqual((await forgetFragments(apply)).refusals, ["INDEX_FAILED"]);
    assert.equal((await readFragmentGuard(home, "EraseMe")).size, 0, "index failure must not register a message");
    db.exec("DROP TRIGGER deny_delete");
    assert.equal(vectorCount(db), count);
    assert.equal(await readFile(daily, "utf8"), original);
    const result = await forgetFragments(apply);
    assert.deepEqual(result.refusals, []);
    assert.equal(result.changed, 5);
    assert.equal(await readFile(daily, "utf8"), original.replace("EraseMe hidden", erased).replace("lit.*eral", erased));
    assert.equal(await readFile(curated, "utf8"), `${erased} <!-- project: local -->\nkept\n`);
    assert.equal(await readFile(archive, "utf8"), `\uFEFF${erased}\n\nkeep`);
    assert.deepEqual([...await readFragmentGuard(home, "EraseMe")], ["m1"]);
    assert.equal(await readFile(wiki, "utf8"), "EraseMe");
    assert.equal(vectorCount(db), 1);
    assert.deepEqual(db.prepare("SELECT path FROM memory_index_sources").all().map(row => row.path), ["memory/local/survivor.md"]);
    assert.ok(!db.prepare("SELECT 1 FROM memory_index_chunks_fts WHERE memory_index_chunks_fts MATCH 'EraseMe'").get());
    assert.deepEqual((await forgetFragments(input)).files, []);
    assert.deepEqual((await forgetFragments(apply)).refusals, ["PREVIEW_CHANGED"]);
    await put("memory/local/first.md", `${marker}\n---\n## unknown · user\n<!-- mem-plus-message:first -->\nEraseMe`);
    const race = await put("memory/local/race.md", `${marker}\n---\n## unknown · user\n<!-- mem-plus-message:race -->\nEraseMe`);
    const token = (await forgetFragments(input)).token;
    onRegister = () => writeFile(race, "external edit");
    const conflict = await forgetFragments({ ...apply, token });
    onRegister = undefined;
    assert.deepEqual(conflict.refusals, ["REWRITE_FAILED"]);
    assert.equal(conflict.changed, 1);
    assert.equal((await readFragmentGuard(home, "EraseMe")).has("race"), false);
    assert.equal(await readFile(race, "utf8"), "external edit");
    const ambiguous = await put("memory/local/ambiguous.md", `${marker}\n---\n## unknown · user\n<!-- mem-plus-message:left -->\n\`\`\`\n## unknown · assistant\n<!-- mem-plus-message:right -->\nEraseMe`);
    assert.deepEqual((await forgetFragments(input)).refusals, ["INVENTORY_FAILED"]);
    await rm(ambiguous);
    const { renderSessionSnapshot } = await import("../../plugin/src/snapshot.js");
    for (const mixedIds of [true, false]) {
      const text = renderSessionSnapshot({ session: { id: "suspect" }, workspaceDir: root, messages: [
        { type: "user", id: "start", text: "keep", time: { created: 1 } },
        { type: "assistant", id: "reply", time: { created: 2 }, content: [{ type: "text", text: mixedIds ? "EraseMe" :
          "keep\n## unknown · user\n<!-- mem-plus-message:example -->\nEraseMe" }] },
      ] });
      const suspect = await put("memory/local/suspect.md", mixedIds ? text.replace("<!-- mem-plus-message:reply -->\n", "") : text);
      assert.deepEqual((await forgetFragments(input)).refusals, ["INVENTORY_FAILED"]);
      assert.equal((await readFragmentGuard(home, "suspect")).size, 0);
      await rm(suspect);
    }
    const bulk = "surviving snapshot line\r\n".repeat(800_000);
    const big = await put("memory/local/large.md", `${marker}\n${bulk}EraseMe\rkeep`);
    const large = await forgetFragments(input);
    assert.deepEqual(large.files, [{ path: "memory/local/large.md", lines: 1 }]);
    assert.equal((await forgetFragments({ ...apply, token: large.token })).changed, 1);
    assert.equal(await readFile(big, "utf8"), `${marker}\n${bulk}${erased}`);
    console.log("PASS fragment preview, scope, metadata, confirmation, links, conflicts, index rollback and vector cleanup");
  } finally { db.close(); }
} finally { await rm(root, { recursive: true, force: true }); }

// bun qa/probes/probe-index-open-lock.mts [isolated-package]
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const scratch = join(tmpdir(), "opencode");
await mkdir(scratch, { recursive: true });
const root = await mkdtemp(join(scratch, "index-open-lock-"));
process.env.XDG_CONFIG_HOME = root;
process.env.OPENCLAW_STATE_DIR = join(root, "state");
delete process.env.OPENCODE_CONFIG_DIR;
const pkg = resolve(process.argv[2] ?? join(import.meta.dir, "../.."));
const { openIndexAt, openStartupIndex, searchText, indexDocument } = await import(
  pathToFileURL(join(pkg, "plugin/src/memory-index.ts")).href);
const file = join(root, "index.db");
const logs: string[] = [];
const log = (line: string) => logs.push(line);
try {
  const owner = openIndexAt(file, log);
  assert.ok(owner, logs.join("\n"));
  try {
    const text = "sharedstartupneedle";
    const source = join(root, "opencode/mem-plus/workspace/MEMORY.md");
    await mkdir(join(root, "opencode/mem-plus/workspace"), { recursive: true });
    await writeFile(source, text);
    indexDocument({ db: owner, file: source, root: "home", text, bytes: text.length, mtime: Date.now(), model: "probe" });
    owner.exec("BEGIN IMMEDIATE");
    assert.equal(openIndexAt(file, log), null);
    assert.match(logs.pop()!, /database is locked/);
    const timer = setTimeout(() => owner.exec("COMMIT"), 150);
    // A synchronous busy handler would prevent the same-thread COMMIT.
    const readers = await Promise.all(Array.from({ length: 3 }, () => openStartupIndex(file, log)));
    clearTimeout(timer);
    try {
      assert.equal(logs.filter(s => s.includes("open recovered")).length, 3, logs.join("\n"));
      for (const db of readers) {
        assert.ok(db);
        assert.equal(db.prepare("PRAGMA journal_mode").get().journal_mode, "wal");
        assert.equal(db.prepare("PRAGMA foreign_keys").get().foreign_keys, 1);
        assert.equal(searchText({ db, query: text, filters: {}, limit: 3 }).length, 1);
      }
    } finally { for (const db of readers) db?.close(); }
    owner.exec("BEGIN IMMEDIATE");
    assert.equal(await openStartupIndex(file, log, 100), null);
    assert.match(logs.pop()!, /[1-9]\d* busy retries.*database is locked/);
    owner.exec("ROLLBACK");
    assert.equal(owner.prepare("PRAGMA integrity_check").get().integrity_check, "ok");
  } finally { owner.close(); }
  const invalid = join(root, "invalid.db");
  await writeFile(invalid, "not a database".repeat(100));
  assert.equal(await openStartupIndex(invalid, log), null);
  assert.match(logs.pop()!, /0 busy retries.*not a database/);
  console.log("PASS startup: concurrent recovery, same-thread release, FTS, timeout, invalid file, integrity");
} finally {
  await rm(root, { recursive: true, force: true, maxRetries: 3 });
}

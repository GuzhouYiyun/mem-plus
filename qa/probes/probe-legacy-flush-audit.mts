// Isolated source audit: real SQLite rows and explicit Markdown inventory.
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { auditLegacyFlush, readLegacyFlushBlocks, resolveLegacyFlushSource } from "../../scripts/audit-legacy-flush.mts";
import { projectSlug } from "../../plugin/src/paths.js";

const tempParent = process.platform === "win32" ? path.join(os.tmpdir(), "opencode") : os.tmpdir();
mkdirSync(tempParent, { recursive: true });
const root = mkdtempSync(path.join(tempParent, "legacy-flush-audit-"));
const home = path.join(root, "home");
mkdirSync(home);
const database = path.join(root, "host.db");
const db = new DatabaseSync(database);
const project = path.join(root, "project-a");
const other = path.join(root, "project-b");
const slug = projectSlug(project);
const otherSlug = projectSlug(other);
let passed = 0;
function check(name: string, run: () => void) {
  run(); passed++; console.log(`PASS ${name}`);
}
function entry(key: string) {
  return `## 2026-11-29T10:00:00.000Z · auto-capture · capture\n\n## Outcome\nPreserve exact source.\n\n<!-- openclaw-capture:${key} -->\n`;
}
try {
  db.exec(`CREATE TABLE session_v2 (id TEXT PRIMARY KEY, directory TEXT, title TEXT, time_created INTEGER);
    CREATE TABLE session_message (id TEXT PRIMARY KEY, session_id TEXT, type TEXT);
    CREATE TABLE event (id TEXT PRIMARY KEY, aggregate_id TEXT, type TEXT, data TEXT);`);
  db.prepare("INSERT INTO session_v2 VALUES (?, ?, ?, ?)").run("ses_a", project, "Project A", 0);
  db.prepare("INSERT INTO session_v2 VALUES (?, ?, ?, ?)").run("ses_b", other, "Project B", 0);
  db.prepare("INSERT INTO session_message VALUES (?, ?, ?)").run("msg_a", "ses_a", "compaction");
  db.prepare("INSERT INTO session_message VALUES (?, ?, ?)").run("msg_user", "ses_a", "user");
  const occupancy = "flush:occupancy:2026-11-29";
  const compaction = "flush:compaction:2026-11-29:msg_a";
  const block = readLegacyFlushBlocks(entry(compaction))[0]!;
  check("nested summary headings retain full entry", () => {
    assert.equal(block.startLine, 1); assert.equal(block.endLine, 6);
  });
  check("LF and CRLF copies share logical block identity", () => {
    assert.equal(block.blockHash, readLegacyFlushBlocks(entry(compaction).replaceAll("\n", "\r\n"))[0]!.blockHash);
  });
  check("fenced examples are not entries", () => {
    assert.equal(readLegacyFlushBlocks(`\`\`\`md\n${entry(compaction)}\`\`\`\n`).length, 0);
  });
  for (const fence of ["```", "~~~", "````"]) {
    check(`${fence.length}-character ${fence[0]} examples preserve LF/CRLF audit ownership`, () => {
      const quoted = `${fence}markdown\n${fence.length === 4 ? "```\n" : ""}${entry(occupancy)}${fence}\n`;
      const content = entry(compaction).replace("## Outcome\n", `${quoted}\n## Outcome\n`);
      const lf = readLegacyFlushBlocks(content);
      const crlf = readLegacyFlushBlocks(content.replaceAll("\n", "\r\n"));
      assert.deepEqual(lf.map(item => item.legacyKey), [compaction]);
      assert.deepEqual(crlf, lf);
      assert.deepEqual(readLegacyFlushBlocks(quoted.replaceAll("\n", "\r\n")), []);
    });
  }
  check("ordinary capture marker closes previous block", () => {
    assert.equal(readLegacyFlushBlocks(entry("prompt_a") + `<!-- openclaw-capture:${compaction} -->\n`).length, 0);
  });
  check("invalid legacy grammar and dates are refused", () => {
    for (const key of ["flush:occupancy:2026-11-29:msg_a", "flush:compaction:2026-11-29", "flush:occupancy:2026-02-30"]) {
      assert.equal(readLegacyFlushBlocks(entry(key)).length, 0);
    }
  });
  check("compaction input ID resolves exact host session", () => {
    assert.equal(resolveLegacyFlushSource(db, block, slug).sessionID, "ses_a");
  });
  check("wrong project refuses exact host identity", () => {
    assert.equal(resolveLegacyFlushSource(db, block, otherSlug).status, "conflict");
  });
  check("missing message and non-compaction messages are not evidence", () => {
    assert.equal(resolveLegacyFlushSource(db, { ...block, compactionID: "msg_missing" }, slug).status, "unknown");
    assert.equal(resolveLegacyFlushSource(db, { ...block, compactionID: "msg_user" }, slug).status, "conflict");
  });
  check("missing session metadata and impossible session time cannot authorize mapping", () => {
    db.prepare("INSERT INTO session_message VALUES (?, ?, ?)").run("msg_orphan", "ses_missing", "compaction");
    assert.equal(resolveLegacyFlushSource(db, { ...block, compactionID: "msg_orphan" }, slug).status, "unknown");
    db.prepare("UPDATE session_v2 SET time_created = ? WHERE id = ?").run(block.createdAt + 1, "ses_a");
    assert.equal(resolveLegacyFlushSource(db, block, slug).status, "conflict");
    db.prepare("UPDATE session_v2 SET time_created = 0 WHERE id = ?").run("ses_a");
  });
  check("occupancy remains unknown despite one project candidate", () => {
    assert.equal(resolveLegacyFlushSource(db, readLegacyFlushBlocks(entry(occupancy))[0]!, slug).status, "unknown");
  });
  check("event identity requires matching session and aggregate", () => {
    db.prepare("INSERT INTO event VALUES (?, ?, ?, ?)").run("evt_a", "ses_a", "session.compaction.started", '{"sessionID":"ses_a"}');
    const eventBlock = { ...block, compactionID: "evt_a" };
    assert.equal(resolveLegacyFlushSource(db, eventBlock, slug).sessionID, "ses_a");
    db.prepare("UPDATE event SET data = ? WHERE id = ?").run('{"sessionID":"ses_b"}', "evt_a");
    assert.equal(resolveLegacyFlushSource(db, eventBlock, slug).status, "conflict");
  });
  check("same-day markers collide but scoped entry IDs do not", () => {
    const files = [slug, otherSlug].map(projectSlug => {
      const file = path.join(home, "memory", projectSlug, "2026-11-29.md");
      mkdirSync(path.dirname(file), { recursive: true }); writeFileSync(file, entry(occupancy)); return file;
    });
    const report = auditLegacyFlush({ home, files, db });
    assert.equal(report.legacyKeyCollisions.length, 1);
    assert.notEqual(report.entries[0]!.entryID, report.entries[1]!.entryID);
    assert.equal(report.counts.mapped, 0);
  });
  check("archive copies share identity; snapshots stay outside audit", () => {
    const original = path.join(home, "memory", slug, "2026-11-28.md");
    const archive = path.join(home, "archive", "memory", slug, "2026-11-28.md");
    const snapshot = path.join(home, "memory", slug, "2026-11-28-session.md");
    mkdirSync(path.dirname(archive), { recursive: true });
    for (const file of [original, archive, snapshot]) writeFileSync(file, entry(compaction));
    const report = auditLegacyFlush({ home, files: [original, archive, snapshot], db });
    assert.equal(report.entries.length, 2); assert.equal(report.entries[0]!.entryID, report.entries[1]!.entryID);
  });
  check("missing files and unclosed entries keep coverage visibly incomplete", () => {
    const file = path.join(home, "memory", slug, "2026-11-27.md");
    const missing = path.join(home, "memory", slug, "2026-11-26.md");
    writeFileSync(file, `<!-- openclaw-capture:${occupancy} -->\n`);
    const report = auditLegacyFlush({ home, files: [file, missing], db });
    assert.equal(report.issues.length, 1); assert.equal(report.coverage.unparsedMarkerLines, 1);
    assert.equal(report.entries.length, 0);
  });
  check("invalid UTF-8 is refused rather than silently changing hashed bytes", () => {
    const file = path.join(home, "memory", slug, "2026-11-25.md");
    const bytes = Buffer.from(entry(compaction)); bytes[bytes.indexOf("Preserve")] = 0xff;
    writeFileSync(file, bytes);
    const report = auditLegacyFlush({ home, files: [file], db });
    assert.equal(report.issues[0]!.reason, "managed-file-is-not-utf8"); assert.equal(report.entries.length, 0);
    assert.deepEqual(readFileSync(file), bytes);
  });
  check("source files and database remain byte-identical", () => {
    const file = path.join(home, "memory", slug, "2026-11-28.md");
    const fileBefore = readFileSync(file); const dbBefore = readFileSync(database);
    const reader = new DatabaseSync(database, { readOnly: true });
    try { auditLegacyFlush({ home, files: [file], db: reader }); } finally { reader.close(); }
    assert.deepEqual(readFileSync(file), fileBefore); assert.deepEqual(readFileSync(database), dbBefore);
  });
  console.log(`${passed}/${passed} PASS`);
} finally {
  db.close(); rmSync(root, { recursive: true, force: true });
}

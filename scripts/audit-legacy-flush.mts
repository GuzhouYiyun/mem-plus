// Read-only source audit. This command never opens the plugin's stores or starts
// OpenCode. Supply an explicit file inventory and a consistent host DB snapshot.
import { createHash } from "node:crypto";
import { lstatSync, readFileSync, realpathSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { projectSlug } from "../plugin/src/paths.js";
import { readLegacyFlushBlocks, type LegacyBlock } from "../extensions/memory-core/src/legacy-flush-identity.js";
export { readLegacyFlushBlocks, type LegacyBlock } from "../extensions/memory-core/src/legacy-flush-identity.js";
import { resolveLegacyFlushSource, type LegacySource } from "../plugin/src/legacy-flush-source.js";
export { resolveLegacyFlushSource, type LegacySource } from "../plugin/src/legacy-flush-source.js";

const sha256 = (value: string | Uint8Array) => createHash("sha256").update(value).digest("hex");
const MANAGED = /^(?:archive\/)?memory\/([a-z0-9._-]+--[a-f0-9]{6})\/\d{4}-\d{2}-\d{2}\.md$/u;

type HostSession = { id: string; directory: string; title: string | null; time_created: number };

export function auditLegacyFlush(params: { home: string; files: readonly string[]; db: DatabaseSync }) {
  const home = realpathSync(params.home);
  const sessions = params.db.prepare("SELECT id, directory, title, time_created FROM session_v2").all() as HostSession[];
  const entries: Array<LegacyBlock & {
    path: string; project: string; fileHash: string; entryID: string; source: LegacySource;
    candidates: { sessionID: string; title: string | null; directory: string }[];
  }> = [];
  const issues: { path: string; reason: string }[] = [];
  let managedFiles = 0;
  let rawMarkerLines = 0;
  for (const file of [...new Set(params.files)].sort()) {
    const absolute = path.resolve(file);
    const relative = path.relative(home, absolute).replaceAll("\\", "/");
    const match = MANAGED.exec(relative);
    if (!match) continue;
    try {
      const realRelative = path.relative(home, realpathSync(absolute));
      if (realRelative === ".." || realRelative.startsWith(`..${path.sep}`) || path.isAbsolute(realRelative)) {
        throw new Error("managed-file-escapes-home");
      }
      let ancestor = absolute;
      while (ancestor !== home) {
        if (lstatSync(ancestor).isSymbolicLink()) throw new Error("managed-path-is-symbolic-link");
        const parent = path.dirname(ancestor);
        if (parent === ancestor) throw new Error("managed-path-has-no-home-ancestor");
        ancestor = parent;
      }
      const bytes = readFileSync(absolute);
      const content = bytes.toString("utf8");
      if (!Buffer.from(content, "utf8").equals(bytes)) throw new Error("managed-file-is-not-utf8");
      managedFiles++;
      rawMarkerLines += [...content.matchAll(/^<!-- openclaw-capture:flush:[^\r\n]* -->\r?$/gmu)].length;
      const project = match[1]!;
      for (const block of readLegacyFlushBlocks(content)) {
        entries.push({ ...block, path: relative, project, fileHash: sha256(bytes),
          entryID: `flush-legacy-${sha256(JSON.stringify([
            relative.replace(/^archive\//u, ""), block.legacyKey, block.blockHash,
          ]))}`,
          source: resolveLegacyFlushSource(params.db, block, project),
          candidates: sessions.filter(session => projectSlug(session.directory) === project &&
            session.time_created <= block.createdAt).map(session => ({
              sessionID: session.id, title: session.title, directory: session.directory,
            })).sort((a, b) => a.sessionID.localeCompare(b.sessionID)),
        });
      }
    } catch (error) {
      issues.push({ path: relative, reason: error instanceof Error ? error.message : String(error) });
    }
  }
  const keys = [...new Set(entries.map(entry => entry.legacyKey))].sort();
  return {
    version: 1,
    mode: "read-only",
    coverage: {
      inventoryFiles: params.files.length, managedFiles, rawMarkerLines,
      unparsedMarkerLines: rawMarkerLines - entries.length,
      scope: "explicit daily Markdown inventory, including archive/memory; excludes KV preimages and derived prose",
      snapshot: "caller-supplied; obtain with VACUUM INTO, not a live database file copy",
    },
    counts: {
      entries: entries.length, mapped: entries.filter(entry => entry.source.status === "mapped").length,
      unknown: entries.filter(entry => entry.source.status === "unknown").length,
      conflict: entries.filter(entry => entry.source.status === "conflict").length,
    },
    legacyKeyCollisions: keys.flatMap(legacyKey => {
      const selected = entries.filter(entry => entry.legacyKey === legacyKey);
      const projects = [...new Set(selected.map(entry => entry.project))].sort();
      return projects.length > 1 ? [{ legacyKey, projects, entries: selected.length }] : [];
    }),
    issues,
    entries,
  };
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  if (args.length !== 6 || args[0] !== "--home" || args[2] !== "--inventory" || args[4] !== "--host-db") {
    throw new Error("Usage: bun scripts/audit-legacy-flush.mts --home <memory-home> --inventory <JSON absolute-path array> --host-db <consistent-snapshot.db>");
  }
  const files: unknown = JSON.parse(readFileSync(args[3]!, "utf8").replace(/^\uFEFF/u, ""));
  if (!Array.isArray(files) || !files.every(file => typeof file === "string" && path.isAbsolute(file))) {
    throw new Error("Inventory must be a JSON array of absolute file paths");
  }
  const db = new DatabaseSync(args[5]!, { readOnly: true });
  try {
    const report = auditLegacyFlush({ home: args[1]!, files, db });
    console.log(JSON.stringify(report, null, 2));
    if (report.issues.length || report.coverage.unparsedMarkerLines) process.exitCode = 2;
  } finally { db.close(); }
}

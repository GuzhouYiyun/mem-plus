import { isUtf8 } from "node:buffer";
import { createHash, randomUUID } from "node:crypto";
import { closeSync, fsyncSync, lstatSync, openSync, readFileSync, realpathSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { withMemoryWorkspaceLock } from "../../extensions/memory-core/src/memory-workspace-lock.js";
import { listForgetableFiles } from "./forget.js";
import { assertArchivePath, planFragmentArchive } from "./memory-archive.js";
import { clearSource } from "./memory-index-write.js";
import { registerFragmentGuards, type FragmentSource } from "./fragment-guard.js";
import { planFragmentCopies } from "./fragment-copies.js";

type Input = {
  db: DatabaseSync; home: string; terms: string[]; dryRun: boolean; token?: string;
};
type Report = { token: string; files: { path: string; lines: number }[]; changed: number; refusals: string[] };
const hash = (text: string) => createHash("sha256").update(text).digest("hex");
const key = (file: string) => process.platform === "win32" ? file.toLowerCase() : file;

// Ignore identity/scope carriers even when inline. Trigger phrases, unlike IDs,
// can contain copied prose and must be eligible for erasure.
const erased = "<!-- mem-plus-fragment-forgotten -->";
const carrier = /<!--\s*(?:(?:mem-plus|openclaw|memplus)[\w-]*|project|importance):.*?-->|<!-- mem-plus-fragment-forgotten -->/gu;
function scrub(text: string, terms: string[], sources?: FragmentSource[]) {
  if (!terms.some(term => text.includes(term))) return { lines: 0, content: text };
  let lines = 0;
  const sessionId = /^\uFEFF?<!-- mem-plus-session:([A-Za-z0-9_-]{1,160}) -->(?=\r?\n|$)/u.exec(text)?.[1];
  let header = !!sessionId;
  let messageId: string | undefined;
  let fence = "";
  let ambiguousBoundary = false;
  let matchedAcrossBoundary = false;
  let markedHeading = false;
  let bareBoundary = false;
  let malformedBoundary = false;
  const rendered = !!sessionId && /^\uFEFF?<!-- mem-plus-session:[^\n]+-->\r?\n\r?\n# /u.test(text);
  // Large snapshots can have hundreds of thousands of lines. Retain only
  // changed spans, never a split array, Markdown AST or second preview copy.
  const parts: string[] = [];
  let start = 0;
  // Match snapshot offsets: only LF and CRLF terminate a line. A lone CR is body text.
  for (const match of text.matchAll(/[^\n]+/gu)) {
    const raw = match[0];
    const line = raw.endsWith("\r") && match.index + raw.length < text.length ? raw.slice(0, -1) : raw;
    // Headings in pasted code/tool output do not establish a host identity.
    const delimiter = /^ {0,3}(`{3,}|~{3,})(.*)$/su.exec(line);
    if (delimiter) {
      if (!fence) fence = delimiter[1]!;
      else if (delimiter[1]!.startsWith(fence) && /^[ \t]*$/u.test(delimiter[2]!)) {
        fence = "";
        ambiguousBoundary = matchedAcrossBoundary = false;
      }
    }
    if (!fence && line === "---") header = false;
    if (!fence && header && /^- (?:session|project|created|updated): /u.test(line)) continue;
    if (sessionId && /^## (?:\d{4}-\d\d-\d\dT\S+|unknown) · (?:user|assistant)$/u.test(line)) {
      const after = match.index + line.length;
      const tail = text.slice(after, after + 210);
      const nextId = /^\r?\n<!-- mem-plus-message:([A-Za-z0-9_-]{1,160}) -->(?=\r?\n|$)/u.exec(tail)?.[1];
      // Rendered messages have an empty line on both sides of their header.
      // A missing ID there is indistinguishable from a partial legacy export.
      const separated = /\n\r?\n$/u.test(text.slice(Math.max(0, match.index - 3), match.index));
      if (!fence && !nextId && separated && /^\r?\n\r?\n/u.test(tail)) bareBoundary = true;
      if (nextId && fence) ambiguousBoundary = true;
      if (nextId && !fence) {
        markedHeading = true;
        if (rendered && (!separated || !/^\r?\n[^\n]+\n\r?\n/u.test(tail))) malformedBoundary = true;
        messageId = nextId;
        continue;
      }
    }
    if (!fence && /^## \d{4}-\d\d-\d\dT\S+ · auto-capture · /u.test(line)) continue;
    if (!terms.some(term => line.includes(term))) continue;
    if (fence && line === erased) continue;
    if (!fence && line.includes("<!--")) {
      const body = line.replace(carrier, "\0");
      if (!terms.some(term => body.includes(term))) continue;
    }
    lines++;
    if (ambiguousBoundary) matchedAcrossBoundary = true;
    if (sources) {
      if (sessionId && messageId) sources.push({ sessionId, messageId });
      messageId = undefined;
    } else {
      parts.push(text.slice(start, match.index + (line.startsWith("\uFEFF") ? 1 : 0)), erased);
      if (!fence) {
        for (const annotation of line.match(carrier) ?? []) if (annotation !== erased) parts.push(" ", annotation);
      }
      start = match.index + line.length;
    }
  }
  if (lines && (matchedAcrossBoundary || malformedBoundary || (markedHeading && bareBoundary))) {
    throw new Error("AMBIGUOUS_SNAPSHOT_BOUNDARY");
  }
  if (!sources) parts.push(text.slice(start));
  return { lines, content: parts.join("") };
}

function read(home: string, relative: string) {
  const file = assertArchivePath(home, relative);
  const stat = lstatSync(file);
  if (!stat.isFile() || stat.nlink !== 1 || key(realpathSync.native(file)) !== key(file)) throw new Error("UNSAFE_FILE");
  const bytes = readFileSync(file);
  if (!isUtf8(bytes)) throw new Error("INVALID_UTF8");
  const text = bytes.toString("utf8");
  return { file, text, digest: hash(text) };
}

function replace(home: string, relative: string, digest: string, terms: string[]) {
  const { file, text, digest: current } = read(home, relative);
  if (current !== digest) throw new Error("SOURCE_CHANGED");
  const stage = path.join(path.dirname(file), `.forget-${randomUUID()}.tmp`);
  const fd = openSync(stage, "wx", 0o600);
  try {
    try {
      writeFileSync(fd, scrub(text, terms).content);
      fsyncSync(fd);
    } finally { closeSync(fd); }
    // As in commitMemoryContent, recheck the preimage immediately before
    // atomic publication. Never fall back to truncating the original in place.
    if (read(home, relative).digest !== digest) throw new Error("SOURCE_CHANGED");
    renameSync(stage, file);
  } catch (error) {
    unlinkSync(stage);
    throw error;
  }
}

function invalidate(db: DatabaseSync, files: Report["files"]) {
  const paths = new Set(files.map(file => key(file.path)));
  db.exec("BEGIN IMMEDIATE");
  try {
    // The Windows inventory can spell MEMORY.md as memory.md. Use the exact
    // indexed spelling for clearSource, including chunk metadata and vectors.
    const indexed = db.prepare(`SELECT path FROM memory_index_sources WHERE source = 'memory'
      UNION SELECT path FROM memory_index_chunks WHERE source = 'memory'`).all() as { path: string }[];
    for (const row of indexed) if (paths.has(key(row.path))) clearSource(db, row.path, "memory");
    db.exec("COMMIT");
  } catch (error) {
    if (db.isTransaction) db.exec("ROLLBACK");
    throw error;
  }
}

export async function forgetFragments(input: Input): Promise<Report> {
  const report: Report = { token: "", files: [], changed: 0, refusals: [] };
  const refuse = (code: string) => { report.refusals.push(code); return report; };
  if (!Array.isArray(input.terms) || !input.terms.length || input.terms.length > 32 ||
      input.terms.some(term => typeof term !== "string" || term.length > 256 || /[\p{Cc}\u2028\u2029]/u.test(term) ||
        (term.match(/[\p{L}\p{N}]/gu)?.length ?? 0) < 3)) return refuse("UNSAFE_TERMS");
  const terms = [...new Set(input.terms.map(term => term.trim()))].sort();
  if (input.dryRun !== true && (input.dryRun !== false || !input.token)) return refuse("CONFIRMATION_REQUIRED");
  let phase = "UNSAFE_HOME";
  try {
    if (!path.isAbsolute(input.home) || !lstatSync(path.resolve(input.home)).isDirectory()) return refuse(phase);
    const home = realpathSync.native(input.home);
    const run = async () => {
      phase = "INVENTORY_FAILED";
      const files = await listForgetableFiles(home);
      const user = path.join(home, "USER.md");
      if (lstatSync(user, { throwIfNoEntry: false })) files.push(user);
      const digests = new Map<string, string>();
      const finishArchive = new Map<string, () => Promise<void>>();
      const sources = new Map<string, FragmentSource[]>();
      for (const file of files.sort()) {
        const relative = path.relative(home, file).split(path.sep).join("/");
        // A directory named MEMORY.md or DREAMS.md must not extend the set
        // of managed trees. The ordinary inventory also walks root aliases.
        if (relative.includes("/") && !/^(?:memory|archive)\//u.test(relative)) return refuse(phase);
        const { text, digest } = read(home, relative);
        const identities: FragmentSource[] = [];
        const { lines } = scrub(text, terms, identities);
        if (!lines) continue;
        if (/^(?:archive\/)?memory\//u.test(relative)) sources.set(relative, identities);
        report.files.push({ path: relative, lines });
        digests.set(relative, digest);
        if (!input.dryRun) {
          finishArchive.set(relative, await planFragmentArchive(home, relative, text, scrub(text, terms).content));
        }
      }
      phase = "COPY_INVENTORY_FAILED";
      const copies = await planFragmentCopies(home, terms, text => scrub(text, terms));
      report.files.push(...copies.files);
      const token = hash(JSON.stringify(["fragments-v3", home, terms, [...digests], copies.digest]));
      if (!input.dryRun && token !== input.token) return refuse("PREVIEW_CHANGED");
      report.token = token;
      if (input.dryRun || !report.files.length) return report;
      // Commit invalidation first: an index failure must leave the original
      // retriable. A partial file failure only evicts rebuildable cache rows.
      phase = "INDEX_FAILED";
      if (digests.size) invalidate(input.db, report.files.filter(file => digests.has(file.path)));
      phase = "COPY_REWRITE_FAILED";
      await copies.apply();
      report.changed += copies.files.length;
      phase = "REWRITE_FAILED";
      for (const [relative, digest] of digests) {
        replace(home, relative, digest, terms);
        report.changed++;
        // A concurrent edit must not suppress a message whose file never
        // changed. The published marker survives a KV failure or process exit.
        await registerFragmentGuards(home, sources.get(relative) ?? []);
        await finishArchive.get(relative)!();
      }
      phase = "LOCK_FAILED";
      return report;
    };
    phase = "LOCK_FAILED";
    return await (input.dryRun ? run() : withMemoryWorkspaceLock(home, run));
  } catch { return refuse(phase); }
}

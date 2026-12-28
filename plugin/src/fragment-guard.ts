import { createHash } from "node:crypto";
import { lstat, readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { writeMemoryCoreWorkspaceEntry } from "../../extensions/memory-core/src/dreaming-state.js";
import { fragmentGuardKey, readFragmentGuard, validSourceId } from "../../extensions/memory-core/src/memory-fragment-guard.js";
import { withMemoryWorkspaceLock } from "../../extensions/memory-core/src/memory-workspace-lock.js";
import { assertArchivePath } from "./memory-archive.js";

export { readFragmentGuard };
export type FragmentSource = { sessionId: string; messageId: string };

export const FRAGMENT_MARKER = "<!-- mem-plus-fragment-forgotten -->";
type Mask = { offsets: number[]; body: string[] };
const heading = /^## (?:\d{4}-\d\d-\d\dT\S+|unknown) · (?:user|assistant)$/u;
type HostBody = { heading: string; id?: string; body: string[] };
type ResolveSource = (heading: string, mask: Mask, id?: string) => string;

function matches(mask: Mask, lines: string[]) {
  return lines.length === mask.body.length && mask.body.every((line, i) => line.startsWith(FRAGMENT_MARKER) || line === lines[i]);
}

// Only read existing redactions; never put a source line into the guard KV.
function snapshotMasks(text: string, resolve?: ResolveSource) {
  const masks = new Map<string, Mask>();
  if (!text.includes(FRAGMENT_MARKER)) return masks;
  const lines = text.split(/\r?\n/u);
  const sessionId = /^\uFEFF?<!-- mem-plus-session:([A-Za-z0-9_-]{1,160}) -->$/u.exec(lines[0]!)?.[1];
  if (!sessionId) return masks;
  const boundaries: { line: number; id?: string }[] = [];
  let marked = false;
  let fence = "";
  let fencedHeading = false;
  let fencedId = false;
  for (let i = 1; i < lines.length; i++) {
    const line = lines[i]!;
    const delimiter = /^ {0,3}(`{3,}|~{3,})(.*)$/su.exec(line);
    if (delimiter) {
      if (!fence) fence = delimiter[1]!;
      else if (delimiter[1]!.startsWith(fence) && /^[ \t]*$/u.test(delimiter[2]!)) {
        fence = "";
        fencedHeading = fencedId = false;
      }
      continue;
    }
    if (!heading.test(line)) continue;
    const id = /^<!-- mem-plus-message:([A-Za-z0-9_-]{1,160}) -->$/u.exec(lines[i + 1] ?? "")?.[1];
    if (fence) {
      fencedHeading = true;
      if (id) fencedId = true;
      continue;
    }
    if (id) marked = true;
    boundaries.push({ line: i, id });
  }
  // A closed example is prose. An unterminated one may have swallowed the
  // next real message; never transfer its redaction to the preceding ID.
  if (marked ? fencedId : fencedHeading) throw new Error("AMBIGUOUS_FRAGMENT_SOURCE");
  if (marked && boundaries.some(b => !b.id && lines[b.line - 1] === "" && lines[b.line + 1] === "")) {
    throw new Error("AMBIGUOUS_FRAGMENT_SOURCE");
  }
  if (lines[2]?.startsWith("# ") && boundaries.some(b => b.id && (lines[b.line - 1] !== "" || lines[b.line + 2] !== ""))) {
    throw new Error("AMBIGUOUS_FRAGMENT_SOURCE");
  }
  const messages = marked ? boundaries.filter(b => b.id) : boundaries;
  const counts = new Map<string, number>();
  for (const b of messages) {
    const key = b.id ?? lines[b.line]!;
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  for (let i = 1; i < (messages[0]?.line ?? lines.length); i++) {
    if (i === 2 && lines[1] === "" && lines[4] === `- session: \`${sessionId}\``) continue;
    if (lines[i]!.startsWith(FRAGMENT_MARKER)) throw new Error("AMBIGUOUS_FRAGMENT_SOURCE");
  }
  for (const [index, b] of messages.entries()) {
    const start = b.line + (b.id ? 2 : 1);
    const end = messages[index + 1]?.line ?? lines.length;
    const offsets: number[] = [];
    for (let i = start; i < end; i++) if (lines[i]!.startsWith(FRAGMENT_MARKER)) offsets.push(i - start);
    if (!offsets.length) continue;
    const body = lines.slice(start, end);
    if (end === lines.length && body.at(-1) === "") {
      if (body.at(-2) === "" && body.at(-3) === "---") body.splice(-3);
      else if (body.at(-2) === "---") body.splice(-2);
    }
    const title = lines[b.line]!;
    const mask = { offsets, body };
    if (counts.get(b.id ?? title) !== 1) throw new Error("AMBIGUOUS_FRAGMENT_SOURCE");
    // A bare heading is prose in a marked snapshot. If the host is available,
    // also verify that it really belongs to this body (partially lost IDs).
    const id = resolve?.(title, mask, b.id) ?? b.id;
    if (!id) throw new Error("AMBIGUOUS_FRAGMENT_SOURCE");
    masks.set(id, mask);
  }
  return masks;
}

export function fragmentSourcesFromSnapshot(text: string): FragmentSource[] {
  const sessionId = /^\uFEFF?<!-- mem-plus-session:([A-Za-z0-9_-]{1,160}) -->/u.exec(text)?.[1];
  return sessionId ? [...snapshotMasks(text).keys()].map(messageId => ({ sessionId, messageId })) : [];
}

async function* matchingSnapshots(home: string, sessions: ReadonlySet<string>, destination?: string) {
  const root = await lstat(home).catch(error => {
    if (error.code === "ENOENT") return undefined;
    throw error;
  });
  if (!root) return;
  const suffixes = new Set([...sessions].map(id => `--${createHash("sha256").update(id).digest("hex").slice(0, 24)}.md`));
  const candidates = new Set<string>();
  if (destination) candidates.add(assertArchivePath(home, path.relative(home, destination).split(path.sep).join("/"), true));
  // Current filenames carry the same identity suffix across title changes,
  // project moves and archive boundaries. Never open unrelated transcripts.
  for (const relative of ["memory", "archive/memory"]) {
    const base = assertArchivePath(home, relative, true);
    const dirs = await readdir(base, { withFileTypes: true }).catch(error => {
      if (error.code === "ENOENT") return [];
      throw error;
    });
    for (const dir of dirs) {
      if (!dir.isDirectory() || dir.isSymbolicLink()) continue;
      const folder = path.join(base, dir.name);
      for (const file of await readdir(folder, { withFileTypes: true })) {
        if (file.isFile() && suffixes.has(file.name.slice(-29))) candidates.add(path.join(folder, file.name));
      }
    }
  }
  for (const file of candidates) {
    const info = await lstat(file).catch(error => {
      if (error.code === "ENOENT") return undefined;
      throw error;
    });
    if (!info || info.isDirectory()) continue;
    if (!info.isFile() || info.nlink !== 1) throw new Error("UNSAFE_FRAGMENT_SOURCE");
    const text = await readFile(file, "utf8");
    const sessionId = /^\uFEFF?<!-- mem-plus-session:([A-Za-z0-9_-]{1,160}) -->\r?\n/u.exec(text)?.[1];
    if (!text.includes(FRAGMENT_MARKER)) continue;
    if (sessionId && sessions.has(sessionId)) yield text;
    else if (file === destination) throw new Error("AMBIGUOUS_FRAGMENT_SOURCE");
  }
}

// Recovery can precede the first successful snapshot. Scan the inventory once
// for the entire batch; the ordinary settle path already imported these IDs.
export async function importCaptureFragmentGuards(records: readonly { sessionId: string }[], home: string) {
  const sessions = new Set(records.map(record => record.sessionId));
  const sources: FragmentSource[] = [];
  for await (const text of matchingSnapshots(home, sessions)) {
    for (const source of fragmentSourcesFromSnapshot(text)) sources.push(source);
  }
  await registerFragmentGuards(home, sources);
}

/** Called under publication admission. A standalone scrub may have only
 * changed Markdown. Import its identities before replacing the last copy. */
export async function snapshotFragmentGuard(home: string, sessionId: string, destination: string, host?: Iterable<HostBody>) {
  const masks = new Map<string, Mask[]>();
  let candidates: Map<string, HostBody | null> | undefined;
  const byId = new Map<string, HostBody>();
  const resolve: ResolveSource = (title, mask, id) => {
    if (!candidates) {
      candidates = new Map();
      for (const message of host ?? []) {
        candidates.set(message.heading, candidates.has(message.heading) ? null : message);
        if (message.id) byId.set(message.id, message);
      }
    }
    const message = id ? byId.get(id) : candidates.get(title);
    if ((!id && title.startsWith("## unknown")) || !message || !validSourceId(message.id) ||
        ((!id || mask.body.some(line => heading.test(line))) && !matches(mask, message.body.join("\n").split(/\r?\n/u)))) {
      throw new Error("AMBIGUOUS_FRAGMENT_SOURCE");
    }
    return message.id;
  };
  let titleForgotten = false;
  for await (const text of matchingSnapshots(home, new Set([sessionId]), destination)) {
    const title = text.slice(0, 512).split(/\r?\n/u, 3)[2];
    if (title?.startsWith(FRAGMENT_MARKER) || title === `# ${FRAGMENT_MARKER}`) titleForgotten = true;
    for (const [id, mask] of snapshotMasks(text, host ? resolve : undefined)) {
      const copies = masks.get(id) ?? [];
      copies.push(mask);
      masks.set(id, copies);
    }
  }
  const forgotten = new Set(await readFragmentGuard(home, sessionId));
  const discovered = [...masks.keys()].filter(id => !forgotten.has(id));
  await registerFragmentGuards(home, discovered.map(messageId => ({ sessionId, messageId })));
  for (const id of discovered) forgotten.add(id);
  return { forgotten, titleForgotten, redact(id: string, body: string[]) {
    if (!forgotten.has(id)) return body;
    const copies = masks.get(id);
    const hidden = ["", FRAGMENT_MARKER, ""];
    if (!copies) return hidden;
    const lines = body.join("\n").split(/\r?\n/u);
    const removed = new Set<number>();
    for (const mask of copies) {
      if (!matches(mask, lines)) return hidden;
      for (const i of mask.offsets) removed.add(i);
    }
    return lines.map((line, i) => removed.has(i) ? FRAGMENT_MARKER : line);
  } };
}

/** Register proven host identities under the same
 * reentrant home lock as publication. Retries only extend the existing set.
 * Never persist the caller's object: it can include the selected plaintext. */
export async function registerFragmentGuards(workspaceDir: string, sources: readonly FragmentSource[]): Promise<void> {
  const grouped = new Map<string, Set<string>>();
  for (const { sessionId, messageId } of sources) {
    if (!validSourceId(sessionId) || !validSourceId(messageId)) throw new Error("INVALID_FRAGMENT_SOURCE");
    const ids = grouped.get(sessionId) ?? new Set<string>();
    ids.add(messageId);
    grouped.set(sessionId, ids);
  }
  if (!grouped.size) return;
  await withMemoryWorkspaceLock(workspaceDir, async () => {
    for (const [sessionId, ids] of grouped) {
      const existing = await readFragmentGuard(workspaceDir, sessionId);
      for (const id of existing) ids.add(id);
      if (ids.size === existing.size) continue;
      await writeMemoryCoreWorkspaceEntry({ ...fragmentGuardKey(workspaceDir, sessionId), value: [...ids] });
    }
  });
}

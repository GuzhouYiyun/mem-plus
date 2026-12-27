import { createHash } from "node:crypto";
import { open, readdir } from "node:fs/promises";
import path from "node:path";
import { fileVersion } from "./index-publication.js";
import { projectSlug, titleSlug } from "./paths.js";

// Like OpenClaw's resolveSessionTranscriptPathInDir, keep identity stable
// across title changes. The first title remains a readable filename hint.
type Revision = { file: string; session: string; updated: number; stamp: string };
const headers = new Map<string, { stamp: string; revision?: Revision }>();
const filename = /^\d{4}-\d{2}-\d{2}-(.+)\.md$/u;
const suffix = (session: string) => `--${createHash("sha256").update(session).digest("hex").slice(0, 24)}`;

async function revisionOf(file: string): Promise<Revision | undefined> {
  const slug = filename.exec(path.basename(file))?.[1];
  if (!slug) return;
  const { stamp } = fileVersion(file);
  const cached = headers.get(file);
  if (cached?.stamp === stamp) return cached.revision;
  const handle = await open(file, "r");
  let text: string;
  try {
    const buffer = Buffer.alloc(4096);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    text = buffer.toString("utf8", 0, bytesRead).replaceAll("\r\n", "\n");
  } finally { await handle.close(); }
  const session = /^<!-- mem-plus-session:([A-Za-z0-9_-]{1,160}) -->\n/u.exec(text)?.[1];
  const lines = text.split("\n");
  const workspace = /^- project: `(.+)`$/u.exec(lines[5] ?? "")?.[1];
  const updated = Date.parse(/^- updated: (\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z)$/u.exec(lines[7] ?? "")?.[1] ?? "");
  let revision: Revision | undefined;
  // A legacy name reflects the first title (or the session fallback), even
  // once a later snapshot has replaced the title inside the document.
  if (session && workspace && lines[2]?.startsWith("# ") && lines[4] === `- session: \`${session}\`` && lines[9] === "---" &&
      path.basename(path.dirname(file)) === projectSlug(workspace) &&
      (slug.endsWith(suffix(session)) || slug === titleSlug("", session) || /^[a-z0-9一-鿿-]{1,60}$/u.test(slug))) {
    revision = { file, session, updated, stamp };
  }
  if (headers.size >= 2048) headers.clear();
  headers.set(file, { stamp, revision });
  return revision;
}

function newest(a: Revision, b: Revision) {
  return (b.updated || 0) - (a.updated || 0) || a.file.localeCompare(b.file);
}

export async function snapshotDestination(target: string, legacy: string, session: string): Promise<string> {
  const dir = path.dirname(target);
  const entries = await readdir(dir, { withFileTypes: true }).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return [];
    throw error;
  });
  const matches: Revision[] = [];
  const ending = `${suffix(session)}.md`;
  for (const entry of entries) {
    if (!entry.isFile() || !filename.test(entry.name)) continue;
    if (/--[a-f0-9]{24}\.md$/u.test(entry.name) && !entry.name.endsWith(ending)) continue;
    const file = path.join(dir, entry.name);
    const revision = await revisionOf(file).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT" && (entry.name.endsWith(ending) || file === legacy)) throw error;
      return undefined;
    });
    if (revision?.session === session) matches.push(revision);
  }
  if (matches.length) return matches.sort(newest)[0]!.file;
  // Early snapshots may contain only a marker. Accept those only at the
  // exact legacy path, never when searching other titles for a match.
  if (entries.some(entry => entry.isFile() && entry.name === path.basename(legacy))) {
    const handle = await open(legacy, "r");
    try {
      const marker = Buffer.from(`<!-- mem-plus-session:${session} -->\n`);
      const buffer = Buffer.alloc(marker.length);
      await handle.read(buffer, 0, buffer.length, 0);
      if (buffer.equals(marker)) return legacy;
    } finally { await handle.close(); }
  }
  return target;
}

// Only a strictly later host timestamp proves supersession. Copies and
// restores change filesystem mtimes. Leave ambiguous versions searchable.
export async function supersededSnapshots(files: readonly { file: string }[]) {
  const groups = new Map<string, Revision[]>();
  for (const { file } of files) {
    const revision = await revisionOf(file).catch(() => undefined);
    if (!revision || !Number.isFinite(revision.updated)) continue;
    const key = `${path.dirname(file)}\0${revision.session}`;
    const group = groups.get(key) ?? [];
    group.push(revision);
    groups.set(key, group);
  }
  const older = new Map<string, { previous: Revision; latest: Revision }>();
  for (const group of groups.values()) {
    if (group.length < 2) continue;
    const latest = group.sort(newest)[0]!;
    for (const previous of group) {
      if (previous.updated < latest.updated) older.set(previous.file, { previous, latest });
    }
  }
  return older;
}

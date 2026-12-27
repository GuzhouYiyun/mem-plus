// Project scoping for recall: which repository a memory belongs to, and which
// repositories the current session is working in.
//
// UPSTREAM: `src/agents/project-memory-scope.ts` (openclaw), ported whole. That file
// is not vendored here, and neither is its one missing dependency
// (`src/infra/lru-cache.ts`); `src/plugins/plugin-lru-cache.ts` exposes the same
// `get`/`set` surface and is used instead.
//
// WHAT THIS IS FOR
//   Upstream does not partition memory files by repository. It annotates each entry
//   with `<!-- project: KEY -->` and filters at injection and ranking time, so a new
//   session starts with an empty active-key set and therefore sees nothing scoped to
//   another repository. mem-plus had the reader half (`extractProjectKeysFromCuratedEntry`
//   feeding `units.project_key`, the trigger gate, and `buildProjectMemoryBootstrap`)
//   and no writer, so every entry was unannotated, which upstream defines as *global*.
//   That is the shape of the cross-session leak: a curated entry from one repository
//   injected into a session working in another.
//
// KEY IDENTITY
//   `resolveUncachedProjectKey` is upstream verbatim in behaviour: the normalised
//   `origin` remote when there is one, so ordinary clones and linked worktrees of the
//   same repository converge and forks (different remotes) stay apart; the canonical
//   local root otherwise. Host is lower-cased, remote path case is preserved — see the
//   upstream comments for why folding either way is the wrong trade.
//
// Bind each request to its workspace. OpenCode can move a session to another
// directory, so previously visited keys must not grant access on the next turn.
import path from "node:path";
import { PluginLruCache } from "../../src/plugins/plugin-lru-cache.js";
import { runCommandWithTimeout } from "../../src/process/exec.js";
import { parseGitUrl } from "../../src/agents/utils/git.js";
import {
  extractProjectKeysFromCuratedEntry,
  normalizeProjectAnnotationKey,
} from "../../packages/memory-host-sdk/src/host/curated-annotations.js";
// Port seam: engine-storage re-exports these exact upstream helpers alongside
// OpenClaw database/backends. Project scoping only needs the annotation leaves
// (memory-chain.md §5); keep their behavior without loading unrelated runtimes.
import { splitCuratedMarkdownEntries } from "../../packages/memory-host-sdk/src/host/markdown-chunks.js";

/** Upstream's `MAX_PROJECT_KEY_CACHE_ENTRIES`. */
const MAX_PROJECT_KEY_CACHE_ENTRIES = 128;
/** Upstream's `GIT_CONFIG_TIMEOUT_MS`; matches its note about cheap git reads. */
const GIT_CONFIG_TIMEOUT_MS = 4_000;

const projectKeyByRepoRoot = new PluginLruCache<Promise<string>>(
  MAX_PROJECT_KEY_CACHE_ENTRIES,
);

/**
 * Upstream's `escapeProjectKeyForAnnotation`. `%` first: it is the escape character
 * for the rest, so escaping it late would produce keys that unescape to something else.
 */
function escapeProjectKeyForAnnotation(value: string): string {
  return value
    .replaceAll("%", "%25")
    .replaceAll(";", "%3b")
    .replaceAll("<", "%3c")
    .replaceAll(">", "%3e")
    .replaceAll("\r", "%0d")
    .replaceAll("\n", "%0a");
}

/**
 * Upstream's `resolveUncachedProjectKey`. Userinfo is deliberately folded out so SSH
 * and HTTPS clones of one repository agree; upstream accepts the resulting rare
 * same-host/same-path collision across SSH accounts as the lesser evil.
 */
async function resolveUncachedProjectKey(repoRoot: string): Promise<string> {
  try {
    const result = await runCommandWithTimeout(
      ["git", "-C", repoRoot, "config", "--get", "remote.origin.url"],
      { timeoutMs: GIT_CONFIG_TIMEOUT_MS },
    );
    if (result.code === 0) {
      const source = parseGitUrl(`git:${result.stdout.trim()}`);
      if (source) {
        return escapeProjectKeyForAnnotation(
          `${source.host.toLowerCase()}/${source.path}`,
        );
      }
    }
  } catch {
    // Repositories without an origin intentionally use their canonical local root.
  }
  return `path:${escapeProjectKeyForAnnotation(repoRoot)}`;
}

/** Upstream's `resolveProjectKey`: one stable identity per root, git spawned once. */
export function resolveProjectKey(repoRoot: string): Promise<string> {
  const canonicalRoot = path.resolve(repoRoot);
  const cached = projectKeyByRepoRoot.get(canonicalRoot);
  if (cached) return cached;
  const pending = resolveUncachedProjectKey(canonicalRoot);
  projectKeyByRepoRoot.set(canonicalRoot, pending);
  return pending;
}

// Older hand-written workspace sections have a title and a quoted absolute
// directory in the body. A basename alone cannot distinguish two checkouts.
export function visibleCuratedEntries<T extends { text: string; projectKey?: string | null }>(
  entries: readonly T[], keys: readonly string[], workspaceDir?: string,
): T[] {
  const active = new Set(keys.map(normalizeProjectAnnotationKey).filter(Boolean));
  if (!active.size) return [];
  const visible: T[] = [];
  const normalize = (p: string) => process.platform === "win32" ? path.resolve(p).toLowerCase() : path.resolve(p);
  const sections: { level: number; allowed: boolean }[] = [];
  for (let i = 0; i < entries.length; i++) {
    const first = entries[i]!;
    const title = first.text.split("\n", 1)[0]!.trim();
    const level = /^(#{1,6})(?:\s|$)/u.exec(title)?.[1]?.length;
    const annotations = extractProjectKeysFromCuratedEntry(first.text);
    let allowed = (!first.projectKey || first.projectKey.split(";").every(key => active.has(key.trim()))) &&
      (!annotations.annotated || (annotations.valid && annotations.keys.every(key => active.has(key))));
    if (level) {
      while (sections.length && sections[sections.length - 1]!.level >= level) sections.pop();
    }
    const heading = /^#{1,6}\s+(.+?)\s+工作区(?:\s*[·|｜]\s*[^\n]*)?\s*$/u.exec(title);
    if (heading && level && !annotations.annotated && !first.projectKey) {
      const boundary = new RegExp(`^#{1,${level}}(?:\\s|$)`, "u");
      const dirs = new Set<string>();
      for (let j = i; j < entries.length; j++) {
        if (j > i && boundary.test(entries[j]!.text)) break;
        for (const match of entries[j]!.text.matchAll(/`([^`\r\n]+)`/gu)) {
          const dir = match[1]!;
          if (path.isAbsolute(dir) && path.basename(dir) === heading[1]) dirs.add(normalize(dir));
        }
      }
      allowed = !!workspaceDir && dirs.size === 1 && dirs.has(normalize(workspaceDir));
    }
    if (level) sections.push({ level, allowed });
    if (allowed && sections.every(section => section.allowed)) visible.push(first);
  }
  return visible;
}

/**
 * Upstream's `filterProjectScopedCuratedContextFiles`, narrowed to one file's text.
 *
 * Upstream applies it to the curated context files the host is about to inject; the
 * section boundaries also constrain child entries here. Outside scoped sections,
 * an entry survives when it carries no `project` annotation
 * (upstream's "unannotated means global") or when it is annotated, valid, and every
 * one of its keys is active. An entry that is annotated but malformed is dropped --
 * `extractProjectKeysFromCuratedEntry` reports `valid: false` for a key count that
 * disagrees with the marker count, and upstream's filter requires `valid` before it
 * admits anything.
 *
 * Splitting is upstream's `splitCuratedMarkdownEntries`; it is imported rather than
 * reimplemented because the entry boundary decides which annotations belong to which
 * entry, and a second boundary rule here would silently scope the wrong lines.
 */
export function filterProjectScopedCuratedContext(
  content: string,
  keys: readonly string[],
  workspaceDir?: string,
): string {
  return visibleCuratedEntries(splitCuratedMarkdownEntries(content), keys, workspaceDir)
    .map((entry) => entry.text)
    .join("\n");
}

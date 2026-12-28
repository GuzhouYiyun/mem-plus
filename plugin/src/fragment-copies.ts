import { createHash } from "node:crypto";
import { CAPTURE_PROMPTS_NAMESPACE } from "../../extensions/memory-core/src/capture/constants.js";
import { listAllCapturePrompts } from "../../extensions/memory-core/src/capture/landing.js";
import { readMemoryPreimages } from "../../extensions/memory-core/src/dreaming-consolidation-artifacts.js";
import {
  deleteMemoryCoreWorkspaceEntry, DREAMING_MEMORY_BACKUP_NAMESPACE, readMemoryCoreWorkspaceEntries,
  readMemoryCoreWorkspaceEntry, SHORT_TERM_PHASE_SIGNAL_NAMESPACE, SHORT_TERM_RECALL_NAMESPACE,
  writeMemoryCoreWorkspaceEntry,
} from "../../extensions/memory-core/src/dreaming-state.js";
import { withMemoryWorkspaceLock } from "../../extensions/memory-core/src/memory-workspace-lock.js";
import type { ShortTermPhaseSignalEntry, ShortTermRecallEntry } from "../../extensions/memory-core/src/short-term-promotion-types.js";
import { FRAGMENT_MARKER, registerFragmentGuards, type FragmentSource } from "./fragment-guard.js";

const hash = (text: string) => createHash("sha256").update(text).digest("hex");
type Scrub = (text: string) => { lines: number; content: string };

// Prompt text is untrusted prose: even a pasted snapshot header is a body line.
function scrubPrompt(text: string, terms: string[]) {
  let lines = 0;
  const content = text.replace(/[^\n]+/gu, (raw, offset: number) => {
    const crlf = raw.endsWith("\r") && offset + raw.length < text.length;
    const line = crlf ? raw.slice(0, -1) : raw;
    if (line === FRAGMENT_MARKER || !terms.some(term => line.includes(term))) return raw;
    lines++;
    return FRAGMENT_MARKER + (crlf ? "\r" : "");
  });
  return { lines, content };
}

async function inventory(home: string, terms: string[], scrub: Scrub) {
  const sources: FragmentSource[] = [];
  const totals = new Map<string, number>();
  const fingerprints: string[] = [];
  const changes: Array<() => Promise<void>> = [];
  function stage(namespace: string, workspaceDir: string, key: string, before: unknown, after?: unknown, source?: FragmentSource) {
    const address = { namespace, workspaceDir, key };
    const expected = hash(JSON.stringify(before));
    fingerprints.push(hash(JSON.stringify([address, expected, after])));
    changes.push(async () => {
      const current = await readMemoryCoreWorkspaceEntry(address);
      if (current === undefined || hash(JSON.stringify(current)) !== expected) throw new Error("SOURCE_CHANGED");
      if (after === undefined) await deleteMemoryCoreWorkspaceEntry(address);
      else await writeMemoryCoreWorkspaceEntry({ ...address, value: after });
      if (source) await registerFragmentGuards(home, [source]);
    });
  }
  function count(path: string, lines: number) {
    totals.set(path, (totals.get(path) ?? 0) + lines);
  }

  // Recall projections fold whitespace and carry generation-bound keys. Invalidate
  // the whole projection and its phase signal, as in memory-forget.ts.
  const keys = new Set<string>();
  const recalls = await readMemoryCoreWorkspaceEntries<ShortTermRecallEntry>({
    workspaceDir: home, namespace: SHORT_TERM_RECALL_NAMESPACE,
  });
  const needles = terms.map(term => term.replace(/\s+/gu, " "));
  const matched = recalls.filter(({ key, value }) => {
    if (!needles.some(term => value.snippet.includes(term))) return false;
    keys.add(key);
    keys.add(value.key);
    count("[短期召回]", value.snippet.split(/\r?\n/u).filter(line => needles.some(term => line.includes(term))).length);
    return true;
  });
  if (keys.size) {
    for (const { key, value } of await readMemoryCoreWorkspaceEntries<ShortTermPhaseSignalEntry>({
      workspaceDir: home, namespace: SHORT_TERM_PHASE_SIGNAL_NAMESPACE,
    })) {
      if (keys.has(key) || keys.has(value.key)) stage(SHORT_TERM_PHASE_SIGNAL_NAMESPACE, home, key, value);
    }
    for (const { key, value } of matched) stage(SHORT_TERM_RECALL_NAMESPACE, home, key, value);
  }
  for (const { key, value } of await readMemoryPreimages(home)) {
    const { lines, content } = scrub(value.content);
    if (!lines) continue;
    count("[整合备份]", lines);
    stage(DREAMING_MEMORY_BACKUP_NAMESPACE, home, key, value, { ...value, content, contentHash: hash(content) });
  }
  // Landing uses the original project directory, even after a project move.
  for (const prompt of await listAllCapturePrompts()) {
    if (!terms.some(term => prompt.content.includes(term))) continue;
    const { lines, content } = scrubPrompt(prompt.content, terms);
    if (!lines) continue;
    const { sessionId, messageId, workspaceDir } = prompt;
    sources.push({ sessionId, messageId });
    count("[捕获原文]", lines);
    stage(CAPTURE_PROMPTS_NAMESPACE, workspaceDir, `${sessionId}:${messageId}`, prompt, {
      ...prompt, content,
      // Keep the sanitized record out of pending sweeps, which would delete it.
      ...(prompt.captured === 0 && !prompt.withdrawn ? { withdrawn: "cancelled" } : {}),
    }, { sessionId, messageId });
  }
  const files = [...totals].map(([path, lines]) => ({ path, lines }));
  return { files, sources, digest: hash(JSON.stringify(fingerprints.sort())), changes };
}

export async function planFragmentCopies(home: string, terms: string[], scrub: Scrub) {
  const { files, sources, digest } = await inventory(home, terms, scrub);
  const apply = async (): Promise<void> => {
    await withMemoryWorkspaceLock(home, async () => {
      const current = await inventory(home, terms, scrub);
      if (current.digest !== digest) throw new Error("SOURCE_CHANGED");
      for (const change of current.changes) await change();
    });
  };
  return { files, digest, sources, apply };
}

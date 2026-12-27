import { stripMemoryAnnotationCarriers } from "../../packages/memory-host-sdk/src/host/curated-annotations.js";

// Legacy promotion copied entire capture envelopes and sometimes just the tags.
// Keep the indexed source intact for explicit historical searches. A chunk can
// include the next entry's marker, even truncated in the middle of its key.
const marker = /^\s*<!--\s*openclaw-memory-promotion:/u;
const source = / Source: memory\/[^\r\n]+\.md#L\d+(?:-L?\d+)?$/u;

function legacyEnvelope(line: string): boolean {
  return /^- ## \d{4}-\d\d-\d\dT\S+ · auto-capture · /u.test(line) ||
    (/^- Tags: /u.test(line) && source.test(line));
}

export function automaticExcerpt(entry: { path: string; snippet: string; snapshotRole?: string }): string {
  const text = stripMemoryAnnotationCarriers(entry.snippet).trim();
  if (entry.snapshotRole) return !text || entry.snapshotRole === "tool" ? "" : `[transcript: ${entry.snapshotRole}] ${text}`;
  if (entry.path !== "MEMORY.md") return text;
  return text.split(/\r?\n/u).filter(line => !marker.test(line) && !legacyEnvelope(line))
    .join("\n").trim().replace(/^- /u, "");
}

// Apply only after provenance, project, forget and block-budget checks. Match
// the complete rendered fact, never just a shared source path or a short prefix.
export function renderCuratedContext(content: string, system: readonly unknown[]): string {
  const delivered = new Set<string>();
  for (const part of system) {
    const text = (part as { text?: unknown } | null)?.text;
    if (typeof text !== "string" || !text.startsWith("## Project Memory\n")) continue;
    for (const line of text.split("\n")) {
      const match = /^- (.+) \(Source: MEMORY\.md#L\d+\)$/u.exec(line);
      if (match) delivered.add(match[1]!);
    }
  }
  const lines = stripMemoryAnnotationCarriers(content).split(/\r?\n/u);
  return lines.filter(line => {
    if (marker.test(line) || legacyEnvelope(line)) return false;
    if (!line.startsWith("- ")) return true;
    const fact = line.slice(2).replace(/\s+/gu, " ").trim();
    if (delivered.has(fact)) return false;
    if (source.test(line)) delivered.add(fact);
    return true;
  }).join("\n").replace(/^## Consolidated Memory \(\d{4}-\d\d-\d\d\)[ \t]*\n*(?=^## |(?![\s\S]))/gmu, "").trim();
}

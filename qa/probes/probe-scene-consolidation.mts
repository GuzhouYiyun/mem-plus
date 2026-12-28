// bun qa/probes/probe-scene-consolidation.mts
// Exercise record -> rank -> source rehydration -> real promotion publication.
// Model replies are controlled; storage, file locks, CAS, backups and scrub are real.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";

if (process.argv[2] !== "--child") {
  const root = await mkdtemp("C:/Users/21991/AppData/Local/Temp/opencode/scene-consolidation-");
  try {
    const child = Bun.spawn([process.execPath, import.meta.path, "--child", root], { stdout: "inherit", stderr: "inherit" });
    assert.equal(await child.exited, 0);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
} else {
  const root = process.argv[3]!;
  process.env.OPENCLAW_STATE_DIR = join(root, "state");
  process.env.XDG_CONFIG_HOME = join(root, "config");
  const { configureMemoryCoreDreamingState } = await import("../../extensions/memory-core/src/dreaming-state.js");
  const { createStorageOpenKeyedStore } = await import("../../plugin/src/kv.js");
  const { recordShortTermRecalls } = await import("../../extensions/memory-core/src/short-term-promotion-record.js");
  const { rankShortTermPromotionCandidates } = await import("../../extensions/memory-core/src/short-term-promotion.js");
  const { applyShortTermPromotions } = await import("../../extensions/memory-core/src/short-term-promotion-apply.js");
  const { readStore } = await import("../../extensions/memory-core/src/short-term-promotion-store.js");
  const { readMemoryPreimages } = await import("../../extensions/memory-core/src/dreaming-consolidation-artifacts.js");
  const { extractPromotionKeys, commitMemoryContent, hashMemoryContent, MemoryWriteConflictError } =
    await import("../../extensions/memory-core/src/short-term-promotion-memory-write.js");
  const { withMemoryWorkspaceLock } = await import("../../extensions/memory-core/src/memory-workspace-lock.js");
  const { scrubMemoryContent } = await import("../../extensions/memory-core/src/memory-forget-content.js");
  const state = new Map<string, unknown>();
  configureMemoryCoreDreamingState(createStorageOpenKeyedStore({ storage: {
    get: async (key: string) => state.get(key),
    set: async (key: string, value: unknown) => { state.set(key, value); },
    remove: async (key: string) => { state.delete(key); },
    scan: async ({ prefix }: { prefix: string }) => ({ entries: [...state]
      .filter(([key]) => key.startsWith(prefix)).map(([key, value]) => ({ key, value })) }),
  } } as never));
  const nowMs = Date.parse("2026-11-21T08:00:00Z");
  const nowIso = new Date(nowMs).toISOString();
  const logger = { info: (_: string) => {}, warn: (_: string) => {} };
  const thresholds = { minScore: 0, minRecallCount: 1, minUniqueQueries: 1, maxAgeDays: 30 };
  const oldEntry = "- The board uses the original USB controller. Source: memory/alpha/2026-11-19.md#L1-L1 <!-- project: repo/alpha -->";
  const oldMemory = `# Long-Term Memory\n\n<!-- openclaw-memory-promotion:memory:memory/alpha/2026-11-19.md:1:1 -->\n${oldEntry}\n- Keep source provenance.\n- Preserve user-authored text.\n- Keep project isolation.\n`;
  let passed = 0;
  const scenarios = ["success", "retry", "bad-scene", "unknown-key", "metadata", "null-entry", "source-race", "memory-race", "untrusted", "conflict", "handwritten", "cross-project", "older-source", "shared-scene",
    "automatic-merge", "handwritten-merge", "handwritten-merge-plain", "detached-merge", "unrelated-merge",
    "restore-merge", "restore-merge-edited"] as const;
  for (const scenario of scenarios) {
    const workspaceDir = join(root, scenario);
    const sourcePath = scenario === "older-source" ? "memory/alpha/2026-11-18.md" : "memory/alpha/2026-11-20.md";
    const snippet = "The board now uses a dedicated USB controller because the original controller dropped packets.";
    const source = join(workspaceDir, sourcePath);
    await mkdir(dirname(source), { recursive: true });
    await writeFile(source, `- ${snippet}\n`);
    const memoryPath = join(workspaceDir, "MEMORY.md");
    const merge = scenario.includes("-merge");
    // Identical fact and citation, with only the promotion marker distinguishing ownership.
    const citation = scenario === "handwritten-merge-plain" ? "" : " Source: memory/alpha/2026-11-19.md#L1-L1";
    const prior = merge && scenario !== "unrelated-merge" ? `- ${snippet}${citation} <!-- project: repo/alpha -->` : oldEntry;
    const base = oldMemory.replace(oldEntry, prior);
    const previous = scenario.startsWith("handwritten") ? base.replace(/<!-- openclaw-memory-promotion:[^\n]* -->\n/u, "") :
      scenario === "detached-merge" ? base.replace(prior, `- Another generated entry.\n${prior}`) : base;
    await writeFile(memoryPath, previous);
    const inputs = [{ path: sourcePath, startLine: 1, endLine: 1, snippet }];
    if (scenario === "shared-scene") {
      const second = "The controller needs a separate power supply to avoid disconnects.";
      await writeFile(source, `- ${snippet}\n- ${second}\n`);
      inputs.push({ path: sourcePath, startLine: 2, endLine: 2, snippet: second });
    }
    await recordShortTermRecalls({ workspaceDir, query: "controller wiring decision", nowMs,
      results: inputs.map(input => ({ ...input, source: "memory" as const, score: 0.9,
        projectKey: scenario === "cross-project" ? "repo/beta" : "repo/alpha",
        provenance: { originClass: scenario === "untrusted" ? "untrusted" : "agent", sessionKind: "interactive", observedAt: nowMs },
      })),
    });
    const candidates = await rankShortTermPromotionCandidates({ workspaceDir, ...thresholds, nowMs });
    let calls = 0;
    let fail = scenario === "retry";
    const subagent = { complete: async ({ message, extraSystemPrompt }: { message: string; extraSystemPrompt?: string }) => {
      calls++;
      if (fail) throw new Error("model unavailable");
      const request = JSON.parse(message);
      if (extraSystemPrompt?.includes("Organize supplied memory")) {
        assert.equal(request.evidence.length, inputs.length);
        const keys = request.evidence.map((entry: { key: string }) => entry.key);
        return { text: JSON.stringify({ scenes: scenario === "bad-scene" ? [] : [{ keys, summary: "Board connectivity: controller selection and power requirements." }] }) };
      }
      if (extraSystemPrompt?.includes("Distill supplied evidence")) {
        if (scenario === "source-race") await writeFile(source, "- Source changed during model work.\n");
        return { text: JSON.stringify({ entries: request.evidence.map((entry: { key: string }, index: number) => ({
          key: scenario === "unknown-key" ? "invented-key" : entry.key,
          entry: scenario === "null-entry" ? null : scenario === "metadata" ? "Tags: controller, memory" :
            index === 0 ? "Use a dedicated USB controller when the original board controller drops packets." : "Power the controller separately to avoid disconnects.",
        })) }) };
      }
      const replaces = ["conflict", "handwritten", "cross-project", "older-source"].includes(scenario);
      if (scenario === "memory-race") await writeFile(memoryPath, `${previous}- Concurrent owner addition.\n`);
      return { text: JSON.stringify({ operations: request.candidates.map((entry: { key: string }) => ({
        candidateKey: entry.key, action: merge ? "merged" : replaces ? "superseded" : "added",
        changeType: merge ? "reinforcement" : replaces ? "conflict" : "new_rule", priorEntries: merge || replaces ? [prior] : [],
      })) }) };
    } };
    const apply = () => applyShortTermPromotions({ agentId: "main", workspaceAgentIds: ["main"], workspaceDir,
      candidates, ...thresholds, nowMs, consolidation: { requireDistillation: true, subagent, logger } });
    let result = await apply();
    if (scenario === "retry") {
      assert.equal(result.applied, 0);
      assert.equal(await readFile(memoryPath, "utf8"), previous);
      assert.ok(Object.values((await readStore(workspaceDir, nowIso)).entries).every(entry => !entry.promotedAt));
      fail = false;
      result = await apply();
    }
    const restore = scenario === "restore-merge" || scenario === "restore-merge-edited";
    const success = restore || ["success", "retry", "conflict", "shared-scene", "automatic-merge"].includes(scenario);
    const memory = await readFile(memoryPath, "utf8");
    if (merge && !restore) {
      assert.equal(calls, 3, `${scenario}: reached consolidation`);
      assert.equal(candidates.length, 1);
      const key = candidates[0]!.key;
      const scrubbed = scrubMemoryContent({ content: memory, entryKeys: new Set([key]), sessionIds: new Set(), corpusSnippets: new Set(), agentId: "main" });
      if (scrubbed.content !== memory) await writeFile(memoryPath, scrubbed.content);
      const after = await readFile(memoryPath, "utf8");
      if (success) {
        assert.deepEqual(extractPromotionKeys(memory), [key]);
        assert.ok(!memory.includes(prior));
        assert.equal(scrubbed.removedEntries, 1);
        assert.doesNotMatch(after, /Use a dedicated USB controller|openclaw-memory-promotion/);
        assert.match(after, /Keep project isolation/);
      } else {
        assert.deepEqual({ applied: result.applied, published: memory, after },
          { applied: 0, published: previous, after: previous }, scenario);
      }
    }
    assert.equal(result.applied, success ? inputs.length : 0, `${scenario}: applied count`);
    if (success) {
      assert.match(memory, /Use a dedicated USB controller/);
      assert.doesNotMatch(memory, /Tags:|Request:|Outcome:/);
      assert.match(memory, /Source: memory\/alpha\/2026-11-20\.md#L1-L1/);
      const diary = await readFile(join(workspaceDir, "DREAMS.md"), "utf8");
      assert.match(diary, /Scene: Board connectivity/);
      assert.ok(candidates.every(candidate => extractPromotionKeys(diary).includes(candidate.key)));
      assert.ok((await readMemoryPreimages(workspaceDir)).some(backup => backup.value.content === previous));
      for (const candidate of candidates) {
        const scrubbed = scrubMemoryContent({ content: diary, entryKeys: new Set([candidate.key]), sessionIds: new Set(), corpusSnippets: new Set(), agentId: "main" });
        assert.doesNotMatch(scrubbed.content, /Scene: Board connectivity/);
      }
      if (scenario === "conflict" || merge) assert.ok(!memory.includes(prior));
      else assert.ok(memory.includes(prior));
      if (restore) {
        // Only this isolated fixture knows which publication succeeded and its exact postimage.
        // A retained preimage alone proves neither. This is not an undo endpoint.
        const backups = await readMemoryPreimages(workspaceDir);
        assert.equal(backups.length, 1);
        const backup = backups[0]!.value;
        assert.equal(hashMemoryContent(backup.content), backup.contentHash);
        const key = candidates[0]!.key;
        assert.deepEqual(extractPromotionKeys(memory), [key]);
        const promotedAt = (await readStore(workspaceDir, nowIso)).entries[key]?.promotedAt;
        assert.ok(promotedAt);
        const restoreFile = () => withMemoryWorkspaceLock(workspaceDir, () => commitMemoryContent({
          workspaceDir, filePath: memoryPath, tempPrefix: "MEMORY.md.restore-test",
          expectedHash: hashMemoryContent(memory), content: backup.content,
        }));
        if (scenario === "restore-merge-edited") {
          const edited = `${memory}- Subsequent handwritten decision.\n`;
          await writeFile(memoryPath, edited);
          await assert.rejects(restoreFile, MemoryWriteConflictError);
          assert.equal(await readFile(memoryPath, "utf8"), edited);
        } else {
          await restoreFile();
          assert.deepEqual(await readFile(memoryPath), Buffer.from(previous));
          await assert.rejects(restoreFile, MemoryWriteConflictError);
        }
        // File-only restoration still leaves the promotion state and audit trail intact.
        assert.equal((await readStore(workspaceDir, nowIso)).entries[key]?.promotedAt, promotedAt);
        assert.equal(await readFile(join(workspaceDir, "DREAMS.md"), "utf8"), diary);
      }
    } else {
      assert.equal(memory, scenario === "memory-race" ? `${previous}- Concurrent owner addition.\n` : previous);
      assert.ok(Object.values((await readStore(workspaceDir, nowIso)).entries).every(entry => !entry.promotedAt));
      if (scenario === "untrusted") assert.equal(calls, 0);
    }
    console.log(`${scenario}: passed`);
    passed++;
  }
  console.log(`scene consolidation: ${passed}/${scenarios.length} passed`);
}

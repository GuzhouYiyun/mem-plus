// bun qa/probes/probe-dreaming-project-notes.mts
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { readDailyIngestionState } from "../../extensions/memory-core/src/dreaming-ingestion-state.js";
import { runDreamingSweepPhases } from "../../extensions/memory-core/src/dreaming-phases.js";
import { configureMemoryCoreDreamingState } from "../../extensions/memory-core/src/dreaming-state.js";
import { createStorageOpenKeyedStore } from "../../plugin/src/kv.js";
import type { PluginContext } from "../../plugin/src/opencode.js";

const state = new Map<string, unknown>();
const ctx = {
  storage: {
    get: async (key: string) => state.get(key),
    set: async (key: string, value: unknown) => { state.set(key, value); },
    remove: async (key: string) => { state.delete(key); },
    scan: async ({ prefix }: { prefix: string }) => ({
      entries: [...state].filter(([key]) => key.startsWith(prefix)).map(([key, value]) => ({ key, value })),
    }),
  },
} as PluginContext;
configureMemoryCoreDreamingState(createStorageOpenKeyedStore(ctx));

const scratch = process.platform === "win32" ? join(tmpdir(), "opencode") : tmpdir();
await mkdir(scratch, { recursive: true });
const root = await mkdtemp(join(scratch, "dreaming-project-notes-"));
const nowMs = Date.parse("2026-11-17T03:01:00Z");
const projectNotes = {
  "memory/alpha--123abc/2026-11-16.md": "The production board now uses a dedicated USB controller because the original controller dropped packets.",
  "memory/beta--456def/2026-11-16.md": "The documentation team moved translations to a shared glossary and reviewed terminology with editors.",
  "memory/beta--456def/2026-11-16-snapshot.md": "Maintenance staff calibrated a new pressure gauge for the workshop this afternoon.",
  "memory/alpha--123abc/2026-11-17.md": "The lab team replaced the aging backup battery before the overnight validation run.",
};

async function put(workspace: string, file: string, text: string) {
  const target = join(workspace, file);
  await mkdir(dirname(target), { recursive: true });
  await writeFile(target, `# Daily memory\n\n- ${text}\n`);
}

try {
  const outside = join(root, "outside");
  await put(outside, "2026-11-16.md", "Excluded linked record about a marine survey.");
  for (const scenario of ["legacy-flat", "projects", "rem-fails"] as const) {
    const workspaceDir = join(root, scenario);
    await mkdir(workspaceDir, { recursive: true });
    await writeFile(join(workspaceDir, "SOUL.md"), "安静、好奇，愿意把没想完的事留在心里。\n");
    for (const [file, text] of Object.entries(projectNotes)) await put(workspaceDir, file, text);
    await put(workspaceDir, "memory/archive/2026-11-16.md", "Excluded archive record about a sculpture.");
    await put(workspaceDir, "memory/dreaming/2026-11-16.md", "Excluded generated report about a courthouse.");
    await put(workspaceDir, "memory/alpha--123abc/deeper/2026-11-16.md", "Excluded nested record about a railway.");
    await symlink(outside, join(workspaceDir, "memory/link--123456"), "junction");
    if (scenario === "legacy-flat") {
      await put(workspaceDir, "memory/2026-11-16.md", "The team chose a ceramic coating to protect the optical sensor.");
    }

    const prompts: string[] = [];
    const result = await runDreamingSweepPhases({
      agentId: "main",
      workspaceDir,
      includeProjectDailyNotes: scenario !== "legacy-flat",
      pluginConfig: { dreaming: { enabled: true, timezone: "UTC", storage: { mode: "inline", separateReports: false } } },
      logger: { info: () => {}, warn: () => {}, error: () => {} },
      subagent: {
        complete: async ({ message }) => {
          prompts.push(message);
          if (scenario === "rem-fails" && prompts.length === 2) throw new Error("Test REM failure");
          return { text: prompts.length === 1 ? "Light narrative output." : "Merged narrative output." };
        },
      },
      nowMs,
    });

    assert.equal(prompts.length, scenario === "legacy-flat" ? 2 : 3);
    const remPrompt = prompts[1]!;
    assert.doesNotMatch(prompts.join("\n"), /Excluded/);
    assert.match(prompts[0]!, /安静、好奇/);
    assert.match(prompts[0]!, /SOUL\.md 性格参考/);
    const checkpoint = await readDailyIngestionState(workspaceDir);
    const ingested = Object.keys(checkpoint.files).filter((file) => checkpoint.files[file]?.lastDreamingDayIngested).sort();
    if (scenario === "legacy-flat") {
      assert.deepEqual(ingested, ["memory/2026-11-16.md"]);
      assert.match(remPrompt, /ceramic coating/);
    } else {
      assert.deepEqual(ingested, Object.keys(projectNotes).sort());
      for (const fragment of [/USB controller/, /shared glossary/, /pressure gauge/, /backup battery/]) {
        assert.match(remPrompt, fragment);
      }
    }

    const diary = await readFile(join(workspaceDir, "DREAMS.md"), "utf8");
    assert.equal((diary.match(/^\*\d{4}年\d{1,2}月\d{1,2}日\*$/gm) ?? []).length, scenario === "legacy-flat" ? 1 : 2);
    assert.match(diary, scenario === "rem-fails" ? /Light narrative output\./ : /Merged narrative output\./);
    if (scenario !== "legacy-flat") {
      assert.match(diary, /2026年11月16日/);
      assert.ok(diary.indexOf("*2026年11月16日*") < diary.indexOf("*2026年11月17日*"));
      assert.match(prompts[2]!, /2026-11-16/);
    }
    if (scenario === "projects") {
      const late = "The night shift recorded a replacement fuse in the electrical safety log before departure.";
      await put(workspaceDir, "memory/beta--456def/2026-11-17-evening.md", late);
      const laterPrompts: string[] = [];
      for (const time of ["2026-11-17T23:59:59Z", "2026-11-18T00:00:01Z"]) {
        await runDreamingSweepPhases({ agentId: "main", workspaceDir, includeProjectDailyNotes: true,
          pluginConfig: { dreaming: { enabled: true, timezone: "UTC", storage: { mode: "inline", separateReports: false } } },
          logger: { info: () => {}, warn: () => {}, error: () => {} },
          subagent: { complete: async ({ message }) => { laterPrompts.push(message); return { text: "Later narrative output." }; } },
          nowMs: Date.parse(time) });
        const updated = await readFile(join(workspaceDir, "DREAMS.md"), "utf8");
        assert.equal(updated.match(/^\*2026年11月17日\*$/gm)?.length, 1);
        assert.equal(updated.match(/^\*2026年11月16日\*$/gm)?.length, 1);
        assert.ok(updated.includes("Merged narrative output."));
      }
      assert.ok(laterPrompts.some(p => p.includes("replacement fuse")));
      console.log("late note reached synthesis; repeated phase and midnight preserved unique day headings");
    }
    if (scenario === "rem-fails") {
      assert.match(diary, /mem-plus:dream-retry day=2026-11-17/);
      const retryPrompts: string[] = [];
      await runDreamingSweepPhases({
        agentId: "main",
        workspaceDir,
        includeProjectDailyNotes: true,
        pluginConfig: { dreaming: { enabled: true, timezone: "UTC", storage: { mode: "inline", separateReports: false } } },
        logger: { info: () => {}, warn: () => {}, error: () => {} },
        subagent: {
          complete: async ({ message }) => {
            retryPrompts.push(message);
            return { text: "Recovered diary entry." };
          },
        },
        nowMs: Date.parse("2026-11-18T03:01:00Z"),
      });
      const recovered = await readFile(join(workspaceDir, "DREAMS.md"), "utf8");
      assert.ok(retryPrompts.some((prompt) => prompt.includes("请为 2026-11-17")));
      assert.match(recovered, /Recovered diary entry\./);
      assert.doesNotMatch(recovered, /mem-plus:dream-retry day=2026-11-17/);
      assert.ok(recovered.indexOf("*2026年11月16日*") < recovered.indexOf("*2026年11月17日*"));
    }
    assert.equal(result.degradedPhases, scenario === "rem-fails" ? 1 : 0);
    console.log(`${scenario}: passed`);
  }
} finally {
  await rm(root, { recursive: true, force: true });
}

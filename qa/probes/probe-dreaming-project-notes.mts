// bun qa/probes/probe-dreaming-project-notes.mts
// --check-late is accepted for compatibility; late-arrival assertions always run.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { PluginContext } from "../../plugin/src/opencode.js";

const scratch = process.platform === "win32" ? join(tmpdir(), "opencode") : tmpdir();
await mkdir(scratch, { recursive: true });
// Let the worker exit before removing its open SQLite files on Windows.
if (process.argv[2] !== "--worker") {
  const dir = await mkdtemp(join(scratch, "dreaming-project-notes-"));
  try {
    const worker = Bun.spawn([process.execPath, import.meta.path, "--worker", dir, ...process.argv.slice(2)], {
      stdout: "inherit", stderr: "inherit",
    });
    process.exitCode = await worker.exited;
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
  process.exit(process.exitCode ?? 1);
}

const root = process.argv[3]!;
// Tombstone checks use the agent SQLite path independently of the in-memory KV.
process.env.OPENCLAW_STATE_DIR = join(root, "state");
process.env.XDG_CONFIG_HOME = join(root, "config");
const { readDailyIngestionState } = await import("../../extensions/memory-core/src/dreaming-ingestion-state.js");
const { runDreamingSweepPhases } = await import("../../extensions/memory-core/src/dreaming-phases.js");
const { configureMemoryCoreDreamingState } = await import("../../extensions/memory-core/src/dreaming-state.js");
const { createStorageOpenKeyedStore } = await import("../../plugin/src/kv.js");
const { recordMemorySessionTombstones } = await import("../../extensions/memory-core/src/memory-entry-origins.js");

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

{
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

  // Direct sweeps bypass the host's once-per-day claim. Only the late-only case
  // follows that cadence; the other case forces a same-day rerun and REM failure.
  const stamp = /<!-- mem-plus:dream-sources:v1 ([a-f0-9]{64}) ([a-f0-9]{64}) -->/;
  for (const scenario of ["late-only", "rerun-rem-fails", "legacy", "light-only", "draft-race",
    "edit", "delete", "diary-race", "late-fails", "forget"] as const) {
    const workspaceDir = join(root, scenario);
    const original = "The morning shift installed a ceramic filter in the laboratory water supply.";
    const late = "The evening shift calibrated a pressure gauge before closing the workshop.";
    await put(workspaceDir, "memory/alpha--123abc/2026-11-17.md", original);
    const diaryPath = join(workspaceDir, "DREAMS.md");
    const manual = "# Personal notes\n\nKeep this handwritten paragraph.\n";
    const legacy = `<!-- openclaw:dreaming:diary:start -->\n*2026年11月17日*\n\nLegacy final.\n<!-- openclaw:dreaming:diary:end -->\n${manual}`;
    await writeFile(diaryPath, scenario === "legacy" || scenario === "light-only" ? legacy : manual);
    const latePath = "memory/beta--456def/2026-11-17-evening.md";
    const lateFile = join(workspaceDir, latePath);
    let interfere: (() => Promise<void>) | undefined;
    async function sweep(time: string, fail?: "rem" | "backfill") {
      const prompts: string[] = [];
      const result = await runDreamingSweepPhases({
        agentId: "main", workspaceDir, includeProjectDailyNotes: true,
        pluginConfig: { dreaming: { enabled: true, timezone: "Asia/Shanghai",
          phases: { rem: { enabled: scenario !== "light-only" } },
          storage: { mode: "inline", separateReports: false } } },
        logger: { info: () => {}, warn: () => {}, error: () => {} },
        nowMs: Date.parse(`${time}+08:00`),
        subagent: { complete: async ({ message }) => {
          prompts.push(message);
          const backfill = time.startsWith("2026-11-18") && message.includes("请为 2026-11-17");
          const rem = message.includes("请为 今天");
          if (backfill && interfere) await interfere();
          if (scenario === "draft-race" && !rem) await writeFile(diaryPath, legacy);
          if ((fail === "rem" && rem) || (fail === "backfill" && backfill)) throw new Error(`Synthetic ${fail} failure`);
          if (backfill) return { text: [original, late].filter(note => message.includes(note)).join(" ") };
          return { text: rem ? (time.startsWith("2026-11-17") ? original : "Next day final narrative.") : "Temporary Light draft." };
        } },
      });
      const diary = await readFile(diaryPath, "utf8");
      assert.doesNotMatch(prompts.join("\n"), /dream-sources:|\b[a-f0-9]{64}\b/);
      assert.ok(diary.includes(manual), `${scenario}: manual section changed`);
      const headings = diary.match(/^\*\d{4}年\d+月\d+日\*$/gm);
      assert.deepEqual(headings, time.startsWith("2026-11-17")
        ? ["*2026年11月17日*"] : ["*2026年11月17日*", "*2026年11月18日*"]);
      const block = diary.split(/^\*2026年11月17日\*$/m)[1]!
        .split(/^---$|^<!-- openclaw:dreaming:diary:end -->$/m)[0]!.trim();
      return { block, prompts, result };
    }
    const retry = /mem-plus:dream-retry day=2026-11-17/;
    if (scenario === "legacy") {
      const next = await sweep("2026-11-18T00:00:01");
      assert.equal(next.block, "Legacy final.");
      assert.ok(!next.prompts.some(p => p.includes("请为 2026-11-17")));
      console.log("legacy: historical diary without fingerprint preserved");
      continue;
    }
    if (scenario === "draft-race") {
      const raced = await sweep("2026-11-17T09:00:00", "rem");
      assert.equal(raced.prompts.length, 2);
      assert.match(raced.block, /^Legacy final\./);
      assert.match(raced.block, retry);
      console.log("draft-race: final published during Light survived REM failure");
      continue;
    }
    const first = await sweep("2026-11-17T09:00:00");
    if (scenario === "light-only") {
      assert.equal(first.prompts.length, 1);
      assert.equal(first.block, "Temporary Light draft.");
      console.log("light-only: Light remains the final writer with REM disabled");
      continue;
    }
    assert.ok(first.prompts.some(p => p.includes(original)) && first.block.includes(original));
    assert.match(first.block, stamp);
    const firstStamp = first.block.match(stamp)![0];
    if (scenario === "late-only") {
      await put(workspaceDir, "memory/alpha--123abc/2026-11-17.md", original);
      const duplicate = await sweep("2026-11-17T12:00:00");
      assert.deepEqual(duplicate.prompts, [], "touching unchanged inputs cannot regenerate today's diary");
      assert.equal(duplicate.block, first.block);
    }
    await put(workspaceDir, latePath, late);
    if (scenario === "edit" || scenario === "delete" || scenario === "diary-race" || scenario === "forget") {
      const edited = "The workshop revised the evening calibration report after a second inspection.";
      const writer = "Another writer changed the final paragraph.";
      if (scenario === "forget") {
        await writeFile(lateFile, `<!-- mem-plus-session:ses_d2_late -->\n# Daily memory\n\n- ${late}\n`);
      }
      let invoked = false;
      interfere = async () => {
        invoked = true;
        if (scenario === "edit") await put(workspaceDir, latePath, edited);
        if (scenario === "delete") await rm(lateFile);
        if (scenario === "diary-race") {
          await writeFile(diaryPath, (await readFile(diaryPath, "utf8")).replace(original, writer));
        }
        if (scenario === "forget") {
          recordMemorySessionTombstones({ agentId: "main", sessionIds: ["ses_d2_late"] });
        }
      };
      const raced = await sweep("2026-11-18T00:00:01");
      interfere = undefined;
      assert.ok(invoked && raced.prompts.some(p => p.includes("请为 2026-11-17") && p.includes(late)));
      assert.equal(raced.block, scenario === "diary-race" ? first.block.replace(original, writer) : first.block);
      const recheck = await sweep("2026-11-18T00:01:00");
      assert.ok(!recheck.prompts.some(p => p.includes(late)), `${scenario}: stale text returned`);
      if (scenario === "edit") {
        assert.ok(recheck.prompts.some(p => p.includes("请为 2026-11-17") && p.includes(edited)));
      } else {
        assert.equal(recheck.block, raced.block);
        assert.ok(!recheck.prompts.some(p => p.includes("请为 2026-11-17")));
      }
      console.log(`${scenario}: stale publication rejected`);
      continue;
    }
    if (scenario === "late-fails") {
      const failed = await sweep("2026-11-18T00:00:01", "backfill");
      assert.match(failed.block, retry);
      assert.ok(failed.block.includes(original) && failed.block.includes(firstStamp));
    }
    if (scenario === "rerun-rem-fails") {
      const rerun = await sweep("2026-11-17T23:59:59", "rem");
      assert.equal(rerun.prompts.length, 1, "no second Light draft for an existing day");
      assert.equal(rerun.result.degradedPhases, 1);
      assert.ok(rerun.prompts.some(p => p.includes(late)));
      assert.match(rerun.block, retry);
      assert.ok(rerun.block.includes(original) && rerun.block.includes(firstStamp));
      const failed = await sweep("2026-11-18T00:00:01", "backfill");
      assert.ok(failed.prompts.some(p => p.includes("请为 2026-11-17") && p.includes(late)));
      assert.match(failed.block, retry);
      assert.equal(failed.block.split("<!--")[0]!.trim(), rerun.block.split("<!--")[0]!.trim());
    }
    const after = await sweep(scenario === "late-only" ? "2026-11-18T00:00:01" : "2026-11-18T00:01:00");
    assert.doesNotMatch(after.block, retry);
    assert.ok(after.block.includes(original));
    const targeted = after.prompts.some(p => p.includes("请为 2026-11-17") && p.includes(late));
    assert.ok(targeted && after.block.includes(late));
    assert.match(after.block, stamp);
    assert.notEqual(after.block.match(stamp)![1], first.block.match(stamp)![1]);
    const repeated = await sweep("2026-11-18T00:02:00");
    assert.equal(repeated.block, after.block);
    assert.deepEqual(repeated.prompts, []);
    console.log(`${scenario}: Nov 17 contains both sources after midnight`);
  }

  // Exercise only the catch-up path, with more eligible dates than one sweep
  // can serve. A change outside the selected twelve must not churn the diary.
  const bounded = join(root, "bounded");
  const days = ["2026-10-01", "2026-11-12", "2026-11-13", "2026-11-14", "2026-11-15", "2026-11-16"];
  for (const day of days) {
    await put(bounded, `memory/alpha--123abc/${day}.md`, `A ventilation inspection was completed on ${day}.`);
  }
  const crowded = "memory/alpha--123abc/2026-11-16.md";
  const twelve = Array.from({ length: 12 }, (_, i) => `Calibration certificate ${i} was approved by the inspector.`).join("\n- ");
  await put(bounded, crowded, twelve);
  async function catchUp() {
    const calls: string[] = [];
    const warnings: string[] = [];
    await runDreamingSweepPhases({
      agentId: "main", workspaceDir: bounded, includeProjectDailyNotes: true, nowMs,
      pluginConfig: { dreaming: { enabled: true, timezone: "Asia/Shanghai", phases: {
        light: { enabled: false }, rem: { enabled: false, lookbackDays: 14 },
      } } },
      logger: { info: () => {}, warn: msg => warnings.push(msg), error: msg => warnings.push(msg) },
      subagent: { complete: async ({ message }) => {
        const day = /请为 (\d{4}-\d{2}-\d{2})/.exec(message)?.[1] ?? "unexpected";
        calls.push(day);
        return { text: `Report for ${day}.` };
      } },
    });
    assert.deepEqual(warnings, []);
    return calls;
  }
  assert.deepEqual(await catchUp(), days.slice(0, 3));
  assert.deepEqual(await catchUp(), days.slice(3));
  for (const day of days) {
    await put(bounded, `memory/beta--456def/${day}-late.md`, `Night audit verified a backup generator on ${day}.`);
  }
  assert.deepEqual(await catchUp(), days.slice(1, 4));
  assert.deepEqual(await catchUp(), days.slice(4, 5));
  assert.deepEqual(await catchUp(), []);
  console.log("bounded: three attempts per sweep, no historical refresh outside window or sample");
}

// bun qa/probes/probe-embedding-budget.mts
// No real model or live service: exercise automatic admission with controlled work.
import assert from "node:assert/strict";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
const { createAutoEmbedScheduler, createEmbeddingActivity }: typeof import("../../plugin/src/auto-embed.js") =
  await import(pathToFileURL(resolve(process.argv[2] ?? ".", "plugin/src/auto-embed.ts")).href);

let passed = 0;
let failed = 0;
async function check(name: string, verify: () => Promise<void>) {
  try { await verify(); passed++; console.log(`PASS ${name}`); }
  catch (error) { failed++; console.error(`FAIL ${name}:`, error); }
}

async function bounded<T>(promise: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([promise, new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error("probe gate timed out")), 2000);
    })]);
  } finally { clearTimeout(timer); }
}

await check("a full automatic batch does not drain an old backlog", async () => {
  let calls = 0;
  const first = Promise.withResolvers<void>();
  const auto = createAutoEmbedScheduler({ enabled: true, debounceMs: 0, budget: 2,
    cooldownMs: 0, log: () => {}, embedMissing: async (budget) => {
      calls++; first.resolve(); return budget;
    } });
  try {
    auto.schedule("memory/large-old-session.md");
    await first.promise;
    await Bun.sleep(35);
    assert.equal(calls, 1, "a full budget is not permission to schedule another batch");
  } finally { await auto.dispose(); }
});

await check("automatic work does not start or wait for a cold model", async () => {
  let calls = 0;
  const checked = Promise.withResolvers<void>();
  const auto = createAutoEmbedScheduler({ enabled: true, debounceMs: 0, cooldownMs: 0,
    serviceReady: async () => { checked.resolve(); return false; },
    log: () => {}, embedMissing: async () => { calls++; checked.resolve(); return 0; } });
  try {
    auto.schedule("memory/new-entry.md"); await checked.promise;
    await Bun.sleep(5);
    assert.equal(calls, 0, "automatic admission must probe model readiness before embedding");
  } finally { await auto.dispose(); }
});

await check("cold documents survive until a later write without periodic probes", async () => {
  let probes = 0;
  const batch = Promise.withResolvers<readonly string[]>();
  const auto = createAutoEmbedScheduler({ enabled: true, debounceMs: 0, cooldownMs: 0, maxPaths: 2,
    serviceReady: async () => ++probes > 1, log: () => {},
    embedMissing: async (_, __, paths) => { batch.resolve(paths); return 0; } });
  try {
    auto.schedule("memory/oldest.md"); auto.schedule("memory/first.md");
    await Bun.sleep(35);
    assert.equal(probes, 1);
    auto.schedule("memory/second.md");
    assert.deepEqual(await bounded(batch.promise), ["memory/first.md", "memory/second.md"]);
  } finally { await auto.dispose(); }
});

await check("query success during a stale readiness probe wakes exactly one bounded pass", async () => {
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<boolean>();
  const done = Promise.withResolvers<void>();
  let probes = 0, calls = 0;
  const auto = createAutoEmbedScheduler({ enabled: true, debounceMs: 0, cooldownMs: 0,
    serviceReady: async () => { if (++probes > 1) return true; entered.resolve(); return release.promise; },
    log: () => {}, embedMissing: async budget => { calls++; done.resolve(); return budget; } });
  try {
    auto.schedule("memory/first.md"); await bounded(entered.promise);
    auto.notifyModelReady(); auto.notifyModelReady(); release.resolve(false);
    await bounded(done.promise); auto.notifyModelReady(); await Bun.sleep(25);
    assert.equal(probes, 2); assert.equal(calls, 1);
  } finally { release.resolve(false); await auto.dispose(); }
});

await check("automatic work stops at its elapsed-time budget", async () => {
  const entered = Promise.withResolvers<AbortSignal>();
  const auto = createAutoEmbedScheduler({ enabled: true, debounceMs: 0, cooldownMs: 0,
    maxPassMs: 15, log: () => {}, embedMissing: async (_budget, signal) => {
      entered.resolve(signal);
      if (!signal.aborted) await new Promise<void>(resolve => signal.addEventListener("abort", () => resolve(), { once: true }));
      return 0;
    } });
  try {
    auto.schedule("memory/new-entry.md"); const signal = await entered.promise;
    await Bun.sleep(35);
    assert.equal(signal.aborted, true, "a small chunk count alone does not limit runtime");
  } finally { await auto.dispose(); }
});

await check("a foreground turn aborts automatic work from another project", async () => {
  const activity = createEmbeddingActivity();
  const entered = Promise.withResolvers<AbortSignal>();
  const auto = createAutoEmbedScheduler({ enabled: true, debounceMs: 0, cooldownMs: 0,
    log: () => {}, embedMissing: async (_budget, signal) => {
      entered.resolve(signal);
      if (!signal.aborted) await new Promise<void>(resolve => signal.addEventListener("abort", () => resolve(), { once: true }));
      return 0;
    } });
  try {
    auto.schedule("memory/project-one.md");
    const signal = await bounded(entered.promise);
    activity.update("session-project-two", true);
    assert.equal(signal.aborted, true);
  } finally { activity.dispose(); await auto.dispose(); }
});

await check("active foreground work prevents automatic admission", async () => {
  const activity = createEmbeddingActivity();
  let calls = 0;
  const auto = createAutoEmbedScheduler({ enabled: true, debounceMs: 0, cooldownMs: 0,
    log: () => {}, embedMissing: async () => { calls++; return 0; } });
  try {
    activity.update("session-active", true);
    auto.schedule("memory/paused.md");
    await Bun.sleep(25);
    assert.equal(calls, 0);
  } finally { activity.dispose(); await auto.dispose(); }
});

await check("an asynchronous readiness probe rechecks foreground activity", async () => {
  const activity = createEmbeddingActivity();
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<boolean>();
  let calls = 0;
  const auto = createAutoEmbedScheduler({ enabled: true, debounceMs: 0, cooldownMs: 0,
    serviceReady: () => { entered.resolve(); return release.promise; },
    log: () => {}, embedMissing: async () => { calls++; return 0; } });
  try {
    auto.schedule("memory/readiness-race.md");
    await bounded(entered.promise);
    activity.update("session-started-during-probe", true);
    release.resolve(true);
    await Bun.sleep(10);
    assert.equal(calls, 0);
  } finally { release.resolve(false); activity.dispose(); await auto.dispose(); }
});

await check("project schedulers share one automatic admission slot", async () => {
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let calls = 0;
  const first = createAutoEmbedScheduler({ enabled: true, debounceMs: 0, cooldownMs: 0,
    log: () => {}, embedMissing: async () => { calls++; entered.resolve(); await release.promise; return 0; } });
  const second = createAutoEmbedScheduler({ enabled: true, debounceMs: 0, cooldownMs: 0,
    log: () => {}, embedMissing: async () => { calls++; return 0; } });
  try {
    first.schedule("memory/project-one.md"); await bounded(entered.promise);
    second.schedule("memory/project-two.md"); await Bun.sleep(15);
    assert.equal(calls, 1);
  } finally { release.resolve(); await Promise.all([first.dispose(), second.dispose()]); }
});

await check("documents queued during work wait for the cooldown", async () => {
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const second = Promise.withResolvers<void>();
  const starts: number[] = [];
  const auto = createAutoEmbedScheduler({ enabled: true, debounceMs: 0, cooldownMs: 40,
    log: () => {}, embedMissing: async () => {
      starts.push(Date.now());
      if (starts.length === 1) { entered.resolve(); await release.promise; }
      else second.resolve();
      return 0;
    } });
  try {
    auto.schedule("memory/first.md"); await bounded(entered.promise);
    auto.schedule("memory/second.md");
    const completedAt = Date.now(); release.resolve();
    await bounded(second.promise);
    assert.equal(starts.length, 2);
    assert.ok(starts[1]! - completedAt >= 35, "new writes cannot turn the first pass into a continuous drain");
  } finally { release.resolve(); await auto.dispose(); }
});

console.log(`embedding budget: ${passed} passed, ${failed} failed`);
if (failed) process.exitCode = 1;

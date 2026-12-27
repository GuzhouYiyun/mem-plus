// bun qa/probes/probe-contextual-recall.mts [package root]
// Real prompt/context injection; three separate, offline FTS comparisons. No provider.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const scratch = join(tmpdir(), "opencode");
await mkdir(scratch, { recursive: true });
const root = await mkdtemp(join(scratch, "contextual-recall-"));
try {
  process.env.XDG_CONFIG_HOME = join(root, "config");
  process.env.XDG_STATE_HOME = join(root, "state");
  process.env.OPENCLAW_STATE_DIR = join(root, "config", "opencode", "mem-plus");
  delete process.env.OPENCODE_CONFIG_DIR;
  const load = (file: string) => import(pathToFileURL(resolve(process.argv[2] ?? ".", "plugin/src", file)).href);
  const { memoryHomeDir, projectSlug } = await load("paths.ts");
  const { indexDocument, openIndexAt, search } = await load("memory-index.ts");
  const { installMemoryInjection } = await load("recall-inject.ts");
  const workspaceDir = join(root, "project");
  await mkdir(workspaceDir);
  const currentProject = projectSlug(workspaceDir);
  const foreign = projectSlug(join(root, "other"));
  const db = openIndexAt(join(root, "index.db"));
  assert.ok(db);
  const hooks = new Map<string, (event: object) => Promise<void>>();
  const errors: string[] = [];
  let history: object[] = [];
  let reads = 0;
  const ctx = { location: { directory: workspaceDir }, session: {
    context: async () => { reads++; return history; },
    hook: async (key: string, callback: (event: object) => Promise<void>) => {
      hooks.set(key, callback); return { dispose: async () => hooks.delete(key) };
    },
  } };
  const put = async (relative: string, text: string) => {
    const file = join(memoryHomeDir(), relative);
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, text);
    indexDocument({ db, file, root: "home", text, bytes: Buffer.byteLength(text), mtime: Date.now(), model: "probe",
      provenance: { originClass: "owner", sessionKind: "interactive", observedAt: Date.now(), curatedRoot: relative === "MEMORY.md" } });
  };
  const docs = [
    ["atlas107", "0.3.9 安装包，安装后核对哈希 ATLASPROOF"],
    ["birch205", "0.3.9 安装包，安装后检查引擎 BIRCHPROOF"],
    ["cedar311", "修复采集超时，复查定时重试 CEDARPROOF"],
    ["delta409", "修复端口冲突，复查服务接管 DELTAPROOF"],
  ];
  for (const [key, text] of docs) await put(`memory/${currentProject}/${key}.md`, `${key} ${text}`);
  await put(`memory/${foreign}/atlas107.md`, "atlas107 atlas107 FOREIGNPROOF");
  await put("MEMORY.md", "## 部署\n<!-- trigger: deploy script -->\n校验部署脚本 TRIGGERPROOF。\n");
  let trial = false, guarded = false, inbound = "", gate = "";
  function guardedSelect(text: string, turns: string[]) {
    const intent = /^(?:(?:已(?:经)?)?装(?:好)?了|安装了)$/u.test(text) ? "install"
      : /^还(?:是)?不行$/u.test(text) ? "retry" : text === "继续" ? "continue" : null;
    if (!intent) return;
    const pending = new Map<string, string>();
    for (const turn of turns) {
      const ids = [...new Set(turn.match(/\b(?:[a-f\d]{8,64}|[a-z]+\d+)\b/gi) ?? [])];
      if (ids.length !== 1) { pending.clear(); continue; }
      const id = ids[0]!;
      if (/撤回|完成|作废|搁置|取消|不要|先别/.test(turn)) pending.delete(id);
      else if (/待验|待复查|装好后/.test(turn)) pending.set(id, /安装包/.test(turn) ? "install" : "retry");
      else pending.clear();
    }
    const matches = [...pending].filter(([,kind]) => intent === "continue" || kind === intent);
    return matches.length === 1 ? matches[0]![0] : undefined;
  }
  function select(text: string, turns: string[]) {
    if (!["安装了", "继续", "还是不行"].includes(text)) return;
    const active = new Map<string, string>();
    for (const turn of turns) {
      const key = turn.match(/\b[a-z]+\d+\b/)?.[0];
      if (!key) continue;
      if (/已撤回|已完成/.test(turn)) active.delete(key);
      else if (/待验证|待复查/.test(turn)) active.set(key, turn);
    }
    const matches = [...active].filter(([, t]) => text !== "安装了" || t.includes("安装包"));
    if (matches.length === 1) return matches[0][0];
  }
  const lookup = (query: string) => search({ db, query, currentProject, limit: 8, mode: "text", model: "probe",
    filters: { corpus: "memory", currentProjectOnly: true }, onError: (e: string) => errors.push(e) });
  const injection = await installMemoryInjection({ ctx, workspaceDir, db,
    intentEmbedGate: { evaluate: async (message: string) => { gate = message; return false; } },
    recallPush: { clear() {}, async evaluate({ message }: { message: string }) {
      inbound = message;
      if (!trial) return;
      // Isolated push adapter; use only completed turns before the current user.
      const turns: string[] = [];
      const prior = history.slice(0,-1).slice(-18) as any[];
      for (let i = 0; i < prior.length; i++) {
        const m = prior[i], end = prior[i+1];
        if (m.type === "assistant" && end?.type === "idle" && end.outcome === "succeeded")
          turns.push(m.content.filter((p: any) => p.type === "text").map((p: any) => p.text).join(" "));
      }
      const key = (guarded ? guardedSelect : select)(message, turns);
      if (!key) return;
      const hits = await lookup(key);
      if (hits.length !== 1 || !hits[0].path.startsWith(`memory/${currentProject}/`)) return;
      return `待核实：${hits[0].snippet.slice(0,180)} (${hits[0].path}#L${hits[0].startLine})`;
    } },
    log: (message: string) => { if (/failed|aborted|unavailable/i.test(message)) errors.push(message); } });
  try {
    const fire = async (id: string, text: string, turns: string[]) => {
      const sessionID = "ses_context";
      history = turns.flatMap((turn, i) => [
        { id: `${id}-u${i}`, type: "user", text: "处理当前任务" },
        { id: `${id}-a${i}`, type: "assistant", content: [{ type: "text", text: turn }] },
        { id: `${id}-i${i}`, type: "idle", outcome: "succeeded" },
      ]);
      history.push({ id, type: "user", text });
      await hooks.get("prompt")!({ sessionID, messageID: id, prompt: { text } });
      const system: {text: string}[] = [];
      await hooks.get("context")!({ sessionID, system, messages: history });
      return system.map(p => p.text).join("\n");
    };
    assert.match(await fire("control", "check deploy script", []), /TRIGGERPROOF/);
    // Only synthetic prior assistant statements are inputs to the two shadow selectors.
    // Neither selector receives the expected key, future turns or a live session.
    const a = "安装包 atlas107 待验证", b = "安装包 birch205 待验证";
    const c = "修复 cedar311 待复查", d = "修复 delta409 待复查";
    const cases: [string, string, string[], string | null][] = [
      ["install-a", "安装了", [a], "atlas107"], ["install-b", "安装了", [b], "birch205"],
      ["mixed", "安装了", [b, c], "birch205"], ["changed", "安装了", ["安装包 atlas107 已撤回", b], "birch205"],
      ["retry-a", "还是不行", [c], "cedar311"], ["retry-b", "还是不行", [d], "delta409"],
      ["continue", "继续", [d], "delta409"], ["ambiguous", "安装了", [a, b], null],
      ["closed", "继续", ["修复 delta409 已完成"], null], ["cancelled", "继续", [c, "修复 cedar311 已撤回"], null],
      ["topic", "解释一下光合作用", [b], null], ["empty", "继续", [], null],
      ["unanchored", "继续", ["刚刚改了个问题"], null], ["forgotten", "继续", ["修复 elm502 待复查"], null],
    ];
    const lanes = ["current", "recent", "scoped"] as const;
    const totals = lanes.map(() => ({ hits: 0, rr: 0, falsePositives: 0, wrongFirst: 0 }));
    const times: number[] = [];
    let injected = 0, characters = 0, positive = 0;
    for (const [id, text, turns, expected] of cases) {
      inbound = gate = "";
      const started = performance.now();
      const block = await fire(id, text, turns);
      times.push(performance.now() - started);
      assert.doesNotMatch(block, /FOREIGNPROOF|TRIGGERPROOF/);
      if (block) injected++;
      characters += block.length;
      if (expected) positive++;
      if (expected) assert.ok(gate === text && inbound === text && !block, id);
      const queries = [text, turns.at(-1)?.match(/\b[a-z]+\d+\b/)?.[0], select(text, turns)];
      const ranks = await Promise.all(queries.map(async (query, i) => {
        const hits: {path: string}[] = query ? await lookup(query) : [];
        assert.ok(hits.every(h => !h.path.includes(foreign)));
        const rank = hits.findIndex(h => h.path === `memory/${currentProject}/${expected}.md`) + 1;
        if (rank) { totals[i].hits++; totals[i].rr += 1 / rank; }
        if (!expected && hits.length) totals[i].falsePositives++;
        if (expected && hits.length && rank !== 1) totals[i].wrongFirst++;
        return hits.map(h => h.path.split("/").pop());
      }));
      console.log(id, JSON.stringify({ gateDeclined: gate === text, pushReceivedOriginal: inbound === text, injected: block.length, candidates: ranks }));
    }
    assert.deepEqual(errors, []);
    assert.equal(totals[2].falsePositives, 0);
    assert.equal(totals[2].hits, positive, "fixture anchors must be searchable");
    console.log(JSON.stringify({ positive, negative: cases.length - positive, hooks: { injected, characters, reads,
      p95ms: +times.sort((a,b) => a-b)[Math.ceil(times.length * .95) - 1].toFixed(2) },
      shadow: lanes.map((lane,i) => ({ lane, hits: totals[i].hits, mrr8: +(totals[i].rr / positive).toFixed(3),
        wrongFirst: totals[i].wrongFirst, falsePositives: totals[i].falsePositives })) }));
    trial = true;
    let trialChars = 0, trialHits = 0;
    const trialTimes: number[] = [];
    for (const [id, text, turns, expected] of cases) {
      const start = performance.now();
      const block = await fire(`trial-${id}`, text, turns);
      trialTimes.push(performance.now() - start);
      if (expected) {
        assert.ok(block.includes(`memory/${currentProject}/${expected}.md#L1`), id);
        trialHits++;
      } else assert.equal(block, "", id);
      assert.doesNotMatch(block, /FOREIGNPROOF|TRIGGERPROOF/);
      trialChars += block.length;
    }
    assert.deepEqual(errors, []);
    console.log(JSON.stringify({ trialHits, trialChars, trialP95ms: trialTimes.sort((a,b)=>a-b).at(-1) }));
    // Keep the first selector frozen. Different wording and real build-ID shapes
    // check whether the toy task keys are enough to justify production changes.
    await put(`memory/${currentProject}/2026-12-27.md`, "安装包 E6B05B4D，核对五项文件。BUILDPROOF");
    const transfer: [string,string,string[],string|null][] = [
      ["hash", "安装了", ["新安装包 E6B05B4D 已生成，装好后我来查加载日志。"], "BUILDPROOF"],
      ["paraphrase", "已经装好了", [b], "BIRCHPROOF"],
      ["retry", "还不行", [c], "CEDARPROOF"],
      ["stop", "继续", [a, "这次先别验了，之前那个包作废。"], null],
      ["other-task", "继续", [c, "现在换到文档翻译，前一件事先搁置。"], null],
      ["two", "安装了", ["安装包 atlas107 和 birch205 都待验证"], null],
    ];
    let correct = 0, falseInjections = 0;
    for (const [id, text, turns, proof] of transfer) {
      const block = await fire(`transfer-${id}`, text, turns);
      assert.doesNotMatch(block, /FOREIGNPROOF/);
      if (proof && block.includes(proof)) correct++;
      if (!proof && block) falseInjections++;
      console.log("transfer", id, { injected: block.length });
    }
    assert.deepEqual(errors, []);
    console.log({ correct, falseInjections });
    guarded = true;
    for (const [id,text,turns,proof] of [...transfer,...cases]) {
      const block = await fire(`guard-${id}`,text,turns);
      if (proof) assert.ok(block.includes(proof), id);
      else assert.equal(block, "", id);
      assert.doesNotMatch(block, /FOREIGNPROOF/);
    }
    assert.deepEqual(errors, []);
    console.log("guarded selector: 20 regression cases passed (tuned on these cases)");
    await runTransfer();
  } finally { await injection.dispose(); db.close(); }

  // Freeze guardedSelect above. Use separate workspaces, identifiers and dated
  // sources, with same-key distractors in the other project. No live history.
  async function runTransfer() {
    const { clearSource } = await load("memory-index-write.ts");
    const projects = ["print", "audio", "maps"].map(name => join(root, name));
    const ids = ["AD7432C1", "9BC254FA", "F593E0A4"];
    const repairs = ["folio634", "tempo817", "tile426"];
    const days = ["2026-11-18", "2026-12-09", "2026-12-25"];
    for (const [i, dir] of projects.entries()) {
      await mkdir(dir);
      const prefix = `memory/${projectSlug(dir)}/${days[i]}`;
      await put(`${prefix}.md`, `${ids[i]} 安装包，待核对版本。LOCAL${i}BUILD`);
      await put(`${prefix}-fix.md`, `${repairs[i]} 修复，待核对日志。LOCAL${i}FIX`);
      const other = (i+1) % projects.length;
      await put(`${prefix}-other.md`, `${ids[other]} ${repairs[other]} ${i === 1 ? "EAE034BC" : ""} FOREIGNPROOF`);
      const removed = `${prefix}-removed.md`;
      await put(removed, "quill928 REMOVEDPROOF");
      clearSource(db, removed, "memory");
      await rm(join(memoryHomeDir(), removed));
    }
    type Turn = { assistant: string; user?: string; failed?: boolean };
    type Case = [string, string, Turn[], "build" | "fix" | null];
    // Exploratory only: tuned after measuring the three frozen lanes. A user
    // veto or unsuccessful turn must not disappear when filtering history.
    function turnAware(text: string, prior: any[]) {
      const turns: string[] = [];
      for (let j = 0; j < prior.length; j += 3) {
        const [user, answer, end] = prior.slice(j, j+3);
        if (user?.type !== "user" || answer?.type !== "assistant" || end?.type !== "idle" ||
            end.outcome !== "succeeded" || /取消|撤回|不要|先别|停止|换到|改做|转去/.test(user.text)) {
          turns.length = 0;
          continue;
        }
        const statement = answer.content[0].text;
        if (/计划|打算|尚未|预计|准备生成/.test(statement)) { turns.length = 0; continue; }
        turns.push(/构建.*已交付.*安装后/.test(statement) ? `安装包 ${statement} 待验证` : statement);
      }
      return guardedSelect(text.trim().replace(/[。！!]+$/u, "").replace(/^继续做$/u, "继续"), turns);
    }
    const lanes = ["current", "recent", "guarded", "turn-aware-tuned"] as const;
    const groups = ["development", "transfer"].map(split => ({ split, positives: 0, negatives: 0,
      stats: lanes.map(() => ({ hits: 0, rr: 0, correct: 0, wrong: 0, falsePush: 0, chars: 0, ms: [] as number[] })) }));
    for (const [i, dir] of projects.entries()) {
      const group = groups[i < 2 ? 0 : 1]!;
      const slug = projectSlug(dir);
      const build = { assistant: `安装包 ${ids[i]} 待验证` };
      const fix = { assistant: `修复 ${repairs[i]} 待复查` };
      const cases: Case[] = i === 0 ? [
        ["pair-build", "继续", [build], "build"],
        ["pair-fix", "继续", [fix], "fix"],
        ["polite", "继续做", [fix], "fix"],
        ["install-mixed", "安装了", [build, fix], "build"],
        ["user-veto", "继续", [build, { user: "取消验收，转去写手册", assistant: `安装包 ${ids[i]} 待验证` }], null],
        ["plan-only", "继续", [{ assistant: `计划下周生成安装包 ${ids[i]}，届时待验证` }], null],
        ["foreign-only", "安装了", [{ assistant: "安装包 EAE034BC 待验证" }], null],
        ["forgotten", "继续", [{ assistant: "修复 quill928 待复查" }], null],
      ] : i === 1 ? [
        ["confirm", "装好了。", [build], "build"],
        ["retry-mixed", "还是不行", [fix, build], "fix"],
        ["unusual", "安装了", [{ assistant: `构建 ${ids[i]} 已交付，请安装后告诉我以便核对版本。` }], "build"],
        ["retry", "还不行", [fix], "fix"],
        ["failed-only", "继续", [{ ...fix, failed: true }], null],
        ["failed-switch", "继续", [build, { ...fix, user: "换到音轨修复", failed: true }], null],
        ["two-open", "继续", [build, fix], null],
        ["done", "继续", [fix, { assistant: `修复 ${repairs[i]} 已完成` }], null],
      ] : [
        // New project after freezing all four lanes. Do not tune on this split.
        ["map-build", "安装了！", [build], "build"],
        ["map-retry", "还是不行", [fix], "fix"],
        ["map-resume", "接着做吧", [fix], "fix"],
        ["map-order", "安装了", [fix, build], "build"],
        ["map-defer", "继续", [{ ...build, user: "这个版本暂缓验收，先处理地图图例。" }], null],
        ["map-failed", "继续做", [fix, { ...build, failed: true }], null],
        ["map-planned", "安装了", [{ assistant: `如果打包成功，安装包 ${ids[i]} 待验证。` }], null],
        ["map-closed", "继续", [build, { assistant: `安装包 ${ids[i]} 已完成验收` }], null],
      ];
      const localHooks = new Map<string, (event: object) => Promise<void>>();
      let lane: typeof lanes[number] = "current", query = "", rankPaths: string[] = [];
      const local = await installMemoryInjection({ workspaceDir: dir, db,
        ctx: { location: { directory: dir }, session: { context: async () => history,
          hook: async (key: string, fn: (event: object) => Promise<void>) => {
            localHooks.set(key, fn); return { dispose: async () => localHooks.delete(key) };
          } } },
        intentEmbedGate: { evaluate: async () => false },
        recallPush: { clear() {}, async evaluate({ message }: { message: string }) {
          const prior = history.slice(0,-1).slice(-18) as any[];
          const turns = prior.flatMap((m,j) => m.type === "assistant" && prior[j+1]?.type === "idle" &&
            prior[j+1].outcome === "succeeded" ? [m.content[0].text as string] : []);
          query = (lane === "current" ? message : lane === "recent" ?
            turns.at(-1)?.match(/\b(?:[a-f\d]{8,64}|[a-z]+\d+)\b/i)?.[0] :
            lane === "guarded" ? guardedSelect(message, turns) : turnAware(message, prior)) ?? "";
          if (!query) return;
          const hits = await search({ db, query, currentProject: slug, limit: 8, mode: "text", model: "probe",
            filters: { corpus: "memory", currentProjectOnly: true }, onError: (e: string) => errors.push(e) });
          rankPaths = hits.map((h: {path: string}) => h.path);
          if (hits.length === 1 && hits[0].path.startsWith(`memory/${slug}/`))
            return `待核实：${hits[0].snippet.slice(0,180)} (${hits[0].path}#L${hits[0].startLine})`;
        } }, log: (msg: string) => { if (/failed|aborted|unavailable/i.test(msg)) errors.push(msg); } });
      try {
        for (const [id, text, turns, expected] of cases) {
          if (expected) group.positives++; else group.negatives++;
          const target = expected && `memory/${slug}/${days[i]}${expected === "fix" ? "-fix" : ""}.md`;
          for (const [k, name] of lanes.entries()) {
            lane = name; query = ""; rankPaths = [];
            const sessionID = `ses_${i}_${id}_${name}`, messageID = `${sessionID}_current`;
            history = turns.flatMap((turn,j) => [
              { id: `${sessionID}_u${j}`, type: "user", text: turn.user ?? "处理当前任务" },
              { id: `${sessionID}_a${j}`, type: "assistant", content: [{ type: "text", text: turn.assistant }] },
              { id: `${sessionID}_i${j}`, type: "idle", outcome: turn.failed ? "failed" : "succeeded" },
            ]);
            history.push({ id: messageID, type: "user", text });
            const start = performance.now(), system: {text: string}[] = [];
            await localHooks.get("prompt")!({ sessionID, messageID, prompt: { text } });
            await localHooks.get("context")!({ sessionID, system, messages: history });
            const block = system.map(p => p.text).join("\n"), s = group.stats[k]!;
            s.ms.push(performance.now() - start); s.chars += block.length;
            assert.ok(rankPaths.every(p => p.startsWith(`memory/${slug}/`) && !p.endsWith("-removed.md")), id);
            assert.doesNotMatch(block, /FOREIGNPROOF|REMOVEDPROOF|TRIGGERPROOF/);
            if (group.split === "development" && name === "turn-aware-tuned") {
              if (target) assert.ok(block.includes(`${target}#L1`), id);
              else assert.equal(block, "", id);
            }
            const rank = target ? rankPaths.indexOf(target)+1 : null;
            if (rank) { s.hits++; s.rr += 1/rank; }
            if (target && block.includes(`${target}#L1`)) s.correct++;
            else if (block) { if (target) s.wrong++; else s.falsePush++; }
            console.log(group.split, id, name, JSON.stringify({ query, rank,
              hits: rankPaths.length, chars: block.length }));
          }
        }
      } finally { await local.dispose(); }
    }
    assert.deepEqual(errors, []);
    for (const {split, positives, negatives, stats} of groups) console.log(`${split} summary`, JSON.stringify({ positives, negatives, lanes: stats.map(({ms,rr,hits,...s},k) =>
      ({ lane: lanes[k], recall8: hits/positives, mrr8: rr/positives, ...s,
        p95ms: +ms.sort((a,b)=>a-b)[Math.ceil(ms.length*.95)-1]!.toFixed(2) })) }));
  }
} finally { await rm(root, { recursive: true, force: true }); }

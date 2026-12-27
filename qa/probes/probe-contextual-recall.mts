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
  } finally { await injection.dispose(); db.close(); }
} finally { await rm(root, { recursive: true, force: true }); }

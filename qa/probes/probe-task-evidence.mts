// bun qa/probes/probe-task-evidence.mts
// Offline selector experiment, not a task ledger. W3C PROV-DM §2.1.2: usage
// alone does not establish derivation. Score abstention separately (LongMemEval).
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Structural projections of @opencode/schema/dist/session-message.js. Raw tool
// status is absent from capture-deps.ts:sliceToolCall. Neither idle nor a
// completed tool establishes build success, consent or an open task.
type Turn = { user: string; reply: string; outcome?: "failed" | "interrupted"; tool?: "completed" | "error" };
function project(turns: Turn[]) {
  return turns.flatMap(({ user, reply, outcome, tool }, i) => [
    { type: "user" as const, id: `u${i}`, text: user },
    { type: "assistant" as const, id: `a${i}`, content: [
      ...(tool ? [{ type: "tool" as const, name: "read", state: { status: tool } }] : []),
      { type: "text" as const, text: reply },
    ] },
    { type: "idle" as const, id: `i${i}`, outcome: outcome ?? "succeeded" },
  ]);
}
type History = ReturnType<typeof project>;
// Same identifier grammar and last successful answer baseline as runTransfer.
const keys = (s: string) => [...new Set(s.match(/\b(?:[a-f\d]{8,64}|[a-z]+\d+)\b/gi) ?? [])];
const lanes = ["recent", "current-id", "shared", "explicit"] as const;
type Lane = typeof lanes[number];
function choose(lane: Lane, message: string, prior: History) {
  const ids = keys(message);
  if (lane === "current-id") return ids.length === 1 ? ids[0] : undefined;
  const answers = prior.flatMap((m, i) => {
    const next = prior[i + 1];
    return m.type === "assistant" && next?.type === "idle" && next.outcome === "succeeded"
      ? [m.content.flatMap(p => p.type === "text" ? [p.text] : []).join(" ")] : [];
  });
  if (lane === "recent") return keys(answers.at(-1) ?? "")[0];
  // Deliberately narrow hypothesis: only one visible exchange, no steering,
  // same unique key on both sides. Never skip a failed turn to find a match.
  const [u, a, end] = prior;
  if (prior.length !== 3 || u?.type !== "user" || a?.type !== "assistant" ||
      end?.type !== "idle" || end.outcome !== "succeeded" ||
      a.content.some(p => p.type === "tool" && p.state.status !== "completed")) return;
  const userKeys = keys(u.text), replyKeys = keys(answers[0] ?? "");
  if (userKeys.length !== 1 || replyKeys.length !== 1 || userKeys[0] !== replyKeys[0]) return;
  const id = userKeys[0];
  // Reuse the original three literal prompts, no new linguistic rules. Named
  // requests are a separate control: the identifier is already in the query.
  for (const prompt of ["继续", "安装了", "还是不行"]) {
    if (message === `${prompt} ${id}` || (lane === "shared" && message === prompt)) return id;
  }
}

const scratch = join(tmpdir(), "opencode");
await mkdir(scratch, { recursive: true });
const root = await mkdtemp(join(scratch, "task-evidence-"));
try {
  process.env.XDG_CONFIG_HOME = join(root, "config");
  process.env.XDG_STATE_HOME = join(root, "state");
  process.env.OPENCLAW_STATE_DIR = join(root, "config", "opencode", "mem-plus");
  delete process.env.OPENCODE_CONFIG_DIR;
  const { memoryHomeDir, projectSlug } = await import("../../plugin/src/paths.ts");
  const { openIndexAt, indexDocument, search } = await import("../../plugin/src/memory-index.ts");
  const { installMemoryInjection } = await import("../../plugin/src/recall-inject.ts");
  const db = openIndexAt(join(root, "index.db"));
  assert.ok(db);
  const errors: string[] = [];
  const workspaceDir = join(root, "layout"), slug = projectSlug(workspaceDir);
  await mkdir(workspaceDir);
  const paths = new Map<string, string>();
  const build = "FA672EC9", fix = "kern852", twin = "grid926", foreign = "crop715";
  try {
    for (const [i, key] of [build, fix, twin, twin, build, foreign].entries()) {
      const scope = i < 4 ? slug : projectSlug(join(root, "elsewhere"));
      const folder = join(memoryHomeDir(), "memory", scope);
      await mkdir(folder, { recursive: true });
      const name = `2026-10-0${i + 1}.md`, file = join(folder, name);
      const text = `${key} ${i < 4 ? "排版检查记录" : "FOREIGN"} ${i}`;
      await writeFile(file, text);
      indexDocument({ db, file, root: "home", text, bytes: Buffer.byteLength(text), mtime: Date.now(), model: "probe",
        provenance: { originClass: "owner", sessionKind: "interactive", observedAt: Date.now(), curatedRoot: false } });
      if (scope === slug) paths.set(key, `memory/${scope}/${name}`);
    }
    const hooks = new Map<string, (event: object) => Promise<void>>();
    // Hypothesis: a prompt adapter can supply the exact pre-prompt prefix.
    // Real push receives only message/sessionID here; no host timing assumed.
    let prior: History = [], lane: Lane = "recent", query = "", count = 0, calls = 0;
    const session = { context: async () => prior, hook: async (key: string, fn: (event: object) => Promise<void>) => {
      hooks.set(key, fn); return { dispose: async () => { hooks.delete(key); } };
    } };
    const injection = await installMemoryInjection({ workspaceDir, db, ctx: { location: { directory: workspaceDir }, session } as any,
      intentEmbedGate: { evaluate: async () => false } as any,
      recallPush: { clear() {}, async evaluate({ message }) {
        calls++;
        query = choose(lane, message, (await session.context()).slice(-18)) ?? "";
        if (!query) return;
        const hits = await search({ db, query, currentProject: slug, limit: 8, mode: "text", model: "probe",
          filters: { corpus: "memory", currentProjectOnly: true }, onError: e => errors.push(String(e)) });
        count = hits.length;
        assert.ok(hits.every(h => h.path.startsWith(`memory/${slug}/`)));
        if (count === 1) return `历史来源：${hits[0]!.path}#L${hits[0]!.startLine}`;
      } }, log: msg => { if (/failed|aborted|unavailable/i.test(msg)) errors.push(msg); } });
    try {
      const pack: Turn = { user: `检查构建 ${build}`, reply: `已交付 ${build}，装好后再核对日志。`, tool: "completed" };
      const repair: Turn = { user: `修复 ${fix}`, reply: `已调整 ${fix}，请重试。` };
      const veto = { ...pack, user: `暂缓 ${build} 的验收，先排版。` };
      const plan = { ...pack, reply: `如果打包成功，再安装 ${build}。` };
      type Case = [string, string, Turn[], string | null];
      const bare: Case[] = [
        ["install", "安装了", [pack], build], ["retry", "还是不行", [repair], fix],
        ["resume", "继续", [repair], fix], ["reword", "接着做吧", [repair], fix],
        ["assistant-only", "安装了", [{ ...pack, user: "生成安装包" }], build],
        ["veto-same-key", "继续", [veto], null], ["veto-later", "继续", [pack, veto], null],
        ["conditional", "安装了", [plan], null], ["closed", "继续", [{ ...pack, reply: `${build} 验收已结束。` }], null],
        ["failed-switch", "继续", [pack, { ...repair, outcome: "failed" }], null],
        ["interrupted", "继续", [{ ...pack, outcome: "interrupted" }], null],
        ["tool-error", "继续", [{ ...pack, tool: "error", reply: `读取 ${build} 失败，已停止。` }], null],
        ["two-turns", "继续", [pack, repair], null], ["two-keys", "继续", [{ ...pack, reply: `${build} 和 ${fix}` }], null],
        ["duplicate-source", "继续", [{ user: `复查 ${twin}`, reply: `已调整 ${twin}` }], null],
        ["foreign-only", "继续", [{ user: `检查 ${foreign}`, reply: `请重试 ${foreign}` }], null],
      ];
      const named: Case[] = [
        ["named-build", `安装了 ${build}`, [pack], build], ["named-fix", `继续 ${fix}`, [repair], fix],
        ["named-switch", `继续 ${build}`, [pack, repair], build],
        ["current-veto", `不用继续 ${fix}`, [repair], null],
        ["named-plan", `安装了 ${build}`, [plan], null],
        ["named-ambiguous", `继续 ${build} ${fix}`, [repair], null],
      ];
      let serial = 0;
      for (const [group, cases] of [["bare", bare], ["named", named]] as const) {
        for (const method of lanes) {
          lane = method;
          let positive = 0, correct = 0, wrong = 0, falsePush = 0;
          for (const [name, text, turns, expected] of cases) {
            prior = project(turns);
            query = ""; count = calls = 0;
            const sessionID = `ses_${++serial}`, system: { text: string }[] = [];
            await hooks.get("prompt")!({ sessionID, messageID: "now", prompt: { text } });
            await hooks.get("context")!({ sessionID, system, messages: [] });
            const block = system.map(p => p.text).join("\n");
            assert.equal(calls, 1, name);
            assert.equal(Boolean(block), count === 1, name);
            if (name === "duplicate-source" && query) assert.equal(count, 2);
            if (name === "foreign-only") assert.equal(count, 0);
            if (expected) {
              positive++;
              if (block.includes(`${paths.get(expected)}#L1`)) correct++;
              else if (block) wrong++;
            } else if (block) falsePush++;
            if (block && !expected) console.log("falsePush", group, lane, name, query);
          }
          console.log(JSON.stringify({ group, lane, positive, negative: cases.length - positive, correct, wrong, falsePush }));
        }
      }
      assert.deepEqual(errors, []);
    } finally { await injection.dispose(); }
  } finally { db.close(); }
} finally { await rm(root, { recursive: true, force: true }); }

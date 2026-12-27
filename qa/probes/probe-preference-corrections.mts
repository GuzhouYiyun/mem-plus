// bun qa/probes/probe-preference-corrections.mts
// Synthetic sessions, scripted extraction (including abstention and supersedes).
// Checks persistence and actual context injection, not model accuracy or instruction following.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

const scratch = path.join(tmpdir(), "opencode");
await mkdir(scratch, { recursive: true });
const root = await mkdtemp(path.join(scratch, "preference-corrections-"));
try {
  process.env.XDG_CONFIG_HOME = path.join(root, "config");
  process.env.OPENCLAW_STATE_DIR = path.join(root, "state");
  delete process.env.OPENCODE_CONFIG_DIR;
  const { memoryHomeDir } = await import("../../plugin/src/paths.js");
  const { maybeCapturePreferences, mergePreferenceLines } = await import("../../plugin/src/preference-capture.js");
  const { createContextHooks } = await import("../../plugin/src/context-hooks.js");
  const project = path.join(root, "reports");
  const other = path.join(root, "other");
  await Promise.all([mkdir(project), mkdir(other)]);
  const profile = (dir: string) => readFile(path.join(dir, "USER.md"), "utf8");
  const profiles = () => Promise.all([profile(memoryHomeDir()), profile(project)]);
  const logs: string[] = [];
  const log = (message: string) => { logs.push(message); };
  let session = 0;
  async function capture(evidence: string, scope?: string, text?: string, supersedes: string | null = null) {
    const sessionID = `capture-${++session}`;
    const prompts: string[] = [];
    const ctx = {
      session: { context: async () => [{ type: "user", text: evidence }] },
      model: { default: async () => ({ data: undefined }) },
      generate: { text: async ({ prompt }: { prompt: string }) => {
        prompts.push(prompt);
        return { text: JSON.stringify({ entries: scope ? [{ evidence, scope, text, supersedes }] : [] }) };
      } },
    };
    await maybeCapturePreferences({ ctx: ctx as never, workspaceDir: project, sessionID, text: evidence, log });
    assert.equal(prompts.length, 1, `extraction gate: ${evidence}`);
    assert.ok(prompts[0]!.includes(evidence));
  }
  async function recall(workspaceDir: string) {
    const event = { sessionID: `recall-${++session}`, messages: [], system: [] as { type: "text"; text: string }[] };
    let invoke: ((input: typeof event) => Promise<void>) | undefined;
    const ctx = { session: { hook: async (name: string, callback: typeof invoke) => {
      assert.equal(name, "context");
      invoke = callback;
    } } };
    await createContextHooks({ ctx: ctx as never, workspaceDir, log });
    assert.ok(invoke);
    await invoke(event);
    return event.system.map(part => part.text).join("\n").split(/\r?\n/u)
      .filter(line => line.startsWith("- ")).map(line => line.split(" <!--")[0]).join("\n");
  }

  await capture("所有项目的测试报告默认用 HTML。", "global", "测试报告使用 HTML。");
  const globalBefore = await profile(memoryHomeDir());
  await capture("这个项目以后改用 PDF 写测试报告。", "project", "测试报告使用 PDF。", "测试报告使用 HTML。");
  assert.equal(await profile(memoryHomeDir()), globalBefore);
  assert.match(await recall(project), /测试报告使用 HTML。[^]*测试报告使用 PDF。/u);
  assert.doesNotMatch(await recall(other), /PDF/u);
  console.log("PASS project override follows global default without changing it");

  const before = await profiles();
  await capture("我希望仅这次测试报告用 TXT，长期设置不变。");
  assert.deepEqual(await profiles(), before);
  await capture("我以后都用 XML 写测试报告。", "unclear", "测试报告使用 XML。", "测试报告使用 PDF。");
  assert.deepEqual(await profiles(), before);
  const resumed = await recall(project);
  assert.match(resumed, /测试报告使用 PDF。/u);
  assert.doesNotMatch(resumed, /TXT|XML/u);
  console.log("PASS one-off abstention and invalid scope preserve both profiles");

  await capture("这个项目以后改用 Markdown 写测试报告。", "project", "测试报告使用 Markdown。", "测试报告使用 PDF。");
  assert.match(await profile(project), /\[superseded\] 测试报告使用 PDF。/u);
  const corrected = await recall(project);
  assert.match(corrected, /测试报告使用 HTML。[^]*测试报告使用 Markdown。/u);
  assert.doesNotMatch(corrected, /PDF/u);
  const outside = await recall(other);
  assert.match(outside, /测试报告使用 HTML。/u);
  assert.doesNotMatch(outside, /PDF|Markdown/u);
  console.log("PASS project correction retains history only on disk");

  await capture("所有项目的测试报告以后改用 CSV。", "global", "测试报告使用 CSV。", "测试报告使用 HTML。");
  assert.match(await profile(memoryHomeDir()), /\[superseded\] 测试报告使用 HTML。/u);
  const updated = await recall(project);
  assert.match(updated, /测试报告使用 CSV。[^]*测试报告使用 Markdown。/u);
  assert.doesNotMatch(updated, /HTML|PDF/u);
  const fallback = await recall(other);
  assert.match(fallback, /测试报告使用 CSV。/u);
  assert.doesNotMatch(fallback, /HTML|Markdown/u);
  console.log("PASS global correction keeps the project override");

  // A full old directive also occurs as the suffix of an earlier, independent directive.
  await capture("本项目以后都用 SVG 导出饼图。", "project", "饼图使用 SVG。");
  await capture("本项目以后都用 SVG 导出图。", "project", "图使用 SVG。");
  const beforeAmbiguous = await profiles();
  await capture("本项目以后改用 PNG 导出图。", "project", "图使用 PNG。", "SVG");
  assert.deepEqual(await profiles(), beforeAmbiguous);
  assert.ok(logs.some(message => message.includes("skipped 1 ambiguous correction")));
  assert.doesNotMatch(await recall(project), /PNG/u);
  console.log("PASS ambiguous fragment skips the entire correction and logs it");

  await capture("本项目以后改用 PNG 导出图，饼图保持不变。", "project", "图使用 PNG。", "图使用 SVG。");
  const diagramRules = (source: string) => source.split(/\r?\n/u)
    .filter(line => line.includes("图使用")).map(line => line.slice(line.indexOf(": ") + 2).split(" <!--")[0]);
  assert.deepEqual({ stored: diagramRules(await profile(project)), injected: diagramRules(await recall(project)) }, {
    stored: ["饼图使用 SVG。", "[superseded] 图使用 SVG。", "图使用 PNG。"],
    injected: ["饼图使用 SVG。", "图使用 PNG。"],
  });
  console.log("PASS exact correction target wins over earlier substring match");

  // The superseded SVG line must no longer compete with the only active fragment.
  await capture("本项目以后改用 PDF 导出饼图。", "project", "饼图使用 PDF。", "svg");
  assert.deepEqual(diagramRules(await recall(project)), ["图使用 PNG。", "饼图使用 PDF。"]);
  const afterUnique = await profiles();
  await capture("本项目以后都用 PDF 导出饼图。", "project", "饼图使用   pdf。", "PNG");
  await capture("本项目以后都用 PDF 导出饼图。", "project", "  ", "PNG");
  assert.deepEqual(await profiles(), afterUnique);
  console.log("PASS unique active fragment, duplicate new rule and empty text");

  const today = "2026-01-02";
  const row = (text: string) => `- 2026-01-01: ${text}`;
  const specific = row("饼图使用 SVG。");
  const general = row("图使用 SVG。");
  const change = (supersedes: string | null) => ({ scope: "global" as const, text: "图使用 PNG。", supersedes });
  for (const lines of [[general, specific], [specific, general]]) {
    const exact = mergePreferenceLines(lines, [change(row("图使用    svg。"))], today);
    assert.equal(exact.superseded, 1);
    assert.deepEqual(exact.lines, [...lines.map(line => line === general ? row("[superseded] 图使用 SVG。") : line),
      `- ${today}: 图使用 PNG。`]);
    const mixed = mergePreferenceLines(lines, [change("SVG"), { scope: "global", text: "默认中文。" }], today);
    assert.equal(mixed.ambiguous, 1);
    assert.deepEqual(mixed.lines, [...lines, `- ${today}: 默认中文。`]);
  }
  const duplicates = mergePreferenceLines([general, general], [change("图使用 SVG。")], today);
  assert.equal(duplicates.changed, false);
  assert.equal(duplicates.ambiguous, 1);
  for (const reference of [null, "", "  ", "VG", "absent"]) {
    const result = mergePreferenceLines([general], [change(reference)], today);
    assert.deepEqual(result.lines, [general, `- ${today}: 图使用 PNG。`]);
  }
  console.log("PASS both orders, normalized full line, independent batch entry, duplicate targets and empty/short references");

  assert.equal(mergePreferenceLines([row("中文")], [change("中文")], today).superseded, 1);
  const { resolveProjectKey } = await import("../../plugin/src/project-key.js");
  const key = await resolveProjectKey(project);
  const local = `${general} <!-- project: ${key} -->`;
  const foreign = `${general} <!-- project: ${await resolveProjectKey(other)} -->`;
  const shared = [foreign, general, local];
  const scoped = mergePreferenceLines(shared, [{ ...change(local), scope: "project", projectKey: key }], today);
  assert.deepEqual(scoped.lines.slice(0, 3), [foreign, general, local.replace(": 图", ": [superseded] 图")]);
  const global = mergePreferenceLines(shared, [change("SVG")], today);
  assert.deepEqual(global.lines.slice(0, 3), [foreign, row("[superseded] 图使用 SVG。"), local]);
  console.log("PASS short exact reference and same-file scope isolation for full and partial matches");
} finally {
  await rm(root, { recursive: true, force: true });
}

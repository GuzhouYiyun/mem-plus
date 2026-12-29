// Node 22+, web dependencies and Edge. If playwright-core is installed separately,
// run: node qa/probes/probe-web-fragments-ui.mjs <directory containing node_modules>
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import path from "node:path";
import { pathToFileURL } from "node:url";

const require = createRequire(import.meta.url);
const { chromium } = require(require.resolve("playwright-core", { paths: [process.argv[2] ?? process.cwd()] }));
const root = path.resolve(import.meta.dirname, "../../web");
const { build } = await import(pathToFileURL(require.resolve("vite", { paths: [root] })).href);
const bundle = await build({ root, logLevel: "error", build: { write: false } });
const assets = new Map(bundle.output.map(item => ["/" + item.fileName, item.type === "chunk" ? item.code : item.source]));
const browser = await chromium.launch({ channel: "msedge" });
try {
  const page = await browser.newPage({ serviceWorkers: "block" });
  page.setDefaultTimeout(5000);
  const calls = [], errors = [], searches = [];
  const releaseSearch = Promise.withResolvers();
  const term = "紫色鲸鱼";
  const current = "example--123456";
  const hit = { path: "memory/example/2026-10-10.md", preview: `同一行${term}还有别的内容`, id: "hit", hash: "hash", start: 2, end: 4, mtime: 1 };
  const files = [{ path: hit.path, lines: 2 }, { path: `archive/${"x".repeat(80)}.md`, lines: 1 }];
  const copies = [{ path: "[捕获原文]", lines: 4 }, { path: "[短期召回]", lines: 2 }, { path: "[整合备份]", lines: 3 }];
  const mixed = [{ path: `memory/${term}.md`, lines: 2 }, ...copies];
  let applied = false, stats = 0, mode = "normal";
  page.on("pageerror", error => errors.push(error.message));
  // Serve the in-memory production bundle and all API doubles in the browser.
  // No dev server, proxy, plugin or persistent browser profile.
  await page.route("**/*", async route => {
    const request = route.request();
    const url = new URL(request.url());
    if (url.origin !== "https://probe.invalid") return route.abort();
    const key = request.isNavigationRequest() ? "/index.html" : url.pathname;
    if (assets.has(key)) return route.fulfill({ body: assets.get(key), contentType: ({
      ".html": "text/html; charset=utf-8", ".js": "application/javascript", ".css": "text/css", ".woff2": "font/woff2",
    })[path.extname(key)] });
    let data;
    switch (key) {
      case "/api/library": data = { current, projects: [current] }; break;
      case "/api/library/capture": data = { current }; break;
      case "/api/library/search": {
        const { query, project } = request.postDataJSON();
        searches.push(project);
        if (project === "longTerm") {
          data = { items: [{ ...hit, path: "MEMORY.md", preview: "全局长期记录" }], unavailable: 0 };
          break;
        }
        if (query) await releaseSearch.promise;
        data = { items: applied ? [] : query ? [hit] : [{ ...hit, preview: "搜索前的旧记录" }], unavailable: 0 };
        break;
      }
      case "/api/library/source": data = { text: `原文里${term}来自工具结果` }; break;
      case "/api/stats": stats++; data = { sources: 1, chunks: 2, vectors: 3, wiki: 4 }; break;
      case "/api/forget-fragments": {
        const body = request.postDataJSON();
        calls.push({ method: request.method(), body });
        if (!body.dryRun && mode === "stale") return route.fulfill({ status: 409,
          json: { success: false, error: "预览令牌无效或记忆已变化，请重新预览。" } });
        if (!body.dryRun && mode === "normal") applied = true;
        const targets = mode === "empty" ? [] : mode === "copies" ? copies : ["mixed", "partial"].includes(mode) ? mixed : files;
        const partial = !body.dryRun && mode === "partial";
        data = { files: targets, token: `token${calls.length}`, changed: body.dryRun ? 0 : partial ? 3 : targets.length,
          refusals: mode === "refused" || partial ? [term] : [] };
        break;
      }
      default: return route.abort();
    }
    return route.fulfill({ json: { success: true, data } });
  });
  const button = name => page.getByRole("button", { name });
  const dialog = page.getByRole("dialog");
  const field = page.getByLabel("短语 1", { exact: true });
  const scope = page.getByRole("checkbox", { name: /所有项目/ });
  const preview = button("预览命中行");
  const apply = button("永久清除");
  async function checkMasked() {
    assert.equal(await dialog.locator('input[type="password"]').count(), 0);
    assert.equal(await field.getAttribute("type"), "text");
    assert.equal(await field.getAttribute("autocomplete"), "off");
    assert.equal(await field.evaluate(input => getComputedStyle(input).webkitTextSecurity), "disc");
  }
  const range = page.getByLabel("记忆范围");
  await page.goto("https://probe.invalid/");
  await page.locator(".memory-entry").first().waitFor();
  assert.deepEqual(searches, ["longTerm"]);
  assert.equal(await range.inputValue(), "longTerm");
  assert.equal(await page.getByLabel("记录日期").count(), 0);
  await page.locator('aside a[href="/manage"]').click();
  await page.locator('main[data-view="manage"]').waitFor();
  await page.goBack();
  await page.getByText("全局长期记录").waitFor();
  assert.equal(new URL(page.url()).pathname, "/library");
  await page.goto("https://probe.invalid/library");
  await page.getByText("全局长期记录").waitFor();
  await range.selectOption(current);
  await page.getByLabel("记录日期").waitFor();
  await page.getByText("搜索前的旧记录").waitFor();
  assert.equal(searches.at(-1), current);
  await page.getByRole("searchbox").fill("同一行");
  const searchStarted = page.waitForRequest(request => request.url().endsWith("/api/library/search") && request.postDataJSON().query === "同一行");
  await button(/^搜索$/).click();
  await searchStarted;
  await page.getByText("正在读取记忆…").waitFor();
  assert.equal(await page.locator(".memory-entry").count(), 0);
  releaseSearch.resolve();
  await page.getByRole("heading", { name: /搜索结果/ }).waitFor();
  await page.getByText(hit.preview, { exact: true }).waitFor();
  await page.evaluate(() => document.fonts.ready.then(() => undefined));
  async function dragPhrase(locator) {
    await locator.scrollIntoViewIfNeeded();
    const box = await locator.evaluate((p, term) => {
      const start = p.textContent.indexOf(term);
      const range = new Range(); range.setStart(p.firstChild, start); range.setEnd(p.firstChild, start + term.length);
      const { left, right, top, height } = range.getBoundingClientRect();
      return { left, right, y: top + height / 2 };
    }, term);
    await page.mouse.move(box.left + 1, box.y); await page.mouse.down();
    await page.mouse.move(box.right - 1, box.y, { steps: 8 }); await page.mouse.up();
  }
  await dragPhrase(page.locator(".memory-entry > p"));
  assert.equal(await page.evaluate(() => window.getSelection().toString()), term);
  await button(/精准遗忘/).hover(); await page.mouse.down();
  // A browser can clear the selection as it focuses the button, before click.
  await page.evaluate(() => window.getSelection().removeAllRanges());
  await page.mouse.up();
  assert.equal(await field.inputValue(), "");
  assert.ok(await preview.isDisabled());
  await button(/使用选区/).click();
  assert.equal(await field.inputValue(), term);
  await checkMasked();
  await button("取消").click(); await dialog.waitFor({ state: "hidden" });
  await page.getByText("核对原文", { exact: true }).click();
  await dragPhrase(page.locator(".memory-entry pre code"));
  assert.equal(await page.evaluate(() => window.getSelection().toString()), term);
  await button(/精准遗忘/).click();
  assert.equal(await field.inputValue(), "");
  await button(/使用选区/).click();
  assert.equal(await field.inputValue(), term);
  await checkMasked();
  await button("显示短语").click();
  assert.equal(await field.evaluate(input => getComputedStyle(input).webkitTextSecurity), "none");
  await button("添加短语").click();
  await page.getByLabel("短语 2", { exact: true }).fill("测试 空格");
  await scope.check(); await preview.click();
  await apply.waitFor();
  assert.ok(await apply.isDisabled());
  assert.deepEqual(calls, [{ method: "POST", body: { terms: [term, "测试 空格"], dryRun: true } }]);
  const text = await dialog.innerText();
  assert.equal(await dialog.getByRole("status").innerText(), "2 个短语命中 2 个文件，共 3 行。尚未修改文件。");
  assert.ok(text.includes("短期召回会移除整条命中记录及关联信号"));
  for (const part of [hit.path, "2 行", "共 3 行", "整行", "工具结果", "聊天历史", "外部副本", "不可撤销"]) assert.ok(text.includes(part), part);
  assert.ok(!(await dialog.innerHTML()).includes(term));
  await button("修改短语").click();
  await checkMasked();
  await button("移除短语 2").click();
  assert.equal(await apply.count(), 0);
  await preview.click();
  await page.getByRole("checkbox", { name: /已核对/ }).check();
  await apply.click();
  await page.getByText("这个项目还没有可读的日常记录").waitFor();
  await page.getByText("精准遗忘完成，已修改 2 个文件。", { exact: true }).waitFor();
  assert.deepEqual(calls.at(-1), { method: "POST", body: { terms: [term], dryRun: false, token: "token2" } });
  assert.equal(await page.getByRole("searchbox").inputValue(), "");
  await page.setViewportSize({ width: 360, height: 640 });
  await page.goto("https://probe.invalid/manage");
  await button("精准遗忘").click();
  await field.fill(term); await page.keyboard.press("Escape"); await dialog.waitFor({ state: "hidden" });
  await button("精准遗忘").click();
  assert.equal(await field.inputValue(), "");
  await field.fill("短词"); await scope.check(); await preview.click();
  await dialog.getByText(/请检查每个短语/).waitFor();
  assert.equal(calls.length, 3);
  await field.fill(term);
  mode = "refused"; await preview.click();
  await dialog.getByRole("alert").waitFor();
  assert.ok(!(await dialog.innerText()).includes(term));
  assert.equal(await apply.count(), 0);
  mode = "empty"; await preview.click();
  await dialog.getByText(/没有命中/).waitFor();
  assert.equal(await apply.count(), 0);
  await button("修改短语").click();
  mode = "stale"; await preview.click(); await apply.waitFor();
  assert.ok(await dialog.evaluate(node => node.scrollWidth <= node.clientWidth));
  if (process.env.PROBE_SCREENSHOT) await page.screenshot({ path: process.env.PROBE_SCREENSHOT });
  await page.getByRole("checkbox", { name: /已核对/ }).check(); await apply.click();
  await dialog.getByRole("alert").filter({ hasText: /^预览令牌无效或记忆已变化，请重新预览。$/ }).waitFor();
  assert.equal(await apply.count(), 0);
  await checkMasked();
  assert.equal(await field.inputValue(), term);
  const staleToken = calls.at(-1).body.token;
  mode = "normal"; await preview.click();
  await apply.waitFor(); assert.ok(await apply.isDisabled());
  const refresh = page.waitForResponse(response => response.url().endsWith("/api/stats"));
  const before = stats;
  await page.getByRole("checkbox", { name: /已核对/ }).check(); await apply.click();
  await dialog.waitFor({ state: "hidden" });
  await refresh;
  assert.notEqual(calls.at(-1).body.token, staleToken);
  assert.equal(calls.at(-1).body.token, `token${calls.length - 1}`);
  assert.ok(stats > before);
  for (const [scenario, label, lines] of [["partial", "1 个文件和 3 类副本", 11], ["mixed", "1 个文件和 3 类副本", 11], ["copies", "3 类副本", 9]]) {
    mode = scenario;
    await button("精准遗忘").click(); await field.fill(term); await scope.check(); await preview.click();
    await apply.waitFor();
    assert.equal(await dialog.getByRole("status").innerText(), `1 个短语命中 ${label}，共 ${lines} 行。尚未修改数据。`);
    for (const copy of copies) assert.ok((await dialog.locator("li").filter({ hasText: copy.path }).innerText()).includes(`${copy.lines} 行`));
    assert.ok(!(await dialog.innerHTML()).includes(term));
    assert.ok(await apply.isDisabled());
    await page.getByRole("checkbox", { name: /已核对清理范围/ }).check(); await apply.click();
    if (scenario === "partial") {
      await dialog.getByRole("alert").filter({ hasText: "已修改 3 项（按文件或副本类别计）" }).waitFor();
      assert.ok(!(await dialog.innerText()).includes(term));
      await button("取消").click();
    } else await page.getByText(`精准遗忘完成，已修改 ${label}。`, { exact: true }).waitFor();
    await dialog.waitFor({ state: "hidden" });
  }
  assert.deepEqual(errors, []);
  console.log("PASS: isolated fragment UI (library + management)");
} finally { await browser.close(); }

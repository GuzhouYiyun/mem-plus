// Requires a built web/dist, Edge and playwright-core in <directory>/node_modules.
// bun qa/probes/probe-web-fragments-e2e.mts [directory] (default: %TEMP%/opencode/mem-plus-ui-probe)
import assert from "node:assert/strict";
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";

const temp = path.join(tmpdir(), "opencode");
const dir = path.resolve(import.meta.dirname, "../../web/dist");
await access(path.join(dir, "index.html"));
const require = createRequire(import.meta.url);
const { chromium } = require(require.resolve("playwright-core", {
  paths: [process.argv[2] ?? path.join(temp, "mem-plus-ui-probe")],
}));
await mkdir(temp, { recursive: true });
const root = await mkdtemp(path.join(temp, "web-fragments-e2e-"));
try {
  process.env.OPENCLAW_STATE_DIR = path.join(root, "state");
  process.env.XDG_CONFIG_HOME = path.join(root, "config");
  delete process.env.OPENCODE_CONFIG_DIR;
  const { memoryHomeDir, homeProjectMemoryDir } = await import("../../plugin/src/paths.js");
  const { AUTH_HEADER, authTokenFile, getOrCreateAuthToken } = await import("../../plugin/src/web/auth-token.js");
  const workspaceDir = path.join(root, "project");
  const home = memoryHomeDir();
  const dailyDir = homeProjectMemoryDir(path.join(root, "other-project"));
  for (const file of [home, dailyDir, authTokenFile()]) assert.ok(path.resolve(file).startsWith(root + path.sep));
  const { startWebServer } = await import("../../plugin/src/web/server.js");
  const { openIndexAt, indexDocument } = await import("../../plugin/src/memory-index.js");
  const { configureMemoryCoreDreamingState } = await import("../../extensions/memory-core/src/dreaming-state.js");
  const { createStorageOpenKeyedStore } = await import("../../plugin/src/kv.js");
  const values = new Map<string, unknown>();
  configureMemoryCoreDreamingState(createStorageOpenKeyedStore({ storage: {
    get: async (key: string) => values.get(key),
    set: async (key: string, value: unknown) => { values.set(key, value); },
    remove: async (key: string) => { values.delete(key); },
    scan: async ({ prefix }: { prefix: string }) => ({ entries: [...values]
      .filter(([key]) => key.startsWith(prefix)).map(([key, value]) => ({ key, value })) }),
  } } as never), { writeWorkspaceDir: home });

  for (const folder of [workspaceDir, dailyDir]) await mkdir(folder, { recursive: true });
  const term = "紫色鲸鱼82374";
  const keep = "# Long-Term Memory\n\n- keep-this-line\n";
  const original = `${keep}- ${term} remove-this-too\n`;
  const cleaned = `${keep}<!-- mem-plus-fragment-forgotten -->\n`;
  const files = [path.join(home, "MEMORY.md"), path.join(dailyDir, "2026-10-10.md")];
  const outside = path.join(workspaceDir, "MEMORY.md");
  for (const file of [...files, outside]) await writeFile(file, original);
  async function checkFiles(expected: string) {
    for (const file of files) assert.equal(await readFile(file, "utf8"), expected);
    assert.equal(await readFile(outside, "utf8"), original);
  }

  const db = openIndexAt(path.join(root, "index.db"));
  assert.ok(db);
  for (const file of files) indexDocument({ db, file, root: "home", text: original,
    bytes: Buffer.byteLength(original), mtime: Date.now(), model: "probe" });
  const config = { host: "127.0.0.1", port: 0, dir, authUser: "probe", authPassword: crypto.randomUUID() };
  const logs: string[] = [];
  let server: Awaited<ReturnType<typeof startWebServer>> | undefined;
  try {
    server = await startWebServer(config, { workspaceDir, db }, message => logs.push(message));
    const origin = server.url;
    assert.ok(origin && /^http:\/\/127\.0\.0\.1:[1-9]\d*$/.test(origin));
    assert.equal(server.dir, dir);
    assert.ok(logs.includes(`memory browser at ${origin}/ (serving ${dir})`), "must own the temporary listener");
    const browser = await chromium.launch({ channel: "msedge" });
    try {
      const page = await browser.newPage({ serviceWorkers: "block",
        httpCredentials: { origin, username: config.authUser, password: config.authPassword } });
      page.setDefaultTimeout(10000);
      const endpoint = `${origin}/api/forget-fragments`;
      const errors: string[] = [];
      let calls = 0;
      page.on("pageerror", (error: Error) => errors.push(error.message));
      // Only let this page reach the isolated server. No synthetic responses or headers.
      await page.route("**/*", (route: { request(): { url(): string }; abort(): Promise<void>; continue(): Promise<void> }) => {
        const url = new URL(route.request().url());
        if (url.origin !== origin || (url.pathname.startsWith("/api/") &&
          ![endpoint, `${origin}/api/stats`, `${origin}/api/library`, `${origin}/api/library/search`,
            `${origin}/api/library/capture`].includes(url.href))) {
          errors.push(`blocked ${url.pathname}`);
          return route.abort();
        }
        if (url.href === endpoint) calls++;
        return route.continue();
      });
      const dialog = page.getByRole("dialog", { name: /精准遗忘/ });
      const preview = dialog.getByRole("button", { name: "预览命中行" });
      const apply = dialog.getByRole("button", { name: "永久清除" });
      async function request(token?: string) {
        const [response] = await Promise.all([page.waitForResponse(endpoint), (token ? apply : preview).click()]);
        const req = response.request();
        assert.equal(req.method(), "POST");
        assert.equal(await req.headerValue("origin"), origin);
        assert.ok(await req.headerValue(AUTH_HEADER) === getOrCreateAuthToken());
        assert.deepEqual(req.postDataJSON(), { terms: [term], dryRun: !token, ...(token ? { token } : {}) });
        assert.equal(response.status(), 200);
        assert.equal(response.headers()["cache-control"], "no-store");
        const { success, data } = await response.json();
        assert.equal(success, true);
        assert.deepEqual(data.refusals, []);
        return data;
      }
      async function openPreview() {
        await page.getByRole("button", { name: "精准遗忘", exact: true }).click();
        const field = dialog.getByLabel("短语 1", { exact: true });
        assert.equal(await field.inputValue(), "");
        await field.fill(term);
        assert.ok(await preview.isDisabled());
        await dialog.getByRole("checkbox", { name: /所有项目/ }).check();
        return request();
      }

      const firstSearch = page.waitForResponse(`${origin}/api/library/search`);
      await page.goto(`${origin}/`);
      const response = await firstSearch;
      assert.equal(response.request().postDataJSON().project, "longTerm");
      assert.equal((await response.json()).data.items[0].path, "MEMORY.md");
      await page.locator(".memory-entry").filter({ hasText: "keep-this-line" }).first().waitFor();
      assert.equal(await page.getByLabel("记忆范围").inputValue(), "longTerm");
      await page.goto(`${origin}/manage`);
      await page.getByText("已索引文件", { exact: true }).waitFor();
      const report = await openPreview();
      assert.ok(typeof report.token === "string" && report.token.length && report.token !== getOrCreateAuthToken());
      assert.equal(report.changed, 0);
      assert.equal(report.files.length, files.length);
      await dialog.getByRole("status").filter({ hasText: /2 个文件，共 2 行/ }).waitFor();
      for (const file of files) {
        const relative = path.relative(home, file).split(path.sep).join("/");
        // The inventory may use the lowercase memory.md alias on Windows.
        const hit = report.files.find((entry: { path: string }) => entry.path === relative ||
          (process.platform === "win32" && entry.path.toLowerCase() === relative.toLowerCase()));
        assert.equal(hit?.lines, 1, relative);
        await dialog.getByText(hit.path, { exact: true }).waitFor();
      }
      assert.ok(!(await dialog.innerText()).includes(term));
      assert.ok(await apply.isDisabled());
      assert.equal(calls, 1);
      await checkFiles(original);
      await dialog.getByRole("checkbox", { name: /已核对/ }).check();
      const [result, stats] = await Promise.all([request(report.token), page.waitForResponse(`${origin}/api/stats`)]);
      assert.equal(result.changed, files.length);
      assert.ok(stats.ok());
      await dialog.waitFor({ state: "hidden" });
      await checkFiles(cleaned);
      const again = await openPreview();
      assert.deepEqual(again.files, []);
      await dialog.getByRole("status").filter({ hasText: /没有命中/ }).waitFor();
      assert.equal(await apply.count(), 0);
      assert.equal(calls, 3);
      await checkFiles(cleaned);
      assert.deepEqual(errors, []);
      console.log("PASS web fragments E2E: Edge, web/dist, authenticated preview, cross-project apply, empty preview, isolation");
    } finally { await browser.close(); }
  } finally {
    try { await server?.stop(); } finally { db.close(); }
  }
} finally { await rm(root, { recursive: true, force: true }); }

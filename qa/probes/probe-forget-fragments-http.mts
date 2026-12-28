// bun qa/probes/probe-forget-fragments-http.mts
// Keep the browser token, SQLite index and every candidate for deletion under a fresh root.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

const temp = path.join(tmpdir(), "opencode");
await mkdir(temp, { recursive: true });
const root = await mkdtemp(path.join(temp, "forget-fragments-http-"));
try {
  process.env.OPENCLAW_STATE_DIR = path.join(root, "state");
  process.env.XDG_CONFIG_HOME = path.join(root, "config");
  delete process.env.OPENCODE_CONFIG_DIR;
  const { memoryHomeDir } = await import("../../plugin/src/paths.js");
  const { AUTH_HEADER, authTokenFile, getOrCreateAuthToken } = await import("../../plugin/src/web/auth-token.js");
  const home = memoryHomeDir();
  for (const file of [home, authTokenFile()]) assert.ok(path.resolve(file).startsWith(path.resolve(root) + path.sep));
  const { startWebServer } = await import("../../plugin/src/web/server.js");
  const { openIndexAt } = await import("../../plugin/src/memory-index.js");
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
  const workspaceDir = path.join(root, "project");
  const dir = path.join(root, "web");
  for (const folder of [home, workspaceDir, dir]) await mkdir(folder, { recursive: true });
  await writeFile(path.join(dir, "index.html"), "<head></head>");
  const terms = ["fragment-probe-private-82374"];
  const original = `# Long-Term Memory\n\n- ${terms[0]}\n- keep-this-line\n`;
    const file = path.join(home, "MEMORY.md");
  const projectFile = path.join(workspaceDir, "MEMORY.md");
  await mkdir(path.join(home, "memory"));
  const titled = path.join(home, "memory", `2026-12-28-${terms[0]}.md`);
  await writeFile(titled, original);
  const { recordCapturePrompt, listAllCapturePrompts } = await import("../../extensions/memory-core/src/capture/landing.js");
  await recordCapturePrompt({ workspaceDir, sessionId: "session", messageId: "input", content: `keep\n${terms[0]}` });
  for (const target of [file, projectFile]) await writeFile(target, original);
  const db = openIndexAt(path.join(root, "index.db"));
  assert.ok(db);
  const logs: string[] = [];
  const config = { host: "127.0.0.1", port: 0, dir, authUser: "probe", authPassword: "temporary-password" };
  const server = await startWebServer(config, { workspaceDir, db }, (...args) => logs.push(JSON.stringify(args)));
  try {
    const origin = server.url;
    assert.ok(origin);
    const url = `${origin}/api/forget-fragments`;
    const auth = getOrCreateAuthToken();
    const authorization = `Basic ${Buffer.from(`${config.authUser}:${config.authPassword}`).toString("base64")}`;
    const headers = { authorization, [AUTH_HEADER]: auth, origin, "content-type": "application/json; charset=utf-8" };
    const preview = { terms, dryRun: true };
    const post = (body: unknown, overrides: Record<string, string> = {}) => fetch(url, {
      method: "POST", headers: { ...headers, ...overrides }, body: typeof body === "string" ? body : JSON.stringify(body),
    });
    async function rejected(response: Response, status: number) {
      assert.equal(response.status, status);
      assert.equal(response.headers.get("cache-control"), "no-store");
      const result = await response.json();
      assert.equal(result.success, false);
      assert.equal(typeof result.error, "string");
      assert.ok(!result.error.includes(terms[0]));
    }
    assert.equal((await fetch(url, { method: "POST" })).status, 401);
    assert.equal((await fetch(url, { method: "POST", headers: { authorization } })).status, 401);
    await rejected(await fetch(url, { headers }), 405);
    await rejected(await fetch(url, { method: "POST", headers: { authorization, [AUTH_HEADER]: auth } }), 403);
    await rejected(await post(preview, { origin: "null" }), 403);
    await rejected(await post(preview, { "content-type": "text/plain" }), 415);
    for (const invalid of ["{", null, { terms }, ...[0, 1, "false", "true", null].map(dryRun => ({ terms, dryRun })),
      ...[[], "word", [" "], [...terms, 1]].map(terms => ({ terms, dryRun: true })), { ...preview, token: 1 },
      ...[undefined, null, "", " ", 1].map(token => ({ terms, dryRun: false, token }))]) {
      await rejected(await post(invalid), 400);
    }
    const response = await post(preview);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("cache-control"), "no-store");
    const { success, data } = await response.json();
    assert.equal(success, true);
    assert.ok(!JSON.stringify(data).includes(terms[0]!));
    assert.ok(data.files.some((entry: { path: string }) => entry.path === "[捕获原文]"));
    assert.ok(typeof data.token === "string" && data.token.length > 0 && data.token !== auth);
    assert.ok(data.files.some((entry: { path: string; lines: number }) => entry.path.toLowerCase() === "memory.md" && entry.lines === 1));
    const apply = { terms, dryRun: false, token: data.token };
    await rejected(await post(apply, { origin: "https://example.invalid" }), 403);
    await rejected(await post({ ...apply, token: "incorrect-preview-token" }), 409);
    assert.equal(await readFile(file, "utf8"), original);
    const result = await (await post(apply)).json();
    assert.equal(result.success, true);
    assert.ok(result.data.changed > 0);
    assert.deepEqual(result.data.refusals, []);
    await rejected(await post(apply), 409);
    const after = await readFile(file, "utf8");
    assert.ok(!after.includes(terms[0]!) && after.includes("keep-this-line"));
    assert.equal(await readFile(titled, "utf8"), after);
    assert.equal((await listAllCapturePrompts())[0]?.content, "keep\n<!-- mem-plus-fragment-forgotten -->");
    assert.equal(await readFile(projectFile, "utf8"), original);
    for (const secret of [...terms, auth, data.token, "incorrect-preview-token", "keep-this-line"]) {
      assert.ok(!logs.some(line => line.includes(secret)), "sensitive value in logs");
    }
    console.log("PASS forget-fragments HTTP: auth, origin, JSON, confirmation, preview, apply, isolation, logs");
  } finally {
    await server.stop();
    db.close();
  }
} finally {
  await rm(root, { recursive: true, force: true });
}

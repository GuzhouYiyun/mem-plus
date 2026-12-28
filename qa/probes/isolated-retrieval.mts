import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

// Workers inherit the startup environment and can outlive teardown in main.
// Never restore the caller's environment inside a process that opened storage.
export async function isolatedRetrieval(script: string, prefix: string) {
  const scratch = path.join(tmpdir(), "opencode");
  if (process.argv[2] !== "--child") {
    await mkdir(scratch, { recursive: true });
    const temp = await mkdtemp(path.join(scratch, prefix));
    const config = path.join(temp, "config");
    const host = path.join(config, "opencode");
    const state = path.join(host, "mem-plus");
    try {
      const child = Bun.spawn([process.execPath, script, "--child", temp], {
        stdout: "inherit", stderr: "inherit",
        env: { ...process.env, TZ: "UTC", HOME: temp, USERPROFILE: temp,
          XDG_CONFIG_HOME: config, OPENCODE_CONFIG_DIR: host, OPENCLAW_HOME: temp,
          OPENCLAW_STATE_DIR: state, OPENCLAW_CONFIG_PATH: path.join(state, "openclaw.json") },
      });
      assert.equal(await child.exited, 0);
    } finally { await rm(temp, { recursive: true, force: true, maxRetries: 5 }); }
    process.exit(0);
  }
  const root = path.resolve(process.argv[3]!);
  assert.equal(path.dirname(root), scratch);
  assert.ok(path.basename(root).startsWith(prefix));
  const state = path.join(root, "config", "opencode", "mem-plus");
  assert.equal(process.env.OPENCLAW_HOME, root);
  assert.equal(process.env.OPENCLAW_STATE_DIR, state);
  assert.equal(process.env.OPENCODE_CONFIG_DIR, path.dirname(state));
  const { resolveOpenClawStateSqlitePath } = await import("../../src/state/openclaw-state-db.paths.js");
  const { resolveOpenClawAgentSqlitePath } = await import("../../src/state/openclaw-agent-db.paths.js");
  const { memoryHomeDir } = await import("../../plugin/src/paths.js");
  assert.equal(resolveOpenClawStateSqlitePath(), path.join(state, "state", "openclaw.sqlite"));
  assert.ok(resolveOpenClawAgentSqlitePath({ agentId: "main" }).startsWith(state + path.sep));
  assert.equal(memoryHomeDir(), path.join(state, "workspace"));
  return root;
}

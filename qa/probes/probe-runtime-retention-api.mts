import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "opencode", "retention-api-"));
const previous = process.env.XDG_CONFIG_HOME;
process.env.XDG_CONFIG_HOME = root;
try {
  const { readServiceConfig, readRuntimeSpawnFlags } = await import("../../plugin/src/model/config.ts");
  const { setAutoDeleteRuntime, setAutoPrepareRuntime } = await import("../../plugin/src/web/api.ts");
  const { readPluginConfig } = await import("../../plugin/src/web/config-file.ts");
  const captured = readServiceConfig({});
  assert.equal(captured.autoDeleteRuntime, true);
  assert.equal(setAutoDeleteRuntime({ enabled: "false" }).status, 400);
  assert.equal(setAutoDeleteRuntime(null).status, 400);
  assert.equal(setAutoPrepareRuntime({ enabled: true }).status, 200);
  assert.equal(setAutoDeleteRuntime({ enabled: false }).status, 200);
  assert.equal(readRuntimeSpawnFlags(captured).autoDeleteRuntime, false);
  assert.equal(readRuntimeSpawnFlags(captured).autoPrepareRuntime, true);
  assert.equal(setAutoDeleteRuntime({ enabled: true }).status, 200);
  const settings = readPluginConfig();
  assert.equal((settings.options?.service as Record<string, unknown>).autoDeleteRuntime, true);
  assert.equal(readRuntimeSpawnFlags(captured).autoDeleteRuntime, true);
  console.log("10 API/config assertions passed (isolated settings)");
} finally {
  if (previous === undefined) delete process.env.XDG_CONFIG_HOME;
  else process.env.XDG_CONFIG_HOME = previous;
  fs.rmSync(root, { recursive: true, force: true });
}

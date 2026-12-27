// Exercises the production /health handler without starting a server or service.
import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";

const source = fs.readFileSync(new URL("../../plugin/serve/server.mjs", import.meta.url), "utf8");
const start = source.indexOf("const server = createServer((req, res) => {");
const end = source.indexOf("\nfunction message(error)", start);
assert.ok(start >= 0 && end > start);

let handler;
const context = vm.createContext({
  URL,
  config: { variant: "vulkan", embedPath: "C:/models/bge-m3.gguf", idleMinutes: 30 },
  runtimeDirPath: "C:/runtime/llama-b12556-win-vulkan-x64",
  state: { backend: "vulkan", modelReady: true, lastUsedAt: 0 },
  shutdownController: new AbortController(),
  process: { uptime: () => 12.6 },
  existsSync: path => path === "C:/models/bge-m3.gguf",
  createServer: callback => {
    handler = callback;
    return { address: () => ({ port: 4748 }) };
  },
  sendJson: (_response, status, body) => ({ status, body }),
});
vm.runInContext(source.slice(start, end), context);

const response = handler({ method: "GET", url: "/health", headers: { host: "127.0.0.1" } }, {});
assert.equal(response.status, 200);
assert.deepEqual(JSON.parse(JSON.stringify(response.body)), {
  ok: true,
  service: "mem-plus",
  variant: "vulkan",
  runtimeDir: "C:/runtime/llama-b12556-win-vulkan-x64",
  port: 4748,
  backend: "vulkan",
  loaded: { embed: true },
  models: { embed: "C:/models/bge-m3.gguf" },
  present: { embed: true },
  idleTimeoutMinutes: 30,
  uptimeSeconds: 13,
});
assert.equal(context.state.lastUsedAt, 0, "status polling must not keep the inference model alive");
context.shutdownController.abort();
const stopping = handler({ method: "GET", url: "/health", headers: { host: "127.0.0.1" } }, {});
assert.equal(stopping.status, 503, "a stopping relay must not advertise healthy discovery");
console.log("production /health handler probe passed (no listener or service started)");

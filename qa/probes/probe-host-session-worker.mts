// bun qa/probes/probe-host-session-worker.mts
// Uses the real worker protocol and isolated filesystem; never opens the live store.
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import path from "node:path";

const root = await mkdtemp("C:/Users/21991/AppData/Local/Temp/opencode/host-session-worker-");
const previousState = process.env.OPENCLAW_STATE_DIR;
process.env.OPENCLAW_STATE_DIR = root;
try {
  const worker = await import("../../src/config/sessions/session-transcript-read-worker-runtime.js");
  const storePath = path.join(root, "agents", "main", "sessions", "sessions.json");
  const input = { storePath, registeredDatabases: [], env: { OPENCLAW_STATE_DIR: root } };
  const stopped = new AbortController();
  stopped.abort(new Error("probe cancelled"));
  await assert.rejects(worker.resolveSessionSqliteTargetInWorker(input, stopped.signal), /probe cancelled/);
  console.log("worker target cancellation: passed");
  const target = await worker.resolveSessionSqliteTargetInWorker(input);
  assert.equal(typeof target.path, "string");
  assert.ok(path.resolve(target.path).startsWith(path.resolve(root) + path.sep));
  console.log("real worker target discovery: passed");
  const result = await worker.runSessionBranchSummaryWorkerRequest({
    database: { agentId: "main", path: path.join(root, "missing.db") },
    databaseIdentity: "probe-missing-database",
    sessionKey: "agent:main:main",
    sessionId: "probe-session",
  }, new AbortController().signal);
  assert.deepEqual(result, { status: "missing-session" });
  console.log("real worker missing transcript: passed");
} finally {
  if (previousState === undefined) delete process.env.OPENCLAW_STATE_DIR;
  else process.env.OPENCLAW_STATE_DIR = previousState;
  await rm(root, { recursive: true, force: true });
}

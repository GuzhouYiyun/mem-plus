// bun qa/probes/probe-host-cold-storage.mts
// Port probe: OpenClaw 0d7a4e8 session-cold-storage.test-support.ts fixture,
// using actual session writers, archive workers and restoration. Never live data.
import assert from "node:assert/strict";
import { mkdtemp, rm, readFile } from "node:fs/promises";
import path from "node:path";

if (process.argv[2] !== "--child") {
  const root = await mkdtemp("C:/Users/21991/AppData/Local/Temp/opencode/host-cold-");
  try {
    const child = Bun.spawn([process.execPath, import.meta.path, "--child", root], { stdout: "inherit", stderr: "inherit" });
    assert.equal(await child.exited, 0);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
} else {
  const root = process.argv[3]!;
  process.env.OPENCLAW_STATE_DIR = root;
  process.env.XDG_CONFIG_HOME = path.join(root, "config");
  const { replaceSessionEntry } = await import("../../src/config/sessions/session-accessor.entry.js");
  const { replaceTranscriptEvents } = await import("../../src/config/sessions/session-accessor.sqlite-transcript-write.js");
  const { waitForSessionTranscriptIndexReconcile } = await import("../../src/config/sessions/session-transcript-reconcile.js");
  const { openOpenClawAgentDatabase, runOpenClawAgentWriteTransaction, closeOpenClawAgentDatabasesAsync } = await import("../../src/state/openclaw-agent-db.js");
  const { closeOpenClawStateDatabaseAsync } = await import("../../src/state/openclaw-state-db.js");
  const { runSessionColdStorageMaintenance, restoreSessionColdTranscript } = await import("../../src/config/sessions/session-cold-storage.js");
  const { resolveSessionColdArchivePath } = await import("../../src/config/sessions/session-cold-storage-codec.js");
  const { readSessionColdTranscript } = await import("../../src/config/sessions/session-cold-storage-state.js");
  const { executeSqliteQuerySync, getNodeSqliteKysely } = await import("../../src/infra/kysely-sync.js");
  const { prepareTranscriptPayload, transcriptEventJsonSql } = await import("../../src/config/sessions/transcript-payload.js");
  const storePath = path.join(root, "agents", "main", "agent", "openclaw-agent.sqlite");
  const options = { agentId: "main", path: storePath };
  const sessionId = "cold-history-window";
  const scope = { agentId: "main", storePath, sessionKey: "agent:main:cold-roundtrip", sessionId };
  try {
    await replaceSessionEntry(scope, { sessionId, updatedAt: 1 });
    await replaceTranscriptEvents(scope, [
      { type: "session", id: sessionId },
      { type: "message", id: "history-user", parentId: null, timestamp: 10,
        message: { role: "user", content: [{ type: "text", text: "你好 🦞\n".repeat(12_000) }] } },
      { type: "message", id: "history-assistant", parentId: "history-user", timestamp: 11,
        message: { role: "assistant", content: [{ type: "text", text: "Preserved response" }] } },
    ]);
    await waitForSessionTranscriptIndexReconcile(options);
    await replaceSessionEntry(scope, { sessionId: "current-window", updatedAt: Date.now() });
    await replaceTranscriptEvents({ ...scope, sessionId: "current-window" }, [{ type: "session", id: "current-window" }]);
    await waitForSessionTranscriptIndexReconcile(options);
    runOpenClawAgentWriteTransaction(({ db }) => {
      db.exec("UPDATE session_windows SET previous_session_id = NULL");
      db.prepare("UPDATE session_windows SET updated_at = 1, transcript_updated_at = 1 WHERE session_id = ?").run(sessionId);
      executeSqliteQuerySync(db, getNodeSqliteKysely(db).updateTable("transcript_events").set({
        ...prepareTranscriptPayload(db, '{ "type" : "session", "id" : "cold-history-window" }'), created_at: 7,
      }).where("session_id", "=", sessionId).where("seq", "=", 0));
      db.prepare("UPDATE transcript_event_identities SET message_idempotency_key = 'original-idempotency-key', created_at = 8 WHERE event_id = 'history-user'").run();
    }, options);
    const database = () => openOpenClawAgentDatabase(options).db;
    const snapshot = () => {
      const db = database();
      return {
        events: executeSqliteQuerySync(db, getNodeSqliteKysely(db).selectFrom("transcript_events")
          .select(["session_id", "seq", "created_at", transcriptEventJsonSql(db).as("event_json")])
          .orderBy("session_id").orderBy("seq")).rows,
        ...Object.fromEntries([
          ["identities", "transcript_event_identities", "session_id, seq, event_id"],
          ["active", "session_transcript_active_events", "session_id, active_position"],
          ["index", "session_transcript_index_state", "session_id"],
          ["generations", "transcript_rewrite_watermarks", "session_id"],
          ["windows", "session_windows", "session_id"],
          ["nodes", "session_nodes", "session_key"],
        ].map(([key, table, order]) => [key, db.prepare(`SELECT * FROM ${table} ORDER BY ${order}`).all()])),
        search: db.prepare("SELECT session_id, message_id, text, role, timestamp FROM session_transcript_fts ORDER BY session_id, message_id").all(),
      };
    };
    const original = snapshot();
    const config = { agents: { list: [{ id: "main" }] }, session: { store: storePath, maintenance: { coldStorage: { enabled: true, afterDays: 30 } } } };
    assert.deepEqual(await runSessionColdStorageMaintenance({ config }), { archivedTranscripts: 1, externalizedTranscripts: 0 });
    const descriptor = readSessionColdTranscript(database(), sessionId)!;
    assert.ok(descriptor);
    assert.equal(database().prepare("SELECT COUNT(*) AS count FROM transcript_events WHERE session_id = ?").get(sessionId)!.count, 0);
    const bytes = await readFile(resolveSessionColdArchivePath(storePath, descriptor.archive_name));
    assert.equal(bytes.length, descriptor.archive_bytes);
    console.log("real archive worker: passed");
    await assert.rejects(restoreSessionColdTranscript(scope, () => { throw new Error("probe revoked"); }), /probe revoked/);
    assert.ok(readSessionColdTranscript(database(), sessionId));
    console.log("cold restore revoked admission: passed");
    await restoreSessionColdTranscript(scope);
    assert.equal(readSessionColdTranscript(database(), sessionId), undefined);
    assert.deepEqual(snapshot(), original);
    console.log("cold restore exact roundtrip: passed");
    assert.deepEqual(await runSessionColdStorageMaintenance({ config }), { archivedTranscripts: 0, externalizedTranscripts: 0 });
    console.log("active transcript and restore cooldown protection: passed");
  } finally {
    await closeOpenClawAgentDatabasesAsync();
    await closeOpenClawStateDatabaseAsync();
  }
}

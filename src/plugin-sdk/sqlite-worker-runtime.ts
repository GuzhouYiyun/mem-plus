// SQLite backends use native primitives without loading host database lifecycle owners.
// Port: docs/memory-chain.md §§1–3. Export only primitives consumed by the
// copied memory backend. Worker callers retain their own original admission.
export type { Generated } from "kysely";
export {
  executeSqliteQuerySync,
  executeSqliteQueryTakeFirstSync,
  getNodeSqliteKysely,
  sqliteStringSet,
} from "../infra/kysely-sync.js";
export {
  assertTransactionUsable,
  runSqliteImmediateTransactionSync,
} from "../infra/sqlite-transaction.js";
export type {
  SqliteWorkerBackend,
  SqliteWorkerCommand,
} from "../infra/sqlite-worker-contract.js";
export { withSqlitePostCommitPublications } from "../infra/sqlite-post-commit.js";
export { tableExists } from "../state/openclaw-state-db-schema-helpers.js";

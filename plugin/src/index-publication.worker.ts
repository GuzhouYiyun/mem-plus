import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { parentPort, workerData } from "node:worker_threads";
import { sha256Hex } from "../../packages/normalization-core/src/node-crypto.js";
import { indexDocument, type DocumentProvenance } from "./memory-index.js";
import { indexFailure, validateVersion, type IndexJob, type IndexMessage } from "./index-publication.js";
import { memoryHomeDir } from "./paths.js";

const job = workerData as IndexJob;
const port = parentPort!;
const send = (message: IndexMessage) => port.postMessage(message);
const validate = () => validateVersion(job.file, job.stamp);

try {
  if (memoryHomeDir() !== job.home) throw new Error("INDEX_HOME_MISMATCH");
  const text = readFileSync(job.file, "utf8");
  validate();
  const reply = new Promise<{ provenance?: DocumentProvenance }>(resolve => port.once("message", resolve));
  send({ hash: sha256Hex(text) });
  const { provenance } = await reply;
  validate();
  // Schema, FTS triggers and WAL already belong to the host's open index.
  const db = new DatabaseSync(job.location);
  try {
    db.exec("PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000");
    const result = indexDocument({ db, text, provenance, file: job.file, root: job.root, model: job.model,
      bytes: job.bytes, mtime: job.mtime, publication: { validate, phase: (phase, chunks) => send({ phase, chunks }) } });
    send({ result });
  } finally { db.close(); }
} catch (error) {
  send({ failure: indexFailure(error) });
} finally { port.close(); }

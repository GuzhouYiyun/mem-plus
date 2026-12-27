import { statSync } from "node:fs";
import { Worker } from "node:worker_threads";
import type { DatabaseSync } from "node:sqlite";
import type { DocumentIndex, DocumentProvenance, IndexRoot } from "./memory-index.js";
import type { PublicationHooks } from "./memory-index-write.js";

export function indexLocation(db: DatabaseSync): string | null {
  return typeof db.location === "function" ? db.location() :
    (db.prepare("PRAGMA database_list").get() as { file: string }).file || null;
}

export function fileVersion(file: string) {
  const s = statSync(file, { bigint: true });
  if (!s.isFile()) throw new Error("INDEX_NOT_FILE");
  return { bytes: Number(s.size), mtime: Number(s.mtimeMs), stamp: `${s.dev}:${s.ino}:${s.size}:${s.mtimeNs}:${s.ctimeNs}` };
}

export function validateVersion(file: string, stamp: string) {
  if (fileVersion(file).stamp !== stamp) throw new Error("INDEX_SOURCE_CHANGED");
}

export function indexFailure(error: unknown): string {
  const e = error as NodeJS.ErrnoException;
  const code = e?.code ?? e?.message;
  const sqlite = (error as { errcode?: number })?.errcode;
  if (Number.isInteger(sqlite)) return `SQLITE_${sqlite}`;
  return code && /^(?:[A-Z][A-Z0-9_]{1,80}|file_lock_timeout|file_lock_stale)$/u.test(code) ? code :
    e?.name && /^[A-Za-z]+Error$/u.test(e.name) ? e.name : "INDEX_FAILED";
}

export type IndexJob = ReturnType<typeof fileVersion> & {
  location: string; file: string; root: IndexRoot; model?: string; home: string;
};
export type IndexMessage = { hash: string } | { phase: Parameters<PublicationHooks["phase"]>[0]; chunks?: number }
  | { result: DocumentIndex } | { failure: string };

// The host owns the workspace lease and KV adapter. Only a digest and metadata
// cross the thread boundary. Hold the lease through native exit, including errors.
export function publishInWorker(job: IndexJob, classify: (hash: string) => Promise<DocumentProvenance | undefined>,
  phase: PublicationHooks["phase"]): Promise<DocumentIndex> {
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL("./index-publication.worker.ts", import.meta.url), { workerData: job });
    let result: DocumentIndex | undefined;
    let failure: unknown;
    let pending: Promise<void> | undefined;
    worker.on("message", (message: IndexMessage) => {
      if ("hash" in message) {
        pending = classify(message.hash).then(provenance => worker.postMessage({ provenance })).catch(error => {
          failure = error;
          void worker.terminate();
        });
      } else if ("failure" in message) failure = new Error(message.failure);
      else if ("phase" in message) phase(message.phase, message.chunks);
      else result = message.result;
    });
    worker.on("error", error => { failure = error; });
    worker.once("exit", async code => {
      await pending;
      if (failure || code !== 0 || !result) reject(failure ?? new Error("INDEX_WORKER_EXIT"));
      else resolve(result);
    });
  });
}

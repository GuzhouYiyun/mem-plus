import { createHash } from "node:crypto";

/** Host adaptation: copy-version evidence, not session lineage or trust. */
export type ShortTermRecallSourceVersion = {
  fileHash: string;
  projectionHash: string;
};

type RecallProjection = {
  path: string;
  source: string;
  startLine: number;
  endLine: number;
  snippet: string;
};

export function createShortTermRecallSourceVersion(
  projection: RecallProjection,
  fileHash: string,
): ShortTermRecallSourceVersion | undefined {
  if (!/^[a-f0-9]{64}$/u.test(fileHash) || projection.source !== "memory" ||
      typeof projection.path !== "string" || !projection.path || typeof projection.snippet !== "string" ||
      !Number.isInteger(projection.startLine) || projection.startLine < 1 ||
      !Number.isInteger(projection.endLine) || projection.endLine < projection.startLine) return undefined;
  return {
    fileHash,
    projectionHash: createHash("sha256").update(JSON.stringify([
      fileHash, projection.path, projection.source, projection.startLine, projection.endLine, projection.snippet,
    ])).digest("hex"),
  };
}

export function readShortTermRecallSourceVersion(
  value: unknown,
  projection: RecallProjection,
): ShortTermRecallSourceVersion | undefined {
  if (!value || typeof value !== "object") return undefined;
  const version = value as Record<string, unknown>;
  if (typeof version.fileHash !== "string" || typeof version.projectionHash !== "string") return undefined;
  const expected = createShortTermRecallSourceVersion(projection, version.fileHash);
  return expected?.projectionHash === version.projectionHash ? expected : undefined;
}

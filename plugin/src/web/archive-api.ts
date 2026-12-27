import type { DatabaseSync } from "node:sqlite";
import type { ArchiveConfig } from "../archive-config.js";
import { listArchivedMemory, readArchivedMemory, restoreArchivedMemory } from "../memory-archive.js";
import { memoryHomeDir } from "../paths.js";

export type ArchiveApiOptions = { config: ArchiveConfig; model?: string; onRestored?: (file: string) => void };

/** Called only behind the server's Basic Auth and API-token guards. */
export async function handleArchiveApi(request: Request, deps: {
  db: DatabaseSync | null; archive?: ArchiveApiOptions;
}): Promise<Response | undefined> {
  const url = new URL(request.url);
  if (url.pathname !== "/api/archive" && url.pathname !== "/api/archive/restore") return;
  const headers = { "cache-control": "no-store" };
  const fail = (error: string, status: number) => Response.json({ success: false, error }, { status, headers });
  if (!deps.db || !deps.archive) return fail("归档功能尚未初始化。", 503);
  try {
    if (url.pathname === "/api/archive" && request.method === "GET") {
      const relative = url.searchParams.get("path");
      const data = relative ? await readArchivedMemory(memoryHomeDir(), relative) :
        { ...await listArchivedMemory(memoryHomeDir(), Number(url.searchParams.get("offset") ?? 0)), config: deps.archive.config };
      return Response.json({ success: true, data }, { headers });
    }
    if (url.pathname === "/api/archive/restore" && request.method === "POST") {
      const body = await request.json().catch(() => null) as Record<string, unknown> | null;
      if (!body || typeof body.path !== "string" || typeof body.project !== "string" ||
          typeof body.hash !== "string" || !/^[a-f0-9]{64}$/u.test(body.hash)) return fail("恢复需要 path、project 和归档 hash。", 400);
      const result = await restoreArchivedMemory({ home: memoryHomeDir(), db: deps.db, config: deps.archive.config,
        path: body.path, project: body.project, hash: body.hash, model: deps.archive.model });
      deps.archive.onRestored?.(result.path);
      return Response.json({ success: true, data: result }, { headers });
    }
    return fail("Method not allowed", 405);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return fail(code && /^[A-Z_]+$/u.test(code) ? code : "ARCHIVE_FAILED", code === "ENOENT" ? 404 : 409);
  }
}

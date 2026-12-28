import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { lstatSync } from "node:fs";
import { CAPTURE_DEFAULT_MAX_RETRIES, listPendingCapturePrompts } from "../../../extensions/memory-core/src/capture/index.js";
import { historyPaused } from "../../../extensions/memory-core/src/capture/pipeline.js";
import { assertArchivePath } from "../memory-archive.js";
import { legacyFlushBlockedIndexPaths, search } from "../memory-index.js";
import { readMemorySourceFile } from "../memory-source.js";
import { memoryHomeDir, projectSlug } from "../paths.js";

// A human reading the library is not an agent recall. Reuse the keyword reader
// and memory_get's source checks without recording reinforcement or loading a model.
const PAGE_SIZE = 10;
const SEARCH_LIMIT = 100;
const PROJECT = /^[a-z0-9._-]{1,48}--[0-9a-f]{6}$/u;
const DAY = /^\d{4}-\d\d-\d\d$/u;
type Entry = { id: string; path: string; hash: string; start: number; end: number; mtime: number };
const columns = `SELECT c.id, c.path, s.hash, c.start_line AS start, c.end_line AS end, s.mtime
  FROM memory_index_chunks c JOIN memory_index_sources s ON s.path=c.path AND s.source=c.source
  WHERE c.source='memory'`;

function respond(data: unknown, status = 200): Response {
  return Response.json(status === 200 ? { success: true, data } : { success: false, error: data },
    { status, headers: { "cache-control": "no-store" } });
}

function readVerified(row: Entry) {
  const home = memoryHomeDir();
  try {
    if (!lstatSync(assertArchivePath(home, row.path)).isFile()) return;
    const file = readMemorySourceFile(home, row.path);
    if (file.ok && !file.archivedPath && createHash("sha256").update(file.content).digest("hex") === row.hash) return file.lines;
  } catch { /* Missing, redirected and protected files have no displayable excerpt. */ }
  return undefined;
}

export async function handleLibrary(request: Request, deps: { db: DatabaseSync | null; workspaceDir: string }): Promise<Response> {
  const route = new URL(request.url).pathname;
  const current = projectSlug(deps.workspaceDir);
  const db = deps.db;
  if (!db) return respond("无法打开记忆索引，请查看插件日志。", 503);
  try {
    if (route === "/api/library" && request.method === "GET") {
      const rows = db.prepare(`SELECT DISTINCT substr(path, length('memory/')+1, length(path)-length('memory//YYYY-MM-DD.md')) AS project
        FROM memory_index_sources WHERE source='memory' AND path GLOB 'memory/*/????-??-??.md' ORDER BY project`).all() as {project: string}[];
      const projects = [...new Set([current, ...rows.map(row => row.project).filter(name => PROJECT.test(name))])];
      return respond({ current, projects, workspace: deps.workspaceDir });
    }
    if (route === "/api/library/capture" && request.method === "GET") {
      const pending = await listPendingCapturePrompts({ workspaceDir: deps.workspaceDir, maxRetries: Number.MAX_SAFE_INTEGER });
      const now = Date.now();
      const counts = { waiting: 0, retrying: 0, exhausted: 0, historyBackoff: 0, pausedDeleted: 0, pausedMissing: 0 };
      // A source pause can outlast its retry deadline and coexist with earlier model failures.
      for (const { captureAttempts, historyRetry } of pending) {
        if (captureAttempts >= CAPTURE_DEFAULT_MAX_RETRIES) counts.exhausted++;
        else if (historyPaused(historyRetry)) {
          if (historyRetry?.sessionDeleted) counts.pausedDeleted++;
          else counts.pausedMissing++;
        } else if (historyRetry && historyRetry.after > now) counts.historyBackoff++;
        else if (captureAttempts > 0) counts.retrying++;
        else counts.waiting++;
      }
      return respond({ current, ...counts });
    }
    if (request.method !== "POST" || !["/api/library/search", "/api/library/source"].includes(route)) return respond("请求方式不支持。", 405);
    const body = await request.json().catch(() => null) as Record<string, unknown> | null;
    const project = body?.project;
    if (typeof project !== "string" || (project !== "longTerm" && !PROJECT.test(project))) return respond("请选择项目或长期记忆。", 400);
    const global = project === "longTerm";
    const prefix = `memory/${project}/`;
    const belongs = (file: string) => global ? file === "MEMORY.md" : file.startsWith(prefix) && /^\d{4}-\d\d-\d\d\.md$/u.test(file.slice(prefix.length));
    const byId = db.prepare(`${columns} AND c.id=?`);
    if (route === "/api/library/source") {
      if (typeof body?.id !== "string" || !/^[a-f0-9]{64}$/u.test(body.id)) return respond("无效的记忆标识。", 400);
      const row = byId.get(body.id) as Entry | undefined;
      if (!row || !belongs(row.path) || legacyFlushBlockedIndexPaths(db).has(row.path)) return respond("记录已移除或不属于所选范围。", 404);
      const lines = row.hash === body.hash ? readVerified(row) : undefined;
      if (!lines || row.start < 1 || row.start > lines.length) return respond("原文件已变化或暂时无法核对，请刷新记忆库。", 409);
      const text = lines.slice(row.start - 1, Math.min(row.end, row.start + 79)).join("\n");
      return respond({ text: text.slice(0, 8000), truncated: text.length > 8000 || row.end - row.start >= 80 });
    }
    const { query = "", day = "", offset = 0 } = body!;
    if (typeof query !== "string" || query.length > 160 || typeof day !== "string" || (day && (global || !DAY.test(day))) ||
        typeof offset !== "number" || !Number.isSafeInteger(offset) || offset < 0) return respond("请检查关键词、日期和页码。", 400);
    let rows: Entry[];
    if (query.trim()) {
      const hits = await search({ db, mode: "text", model: "fts-only", query: query.trim(), limit: SEARCH_LIMIT,
        filters: { corpus: "memory", ...(global ? { library: "longTerm" } : { library: "daily", project }),
          ...(day ? { since: day, until: day } : {}) }, onError: message => { throw new Error(message); } });
      rows = hits.slice(offset, offset + PAGE_SIZE + 1).flatMap(hit => {
        const row = byId.get(hit.chunkId) as Entry | undefined;
        return row && row.path === hit.path ? [row] : [];
      });
    } else {
      rows = db.prepare(`${columns} AND c.path GLOB ? ORDER BY s.day DESC, s.mtime DESC, c.start_line DESC, c.id LIMIT ? OFFSET ?`)
        .all(global ? "MEMORY.md" : `${prefix}${day || "????-??-??"}.md`, PAGE_SIZE + 1, offset) as Entry[];
    }
    // Recheck after the asynchronous search. A stale, deleted or forgotten file
    // must not be reconstructed from text left in a derived index.
    const blocked = legacyFlushBlockedIndexPaths(db);
    const files = new Map<string, string[] | undefined>();
    const items = rows.slice(0, PAGE_SIZE).flatMap(row => {
      if (!belongs(row.path) || blocked.has(row.path)) return [];
      if (!files.has(row.path)) files.set(row.path, readVerified(row));
      const lines = files.get(row.path);
      if (!lines || row.start < 1 || row.start > lines.length) return [];
      const text = lines.slice(row.start - 1, row.end).join("\n").replace(/<!--[\s\S]*?-->/gu, "").trim();
      return [{ ...row, preview: text.slice(0, 1200) }];
    });
    return respond({ items, offset, limit: PAGE_SIZE, more: rows.length > PAGE_SIZE,
      unavailable: Math.min(PAGE_SIZE, rows.length) - items.length });
  } catch {
    return respond(route.endsWith("/capture") ? "暂时无法读取提炼队列。" : "读取记忆失败，请刷新或在数据管理中检查索引。", 503);
  }
}

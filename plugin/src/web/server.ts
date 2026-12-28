// The memory browser page, served by the plugin.
//
// WHY A SERVER IN THE PLUGIN
//   The explorer is a Vite app: TypeScript/TSX in, a static bundle out. Nothing
//   about it needs a backend, but it does need *an* origin to be served from --
//   the bundle references its assets as `/assets/...`, so opening
//   `web/dist/index.html` off the filesystem does not work. This module is that
//   origin: a loopback HTTP server that hands out the built files and answers
//   the handful of `/api/*` routes the page needs. Same shape as opencode-mem's
//   `web-server.ts`, minus its CORS layer (nothing here is cross-origin: the
//   bundle is served from the same socket that answers the API).
//
// PORT
//   4747 by default, matching opencode-mem, and shifting upward when taken --
//   several OpenCode windows each load this plugin. A port held by a *responsive*
//   mem-plus instance is reused instead of duplicated: the page is identical
//   either way, so one server is enough and the log says where it is.
//
// NOT THE INFERENCE SERVICE
//   That one spawns the official llama.cpp `llama-server` binary
//   (`serve/server.mjs`); a native binary cannot run inside this process. This one
//   has no native dependency, so it runs in-process.
//
// ACCESS CONTROL (ported from opencode-mem)
//   Two independent layers, both in this file's request path:
//   - `WebAuth` -- HTTP Basic Auth, on only when `web.authPassword` is set. It is
//     what stands between the memory index and a LAN.
//   - `getOrCreateAuthToken` -- a per-install secret required on every `/api/*`
//     call and injected into `index.html`. A password cannot do this job: the
//     browser caches Basic credentials for the session, so any page on the
//     internet can make the user's browser issue an authenticated write. The
//     token is readable only from inside the bundle.
//   `/api/health` stays open to both: it is the port-ownership probe.
import { existsSync, readFileSync, statSync } from "node:fs";
import { basename, extname, join, normalize, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { createLogger } from "../log.js";
import {
  handleDreams,
  handleMemoryApi,
  handleMemoryStats,
  handleModelFiles,
  handleModelList,
  handlePluginConfig,
  handleResolvedPaths,
  handlePickDirectory,
  handlePromptFiles,
  handleRuntimeStatus,
  handleUpdateCheck,
  saveSettings,
  reindexMemory,
  repairVectors,
  downloadRuntime,
  restartRuntime,
  selectRuntimeVariant,
  checkRuntimeUpdates,
  setAutoPrepareRuntime,
  setAutoDeleteRuntime,
  prepareRuntimeVariant,
  releaseRuntimeVariant,
  listRuntimeFilesApi,
  savePromptFile,
  forgetMemory,
  handleForgetFragments,
  type MemoryApiDeps,
} from "./api.js";
import { WebAuth } from "./auth.js";
import { handleArchiveApi } from "./archive-api.js";
import { handleLibrary } from "./library.js";
import { createHostRestart, restartLocalHost } from "./host-restart.js";
import { AUTH_HEADER, getOrCreateAuthToken, isAuthorizedApiRequest } from "./auth-token.js";
import { describeAuth, type WebConfig } from "./config.js";

const HERE = fileURLToPath(new URL(".", import.meta.url));

/** Built bundle locations, first existing wins. Matches opencode-mem's lookup. */
export function webDistDirs(): string[] {
  return [
    // plugin/src/web/ -> package root: the shipped layout (web/dist).
    join(HERE, "..", "..", "..", "web", "dist"),
    // plugin/src/web/ -> repo root when running from a checkout.
    join(HERE, "..", "..", "..", "..", "web", "dist"),
  ];
}

export function resolveWebDir(configured?: string): string | null {
  const candidates = configured ? [configured] : webDistDirs();
  for (const dir of candidates) {
    const abs = normalize(dir);
    if (existsSync(join(abs, "index.html"))) return abs;
  }
  return null;
}

const CONTENT_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".map": "application/json; charset=utf-8",
  ".ico": "image/x-icon",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".ttf": "font/ttf",
};

type RunningServer = {
  readonly url: string;
  stop(): void | Promise<void>;
};

type BunGlobal = {
  serve(options: unknown): { port: number; stop(closeActiveConnections?: boolean): void | Promise<void> };
};

const isBun = typeof (globalThis as { Bun?: unknown }).Bun !== "undefined";

function serveWithBun(options: {
  port: number;
  host: string;
  handler: (request: Request) => Response | Promise<Response>;
}): RunningServer {
  const handle = (
    globalThis as unknown as { Bun: BunGlobal }
  ).Bun.serve({
    port: options.port,
    hostname: options.host,
    fetch: options.handler,
  });
  return { url: `http://${options.host}:${handle.port}`, stop: () => handle.stop(false) };
}

async function serveWithNode(options: {
  port: number;
  host: string;
  handler: (request: Request) => Response | Promise<Response>;
}): Promise<RunningServer> {
  const { createServer } = await import("node:http");
  const { Readable } = await import("node:stream");
  let boundPort = options.port;

  const server = createServer((req, res) => {
    void (async () => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk as Buffer);
      const body = Buffer.concat(chunks);
      const request = new Request(`http://${req.headers.host ?? `${options.host}:${options.port}`}${req.url ?? "/"}`, {
        method: req.method ?? "GET",
        headers: req.headers as Record<string, string>,
        ...(body.length > 0 ? { body } : {}),
      });
      const response = await options.handler(request);
      res.statusCode = response.status;
      response.headers.forEach((value, name) => res.setHeader(name, value));
      if (response.body) {
        Readable.fromWeb(response.body as Parameters<typeof Readable.fromWeb>[0]).pipe(res);
      } else {
        res.end();
      }
    })().catch((error) => {
      if (!res.headersSent) res.writeHead(500, { "content-type": "text/plain; charset=utf-8" });
      res.end(String(error instanceof Error ? error.message : error));
    });
  });

  await new Promise<void>((resolve, reject) => {
    // `exclusive: false` drops SO_EXCLUSIVEADDRUSE on Windows so a port held by
    // a crashed predecessor's orphaned socket can still be rebound.
    server.listen({ port: options.port, host: options.host, reuseAddr: true, exclusive: false }, () =>
      resolve(),
    );
    server.once("error", reject);
  });
  const address = server.address();
  if (address && typeof address === "object") boundPort = address.port;

  return {
    url: `http://${options.host}:${boundPort}`,
    stop: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

function notFound(): Response {
  return new Response("Not Found", { status: 404 });
}

function contentTypeFor(path: string): string {
  return CONTENT_TYPES[extname(path).toLowerCase()] ?? "application/octet-stream";
}

function serveStatic(webDir: string, pathname: string, token: string): Response {
  const relative = pathname.replace(/^\/+/, "");
  // SPA fallback: a route without a file extension is a client-side path.
  const wanted = relative && !relative.includes("..") ? relative : "index.html";
  const filePath = normalize(join(webDir, wanted));
  // Traversal guard: never serve anything outside the bundle directory.
  if (filePath !== webDir && !filePath.startsWith(`${webDir}${sep}`)) return notFound();
  if (!existsSync(filePath)) {
    if (extname(relative)) return notFound();
    return serveStatic(webDir, "/index.html", token);
  }
  // A directory inside the bundle (`/assets/`, and `/` itself) passes the
  // existence check above and then blows up in `readFileSync` as EISDIR, which
  // surfaces as a 500 with a stack trace instead of a 404. Not a file, no route.
  if (!statSync(filePath).isFile()) return notFound();
  const contentType = contentTypeFor(filePath);
  const cacheControl =
    relative.startsWith("assets/") || contentType.startsWith("font/")
      ? "public, max-age=31536000, immutable"
      : "no-cache";
  const isText = contentType.startsWith("text/") || contentType.includes("javascript") || contentType.includes("json");
  // The document is the one file that carries the CSRF token. `no-cache` above
  // means the browser revalidates it every load, so a rotated token (or a
  // rebuilt bundle) takes effect on the next open.
  const inject = token.length > 0 && basename(filePath) === "index.html";
  const body = isText || inject
    ? inject
      ? injectToken(readFileSync(filePath, "utf-8"), token)
      : readFileSync(filePath, "utf-8")
    : readFileSync(filePath);
  return new Response(body, {
    headers: {
      "content-type": contentType,
      "cache-control": cacheControl,
      "x-content-type-options": "nosniff",
    },
  });
}

/**
 * Put the API token on `window` before the bundle runs.
 *
 * Inlined rather than fetched: a fetch could be beaten by a race, and a separate
 * endpoint would leak the token to any cross-origin reader that could reach it.
 * The script sits ahead of the app's own entry so `fetchAPI` sees it on the first
 * call. `JSON.stringify` escapes a token that somehow contained a quote.
 */
function injectToken(html: string, token: string): string {
  if (!token) return html;
  const script = `<script>window.__MEM_PLUS_TOKEN__=${JSON.stringify(token)};</script>`;
  const at = html.indexOf("</head>");
  if (at < 0) return script + html;
  return html.slice(0, at) + script + html.slice(at);
}

/** A failed request during startup or shutdown does not identify the owner. */
async function probeOwner(url: string): Promise<"peer" | "foreign" | "unknown"> {
  try {
    const response = await fetch(`${url}/api/health`, { signal: AbortSignal.timeout(1_500), redirect: "manual" });
    if (!response.ok) {
      await response.body?.cancel();
      return response.status >= 500 ? "unknown" : "foreign";
    }
    const body = (await response.json()) as {
      success?: boolean;
      data?: { status?: string; service?: string };
    };
    if (body?.data?.service !== "mem-plus") return "foreign";
    return body.success === true && body.data.status === "ok" ? "peer" : "unknown";
  } catch {
    return "unknown";
  }
}

export type WebUiHandle = {
  /** Where the page is, or null when it could not be served. */
  readonly url: string | null;
  readonly dir: string | null;
  /** Stop admission, cancel reindex and wait for active request handlers. */
  stop(): Promise<void>;
};

/**
 * Start the page server. Never throws: a UI that fails to bind must not take the
 * plugin down with it, so every failure becomes a log line and a null URL.
 */
export async function startWebServer(
  config: WebConfig,
  api: MemoryApiDeps & { restartHost?: typeof restartLocalHost },
  log: (message: string, detail?: unknown) => void = createLogger("[mem-plus:web]"),
): Promise<WebUiHandle> {
  const inert: WebUiHandle = { url: null, dir: null, stop: async () => {} };
  const preferred = resolveWebDir(config.dir);
  if (config.dir && !preferred) {
    // A wrong `web.dir` must not take the settings page down with it: this page is
    // the only place those settings can be changed back.
    log(`web.dir ${config.dir} has no index.html; using the bundled page`);
  }
  const webDir = preferred ?? (config.dir ? resolveWebDir() : null);
  if (!webDir) {
    log("page not built -- run `npm --prefix web install && npm --prefix web run build`");
    log(`looked in: ${webDistDirs().join(", ")}`);
    return inert;
  }

  // Minted once per process: every HTML response injects the same value, and the
  // file behind it is what a second OpenCode window reads when it probes.
  const token = getOrCreateAuthToken();
  const auth = new WebAuth({ password: config.authPassword, username: config.authUser });
  const warning = describeAuth(config);
  if (warning) log(`WARNING ${warning}`);
  let acceptingRequests = true;
  const lifecycle = new AbortController();
  const restart = createHostRestart(config.host, lifecycle.signal, api.restartHost ?? restartLocalHost, log);
  const activeRequests = new Set<Promise<Response>>();

  const handler = async (request: Request): Promise<Response> => {
    const { pathname } = new URL(request.url);
    // Layer 1: HTTP Basic Auth, when a password is configured. Deliberately
    // ahead of everything, static files included -- a page that renders an
    // unauthorized shell is worse than a 401 in the browser's login dialog.
    const authCheck = auth.check(request, pathname);
    if (!authCheck.ok && authCheck.response) return authCheck.response;
    // Data routes first: they own `/api/*`, including `/api/health`, which
    // doubles as the ownership probe this module relies on.
    if (pathname === "/api" || pathname.startsWith("/api/")) {
      // Layer 2: the CSRF token, on the API only. Static files need it inlined
      // but do not require it -- they carry nothing a caller can forge, and the
      // Basic Auth layer already guards them when it is on. `/api/health` is
      // exempt so a second window can probe the port.
      if (pathname !== "/api/health" && !isAuthorizedApiRequest(request)) {
        return new Response(
          JSON.stringify({ success: false, error: `Unauthorized: send the ${AUTH_HEADER} header` }),
          {
            status: 401,
            headers: {
              "content-type": "application/json; charset=utf-8",
              "cache-control": "no-store",
            },
          }
        );
      }
      if (pathname === "/api/config/restart") return restart.request(request);
      if (pathname === "/api/forget-fragments") return handleForgetFragments(request, api.db, log);
      if (pathname === "/api/library" || pathname.startsWith("/api/library/")) return handleLibrary(request, api);
      const archiveResponse = await handleArchiveApi(request, api);
      if (archiveResponse) return archiveResponse;
      // Writes are confined to the explicit routes below; everything else is a read.
      if (pathname === "/api/runtime/download" && request.method === "POST") {
        try {
          const body = (await request.json().catch(() => ({}))) as { force?: unknown };
          return await downloadRuntime({ runtime: api.runtime, force: body.force === true, log });
        } catch (error) {
          const detail = error instanceof Error ? error.message : String(error);
          log("api POST /api/runtime/download failed", detail);
          return new Response(JSON.stringify({ success: false, error: detail }), {
            status: 500,
            headers: { "content-type": "application/json; charset=utf-8" },
          });
        }
      }
      if (pathname === "/api/runtime/restart" && request.method === "POST") {
        try {
          return await restartRuntime({ runtime: api.runtime, log });
        } catch (error) {
          const detail = error instanceof Error ? error.message : String(error);
          log("api POST /api/runtime/restart failed", detail);
          return new Response(JSON.stringify({ success: false, error: detail }), {
            status: 500,
            headers: { "content-type": "application/json; charset=utf-8" },
          });
        }
      }
      if (pathname === "/api/repair" && request.method === "POST") {
        try {
          return await repairVectors({ runtime: api.runtime, log });
        } catch (error) {
          const detail = error instanceof Error ? error.message : String(error);
          log("api POST /api/repair failed", detail);
          return new Response(JSON.stringify({ success: false, error: detail }), {
            status: 500,
            headers: { "content-type": "application/json; charset=utf-8" },
          });
        }
      }
      if (pathname === "/api/runtime/select" && request.method === "POST") {
        try {
          const body = await request.json().catch(() => ({}));
          // 成功路径的日志在 selectRuntimeVariant 内（带重启尝试的结果）；
          // 校验失败的 400/409 与写配置失败由响应本身承载，不另记。
          return await selectRuntimeVariant(api, body, log);
        } catch (error) {
          const detail = error instanceof Error ? error.message : String(error);
          log("api POST /api/runtime/select failed", detail);
          return new Response(JSON.stringify({ success: false, error: detail }), {
            status: 500,
            headers: { "content-type": "application/json; charset=utf-8" },
          });
        }
      }
      if ((pathname === "/api/runtime/auto-prepare" || pathname === "/api/runtime/auto-delete") && request.method === "POST") {
        try {
          const body = await request.json().catch(() => ({}));
          const response = pathname.endsWith("auto-delete") ? setAutoDeleteRuntime(body) : setAutoPrepareRuntime(body);
          if (response.ok) log(`api POST ${pathname}: ok`);
          return response;
        } catch (error) {
          const detail = error instanceof Error ? error.message : String(error);
          log(`api POST ${pathname} failed`, detail);
          return new Response(JSON.stringify({ success: false, error: detail }), {
            status: 500,
            headers: { "content-type": "application/json; charset=utf-8" },
          });
        }
      }
      if (pathname === "/api/runtime/updates" && request.method === "POST") {
        try {
          return await checkRuntimeUpdates();
        } catch (error) {
          const detail = error instanceof Error ? error.message : String(error);
          log("api POST /api/runtime/updates failed", detail);
          return new Response(JSON.stringify({ success: false, error: detail }), {
            status: 500,
            headers: { "content-type": "application/json; charset=utf-8" },
          });
        }
      }
      if (pathname === "/api/runtime/prepare" && request.method === "POST") {
        try {
          const body = await request.json().catch(() => ({}));
          return await prepareRuntimeVariant(api, body, log);
        } catch (error) {
          const detail = error instanceof Error ? error.message : String(error);
          log("api POST /api/runtime/prepare failed", detail);
          return new Response(JSON.stringify({ success: false, error: detail }), {
            status: 500,
            headers: { "content-type": "application/json; charset=utf-8" },
          });
        }
      }
      if (pathname === "/api/runtime/release" && request.method === "POST") {
        try {
          const body = await request.json().catch(() => ({}));
          return await releaseRuntimeVariant(api, body, log);
        } catch (error) {
          const detail = error instanceof Error ? error.message : String(error);
          log("api POST /api/runtime/release failed", detail);
          return new Response(JSON.stringify({ success: false, error: detail }), {
            status: 500,
            headers: { "content-type": "application/json; charset=utf-8" },
          });
        }
      }
      if (pathname === "/api/forget" && request.method === "POST") {
        try {
          const body = await request.json().catch(() => ({}));
          return await forgetMemory({ forget: api.forget, log, body });
        } catch (error) {
          const detail = error instanceof Error ? error.message : String(error);
          log("api POST /api/forget failed", detail);
          return new Response(JSON.stringify({ success: false, error: detail }), {
            status: 500,
            headers: { "content-type": "application/json; charset=utf-8" },
          });
        }
      }
      if (pathname === "/api/reindex" && request.method === "POST") {
        try {
          const body = (await request.json().catch(() => ({}))) as { embed?: unknown; embedBudget?: unknown };
          return await reindexMemory({
            reindex: api.reindex,
            embedReady: api.embedReady,
            embed: body.embed === true,
            embedBudget: typeof body.embedBudget === "number" ? body.embedBudget : undefined,
            signal: lifecycle.signal,
            log,
          });
        } catch (error) {
          const detail = error instanceof Error ? error.message : String(error);
          log("api POST /api/reindex failed", detail);
          return new Response(JSON.stringify({ success: false, error: detail }), {
            status: 500,
            headers: { "content-type": "application/json; charset=utf-8" },
          });
        }
      }
      if (pathname === "/api/pick-directory" && request.method === "POST") {
        try {
          return await handlePickDirectory();
        } catch (error) {
          const detail = error instanceof Error ? error.message : String(error);
          log("api POST /api/pick-directory failed", detail);
          return new Response(JSON.stringify({ success: false, error: detail }), {
            status: 500,
            headers: { "content-type": "application/json; charset=utf-8" },
          });
        }
      }
      if (pathname === "/api/config" && request.method === "PUT") {
        try {
          const body = (await request.json().catch(() => ({}))) as {
            options?: unknown;
            sha256?: unknown;
            create?: unknown;
          };
          if (restart.status().state === "pending") return Response.json({ success: false, error: "OpenCode 正在重启，请稍后再保存。" }, { status: 409 });
          return await saveSettings({
            options: body.options,
            sha256: typeof body.sha256 === "string" ? body.sha256 : "",
            create: body.create === true,
            log,
          });
        } catch (error) {
          const detail = error instanceof Error ? error.message : String(error);
          log("api PUT /api/config failed", detail);
          return new Response(JSON.stringify({ success: false, error: detail }), {
            status: 500,
            headers: { "content-type": "application/json; charset=utf-8" },
          });
        }
      }
      if (pathname === "/api/prompt-files" && request.method === "PUT") {
        try {
          const body = (await request.json().catch(() => ({}))) as {
            name?: unknown;
            content?: unknown;
            baseSha256?: unknown;
          };
          if (!body || typeof body.content !== "string") {
            return new Response(JSON.stringify({ success: false, error: "content must be a string" }), {
              status: 400,
              headers: { "content-type": "application/json; charset=utf-8" },
            });
          }
          return await savePromptFile({
            name: typeof body.name === "string" ? body.name : "",
            content: body.content,
            baseSha256: typeof body.baseSha256 === "string" ? body.baseSha256 : "",
            db: api.db,
            workspaceDir: api.workspaceDir,
            log,
          });
        } catch (error) {
          const detail = error instanceof Error ? error.message : String(error);
          log("api PUT /api/prompt-files failed", detail);
          return new Response(JSON.stringify({ success: false, error: detail }), {
            status: 500,
            headers: { "content-type": "application/json; charset=utf-8" },
          });
        }
      }
      if (request.method !== "GET") return notFound();
      // A failed query must not answer with an HTML error page: the page reads
      // every response as the JSON envelope and would render the stack trace.
      try {
        if (pathname === "/api/stats") return handleMemoryStats(api.db, api.embedReady);
        if (pathname === "/api/prompt-files") return handlePromptFiles(api.workspaceDir);
        if (pathname === "/api/dreams") return handleDreams();
        if (pathname === "/api/config") return handlePluginConfig(restart.status());
        if (pathname === "/api/update-check") return await handleUpdateCheck();
        if (pathname === "/api/resolved-paths") return await handleResolvedPaths();
        if (pathname === "/api/model-files") return handleModelFiles();
        if (pathname === "/api/models") return handleModelList(api.listModels);
        if (pathname === "/api/runtime") return await handleRuntimeStatus(api);
        if (pathname === "/api/runtime/files") return listRuntimeFilesApi(api, request.url);
        const routed = await handleMemoryApi(request, { ...api, authEnabled: auth.isEnabled() });
        if (routed) return routed;
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        log(`api ${pathname} failed`, detail);
        return new Response(JSON.stringify({ success: false, error: detail }), {
          status: 500,
          headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-cache" },
        });
      }
      return new Response(JSON.stringify({ success: false, error: "no such endpoint" }), {
        status: 404,
        headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-cache" },
      });
    }
    if (request.method !== "GET" && request.method !== "HEAD") return notFound();
    return serveStatic(webDir, pathname, token);
  };
  const handleRequest = (request: Request): Promise<Response> => {
    if (!acceptingRequests) return Promise.resolve(new Response("Service Unavailable", { status: 503 }));
    const pending = handler(request);
    activeRequests.add(pending);
    void pending.finally(() => activeRequests.delete(pending)).catch(() => {});
    return pending;
  };

  const maxTries = 10;
  /** How often an adopting instance re-checks a peer it is riding on. */
  const PEER_PROBE_MS = 15_000;
  /** One bind sweep over `config.port`..`config.port + maxTries`. */
  const tryBind = async (): Promise<{ server: RunningServer } | { peer: string } | null> => {
    // Bound the extra wait across the whole port range, including takeovers.
    let retried = false;
    for (let attempt = 0; attempt <= maxTries; attempt++) {
      if (stopped) return null;
      const port = config.port + attempt;
      const url = `http://${config.host}:${port}`;
      try {
        const server = isBun
          ? serveWithBun({ port, host: config.host, handler: handleRequest })
          : await serveWithNode({ port, host: config.host, handler: handleRequest });
        log(`memory browser at ${server.url}/ (serving ${webDir})`);
        if (auth.isEnabled()) {
          log(`http basic auth on (user "${auth.getUsername()}")`);
        }
        log(`api token required (${AUTH_HEADER}, exempting /api/health)`);
        return { server };
      } catch (error) {
        const code = (error as { code?: string } | null)?.code;
        if (code !== "EADDRINUSE") {
          log(`failed to bind ${url}`, error);
          return null;
        }
        const owner = await probeOwner(url);
        if (owner === "unknown" && !retried && !stopped) {
          retried = true;
          await new Promise(resolve => setTimeout(resolve, 150));
          // Retry the bind itself: the old listener may have closed after 503.
          attempt--;
          continue;
        }
        if (owner === "peer") {
          // Another window's plugin already serves the same bundle. It can exit
          // later, so the caller keeps watching this port -- see `watchPeer`.
          log(`memory browser already served at ${url}/ (another instance owns the port)`);
          return { peer: url };
        }
        log(`port ${port} busy (owner: ${owner}), trying ${port + 1}`);
      }
    }
    log(`no free port in ${config.port}-${config.port + maxTries}`);
    return null;
  };

  let server: RunningServer | undefined;
  let watcher: ReturnType<typeof setInterval> | undefined;
  let stopped = false;

  const stop = async () => {
    if (stopped) return;
    stopped = true;
    if (watcher) {
      clearInterval(watcher);
      watcher = undefined;
    }
    acceptingRequests = false;
    lifecycle.abort();
    await Promise.allSettled([...activeRequests]);
    await server?.stop();
  };

  // The adopting instance used to record the peer's URL and never look again, so
  // when that peer exited (window closed, service restarted) the surviving windows
  // kept pointing at a closed port. Probe the peer instead: two consecutive misses
  // mean it is gone, and this instance then binds the first free port in the range.
  // One miss is not enough -- a busy host can time out a single 1.5 s request while
  // the owning server is still alive.
  let peer: string;
  const watchPeer = (): void => {
    let misses = 0;
    let busy = false;
    const tick = async (): Promise<void> => {
      if (stopped || busy || server) return;
      busy = true;
      try {
        if (await probeOwner(peer) === "peer") {
          misses = 0;
          return;
        }
        misses += 1;
        if (misses < 2) return;
        const outcome = await tryBind();
        if (outcome && "server" in outcome) {
          if (stopped) {
            // stop() ran while this sweep was binding: do not leave a socket behind.
            await outcome.server.stop();
            return;
          }
          server = outcome.server;
          misses = 0;
          if (watcher) {
            clearInterval(watcher);
            watcher = undefined;
          }
          log(`memory browser took over ${peer}/ after the owning instance exited`);
        } else if (outcome && "peer" in outcome) {
          peer = outcome.peer;
          misses = 0;
        }
      } catch (error) {
        log("memory browser takeover probe failed", error);
      } finally {
        busy = false;
      }
    };
    watcher = setInterval(tick, PEER_PROBE_MS);
    // Same reason as the reconcile timer: OpenCode exits while the plugin is
    // loaded, and a live interval turns that into a hang.
    watcher.unref();
  };

  const initial = await tryBind();
  if (!initial) return inert;
  if ("peer" in initial) {
    peer = initial.peer;
    watchPeer();
    return { get url() { return server?.url ?? peer; }, dir: webDir, stop };
  }
  server = initial.server;
  return { url: initial.server.url, dir: webDir, stop };
}

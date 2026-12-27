// Plugin half of the local inference path.
//
// The GGUF runtime lives outside the plugin process (`serve/server.mjs`), because
// it *is* the official llama.cpp `llama-server` — a native binary spawned as a
// child, not something that can run in-process at all. (The earlier reason, before
// the 2026-11-04 switch, was node-llama-cpp's fork-based binding self-test failing
// under bun; that dependency is gone. Full history in server.mjs's header and
// docs/port-plan.md.)
//
// This file only speaks HTTP. That boundary is what makes the arrangement
// pleasant rather than merely possible:
//
//   - one model instance is shared by every project, so four OpenCode windows
//     cost one 4 GB load instead of four;
//   - the service can outlive a single `opencode run` if you want it warm, or be
//     started on demand and reaped on idle if you do not;
//   - when something goes wrong you can curl it instead of reading plugin internals.
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { setTimeout as delay } from "node:timers/promises";
import type { ModelConfig, RuntimeVariant, ServiceConfig } from "./config.js";
import { readRuntimeSpawnFlags, serverEntryPath } from "./config.js";
import { isBatteryPaused } from "./power.js";

export type ClientLog = (message: string, detail?: unknown) => void;

export type EmbedRequestOptions = {
  /** Automatic writes must not start inference if a warm-service probe races exit. */
  autostart?: boolean;
  /** Query work takes precedence over derived index maintenance at the relay. */
  priority?: "query" | "index" | "background";
};

export type ServiceHealth = {
  ok: boolean;
  service?: string;
  /** Which llama.cpp backend the service is running（vulkan|cuda），server.mjs 上报。 */
  variant?: string;
  port?: number | null;
  backend?: string;
  /** Embedding only: the content model left with local generation. */
  loaded?: { embed?: boolean };
  present?: { embed?: boolean };
  /** Seconds the service has been up; sent by server.mjs, shown on the Runtime page. */
  uptimeSeconds?: number;
};

export type MemPlusService = {
  /** Base URL once known, e.g. `http://127.0.0.1:4748`. `null` before first use. */
  readonly url: string | null;
  /** What `/health` said the last time we asked; `null` if never reachable. */
  readonly health: ServiceHealth | null;
  /**
   * 本客户端最近一次 spawn 请求的变体（`readRuntimeSpawnFlags` 活读配置后的
   * 真身），仅在我们拉起的子进程还活着时有值。Runtime 页的「生效引擎」与
   * 文件占用守卫按它算——select 即时生效（2026-11-05）后，装载期捕获值
   * 不再是真身；子进程没在跑时回落到活读配置（下次 spawn 会用的值）。
   */
  readonly spawnedVariant: RuntimeVariant | undefined;
  /**
   * Whether the embedding service is reachable right now, starting it if needed.
   *
   * Called *before* a sweep claims any work. `maxRetries` is 3 with a 2 s base
   * delay, so letting an unreachable service fail inside the pipeline burns the
   * whole retry budget in about six seconds and then parks the record for good --
   * a ten-second outage would cost a memory permanently. Gating here means an
   * outage leaves every prompt untouched and pending instead.
   */
  ready(opts?: { forcePrepare?: boolean }): Promise<boolean>;
  /**
   * The service is embedding-only, since the local content model was removed: extraction,
   * promotion consolidation and dreaming all run on the user's OpenCode model
   * (`plugin/src/llm.ts`), and the only thing left to reach over HTTP for is a vector.
   */
  /**
   * `signal` comes from the tool call's context, so stopping a session also stops
   * the embed request it started. On this hardware an embed takes seconds, so
   * that is the difference between an interrupt and a visible stall.
   */
  embed(input: string, signal?: AbortSignal, options?: EmbedRequestOptions): Promise<readonly number[]>;
  /** Stops the service, but only if this plugin was the one that started it. */
  stop(): Promise<void>;
  /** Permanently disposes this client and stops any child it owns. */
  dispose(): Promise<void>;
};

/**
 * Minimal JSON POST. Bun's `fetch` works here, but `node:http` avoids a 100 ms DNS
 * hop per call.
 *
 * `signal` is honoured because a tool call made on behalf of a session must stop
 * when that session is stopped. Without it, interrupting a `memory_search` that
 * is waiting on the embed model would leave the request running to completion --
 * and an embed on this hardware is seconds, not milliseconds.
 */
export function postJson(
  url: string,
  body: unknown,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<{ status: number; json: unknown }> {
  return new Promise((resolve, reject) => {
    const target = new URL(url);
    const payload = Buffer.from(JSON.stringify(body), "utf8");
    const req = httpRequest(
      {
        hostname: target.hostname,
        port: target.port,
        path: target.pathname + target.search,
        method: "POST",
        headers: {
          "content-type": "application/json",
          "content-length": String(payload.byteLength),
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("error", reject);
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          try {
            resolve({ status: res.statusCode ?? 0, json: text.length > 0 ? JSON.parse(text) : {} });
          } catch {
            resolve({ status: res.statusCode ?? 0, json: { error: text.slice(0, 200) } });
          }
        });
      },
    );
    // Socket inactivity is not a request deadline: a partial response can keep
    // resetting it forever. Bound the full exchange, including response bytes.
    const deadline = setTimeout(() => {
      req.destroy(new Error(`request timed out after ${timeoutMs} ms`));
    }, timeoutMs);
    req.once("close", () => clearTimeout(deadline));
    req.on("error", reject);
    // Aborting must also unhook, or a later abort on an already-settled request
    // would try to touch a destroyed socket and surface as an unhandled error.
    const onAbort = (): void => {
      req.destroy(new Error("aborted"));
    };
    if (signal) {
      if (signal.aborted) {
        onAbort();
        reject(new Error("aborted"));
        return;
      }
      signal.addEventListener("abort", onAbort, { once: true });
      req.on("close", () => signal.removeEventListener("abort", onAbort));
    }
    req.end(payload);
  });
}

function getJson(url: string, timeoutMs: number, signal?: AbortSignal): Promise<ServiceHealth | null> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) { reject(signal.reason); return; }
    const target = new URL(url);
    const req = httpRequest(
      {
        hostname: target.hostname,
        port: target.port,
        path: target.pathname + target.search,
        method: "GET",
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("error", () => resolve(null));
        res.on("end", () => {
          try {
            resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")) as ServiceHealth);
          } catch {
            resolve(null);
          }
        });
      },
    );
    const deadline = setTimeout(() => req.destroy(), timeoutMs);
    const onAbort = (): void => { reject(signal?.reason); req.destroy(); };
    signal?.addEventListener("abort", onAbort, { once: true });
    req.once("close", () => {
      clearTimeout(deadline);
      signal?.removeEventListener("abort", onAbort);
    });
    req.on("error", () => resolve(null));
    req.end();
  });
}

function describeError(value: unknown): string {
  if (value && typeof value === "object" && "error" in value) {
    return String((value as { error: unknown }).error);
  }
  return String(value);
}

/**
 * The port the server will actually settle on cannot be known in advance (it
 * walks forward off the base port when busy), so readiness is found by polling
 * the candidate range until the deadline.
 *
 * The retry loop is the whole point. A freshly spawned server needs ~80 ms to
 * reach `listen`, while on Windows a refused connection returns in ~1 ms, so a
 * single sweep of the range finishes long before the service is up -- with one
 * pass this timed out 14 ms after spawn and every extraction silently fell back
 * to the OpenCode-hosted model.
 */
async function findRunningService(
  config: ServiceConfig,
  rangeSize: number,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<{ url: string; health: ServiceHealth } | null> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    for (let offset = 0; offset < rangeSize; offset++) {
      signal?.throwIfAborted();
      const remaining = deadline - Date.now();
      if (remaining <= 0) return null;
      const url = `http://${config.host}:${config.port + offset}`;
      const health = await getJson(`${url}/health`, Math.min(1_500, remaining), signal);
      signal?.throwIfAborted();
      if (health?.ok && health.service === "mem-plus") return { url, health };
    }
    const remaining = deadline - Date.now();
    if (remaining <= 0) return null;
    await delay(Math.min(100, remaining), undefined, { signal });
  }
}

/**
 * Ask whether a mem-plus service is already running, **without starting one**.
 *
 * Exported for the Runtime page's status probe: a GET must never autostart the
 * service (spawning a 4 GB load because someone opened a tab), and `ready()`
 * would. A `service.url` the user configured is probed directly, mirroring the
 * configured-URL branch of `connect()`; otherwise the port range is scanned
 * like discovery does. 400 ms: refused connections answer in ~1 ms, so the
 * budget only matters when something *is* listening on a port.
 */
export function probeService(
  config: ServiceConfig,
  signal?: AbortSignal,
): Promise<{ url: string; health: ServiceHealth } | null> {
  if (config.url) {
    return getJson(`${config.url}/health`, 1_500, signal).then((health) =>
      health?.ok && health.service === "mem-plus" ? { url: config.url as string, health } : null,
    );
  }
  return findRunningService(config, PORT_SCAN_RANGE, 400, signal);
}

/** Cancel one caller's wait without cancelling another caller's connection. */
function waitForConnection<T>(pending: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return pending;
  return new Promise((resolve, reject) => {
    const onAbort = (): void => {
      signal.removeEventListener("abort", onAbort);
      reject(signal.reason);
    };
    signal.addEventListener("abort", onAbort, { once: true });
    if (signal.aborted) onAbort();
    void pending.then((value) => {
      signal.removeEventListener("abort", onAbort);
      resolve(value);
    }, (error) => {
      signal.removeEventListener("abort", onAbort);
      reject(error);
    });
  });
}

/**
 * llama.cpp warns about `blk.32.*` on this checkpoint: block 32 is the
 * multi-token-prediction head, which single-token decoding never touches.
 * Harmless, but it arrives one line at a time and buries the lines that
 * matter, so it is dropped at the relay rather than silenced at the source --
 * `model.logLevel` stays available for anyone who wants the full output.
 */
const NOISE = /model has unused tensor|ignoring wrong number of dims|llama_model_loader: n_\w+ = \d+/u;

function relayServiceLine(log: ClientLog, line: string): void {
  const trimmed = line.trim();
  if (trimmed.length === 0 || NOISE.test(trimmed)) return;
  log(trimmed);
}

/** Ports the server may occupy: the base plus its forward-walk allowance. */
const PORT_SCAN_RANGE = 11;
// server.mjs may spend up to 3 s before it force-kills llama-server and
// another 3 s observing exit. Parent grace must cover that child cleanup.
const OWNED_CHILD_GRACE_MS = 7_000;

/** node 二进制：opencode 下 process.execPath 是本体，不是 node。 */
function nodeBin(): string {
  return process.execPath.startsWith("node") ? process.execPath : "node";
}

let systemCaSupported: boolean | undefined;
/**
 * `--use-system-ca` 让 node 的 fetch 用系统证书库而非自带根：这台机器上
 * api.github.com 的 TLS 链只有系统库能验（2026-11-05 实测：node fetch 报
 * "unable to verify the first certificate"，`--use-system-ca` 后 200）。老 node
 * （<22.8）不认这个 flag，传了就启动失败，所以先 probe 一次并缓存。
 * 证据：node --use-system-ca -e "fetch(...)" => 200，裸 node => FAIL。
 */
export function nodeSystemCaArgs(): string[] {
  if (systemCaSupported === undefined) {
    try {
      const probe = spawnSync(nodeBin(), ["--use-system-ca", "-e", ""], {
        windowsHide: true,
        stdio: "ignore",
      });
      systemCaSupported = probe.status === 0;
    } catch {
      systemCaSupported = false;
    }
  }
  return systemCaSupported ? ["--use-system-ca"] : [];
}

export function createServiceClient(
  service: ServiceConfig,
  models: ModelConfig,
  log: ClientLog,
): MemPlusService {
  let resolvedUrl: string | null = service.url ?? null;
  let lastHealth: ServiceHealth | null = null;
  type OwnedChild = {
    process: ChildProcess;
    exited: boolean;
    settled: Promise<void>;
    failure: AbortController;
  };
  let child: OwnedChild | null = null;
  /** 最近一次 spawn 请求的变体；只在 child 还活着时由 `spawnedVariant` 报出。 */
  let spawned: RuntimeVariant | undefined;
  /** Serialises discovery so concurrent sweeps don't both spawn a server. */
  let connecting: {
    promise: Promise<{ url: string; health: ServiceHealth }>;
    controller: AbortController;
    waiters: number;
  } | null = null;
  let disposed = false;
  let stopping = false;
  let lifecycleController = new AbortController();
  let stopTask: Promise<void> | null = null;
  const activeLifecycleWork = new Set<Promise<unknown>>();

  function trackLifecycleWork<T>(
    run: (signal: AbortSignal) => Promise<T>,
    callerSignal?: AbortSignal,
  ): Promise<T> {
    if (disposed) return Promise.reject(new Error("service client is disposed"));
    if (stopping) return Promise.reject(new Error("service client is stopping"));
    const lifetime = lifecycleController.signal;
    const signals = callerSignal ? [lifetime, callerSignal] : [lifetime];
    const signal = AbortSignal.any(signals);
    const work = Promise.resolve().then(() => {
      if (disposed) throw new Error("service client is disposed");
      if (stopping) throw new Error("service client is stopping");
      signal.throwIfAborted();
      return run(signal);
    });
    let tracked: Promise<T>;
    tracked = work.finally(() => activeLifecycleWork.delete(tracked));
    activeLifecycleWork.add(tracked);
    return tracked;
  }

  async function connect(opts: { forcePrepare?: boolean } | undefined, signal: AbortSignal): Promise<{ url: string; health: ServiceHealth }> {
    signal.throwIfAborted();
    if (resolvedUrl) {
      const health = await getJson(`${resolvedUrl}/health`, 2_000, signal);
      signal.throwIfAborted();
      if (health?.ok) {
        lastHealth = health;
        return { url: resolvedUrl, health };
      }
      if (resolvedUrl === service.url) {
        // A URL the user configured is theirs: never shadow it with a service of
        // our own. Report it dead and leave the decision to them.
        throw new Error(`no mem-plus service at ${resolvedUrl}`);
      }
      // A URL we discovered is ours to re-find. The service exits by itself after
      // `service.idleMinutes`, and a cached URL used to outlive it: the probe threw
      // here, so the discovery + autostart branch below never ran again and every
      // later search silently fell back to text ranking until the plugin reloaded.
      // Clearing the cache sends the next request back through that branch.
      resolvedUrl = null;
      lastHealth = null;
    }

    // Short deadline: this runs before the autostart decision, so a generous
    // wait here would delay every capture on a machine with no service running.
    const running = await findRunningService(service, PORT_SCAN_RANGE, 250, signal);
    signal.throwIfAborted();
    if (running) {
      resolvedUrl = running.url;
      lastHealth = running.health;
      log(`using running service ${running.url} (backend ${running.health.backend ?? "?"})`);
      return running;
    }

    if (!service.autostart) {
      throw new Error(
        `no mem-plus service on ${service.host}:${service.port}-${service.port + PORT_SCAN_RANGE - 1} and autostart is off`,
      );
    }

    // 电池暂停门（model/power.ts，fail-open）：隐式路径的冷启动一律不在
    // 电池上拉起多 GB 模型——embed、repair 的 ready() 都从这里过。热服务在
    // 上面的发现分支就已返回，不受此门影响（电池上的 70 ms 查询嵌入照放行）。
    // Runtime 页的下载/重启按钮在 index.ts 调用点预检并返回明确中文文案，
    // 不依赖这条英文 throw；设置关掉（pauseOnBattery=false）时这里直通。
    if (await isBatteryPaused(service)) {
      throw new Error(
        "autostart paused on battery (service.pauseOnBattery): plug in, or turn the setting off",
      );
    }
    signal.throwIfAborted();

    const entry = serverEntryPath();
    if (!existsSync(entry)) {
      throw new Error(`service entry missing: ${entry}`);
    }

    // auto-prepare 开关与引擎变体都在 spawn 时活读 config.jsonc（Runtime 页
    // 改完，下次 spawn 即生效，不必等插件重载）。select 只写配置，服务已经在
    // 跑才顺手重启换引擎（机主 2026-11-06 定，照 LM Studio：选中不等于起服务）。
    const spawnFlags = readRuntimeSpawnFlags(service);
    const extraArgs = [
      ...(spawnFlags.autoPrepareRuntime ? [] : ["--no-auto-prepare"]),
      ...(spawnFlags.autoDeleteRuntime ? [] : ["--no-auto-delete"]),
      ...(opts?.forcePrepare ? ["--force-prepare"] : []),
    ];
    // A readiness timeout does not end runtime preparation. Keep its exact
    // process owner and wait again rather than spawning an untracked sibling.
    if (!child) {
      log(
        `starting service: node ${entry} --port ${service.port} --variant ${spawnFlags.runtimeVariant}` +
          (extraArgs.length > 0 ? ` ${extraArgs.join(" ")}` : ""),
      );
      const proc = spawn(
        nodeBin(),
        [
          ...nodeSystemCaArgs(),
          entry,
          "--port", String(service.port),
          "--idle-minutes", String(service.idleMinutes),
          "--gpu", models.gpu,
          // 引擎变体随 spawn 传（活读值，见上；真身记进 spawnedVariant，
          // Runtime 页的生效判定按它）。
          "--variant", spawnFlags.runtimeVariant,
          ...extraArgs,
          // Embedding only: the content model was removed with local generation, so the
          // service is started for the vector slot and nothing else.
          "--embed", models.embedModelPath,
          ...(models.threads > 0 ? ["--threads", String(models.threads)] : []),
          ...(models.gpuLayers !== "auto" ? ["--gpu-layers", String(models.gpuLayers)] : []),
          ...(models.vramPadding !== null ? ["--vram-padding", String(models.vramPadding)] : []),
          "--log-level", models.logLevel,
        ],
        {
          // Own process group: when OpenCode exits we can take the server with it
          // rather than orphaning a 4 GB process on the user's machine.
          detached: false,
          // Windows kill() terminates the relay before its signal handlers run.
          // IPC lets the relay release llama-server through its shutdown handler.
          stdio: ["ignore", "pipe", "pipe", "ipc"],
          windowsHide: true,
        },
      );
      // spawn 返回后才记真身：同步抛错时 child 与 spawned 都不会换人，
      // 「生效引擎」不会指向一次没起来的 spawn。
      let resolveExit!: () => void;
      const owner: OwnedChild = {
        process: proc, exited: false, failure: new AbortController(),
        settled: new Promise<void>(resolve => { resolveExit = resolve; }),
      };
      child = owner;
      spawned = spawnFlags.runtimeVariant;
      const releaseOwner = (): void => {
        if (owner.exited) return;
        owner.exited = true;
        if (child === owner) { child = null; spawned = undefined; }
        resolveExit();
      };

      proc.stdout?.on("data", (chunk: Buffer) => {
        for (const line of chunk.toString("utf8").split(/\r?\n/)) {
          relayServiceLine(log, line);
        }
      });
      proc.stderr?.on("data", (chunk: Buffer) => {
        for (const line of chunk.toString("utf8").split(/\r?\n/)) {
          const trimmed = line.trim();
          if (trimmed.length === 0 || NOISE.test(trimmed)) continue;
          log("service stderr", trimmed.slice(0, 300));
        }
      });
      proc.on("error", (error) => {
        log("service process error", error);
        owner.failure.abort(error);
        // A failed spawn has no PID and may never emit exit. Errors from send or
        // kill on a live child must not release its still-valid process ownership.
        if (proc.pid === undefined) releaseOwner();
      });
      proc.once("exit", (code, signal) => {
        releaseOwner();
        // Exit 0 can mean the relay joined another instance; discovery may continue.
        if (code !== 0) owner.failure.abort(new Error(`service exited (code ${code}, signal ${signal})`));
        log(`service exited (code ${code})`);
      });
    }

    const owner = child;
    const readySignal = owner ? AbortSignal.any([signal, owner.failure.signal]) : signal;
    const started = await findRunningService(service, PORT_SCAN_RANGE, service.startTimeoutMs, readySignal);
    signal.throwIfAborted();
    if (!started) {
      throw new Error(
        `service did not become healthy on ${service.host}:${service.port}-${service.port + PORT_SCAN_RANGE - 1} within ${Math.round(service.startTimeoutMs / 1000)}s`,
      );
    }
    resolvedUrl = started.url;
    lastHealth = started.health;
    return started;
  }

  async function waitForChildExit(owner: OwnedChild, timeoutMs: number): Promise<boolean> {
    if (owner.exited) return true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        owner.settled.then(() => true),
        new Promise<boolean>(resolve => { timer = setTimeout(() => resolve(false), timeoutMs); }),
      ]);
    } finally { clearTimeout(timer); }
  }

  async function stopChild(owner: OwnedChild): Promise<void> {
    if (owner.exited) return;
    const proc = owner.process;
    try {
      if (proc.connected) proc.send("shutdown");
      else proc.kill();
    } catch {
      // A failed graceful send still needs an observed termination of this child.
      if (!owner.exited) proc.kill("SIGKILL");
    }
    // The exit listener belongs to the owner before any signal can be sent,
    // including a synchronous exit. A sent signal never counts as settlement.
    if (await waitForChildExit(owner, OWNED_CHILD_GRACE_MS)) return;
    proc.kill("SIGKILL");
    if (!await waitForChildExit(owner, 3_000)) {
      throw new Error("service process did not exit after SIGKILL; retry stop before restarting");
    }
  }

  function ensureConnected(opts?: { forcePrepare?: boolean }, signal?: AbortSignal): Promise<{ url: string; health: ServiceHealth }> {
    signal?.throwIfAborted();
    if (disposed) return Promise.reject(new Error("service client is disposed"));
    if (stopping) return Promise.reject(new Error("service client is stopping"));
    if (!connecting) {
      const controller = new AbortController();
      const attempt = { promise: connect(opts, controller.signal), controller, waiters: 0 };
      connecting = attempt;
      const clear = (): void => { if (connecting === attempt) connecting = null; };
      void attempt.promise.then(clear, clear);
    }
    // Cleared on settle rather than in a finally, so a rejected attempt does not
    // leave an unhandled rejection behind and the next sweep may retry.
    const current = connecting;
    current.waiters++;
    return waitForConnection(current.promise, signal).finally(() => {
      current.waiters--;
      // Discovery has shared ownership. Only the final departing caller may
      // stop it; the signal check before spawn prevents a cancelled sole query
      // from starting inference later. A ready() caller also owns its wait.
      if (current.waiters === 0 && connecting === current) {
        connecting = null;
        current.controller.abort();
      }
    });
  }

  async function call(
    path: string,
    body: unknown,
    timeoutMs: number,
    signal?: AbortSignal,
    options?: EmbedRequestOptions,
  ): Promise<unknown> {
    return trackLifecycleWork(async requestSignal => {
      requestSignal.throwIfAborted();
      if (disposed) throw new Error("service client is disposed");
      if (stopping) throw new Error("service client is stopping");
      const connected = options?.autostart === false
        ? await probeService(service, requestSignal)
        : await ensureConnected(undefined, requestSignal);
      requestSignal.throwIfAborted();
      if (!connected || (options?.autostart === false && connected.health.loaded?.embed !== true)) {
        throw new Error("automatic embedding postponed: inference model is not loaded");
      }
      const { url } = connected;
      const response = await postJson(`${url}${path}`, body, timeoutMs, requestSignal);
      if (response.status < 200 || response.status >= 300) {
        throw new Error(`${path} failed (${response.status}): ${describeError(response.json)}`);
      }
      return response.json;
    }, signal);
  }

  function stopService(): Promise<void> {
    if (stopTask) return stopTask;
    if (disposed && activeLifecycleWork.size === 0 && !connecting && !child) return Promise.resolve();
    stopping = true;
    const task = (async () => {
      lifecycleController.abort(new Error("service client stopped"));
      const pending = connecting;
      connecting = null;
      pending?.controller.abort(new Error("service client stopped"));
      await pending?.promise.catch(() => {});
      await Promise.allSettled([...activeLifecycleWork]);
      // A service the user started themselves is theirs to stop; only reclaim
      // what this plugin spawned.
      if (child) {
        await stopChild(child);
      }
      // A discovered child may have occupied a forward port. Do not reuse its
      // dead URL during a later Runtime-page restart.
      if (!service.url) resolvedUrl = null;
      lastHealth = null;
      spawned = undefined;
    })().finally(() => {
      if (stopTask === task) stopTask = null;
      // Failed termination keeps admission closed and retains the owned child.
      // Only a successful stop or a later explicit retry can reopen the client.
      if (!child) {
        stopping = false;
        if (!disposed) lifecycleController = new AbortController();
      }
    });
    stopTask = task;
    return task;
  }

  return {
    get url(): string | null {
      return resolvedUrl;
    },
    get health(): ServiceHealth | null {
      return lastHealth;
    },
    // 子进程不在了（退出/从未起）→ undefined：调用方回落到活读配置，
    // 不把一次死 spawn 报成「生效中」。
    get spawnedVariant(): RuntimeVariant | undefined {
      return child ? spawned : undefined;
    },

    ready: async (opts) => {
      try {
        await trackLifecycleWork(signal => ensureConnected(opts, signal));
        return true;
      } catch (error) {
        log(`service not ready: ${describeError(error)}`);
        return false;
      }
    },

    // The service is embedding-only. `extract` and `generate` are gone with the local
    // content model: generation runs on the user's own OpenCode model through
    // `plugin/src/llm.ts`, so the only thing left to reach over HTTP for is a vector.

    embed: (input, signal, options) =>
      call("/embed", { input, priority: options?.priority ?? "query" }, 60_000, signal, options).then((json) => {
        const vector = (json as { vector?: unknown }).vector;
        if (!Array.isArray(vector)) throw new Error("/embed returned no vector");
        return vector as number[];
      }),

    stop: stopService,

    dispose: async () => {
      disposed = true;
      await stopService();
    },
  };
}

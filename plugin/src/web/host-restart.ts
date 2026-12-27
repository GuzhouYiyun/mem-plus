import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { basename, isAbsolute } from "node:path";
import { OpenCode } from "@opencode/client";
import { Service } from "@opencode/client/service";
import { isLoopbackHost } from "./config.js";
import { readPluginConfig } from "./config-file.js";

// V2 location.reload only covers one workspace. mem-plus settings belong to
// every workspace in this service. Use the documented service restart command
// only for the registered host running this plugin, never a PATH lookup.
export async function restartLocalHost(stillCurrent: () => boolean): Promise<ChildProcess> {
  const exe = process.execPath;
  if (!isAbsolute(exe) || !/^opencode(?:\.exe)?$/i.test(basename(exe))) throw new Error("unsupported host executable");
  const endpoint = await Service.discover();
  if (!endpoint) throw new Error("no registered OpenCode service");
  const client = OpenCode.make({ baseUrl: endpoint.url, headers: Service.headers(endpoint) });
  const info = await client.server.info({ signal: AbortSignal.timeout(3500) });
  if (info.pid !== process.pid || !stillCurrent()) throw new Error("host or saved settings changed");
  const child = spawn(exe, ["service", "restart"], { detached: true, windowsHide: true, stdio: "ignore", shell: false });
  await new Promise<void>((resolve, reject) => {
    child.once("error", reject);
    child.once("spawn", resolve);
  });
  child.unref();
  return child;
}

export function createHostRestart(host: string, signal: AbortSignal, launch: typeof restartLocalHost,
  log: (message: string, detail?: unknown) => void) {
  const instance = randomUUID();
  let state: "idle" | "pending" | "failed" = "idle";
  let expires = 0;
  const status = () => {
    if (state === "pending" && Date.now() > expires) state = "failed";
    return { instance, state, local: isLoopbackHost(host) };
  };
  const fail = (error: string, code: number) => Response.json({ success: false, error }, { status: code });
  async function request(req: Request): Promise<Response> {
    if (req.method !== "POST") return fail("请使用重启按钮。", 405);
    const url = new URL(req.url);
    if (!isLoopbackHost(host) || !isLoopbackHost(url.hostname) || req.headers.get("origin") !== url.origin) {
      return fail("请在本机打开记忆管理中心，或手动重启 OpenCode。", 403);
    }
    const body = await req.json().catch(() => null) as { sha256?: unknown; instance?: unknown } | null;
    const stillCurrent = () => {
      const config = readPluginConfig();
      return !signal.aborted && config.restartNeeded && !config.error && config.exists &&
        config.sha256 === body?.sha256 && body.instance === instance;
    };
    if (!stillCurrent()) return fail("配置或服务已变化，请刷新后再试。", 409);
    if (status().state === "pending") return fail("重启请求已发送，请稍候。", 409);
    state = "pending";
    expires = Date.now() + 60_000;
    try {
      const child = await launch(stillCurrent);
      const exited = (code: number | null) => {
        if (code !== 0 && !signal.aborted) {
          state = "failed";
          log("OpenCode restart failed", code);
        }
      };
      if (child.exitCode !== null || child.signalCode !== null) exited(child.exitCode);
      else child.once("exit", exited);
      log("OpenCode restart requested from settings");
      return Response.json({ success: true, data: { instance } }, { status: 202 });
    } catch (error) {
      state = "failed";
      log("OpenCode restart unavailable", error);
      return fail("无法重启当前服务。设置已保存，请手动重启 OpenCode。", 503);
    }
  }
  return { status, request };
}

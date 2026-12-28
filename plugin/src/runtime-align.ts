import { spawn } from "node:child_process";
import { StringDecoder } from "node:string_decoder";
import type { Readable } from "node:stream";

type Log = (message: string, detail?: unknown) => void;

// Bound each unfinished line, splitting only between Unicode code points.
const MAX_LINE_UNITS = 8192;

export function relayAlignStream(stream: Readable, name: "stdout" | "stderr", log: Log) {
  const decoder = new StringDecoder("utf8");
  let pending = "";
  let done = false;
  function flush() {
    if (pending.trim()) log(`[align] ${pending}`);
    pending = "";
  }
  function consume(text: string) {
    for (const char of text) {
      if (char === "\r" || char === "\n") {
        flush(); // The LF of CRLF sees an empty line, even across chunks.
      } else {
        if (pending.length + char.length > MAX_LINE_UNITS) flush();
        pending += char;
      }
    }
  }
  function finish() {
    if (done) return;
    done = true;
    consume(decoder.end());
    flush();
  }
  stream.on("error", (error) => {
    finish();
    log(`runtime align ${name} error`, error);
  });
  stream.once("end", finish);
  stream.once("close", finish);
  stream.on("data", (chunk: Buffer) => {
    if (!done) consume(decoder.write(chunk));
  });
  return finish;
}

export function startRuntimeAlign(command: string, args: string[], log: Log) {
  try {
    const child = spawn(command, args, { stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
    let failed = false;
    child.on("error", (error) => {
      failed = true;
      log("runtime align spawn failed", error);
    });
    child.once("spawn", () => log("runtime align started (keep-latest, background)"));
    const finishOut = child.stdout && relayAlignStream(child.stdout, "stdout", log);
    const finishErr = child.stderr && relayAlignStream(child.stderr, "stderr", log);
    child.once("close", (code, signal) => {
      finishOut?.();
      finishErr?.();
      if (failed) return;
      const reason = signal ? `signal ${signal}` : `exit ${code}`;
      log(code === 0 ? "runtime align finished" : `runtime align failed (${reason})`);
    });
    return child;
  } catch (error) {
    log("runtime align spawn failed", error);
    return undefined;
  }
}

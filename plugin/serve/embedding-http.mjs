import { request as httpRequest } from "node:http";

export function postEmbeddingJson(url, body, timeoutMs, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) { reject(signal.reason); return; }
    const target = new URL(url);
    const payload = Buffer.from(JSON.stringify(body), "utf8");
    const req = httpRequest({ hostname: target.hostname, port: target.port, path: target.pathname,
      method: "POST", headers: { "content-type": "application/json", "content-length": String(payload.byteLength) } }, res => {
      const chunks = [];
      res.on("data", chunk => chunks.push(chunk));
      res.on("error", reject);
      res.on("end", () => {
        const text = Buffer.concat(chunks).toString("utf8");
        try { resolve({ status: res.statusCode ?? 0, json: text.length > 0 ? JSON.parse(text) : {} }); }
        catch { resolve({ status: res.statusCode ?? 0, json: { error: text.slice(0, 300) } }); }
      });
    });
    const abort = () => req.destroy(signal.reason instanceof Error ? signal.reason : new Error("aborted"));
    // A trickling response must not retain the inference slot indefinitely.
    const deadline = setTimeout(() => req.destroy(new Error(`request timed out after ${timeoutMs} ms`)), timeoutMs);
    req.once("close", () => clearTimeout(deadline));
    req.on("error", reject);
    signal?.addEventListener("abort", abort, { once: true });
    req.on("close", () => signal?.removeEventListener("abort", abort));
    req.end(payload);
  });
}

function sendJson(res, status, body) {
  if (res.destroyed || res.writableEnded) return;
  const payload = JSON.stringify(body);
  res.writeHead(status, { "content-type": "application/json; charset=utf-8", "content-length": Buffer.byteLength(payload) });
  res.end(payload);
}

async function readBody(req, limitBytes) {
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    // 抽取的输入就是一段有界的对话上下文，给个宽松但有限的上限，
    // 免得一个畸形请求把内存吃光。
    if (total > limitBytes) throw new Error(`request body over ${limitBytes} bytes`);
    chunks.push(chunk);
  }
  if (total === 0) return {};
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

// Shared with isolated HTTP probes so cancellation exercises the same transport
// and response lifecycle used by server.mjs, without loading a real model.
export async function serveEmbeddingRequest(req, res, { queue, embed, onUsed = () => {} }) {
  const controller = new AbortController();
  const disconnected = () => { if (!res.writableEnded) controller.abort(); };
  req.once("aborted", disconnected);
  res.once("close", disconnected);
  try {
    const body = await readBody(req, 1024 * 1024);
    if (typeof body.input !== "string" || body.input.length === 0) return sendJson(res, 400, { error: "input is required" });
    // Reject an input the context cannot hold, as a 400 naming the limit.
    //
    // Left to the model this surfaces as a 500, which reads as "the service is
    // broken" and makes a caller stop embedding anything at all. A 400 is a
    // statement about this one request, so the caller can skip that unit and
    // continue. Checked against a conservative bound -- bge-m3 costs about a token
    // per CJK character and per four latin ones, so the CJK count is the limit that
    // cannot be exceeded. 2048 = the -c/-b/-ub we spawn llama-server with.
    const maxChars = 2048;
    const cjk = (body.input.match(/[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff]/g) ?? []).length;
    if (cjk > maxChars) return sendJson(res, 400, {
      error: `input is longer than the usable context size (${cjk} CJK characters > ${maxChars} tokens)`,
    });
    const vector = await queue.run(async signal => {
      onUsed();
      try { return await embed(body.input, signal); }
      finally { onUsed(); }
    }, { priority: body.priority, signal: controller.signal });
    if (!controller.signal.aborted) sendJson(res, 200, { vector });
  } catch (error) {
    if (!controller.signal.aborted) sendJson(res, 503, {
      error: error instanceof Error ? error.message.split("\n")[0] : String(error),
    });
  } finally {
    req.removeListener("aborted", disconnected);
    res.removeListener("close", disconnected);
  }
}

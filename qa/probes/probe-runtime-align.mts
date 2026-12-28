// bun qa/probes/probe-runtime-align.mts   (also: node --import tsx ...)
import assert from "node:assert/strict";
import { once } from "node:events";
import { PassThrough } from "node:stream";
import { relayAlignStream, startRuntimeAlign } from "../../plugin/src/runtime-align.js";

const messages: string[] = [];
const log = (message: string) => { messages.push(message); };
const input = new PassThrough();
const finish = relayAlignStream(input, "stdout", log);
for (const byte of Buffer.from("推理引擎准备失败😀\r\n\n  \n下一行\n")) input.write(Buffer.from([byte]));
assert.deepEqual(messages, ["[align] 推理引擎准备失败😀", "[align] 下一行"]);
messages.length = 0;
const long = "中".repeat(8191) + "😀" + "文".repeat(100000);
input.write(Buffer.from(long));
assert.ok(messages.length > 10, "must flush before EOF");
input.emit("close");
finish();
assert.ok(messages.every(line => line.length <= 8192 + 8));
assert.equal(messages.map(line => line.slice(8)).join(""), long);
messages.length = 0;
const broken = new PassThrough();
relayAlignStream(broken, "stderr", log);
broken.write(Buffer.from("残缺中文").subarray(0, -1));
broken.emit("error", new Error("fixture"));
broken.emit("close");
assert.deepEqual(messages, ["[align] 残缺中�", "runtime align stderr error"]);

// Separate writes on both real pipes, with different incomplete UTF-8 sequences.
const script = `
  const out = Buffer.from('推理引擎准备失败\\r\\n尾行');
  const err = Buffer.from('🚧错误\\r\\n末尾');
  process.stdout.write(out.subarray(0, 4));
  process.stderr.write(err.subarray(0, 2));
  setTimeout(() => {
    process.stdout.write(out.subarray(4, out.indexOf(10)));
    process.stderr.write(err.subarray(2, err.indexOf(10)));
    setTimeout(() => {
      process.stdout.write(out.subarray(out.indexOf(10)));
      process.stderr.write(err.subarray(err.indexOf(10)));
    }, 80);
  }, 80);
`;
for (const code of [0, 1]) {
  messages.length = 0;
  const child = startRuntimeAlign("node", ["-e", script + `process.exitCode = ${code};`], log);
  assert.ok(child);
  const chunks = [0, 0];
  child.stdout.on("data", () => chunks[0]++);
  child.stderr.on("data", () => chunks[1]++);
  await once(child, "close");
  console.log({ code, chunks, messages });
  assert.ok(chunks.every(n => n >= 3), "both real pipes must exercise chunk boundaries");
  assert.equal(messages.shift(), "runtime align started (keep-latest, background)");
  assert.equal(messages.pop(), code ? "runtime align failed (exit 1)" : "runtime align finished");
  assert.deepEqual(messages.slice().sort(), ["[align] 推理引擎准备失败", "[align] 尾行", "[align] 🚧错误", "[align] 末尾"].sort());
}
for (const command of ["bad\0command", `${process.cwd()}/nonexistent-align-fixture-459e7.exe`]) {
  messages.length = 0;
  const child = startRuntimeAlign(command, [], log);
  if (child) await new Promise(resolve => child.once("close", resolve));
  assert.deepEqual(messages, ["runtime align spawn failed"]);
}
console.log(`PASS ${process.platform} ${process.versions.bun ?? process.version}`);

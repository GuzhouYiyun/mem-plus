import fs from "node:fs";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";

// LM Studio PersistentExtensionPackStateProvider +
// ExtensionPackAutoDeletionPostDownloadActionExecutor: five MRU versions per
// extension name, padded with newest local versions, swept after extraction.
// Adapter: llama.cpp families replace extension names; PID leases and a family
// lock replace LM's single-process index/deletion guard. See docs/port-plan.md.
export const RETAINED_RUNTIME_VERSIONS = 5;

function alive(pid) {
  if (!Number.isSafeInteger(pid) || pid < 1) return true;
  try { process.kill(pid, 0); return true; }
  catch (error) { return error.code !== "ESRCH"; }
}

export class RuntimeRetention {
  constructor(root, family, log = () => {}) {
    if (!/^(vulkan|cpu|cuda-[\d.]+)$/.test(family)) throw new Error("Invalid runtime family");
    this.root = root;
    this.family = family;
    this.log = log;
    this.meta = path.join(root, ".retention");
    fs.mkdirSync(this.meta, { recursive: true });
    this.pattern = new RegExp(`^llama-(b\\d+)-win-${family.replaceAll(".", "\\.")}-x64$`);
    this.historyFile = path.join(this.meta, `${family}.json`);
    this.lockFile = path.join(this.meta, `${family.startsWith("cuda-") ? "cuda" : family}.lock`);
  }

  async locked(action, { wait = true, signal } = {}) {
    const deadline = Date.now() + 600_000;
    for (;;) {
      signal?.throwIfAborted();
      try {
        const fd = fs.openSync(this.lockFile, "wx");
        try { fs.writeFileSync(fd, String(process.pid)); }
        finally { fs.closeSync(fd); }
        break;
      } catch (error) {
        if (error.code !== "EEXIST") throw error;
        try {
          const pid = Number(fs.readFileSync(this.lockFile, "utf8"));
          if (!alive(pid)) {
            // Serialize stale-lock recovery so two waiters cannot unlink a new
            // owner's lock after both observed the same dead PID.
            const reapFile = `${this.lockFile}.reap`;
            let reap;
            try {
              reap = fs.openSync(reapFile, "wx");
              const owner = Number(fs.readFileSync(this.lockFile, "utf8"));
              if (!alive(owner)) fs.rmSync(this.lockFile, { force: true });
            } finally {
              if (reap !== undefined) {
                fs.closeSync(reap);
                fs.rmSync(reapFile, { force: true });
              }
            }
            continue;
          }
        } catch (readError) { if (readError.code === "ENOENT") continue; }
        if (!wait || Date.now() >= deadline) {
          const busy = new Error(`Runtime preparation busy: ${this.family}`);
          busy.code = "RUNTIME_PREPARATION_BUSY";
          throw busy;
        }
        await delay(100, undefined, { signal }).catch(() => signal.throwIfAborted());
      }
    }
    try {
      signal?.throwIfAborted();
      return await action(signal);
    }
    finally { fs.rmSync(this.lockFile, { force: true }); }
  }

  // One lease per process/version. Persist child leases too: a manager crash
  // must not make a surviving llama-server eligible for recursive deletion.
  protect(dir, pid = process.pid) {
    const name = path.basename(dir);
    if (!this.pattern.test(name)) throw new Error("Invalid runtime lease path");
    const lease = path.join(this.meta, `${name}.${pid}.lease`);
    fs.writeFileSync(lease, String(pid));
    return () => fs.rmSync(lease, { force: true });
  }

  history() {
    try {
      const value = JSON.parse(fs.readFileSync(this.historyFile, "utf8"));
      if (!Array.isArray(value) || value.length > RETAINED_RUNTIME_VERSIONS ||
          value.some((tag) => typeof tag !== "string" || !/^b\d+$/.test(tag))) {
        throw new Error("Invalid runtime usage history");
      }
      return value;
    } catch (error) {
      if (error.code === "ENOENT") return [];
      throw error; // Corrupt state must never turn into permission to delete.
    }
  }

  recordUse(dir) {
    const match = this.pattern.exec(path.basename(dir));
    if (!match) throw new Error("Invalid runtime usage path");
    const tags = [match[1], ...this.history().filter((tag) => tag !== match[1])]
      .slice(0, RETAINED_RUNTIME_VERSIONS);
    const tmp = `${this.historyFile}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(tags) + "\n");
    fs.renameSync(tmp, this.historyFile);
  }

  sweep(currentDir, extraProtected = []) {
    const versions = fs.readdirSync(this.root, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && this.pattern.test(entry.name) &&
        fs.existsSync(path.join(this.root, entry.name, "llama-server.exe")))
      .map((entry) => ({ name: entry.name, tag: this.pattern.exec(entry.name)[1] }))
      .sort((a, b) => Number(b.tag.slice(1)) - Number(a.tag.slice(1)));
    const keepTags = new Set(this.history());
    for (const version of versions) {
      if (keepTags.size >= RETAINED_RUNTIME_VERSIONS) break;
      keepTags.add(version.tag);
    }
    const keepNames = new Set([path.basename(currentDir), ...extraProtected]);
    for (const entry of fs.readdirSync(this.meta)) {
      const match = /^(.*)\.(\d+)\.lease$/.exec(entry);
      if (!match || !this.pattern.test(match[1])) continue;
      if (alive(Number(match[2]))) keepNames.add(match[1]);
      else fs.rmSync(path.join(this.meta, entry), { force: true });
    }
    for (const version of versions) {
      if (keepTags.has(version.tag) || keepNames.has(version.name)) continue;
      try {
        fs.rmSync(path.join(this.root, version.name), { recursive: true });
        this.log(`runtime retention: removed ${version.name}`);
      } catch (error) { this.log(`runtime retention skip ${version.name}: ${error.message}`); }
    }
  }
}

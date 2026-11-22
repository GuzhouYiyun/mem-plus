#!/usr/bin/env node
// Audit the runtime import closure of the published `mem-plus` npm package.
//
// The OpenCode plugin entry (`index.ts`) pulls in vendored openclaw sources
// (`src/**`, `packages/**`, `extensions/**`) through relative imports and
// `openclaw/plugin-sdk/*` / `@openclaw/*` specifiers. Those internal
// specifiers resolve in development via `tsconfig.json` `paths` (the OpenCode
// loader honors them); they are NOT npm packages. A published tarball must
// therefore:
//   1. ship exactly the closure files (root `files` allowlist),
//   2. carry the external npm deps the closure needs in root `dependencies`,
//   3. regenerate `node_modules/openclaw` (alias) and
//      `node_modules/@openclaw/*` stub packages at install time.
//
// This script computes (1)+(2) and, with `--write`, rewrites
// `package.json` (`files` + `dependencies`) and
// `plugin/scripts/openclaw-alias-spec.json` (the list of @openclaw/* stubs
// that `link-openclaw-alias.mjs` materializes in postinstall).
//
// Usage:
//   node scripts/audit-npm-pack.mjs          # report
//   node scripts/audit-npm-pack.mjs --check  # report; exit 1 on drift (prepack)
//   node scripts/audit-npm-pack.mjs --write  # rewrite package.json + spec
//   node scripts/audit-npm-pack.mjs --runtime-only --missing-dynamic
//     # JSON inventory of missing lazy targets and source-level paths; no writes
//
// The closure is static (regex import scan); the tsx import smoke test after
// `npm pack` is the runtime proof.

import { readFileSync, readdirSync, existsSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const relPosix = (p) => path.relative(ROOT, p).split(path.sep).join("/");
const args = new Set(process.argv.slice(2));
const writeMode = args.has("--write");
const checkMode = args.has("--check");
const trace = args.has("--trace");
const runtimeOnly = args.has("--runtime-only");
const entrypointClosure = args.has("--entrypoint-closure");
const reportMissingDynamic = args.has("--missing-dynamic");
if (reportMissingDynamic && (writeMode || checkMode)) {
  throw new Error("--missing-dynamic is an inventory; do not combine it with --write or --check");
}

const rootPkg = JSON.parse(readFileSync(path.join(ROOT, "package.json"), "utf8"));
const pluginPkg = JSON.parse(readFileSync(path.join(ROOT, "plugin", "package.json"), "utf8"));
const tsconfig = JSON.parse(readFileSync(path.join(ROOT, "tsconfig.json"), "utf8"));
const pathsMap = tsconfig.compilerOptions?.paths ?? {};

// --- workspace manifests, for version lookups of external deps ----------------
const wsManifests = [];
for (const sub of ["packages", "extensions"]) {
  const dir = path.join(ROOT, sub);
  if (!existsSync(dir)) continue;
  for (const name of readdirSync(dir)) {
    const pj = path.join(dir, name, "package.json");
    if (existsSync(pj) && statSync(pj).isFile()) {
      const m = JSON.parse(readFileSync(pj, "utf8"));
      wsManifests.push({ name: m.name, dir: sub + "/" + name, deps: m.dependencies ?? {} });
    }
  }
}

// --- entry points --------------------------------------------------------------
// Everything shipped under plugin/ is loadable, so start the walk from all of
// it, plus the root entry files.
function walk(dir) {
  const out = [];
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) out.push(...walk(p));
    else if (/\.(ts|mts|js|mjs)$/.test(e.name) && !/\.(d\.ts|test\.ts)$/.test(e.name)) out.push(p);
  }
  return out;
}
const entries = runtimeOnly || entrypointClosure
  ? [path.join(ROOT, "index.ts")]
  : [
      path.join(ROOT, "index.ts"),
      ...(existsSync(path.join(ROOT, "bootstrap.ts")) ? [path.join(ROOT, "bootstrap.ts")] : []),
      ...walk(path.join(ROOT, "plugin", "src")),
      ...walk(path.join(ROOT, "plugin", "serve")),
      ...walk(path.join(ROOT, "plugin", "scripts")),
    ];

// --- import scanning -----------------------------------------------------------
// Precise scanning: strip comments first (string-literal aware), then match
// statement-anchored import/export/dynamic-import forms. JSDoc examples that
// look like `import { x } from "y"` are comments and must not count.
const unresolvable = []; // { file, spec, why }
// Type-only edges with no target in the tree. Reported, never gated: see the resolution
// site for why an erased edge cannot be a packaging hole.
const danglingTypeOnly = []; // { file, spec, why }

// Character-level scanner: walks the source once, tracking strings and
// comments so that import/export/require keywords are only recognized in
// statement code. JSDoc/template-literal examples look like imports but are
// skipped because their contents are inside a string or comment context.
// Not a full parser (regex literals containing `//` may confuse it);
// acceptable for import scanning.
function extractSpecs(code) {
  const found = []; // { spec, kind: import | export | dynamic }
  const n = code.length;
  let i = 0;

  const isIdent = (ch) => ch >= "a" && ch <= "z" || ch >= "A" && ch <= "Z" || ch >= "0" && ch <= "9" || ch === "_" || ch === "$";

  // Position p is at a statement start if the previous non-space char allows it.
  const stmtStart = (p) => {
    let j = p - 1;
    while (j >= 0 && (code[j] === " " || code[j] === "\t" || code[j] === "\n" || code[j] === "\r")) j--;
    if (j < 0) return true;
    const c = code[j];
    return c === ";" || c === "{" || c === "}" || c === "(" || c === ")" || c === "," || c === "!" || c === "&" || c === "|" || c === "?" || c === ":" || c === "=" || c === ">" || c === "\n";
  };

  // Returns index just past the string literal starting at i (opening quote).
  const pastString = (start) => {
    const q = code[start];
    let j = start + 1;
    while (j < n) {
      const d = code[j];
      if (d === "\\") {
        j += 2;
        continue;
      }
      j++;
      if (d === q) return j;
      if (d === "\n" && q !== "`") return j;
    }
    return j;
  };

  // Scan forward from j for a `from "spec"` clause (value or type). Returns
  // { spec, fromIndex, endIndex } or null when the statement has no from.
  const findFrom = (j) => {
    let k = j;
    while (k < n) {
      const c = code[k];
      if (c === '"' || c === "'" || c === "`") {
        const end = pastString(k);
        return { spec: code.slice(k + 1, end - 1 < n ? end - 1 : n + 1), qStart: k, end };
      }
      if (code.startsWith("from", k) && (k === 0 || !isIdent(code[k - 1])) && !isIdent(code[k + 4] ?? "")) {
        let m = k + 4;
        while (m < n && (code[m] === " " || code[m] === "\t")) m++;
        if (code[m] === '"' || code[m] === "'") {
          const end = pastString(m);
          return { spec: code.slice(m + 1, end - 1), qStart: m, end };
        }
      }
      if (c === ";" || (c === "\n" && code[k - 1] !== "\\")) {
        // statement ended without a from clause
        return null;
      }
      k++;
    }
    return null;
  };

  while (i < n) {
    const c = code[i];
    if (c === '"' || c === "'" || c === "`") {
      i = pastString(i) + 1;
      continue;
    }
    if (c === "/" && code[i + 1] === "/") {
      while (i < n && code[i] !== "\n") i++;
      continue;
    }
    if (c === "/" && code[i + 1] === "*") {
      i += 2;
      while (i < n && !(code[i] === "*" && code[i + 1] === "/")) i++;
      i += 2;
      continue;
    }

    // A keyword occurrence is only an import keyword if the char before it is
    // not an identifier char or `.` (rules out `obj.import` / `myImport`), and
    // the char after it is not an identifier char (rules out `imports`).
    const prev = i > 0 ? code[i - 1] : "";
    const nextCh = code[i + 6] ?? "";
    if (code.startsWith("import", i) && !isIdent(prev) && prev !== "." && !isIdent(nextCh)) {
      let j = i + 6;
      while (j < n && (code[j] === " " || code[j] === "\t" || code[j] === "\n" || code[j] === "\r")) j++;
      if (code[j] === ".") {
        // `import.meta` -- not an import statement; resume char-by-char scan
        i++;
        continue;
      }
      if (code[j] === "(") {
        // dynamic import("spec") [ , "name" ]
        let k = j + 1;
        while (k < n && (code[k] === " " || code[k] === "\t" || code[k] === "\n")) k++;
        if (code[k] === '"' || code[k] === "'") {
          // Skip `typeof import("x")`: a type query, erased at load time.
          let b = i - 1;
          while (b >= 0 && (code[b] === " " || code[b] === "\t" || code[b] === "\n")) b--;
          const isTypeQuery = b >= 5 && code.slice(b - 5, b + 1) === "typeof";
          if (!isTypeQuery) {
            const end = pastString(k);
            found.push({ spec: code.slice(k + 1, end - 1), kind: "dynamic", at: i });
          }
        }
        // advance to the closing paren (string-aware). pastString lands just
        // past the closing quote, so no extra step -- skipping the next char
        // would swallow the `)` that closes a bare `import("spec")` and the
        // depth count would run away to EOF.
        let depth = 1;
        k = j + 1;
        while (k < n && depth > 0) {
          const d = code[k];
          if (d === '"' || d === "'" || d === "`") k = pastString(k);
          else {
            if (d === "(") depth++;
            else if (d === ")") depth--;
            k++;
          }
        }
        i = k;
        continue;
      }
      if (code.startsWith("type", j) && !isIdent(code[j + 4] ?? "")) {
        // `import type ...` -- erased at runtime, but the tarball ships .ts
        // sources with no build step, so the target is still needed for the
        // types to resolve in an install. Follow it (kind "type" keeps it
        // distinguishable); skipping it shipped modules that import a file the
        // package did not contain.
        let k = j + 4;
        while (k < n && (code[k] === " " || code[k] === "\t")) k++;
        if (code[k] === "{") {
          // Consume the named clause first. findFrom stops at the first
          // newline, so a multi-line binding list would otherwise look like a
          // statement with no `from` clause and the spec would be lost.
          let depth = 0;
          let m = k;
          while (m < n) {
            const d = code[m];
            if (d === '"') {
              m = pastString(m);
              continue;
            }
            if (d === "{") depth++;
            else if (d === "}") {
              depth--;
              if (depth === 0) {
                m++;
                break;
              }
            }
            m++;
          }
          k = m;
        }
        const f = findFrom(k);
        found.push({ spec: f ? f.spec : null, kind: "type", at: i });
        i = f ? f.end + 1 : k;
        continue;
      }
      if (code[j] === '"' || code[j] === "'") {
        // side-effect import "spec"
        const end = pastString(j);
        found.push({ spec: code.slice(j + 1, end - 1), kind: "import" });
        i = end;
        continue;
      }
      if (code[j] === "{") {
        // named clause (possibly multi-line): consume to matching }.
        // pastString lands just past the closing quote -- stepping one
        // further would skip a `}` that directly closes `import { "a" }`.
        let depth = 0;
        let k = j;
        while (k < n) {
          const d = code[k];
          if (d === '"') {
            k = pastString(k);
            continue;
          }
          if (d === "{") depth++;
          else if (d === "}") {
            depth--;
            if (depth === 0) {
              k++;
              break;
            }
          }
          k++;
        }
        const f = findFrom(k);
        if (f) found.push({ spec: f.spec, kind: "import" });
        i = f ? f.end + 1 : k;
        continue;
      }
      // default / namespace clause: skip identifier or `* as ns`
      let k = j;
      while (k < n && (isIdent(code[k]) || code[k] === "*")) k++;
      while (k < n && (code[k] === " " || code[k] === "\t" || code[k] === "," || code[k] === "}" || code[k] === "{")) {
        if (code[k] === "{" ) {
          // trailing named clause
          let depth = 0;
          let m = k;
          while (m < n) {
            const d = code[m];
            if (d === "{") depth++;
            else if (d === "}") {
              depth--;
              if (depth === 0) {
                m++;
                break;
              }
            }
            m++;
          }
          k = m;
          break;
        }
        k++;
      }
      const f = findFrom(k);
      if (f) found.push({ spec: f.spec, kind: "import" });
      i = f ? f.end + 1 : k;
      continue;
    }

    if (code.startsWith("export", i) && !isIdent(prev) && prev !== "." && !isIdent(code[i + 6] ?? "")) {
      let j = i + 6;
      while (j < n && (code[j] === " " || code[j] === "\t" || code[j] === "\n")) j++;
      if (code.startsWith("type", j) && !isIdent(code[j + 4] ?? "")) {
        j += 4;
        while (j < n && (code[j] === " " || code[j] === "\t")) j++;
        if (code[j] === "{") {
          let depth = 0;
          let k = j;
          while (k < n) {
            const d = code[k];
            if (d === "{") depth++;
            else if (d === "}") {
              depth--;
              if (depth === 0) {
                k++;
                break;
              }
            }
            k++;
          }
          const f = findFrom(k);
          // type-only re-export: same reasoning as `import type` -- the file
          // has to ship for the exported types to resolve.
          if (f) found.push({ spec: f.spec, kind: "type" });
          i = f ? f.end + 1 : k;
        } else {
          i = j;
        }
        continue;
      }
      if (code[j] === "*") {
        // export * from "x" / export * as ns from "x"
        let k = j + 1;
        while (k < n && (isIdent(code[k]) || code[k] === " ")) k++;
        const f = findFrom(k);
        if (f) found.push({ spec: f.spec, kind: "export" });
        i = f ? f.end + 1 : k;
        continue;
      }
      if (code[j] === "{") {
        let depth = 0;
        let k = j;
        while (k < n) {
          const d = code[k];
          if (d === "{") depth++;
          else if (d === "}") {
            depth--;
            if (depth === 0) {
              k++;
              break;
            }
          }
          k++;
        }
        const f = findFrom(k);
        if (f) found.push({ spec: f.spec, kind: "export" });
        i = f ? f.end + 1 : k;
        continue;
      }
      // declaration export (export const/func/class/interface...) -- no from.
      i = j;
      continue;
    }

    if (code.startsWith("require", i) && !isIdent(prev) && prev !== "." && !isIdent(code[i + 7] ?? "")) {
      let j = i + 7;
      while (j < n && (code[j] === " " || code[j] === "\t")) j++;
      if (code[j] === "(") {
        let k = j + 1;
        while (k < n && (code[k] === " " || code[k] === "\t")) k++;
        if (code[k] === '"' || code[k] === "'") {
          const end = pastString(k);
          found.push({ spec: code.slice(k + 1, end - 1), kind: "require" });
        }
      }
      i = j;
      continue;
    }

    i++;
  }
  return found.filter((x) => x.spec !== null);
}

// Returns [{ spec, kind }] for one file.
function scan(file) {
  let raw;
  try {
    raw = readFileSync(file, "utf8");
  } catch {
    return [];
  }
  return extractSpecs(raw);
}

// --scan <relpath>: dump what the scanner sees in one file, then exit.
if (process.argv.includes("--scan")) {
  const rel = process.argv[process.argv.indexOf("--scan") + 1];
  const found = scan(path.join(ROOT, rel));
  console.log(`${rel}: ${found.length} specs`);
  for (const s of found) console.log(`  ${s.kind.padEnd(7)} ${s.spec}`);
  process.exit(0);
}

// --- resolution ----------------------------------------------------------------
function resolveRelative(baseDir, spec) {
  const base = path.resolve(baseDir, spec);
  let cands;
  if (spec.endsWith(".ts")) cands = [base];
  else if (spec.endsWith(".js")) cands = [base.slice(0, -3) + ".ts", base];
  else if (spec.endsWith(".mjs")) cands = [base];
  else if (spec.endsWith(".json")) cands = [base];
  else cands = [base + ".ts", base + ".js", base + ".mjs", path.join(base, "index.ts"), path.join(base, "index.js")];
  for (const c of cands) {
    if (existsSync(c) && statSync(c).isFile()) return c;
  }
  return null;
}

// tsconfig `paths` lookup: longest matching key wins; `*` is a suffix wildcard.
function tsconfigTarget(spec) {
  let bestKey = null;
  let bestLen = -1;
  for (const key of Object.keys(pathsMap)) {
    if (key.endsWith("*")) {
      const prefix = key.slice(0, -1);
      if (spec === key || spec.startsWith(prefix)) {
        if (key.length > bestLen) {
          bestKey = key;
          bestLen = key.length;
        }
      }
    } else if (key === spec && key.length > bestLen) {
      bestKey = key;
      bestLen = key.length;
    }
  }
  if (!bestKey) return null;
  const target = pathsMap[bestKey][0];
  const suffix = spec.slice(bestKey.length - (bestKey.endsWith("*") ? 1 : 0));
  const raw = target.replace("*", suffix);
  const abs = path.resolve(ROOT, raw);
  const cands = abs.endsWith(".ts") ? [abs, abs.slice(0, -3) + ".js"] : [abs, abs.slice(0, -3) + ".ts"];
  for (const c of cands) if (existsSync(c) && statSync(c).isFile()) return c;
  return null; // target missing on disk -> fall through to external
}

const externalName = (spec) =>
  spec.startsWith("@") ? spec.split("/").slice(0, 2).join("/") : spec.split("/")[0];

/**
 * `openclaw/*` and `@openclaw/*` specifiers resolve at runtime through the
 * generated alias packages (link-openclaw-alias.mjs writes one re-export file
 * per module), not through tsconfig paths alone. When the paths table has no
 * entry, read the alias file and follow its `export * from "<repo path>"`
 * target -- otherwise the spec was dropped without a record and its target
 * never entered the closure, so the tarball shipped code importing a file it
 * did not contain.
 */
function aliasTarget(spec) {
  const parts = spec.split("/").filter(Boolean);
  const base = path.join(ROOT, "node_modules", ...parts);
  for (const c of [base + ".ts", base + ".mts", path.join(base, "index.ts")]) {
    if (!existsSync(c) || !statSync(c).isFile()) continue;
    const m = readFileSync(c, "utf8").match(/export\s+\*\s+from\s+["']([^"']+)["']/);
    if (!m) continue;
    const abs = path.resolve(path.dirname(c), m[1]);
    if (existsSync(abs) && statSync(abs).isFile() && abs.startsWith(ROOT + path.sep)) return abs;
  }
  return null;
}

const closure = new Set(entries.filter(existsSync));
// First-discovery paths prove source reachability, not that a function is called.
// Spawned roots are separate: the table alone does not establish host dispatch.
const importParents = new Map([...closure].map((file) => [file, { root: "entry" }]));
const missingDynamic = [];
const missingEntries = entries.filter((e) => !existsSync(e));
if (missingEntries.length) unresolvable.push({ file: "-", spec: "", why: "missing entry " + missingEntries.map(relPosix).join(",") });

const externals = new Set(); // npm packages needed by the STATIC closure
const externalSources = new Map(); // external name -> [{ file, spec, kind, why }] (first few)
const dynamicExternals = new Set(); // only behind dynamic import() -- reported, not deps
const dynamicTargets = new Set(); // repo files only reachable via dynamic import()
const internalSpecs = new Map(); // @openclaw pkg name -> Set<resolved spec> (stub targets)
const warnings = [];

// Node builtins reachable without the `node:` prefix.
const BUILTINS = new Set(
  "assert async_hooks buffer child_process cluster console crypto dgram diagnostics_channel dns domain events fs http http2 https inspector module net os path perf_hooks process punycode querystring readline repl stream string_decoder sys timers tls trace_events tty url util vm worker_threads zlib".split(" "),
);

// --- spawned entrypoints: seed BEFORE the walk ------------------------------------
// A worker entrypoint is named by a string and spawned by path, so no import edge
// points at it and the scanner below cannot see it. Missing one loads cleanly, passes
// every gate, and then fails in a background task -- `state/openclaw-state.worker.ts`
// was absent for the whole trim (2026-10-04) and the symptom was one log line per
// dreaming round (`ENOENT ... openclaw-state.worker.ts`).
//
// Seeding has to happen *here*, before the queue is built. Adding to `closure` after
// the walk leaves the entrypoint's own imports unscanned, so the entrypoint ships and
// its dependencies do not -- which is how the first version of this pass managed to
// add 1 of the 7 files the fix actually needed.
const SPAWNED = new Map(); // entrypoint name -> resolved absolute path | null
const ENTRYPOINT_TABLE = path.join(ROOT, "src", "infra", "runtime-process-entrypoints.ts");
if (existsSync(ENTRYPOINT_TABLE)) {
  for (const m of readFileSync(ENTRYPOINT_TABLE, "utf8").matchAll(/(\w+):\s*runtimeProcessEntrypoint\(\s*"([^"]+)"/g)) {
    const [, name, spec] = m;
    // `foo.worker` is the dist name; in this source tree the same module is
    // `foo-worker.ts`. Upstream ships both spellings, so try both before giving up.
    const dir = path.dirname(spec);
    const stem = path.basename(spec).replace(/\.worker$/, "");
    const hit = [
      path.join(ROOT, "src", spec),
      path.join(ROOT, "src", dir, `${stem}-worker.ts`),
      path.join(ROOT, "src", `${spec}.ts`),
      path.join(ROOT, "src", spec, "index.ts"),
    ]
      .map((p) => (p.endsWith(".js") && !existsSync(p) ? p.slice(0, -3) + ".ts" : p))
      .find((p) => existsSync(p));
    SPAWNED.set(name, hit ?? null);
    if (hit && !closure.has(hit)) {
      closure.add(hit);
      importParents.set(hit, { root: "spawned", name });
    }
  }
}

const queue = [...closure];
while (queue.length) {
  const file = queue.shift();
  if (file.endsWith(".d.ts")) continue;
  for (const { spec, kind, at } of scan(file)) {
    if (spec.startsWith("node:") || spec.startsWith("bun:") || spec.startsWith("data:") || spec.startsWith("file:")) continue;

    // Type-only edges (`import type`, `export type ... from`). These are erased
    // at runtime, but the tarball ships .ts sources with no build step, so a
    // missing target means the shipped code references a file the package does
    // not contain. They are followed for our own code (plugin/, extensions/):
    // that is what the type-check gates read, and what a consumer resolving
    // mem-plus types needs. Vendored openclaw files are transpiled, never
    // type-checked, and chasing their type graph drags in entire unused
    // packages (agent-core, gateway-protocol, gateway-client, acp-core), so
    // their type-only edges stay out of the closure.
      if (kind === "type" && runtimeOnly) continue;
      if (kind === "type") {
      const owner = relPosix(file);
      if (!owner.startsWith("plugin/") && !owner.startsWith("extensions/")) continue;
    }

    // Dynamic imports. Two different questions, and they had been answered as one.
    //
    // Bare specifiers (`esbuild`, `file-type`, `koffi`) stay out of the
    // closure and stay out of dependencies: they are lazily required dev tooling, and
    // the mem-plus use case never reaches most of them.
    //
    // Relative specifiers used to be recorded and dropped, on the theory that a lazy
    // edge does not need its target shipped. That is wrong in a way only a run can
    // show. `src/state/openclaw-state.worker.ts` lazily imports
    // `../plugin-state/plugin-state.worker.js`; the package shipped the first file,
    // the audit said "no drift", every gate passed, and dreaming died at runtime with
    // ERR_MODULE_NOT_FOUND -- and then, once that was restored, moved to the next one.
    // Three layers deep is how it became clear this was a rule and not an accident.
    //
    // So a relative dynamic target that EXISTS in the tree now joins the closure.
    // The bound that keeps this cheap: only files already here are followed. That is
    // what separates it from following the edge upstream, which reaches
    // `gateway-run-argv.mjs` and 6467 files of trimmed-away CLI.
    if (kind === "dynamic") {
      const relative = spec.startsWith("./") || spec.startsWith("../");
      const nm = spec.startsWith("@")
        ? spec.split("/").slice(0, 2).join("/")
        : relative
          ? null
          : spec.split("/")[0];
      if (nm) {
        dynamicExternals.add(nm);
        continue;
      }
      if (!relative) continue;
      const target = resolveRelative(path.dirname(file), spec.replace(/\\/g, "/"));
      if (!target && reportMissingDynamic) {
        const line = readFileSync(file, "utf8").slice(0, at).split("\n").length;
        missingDynamic.push({ file, spec, line });
      }
      if (!target || !target.startsWith(ROOT + path.sep)) continue;
      if (!existsSync(target)) continue; // trimmed away upstream: nothing to ship
      dynamicTargets.add(relPosix(target));
      if (!closure.has(target)) {
        closure.add(target);
        importParents.set(target, { file, spec, kind });
        queue.push(target);
      }
      continue;
    }

    let target = null;
    let external = null;
    const recordExternal = (name, why) => {
      externals.add(name);
      if (!externalSources.has(name)) externalSources.set(name, []);
      const src = { file: relPosix(file), spec, kind, why };
      if (externalSources.get(name).length < 4) externalSources.get(name).push(src);
    };
    if (spec.startsWith("./") || spec.startsWith("../") || spec.startsWith(".\\")) {
      target = resolveRelative(path.dirname(file), spec.replace(/\\/g, "/"));
      if (!target) {
        // A type-only edge whose target does not exist is not a packaging hole: the
        // edge is erased before anything runs, so no consumer can reach it. It is still
        // reported -- a type that names nothing is a real defect in the source -- but it
        // is kept out of `unresolvable`, which is the list that gates the tarball, so one
        // dangling type cannot make `--check` permanently report drift that `--write`
        // cannot repair. `extensions/active-memory/types.ts` imports
        // `SessionTranscriptTargetParams` this way, and that module transitively names
        // openclaw's trimmed-away session runtime; `escalation.ts` loads and runs fine,
        // which is the property that matters here.
        if (kind === "type") {
          danglingTypeOnly.push({ file, spec, why: "type-only target not found" });
          continue;
        }
        unresolvable.push({ file, spec, why: "relative target not found" });
      }
      if (target && !target.startsWith(ROOT + path.sep)) {
        unresolvable.push({ file, spec, why: "escapes repo: " + target });
        target = null;
      }
    } else if (spec.startsWith("@openclaw/") || spec.startsWith("openclaw/")) {
      target = tsconfigTarget(spec) ?? aliasTarget(spec);
      if (target) {
        // Record the @openclaw/* ones for the postinstall stub generator.
        // The unscoped `openclaw/*` alias is already handled by the existing
        // link-openclaw-alias.mjs directory scan, no spec needed.
        if (spec.startsWith("@openclaw/")) {
          const raw = relPosix(target);
          const pkgDir = raw.split("/").slice(0, 2).join("/");
          const pkgJson = path.join(ROOT, pkgDir, "package.json");
          // The workspace manifests are not shipped in the tarball, so in a
          // trimmed checkout they are absent. Fall back to the directory name:
          // every internal package is `@openclaw/<dir>` (packages/ai ->
          // @openclaw/ai), which is exactly what the manifest declares. Guessing
          // wrong here would silently empty the stub list that postinstall
          // generates the packages from, so the name is never left unresolved.
          const pkgName = existsSync(pkgJson)
            ? JSON.parse(readFileSync(pkgJson, "utf8")).name
            : `@openclaw/${path.basename(pkgDir)}`;
          if (pkgName) {
            if (!internalSpecs.has(pkgName)) internalSpecs.set(pkgName, new Set());
            internalSpecs.get(pkgName).add(spec);
          } else warnings.push(`no package.json name for ${pkgDir} (spec ${spec})`);
        }
      } else if (spec.startsWith("openclaw/")) {
        // The unscoped `openclaw/*` is the vendored tree's own alias and is NOT an npm
        // package -- this file's header says so. Falling through to `externalName` used
        // to emit `"openclaw": "^<the local alias package's version>"` into
        // `dependencies`, a version that does not exist on the registry, so the tarball
        // installed nowhere at all. It was also self-reinforcing: `--write` merges root
        // `dependencies` forward on every run, so the bogus entry outlived every later
        // audit. Report it and stop.
        warnings.push(
          `unresolved ${spec} in ${relPosix(file)} -- no tsconfig path and no alias file for it. Not added to dependencies (openclaw/* is the vendored alias, not an npm package).`,
        );
      } else {
        // `@openclaw/<pkg>` splits two ways, and both were right to be here:
        //   - `@openclaw/fs-safe`, `@openclaw/proxyline` are published packages, so a
        //     subpath import (`@openclaw/fs-safe/atomic`, used by
        //     `src/plugin-sdk/security-runtime.ts`) must still resolve to that dep.
        //   - `@openclaw/<dir>` for a workspace dir (`ai`, `llm-core`, ...) is an
        //     internal stub package generated by link-openclaw-alias.mjs. One that fails
        //     to resolve is a missing alias file, not a missing dependency, so it must
        //     not invent a package on the registry.
        const pkg = externalName(spec);
        const isPublished = pkg in (rootPkg.dependencies ?? {}) || pkg in (pluginPkg.dependencies ?? {});
        if (isPublished) {
          external = pkg;
        } else {
          warnings.push(
            `unresolved ${spec} in ${relPosix(file)} -- an internal stub specifier with no alias file. Not added to dependencies (only @openclaw/fs-safe and @openclaw/proxyline are published).`,
          );
        }
      }
    } else if (spec.startsWith("@")) {
      external = externalName(spec);
    } else if (BUILTINS.has(spec)) {
      continue; // bare builtin
    } else if (/^[a-z]/.test(spec)) {
      external = externalName(spec);
    } else {
      unresolvable.push({ file, spec, why: "unclassified specifier" });
      continue;
    }
    if (target) {
      if (trace && (
        target.endsWith(`${path.sep}packages${path.sep}ai${path.sep}src${path.sep}index.ts`) ||
        target.endsWith(`${path.sep}packages${path.sep}agent-core${path.sep}src${path.sep}index.ts`) ||
        target.endsWith(`${path.sep}packages${path.sep}acp-core${path.sep}src${path.sep}index.ts`) ||
        target.endsWith("sqlite-wal.ts") ||
        target.endsWith("ai-transport-host.ts") ||
        target.endsWith("ai-transport-runtime-host.ts") ||
        target.endsWith("model-registry-runtime.ts") ||
        target.endsWith(`${path.sep}src${path.sep}acp${path.sep}runtime${path.sep}errors.ts`) ||
        target.endsWith(`${path.sep}src${path.sep}plugin-sdk${path.sep}agent-core.ts`)
      )) {
        console.error(`TRACE ${relPosix(file)} --${kind}--> ${relPosix(target)}  (spec ${spec})`);
      }
      if (!closure.has(target)) {
        if (target.includes(`${path.sep}__tests__${path.sep}`) || target.endsWith(".test.ts")) {
          warnings.push(`test file reached at runtime: ${relPosix(target)} (from ${relPosix(file)})`);
        }
        closure.add(target);
        importParents.set(target, { file, spec, kind });
        queue.push(target);
      }
    } else if (external) {
      recordExternal(external);
    }
  }
}

if (reportMissingDynamic) {
  const pathTo = (file) => {
    const edges = [];
    let current = file;
    let parent = importParents.get(current);
    while (parent?.file) {
      edges.push({ from: relPosix(parent.file), to: relPosix(current), kind: parent.kind, spec: parent.spec });
      current = parent.file;
      parent = importParents.get(current);
    }
    return { root: relPosix(current), rootKind: parent?.root, ...(parent?.name ? { worker: parent.name } : {}), edges: edges.reverse() };
  };
  console.log(JSON.stringify({
    coverage: "Literal relative dynamic import candidates from the existing source scanner. Paths describe module reachability, not executed calls. Inline import types may remain; nonliteral imports and unresolved static imports are not covered by this inventory. Missing spawned entries are unresolved catalog entries, not proof of host dispatch.",
    closureFiles: closure.size,
    missingDynamic: missingDynamic.map(({ file, spec, line }) => ({ file: relPosix(file), line, spec, ...pathTo(file) })),
    missingSpawned: [...SPAWNED].filter(([, target]) => target === null).map(([name]) => name),
  }, null, 2));
  process.exit(0);
}

// --- data-file pass --------------------------------------------------------------
// The import scanner only sees static import/export edges. Some closure files
// read data assets at module load via `new URL("./file.sql", import.meta.url)`
// (notably src/state/openclaw-{agent,state}-schema.ts). Those assets must ship
// next to their loader, so resolve them explicitly.
const CODE_FILE = /\.(ts|mts|cts|js|mjs|cjs|d\.tsx?|tsx)$/;
const newUrlRe = /new URL\(\s*["'`](\.{1,2}\/[^"'`\n]+)["'`]\s*,/g;
const dataFiles = [];
for (const file of [...closure]) {
  if (CODE_FILE.test(file)) {
    let text;
    try {
      text = readFileSync(file, "utf8");
    } catch {
      continue;
    }
    for (const m of text.matchAll(newUrlRe)) {
      const spec = m[1].replace(/\\/g, "/");
      if (spec.includes("$")) continue; // template-literal (dynamic) spec -- unresolvable
      let target = path.resolve(path.dirname(file), spec);
      if (spec.endsWith(".js") && !existsSync(target)) target = target.slice(0, -3) + ".ts";
      if (!target.startsWith(ROOT + path.sep)) {
        continue;
      }
      if (CODE_FILE.test(target)) continue; // code refs are handled by import scanning
      if (!existsSync(target)) {
        warnings.push(`data file referenced by closure file is missing: ${relPosix(target)} (from ${relPosix(file)}, spec ${spec})`);
        continue;
      }
      if (!closure.has(target)) {
        closure.add(target);
        dataFiles.push(relPosix(target));
      }
    }
  }
}
if (dataFiles.length) console.log(`data files added: ${dataFiles.join(", ")}`);

if (runtimeOnly || entrypointClosure) {
  const byTop = new Map();
  for (const file of closure) {
    const top = relPosix(file).split("/")[0];
    byTop.set(top, (byTop.get(top) ?? 0) + 1);
  }
  console.log(`${runtimeOnly ? "runtime" : "entrypoint"} closure: ${closure.size} files`);
  for (const [top, count] of [...byTop].sort((a, b) => b[1] - a[1])) {
    console.log(`  ${String(count).padStart(5)}  ${top}`);
  }
  console.log("runtime closure files:");
  for (const file of [...closure].map(relPosix).sort()) console.log(file);
  process.exit(unresolvable.length ? 1 : 0);
}

// --- path-spawned entrypoint report -----------------------------------------------
// The seeding happened before the walk; the *warning* has to wait until after it,
// because "reachable" means some closure file asks for the entrypoint by name.
//
// Scoped to reachable entrypoints on purpose. The table also lists ~40 workers for
// subsystems the 2026-10-04 trim deleted (gateway, cron/store, channel extensions);
// those are expected to be absent, and a warning that fires 40 times for the normal
// state is a warning nobody reads. Reachability is read from the closure, not from a
// hand-kept list, so it cannot go stale the way a list would.
if (SPAWNED.size) {
  const referenced = new Set();
  for (const file of [...closure]) {
    if (!CODE_FILE.test(file)) continue;
    let text;
    try {
      text = readFileSync(file, "utf8");
    } catch {
      continue;
    }
    for (const m of text.matchAll(/resolveRuntimeProcessEntrypointUrl\(\s*"(\w+)"/g)) referenced.add(m[1]);
    for (const m of text.matchAll(/registerSealedRuntimeProcessEntrypoint\(\s*"(\w+)"/g)) referenced.add(m[1]);
  }
  const unreachable = [...referenced].filter((n) => SPAWNED.get(n) === null);
  console.log(
    `entrypoint table: ${SPAWNED.size} entries, ${referenced.size} reachable from the closure, ` +
      `${SPAWNED.size - referenced.size} dormant, ${[...SPAWNED.values()].filter(Boolean).length} resolvable`,
  );
  for (const name of unreachable) {
    warnings.push(`spawned entrypoint is referenced but has no source file: ${name} -- the trim removed it or the table is stale`);
  }
}

// --- dependency assembly ---------------------------------------------------------
const mergedDeps = {};
const depNotes = {};
for (const [k, v] of Object.entries(rootPkg.dependencies ?? {})) {
  mergedDeps[k] = v;
  depNotes[k] = "root";
}
for (const [k, v] of Object.entries(pluginPkg.dependencies ?? {})) {
  if (k in mergedDeps) {
    if (mergedDeps[k] !== v) warnings.push(`dep conflict ${k}: root ${mergedDeps[k]} vs plugin ${v} (keeping root)`);
  } else {
    mergedDeps[k] = v;
    depNotes[k] = "plugin";
  }
}
// Optional dependencies are carried through, not promoted. This table is what
// keeps a future optional dep out of `dependencies` on every `--write`; the one
// that used to live here, `node-llama-cpp`, was removed on 2026-11-04 when the
// embedding service switched to spawning the official llama.cpp `llama-server`
// (see docs/port-plan.md). It pulled 667 MB of per-platform GPU binaries, which
// is why it had to stay optional while it existed.
//
// Without this table the loop below would find the package in `externals`, resolve a
// version, and write it straight back into `dependencies` -- undoing the split on
// every `--write`.
const optionalDeps = {};
for (const src of [rootPkg.optionalDependencies ?? {}, pluginPkg.optionalDependencies ?? {}]) {
  for (const [k, v] of Object.entries(src)) optionalDeps[k] = v;
}
for (const pkg of externals) {
  if (pkg in mergedDeps) continue;
  if (pkg in optionalDeps) {
    depNotes[pkg] = "optional";
    continue;
  }
  // is it a private workspace package that slipped through?
  const ws = wsManifests.find((m) => m.name === pkg);
  if (ws) {
    warnings.push(`${pkg} is a private workspace package (${ws.dir}) but resolved as external -- closure bug?`);
    continue;
  }
  let range = null;
  const wsDecl = wsManifests.find((m) => m.deps[pkg]);
  if (wsDecl) {
    range = wsDecl.deps[pkg];
    depNotes[pkg] = `${wsDecl.dir} declares ${range}`;
  } else {
    // fall back to the installed version
    const nmPj = path.join(ROOT, "node_modules", pkg, "package.json");
    if (existsSync(nmPj)) {
      range = "^" + JSON.parse(readFileSync(nmPj, "utf8")).version;
      depNotes[pkg] = "installed version, ^-pinned";
    }
  }
  if (!range) {
    warnings.push(`no version source for external dep ${pkg} -- add manually`);
    continue;
  }
  mergedDeps[pkg] = range;
}

// --- files allowlist -------------------------------------------------------------
// Fixed files (only those that exist), whole plugin dirs, and every closure
// file outside of plugin/.
//
// `tsconfig.json` is not optional decoration: bun (the runtime OpenCode loads
// plugins with) resolves `openclaw/plugin-sdk/*` and `@openclaw/*` through
// tsconfig `paths`, and npm >= 11 does not run a dependency's postinstall by
// default, so the generated `node_modules/openclaw` alias and the `@openclaw/*`
// stubs may be absent in a real install. Shipping the paths mapping is what
// makes the tarball load without them; without this file a fresh
// `npm i mem-plus-*.tgz` dies on the first `@openclaw/...` import.
//
// `web/dist` is the built memory-browser bundle that the plugin's web server
// (plugin/src/web/server.ts) hands out on 127.0.0.1:4747. It is a whole
// directory rather than a list of files, so it joins `pluginDirs`. A missing
// bundle counts as drift on purpose: a tarball without it installs fine and
// then has no page to serve, which is exactly the kind of breakage the audit
// exists to prevent. prepack builds it (see scripts/build-web.mjs).
//
// `THIRD_PARTY_NOTICES.md` is here for the same reason `LICENSE` is, and npm-packlist
// does not make that decision for us: it always includes README and LICENSE files under
// any name pattern, but nothing else. A vendored MIT copy has to carry its notices
// wherever the copy is installed from, and the README links to this file -- a package
// that ships the README and not this has a licence claim with no text behind it.
const fixedFiles = [
  "index.ts",
  "bootstrap.ts",
  "tsconfig.json",
  "LICENSE",
  "THIRD_PARTY_NOTICES.md",
  "README.md",
  "README_en.md",
  "plugin/package.json",
  "plugin/scripts/openclaw-alias-spec.json",
].filter((f) => existsSync(path.join(ROOT, f)));
const pluginDirs = ["plugin/src", "plugin/serve", "plugin/scripts", "web/dist"];
const closureFiles = [...closure]
  .filter((f) => !f.startsWith(path.join(ROOT, "plugin") + path.sep))
  .filter((f) => f !== path.join(ROOT, "index.ts") && f !== path.join(ROOT, "bootstrap.ts"))
  .map(relPosix)
  .sort();
const computedFiles = [...fixedFiles, ...pluginDirs, ...closureFiles].sort();

// --- alias spec ------------------------------------------------------------------
// node_modules/@openclaw/<pkg> stubs generated in postinstall (see
// plugin/scripts/link-openclaw-alias.mjs): a package.json whose exports map
// each subpath onto an in-stub re-export .ts file, which pulls the module
// from the shipped source tree. Values are relative to the stub dir.
const aliasSpec = {};
for (const [pkgName, specs] of internalSpecs) {
  const entries = {};
  for (const spec of specs) {
    const sub = spec.replace(pkgName, "").replace(/^\//, "");
    const target = tsconfigTarget(spec);
    if (!target) continue;
    // The re-export file lives in the stub dir (one level deeper for nested
    // subpaths), and the link script writes the relative `../` chain per file,
    // so record the source path relative to the package root only.
    entries[sub === "" ? "." : "/" + sub] = relPosix(target);
  }
  if (Object.keys(entries).length) aliasSpec[pkgName] = entries;
}

// --- report ----------------------------------------------------------------------
const currentFiles = new Set(rootPkg.files ?? []);
// A dependency counts as present whether it is required or optional, so moving one
// to `optionalDependencies` is not drift.
const currentDeps = new Set([
  ...Object.keys(rootPkg.dependencies ?? {}),
  ...Object.keys(rootPkg.optionalDependencies ?? {}),
]);
const missingFiles = computedFiles.filter((f) => !currentFiles.has(f));
const extraFiles = [...currentFiles].filter((f) => !computedFiles.includes(f));
const missingDeps = Object.keys(mergedDeps).filter((d) => !currentDeps.has(d));

console.log(`closure (static): ${closure.size} files (${closureFiles.length} outside plugin/)`);
console.log(`externals: ${[...externals].sort().join(", ") || "(none)"}`);
console.log(`dynamic-only externals (NOT deps): ${[...dynamicExternals].sort().join(", ") || "(none)"}`);
if (dynamicTargets.size) {
  // "shipped" is now accurate: a relative dynamic target that exists in the tree joins
  // the closure, because the tree file exists precisely so that branch can run.
  console.log(`dynamic import targets (${dynamicTargets.size}, shipped if present in the tree): ${[...dynamicTargets].slice(0, 12).join(", ")}`);
}
console.log(`internal stubs: ${Object.keys(aliasSpec).sort().join(", ") || "(none)"}`);
/** Key-order-independent comparison of two stub maps. */
function sortObjectDeep(value) {
  if (Array.isArray(value)) return value.map(sortObjectDeep);
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.keys(value)
        .sort()
        .map((k) => [k, sortObjectDeep(value[k])]),
    );
  }
  return value;
}
// The stub list is what postinstall materializes the `@openclaw/*` packages
// from, so a mismatch here is as breaking as a wrong `files` list: `--check` has
// to see it, or a `--write` run in a checkout whose workspace manifests are gone
// would quietly empty it.
const specRel = "plugin/scripts/openclaw-alias-spec.json";
const specOnDisk = existsSync(path.join(ROOT, specRel))
  ? (JSON.parse(readFileSync(path.join(ROOT, specRel), "utf8")).stubs ?? {})
  : null;
const specDrift = specOnDisk !== null && JSON.stringify(sortObjectDeep(specOnDisk)) !== JSON.stringify(sortObjectDeep(aliasSpec));
if (specDrift) {
  const onDiskNames = Object.keys(specOnDisk).sort();
  const computedNames = Object.keys(aliasSpec).sort();
  console.log(
    `alias spec drift: on disk [${onDiskNames.join(", ") || "none"}] vs computed [${computedNames.join(", ") || "none"}]`,
  );
}
const sourceless = [...externals].filter((e) => !externalSources.has(e));
if (sourceless.length) console.log(`externals with NO recorded source (scanner noise?): ${sourceless.join(", ")}`);
if (trace) {
  for (const [name, srcs] of externalSources) {
    if (!(name in mergedDeps)) {
      console.log(`external ${name} (not a dep) sources:`);
      for (const s of srcs) console.log(`  ${s.file}  spec=${s.spec}  kind=${s.kind}`);
    }
  }
}
if (missingFiles.length) console.log(`files not in package.json:\n  ${missingFiles.join("\n  ")}`);
if (extraFiles.length) console.log(`files in package.json not computed:\n  ${extraFiles.join("\n  ")}`);
if (missingDeps.length) console.log(`deps not in package.json:\n  ${missingDeps.map((d) => `  ${d} ${mergedDeps[d]} (${depNotes[d] ?? "?"})`).join("\n")}`);
if (unresolvable.length) {
  console.log("unresolvable imports:");
  for (const u of unresolvable.slice(0, 40)) console.log(`  ${relPosix(u.file)}  ${u.spec}  [${u.why}]`);
}
if (warnings.length) {
  console.log("warnings:");
  for (const w of warnings.slice(0, 40)) console.log("  " + w);
}
if (danglingTypeOnly.length) {
  // Not drift and not a gate: these edges are erased before anything runs. They are listed
  // so a type that names a file nobody has is visible rather than silent.
  console.log(`type-only imports with no target in the tree (${String(danglingTypeOnly.length)}, erased at runtime, not gated):`);
  for (const u of danglingTypeOnly.slice(0, 20)) console.log(`  ${relPosix(u.file)}  ${u.spec}`);
}

// --- write / check ----------------------------------------------------------------
if (writeMode) {
  const pkg = { ...rootPkg };
  // The spec is (re)generated below; on a first run it is not on disk yet and
  // therefore not in computedFiles -- make sure the manifest lists it either way.
  const specRel = "plugin/scripts/openclaw-alias-spec.json";
  pkg.files = computedFiles.includes(specRel) ? computedFiles : [...computedFiles, specRel].sort();
  pkg.dependencies = Object.fromEntries(Object.entries(mergedDeps).sort(([a], [b]) => a.localeCompare(b)));
// Optional deps are written too, so a manifest that declares one cannot lose it on a
// `--write`. Sorted like `dependencies` for the same reason: a stable diff.
if (Object.keys(optionalDeps).length) {
  pkg.optionalDependencies = Object.fromEntries(Object.entries(optionalDeps).sort(([a], [b]) => a.localeCompare(b)));
}
  writeFileSync(path.join(ROOT, "package.json"), JSON.stringify(pkg, null, 2) + "\n");
  const spec = {
    note: "Generated by scripts/audit-npm-pack.mjs --write. Do not edit by hand.",
    stubs: aliasSpec,
  };
  writeFileSync(path.join(ROOT, "plugin", "scripts", "openclaw-alias-spec.json"), JSON.stringify(spec, null, 2) + "\n");
  console.log("wrote package.json (files+dependencies) and plugin/scripts/openclaw-alias-spec.json");
}

// --- stale web bundle --------------------------------------------------------------
// `web/dist` ships as a directory, so the file-set comparison above cannot see
// inside it: a bundle built from older sources passes every check. It did on
// 2026-11-04 -- `flush.model` was removed from web/src/lib/config-schema.ts,
// prepack skipped the rebuild because web/dist/index.html existed, and 0.3.3
// installed a settings page that still offered the deleted field. mtime is the
// signal available without hashing build output, and it is enough: the bundle is
// older than its sources exactly when someone edited web/src after the last build.
function newestMtimeMs(target) {
  let newest = 0;
  const stack = [target];
  while (stack.length > 0) {
    const current = stack.pop();
    let info;
    try {
      info = statSync(current);
    } catch {
      continue; // an optional source that does not exist cannot be stale
    }
    if (info.isDirectory()) {
      for (const entry of readdirSync(current)) stack.push(path.join(current, entry));
    } else if (info.mtimeMs > newest) {
      newest = info.mtimeMs;
    }
  }
  return newest;
}
const webRoot = path.join(ROOT, "web");
const webBundle = path.join(webRoot, "dist", "index.html");
const webSourceMtime = Math.max(
  newestMtimeMs(path.join(webRoot, "src")),
  ...["index.html", "vite.config.ts", "package.json", "package-lock.json", "tsconfig.json", "tsconfig.app.json", "tsconfig.node.json"].map(
    (f) => newestMtimeMs(path.join(webRoot, f)),
  ),
);
const staleWebBundle =
  existsSync(webRoot) &&
  (!existsSync(webBundle) || webSourceMtime > statSync(webBundle).mtimeMs);
if (staleWebBundle) {
  console.log(
    existsSync(webBundle)
      ? "web/dist is older than web/src -- run `npm --prefix web run build` (prepack would rebuild it)"
      : "web/dist is missing -- run `npm --prefix web run build`",
  );
}

const drift =
  missingFiles.length || extraFiles.length || missingDeps.length || unresolvable.length || specDrift || staleWebBundle;
if (checkMode) {
  if (drift) {
    console.error("DRIFT detected (run: node scripts/audit-npm-pack.mjs --write)");
    process.exit(1);
  }
  console.log("no drift");
}

#!/usr/bin/env node
/**
 * Strip this machine's absolute build paths out of unpacked native binaries.
 *
 * Native addons compiled on this machine keep `__FILE__` strings and a CodeView
 * PDB path pointing at the developer's checkout. `strip --strip-debug` does not
 * remove them (they live in `.rdata` of a PE image, not in a COFF symbol table),
 * and there is no MSVC toolchain on this machine to rebuild with a path map.
 *
 * So the bytes are rewritten in place, keeping the length identical: the loader
 * and every section offset are untouched, and the only thing that changes is the
 * text a debugger would print. A path is only rewritten when it names *this*
 * machine (the current home directory or this checkout); vendored binaries that
 * carry their own publisher's build paths are left alone.
 *
 * Usage: node scripts/audio/scrub-native-build-paths.mjs --dist packages/desktop/dist
 */
import { readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import process from "node:process";

const NATIVE = /\.(node|dll|exe)$/i;
const NEUTRAL_PREFIX = "C:\\build\\";

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === "--dist") out.dist = argv[++i];
    else if (argv[i] === "--root") out.root = argv[++i];
  }
  return out;
}

/** Directories that belong to this machine and must not appear in a build. */
function machineRoots(root) {
  const roots = new Set();
  for (const value of [homedir(), root, process.cwd()]) {
    if (!value || value.length < 4) continue;
    roots.add(value.toLowerCase().replaceAll("/", "\\").replace(/\\+$/, ""));
  }
  return [...roots];
}

function findUnpackedDirs(distDir) {
  const found = [];
  const walk = (dir, depth) => {
    if (depth > 4) return;
    let names;
    try {
      names = readdirSync(dir);
    } catch {
      return;
    }
    for (const name of names) {
      if (name === "app.asar.unpacked") {
        found.push(join(dir, name));
        continue;
      }
      if (name === "node_modules" || name.startsWith(".")) continue;
      const full = join(dir, name);
      try {
        if (statSync(full).isDirectory()) walk(full, depth + 1);
      } catch {
        // Unreadable directory: nothing to scrub.
      }
    }
  };
  walk(distDir, 0);
  return found;
}

function nativeFiles(dir, out) {
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    let info;
    try {
      info = statSync(full);
    } catch {
      continue;
    }
    if (info.isDirectory()) nativeFiles(full, out);
    else if (NATIVE.test(name)) out.push(full);
  }
  return out;
}

/** A neutral filler of exactly `length` characters that still looks like a path. */
function filler(length) {
  if (length <= NEUTRAL_PREFIX.length) return "_".repeat(length);
  const pads = "x".repeat(length - NEUTRAL_PREFIX.length);
  return NEUTRAL_PREFIX + pads;
}

/**
 * Rewrite every absolute path in `buf` that names this machine. Returns the
 * number of paths rewritten; the caller writes the buffer when it is non-zero.
 */
function scrubBuffer(buf, roots, label, report) {
  let changed = 0;
  for (const encoding of ["latin1", "utf16le"]) {
    // A NUL terminates the string a path sits in. Replacing it with a newline
    // keeps every offset identical (one code unit for one) while stopping a
    // match from running into the next literal.
    const text = buf.toString(encoding).replaceAll("\u0000", "\n");
    // Absolute paths, latin1 and utf16 alike, in one pass.
    const pattern = /(?:[A-Za-z]:\\|\\\\)[^"'<>\r\n|]{3,200}/g;
    for (const match of text.matchAll(pattern)) {
      const value = match[0];
      const lowered = value.toLowerCase();
      if (!roots.some((root) => lowered.includes(root))) continue;
      // Keep the file name; rewrite everything before it.
      const lastSep = value.lastIndexOf("\\");
      if (lastSep <= 2) continue;
      const dirPart = value.slice(0, lastSep + 1);
      const replacement = filler(dirPart.length);
      // The match index is in characters; convert to bytes for this encoding.
      const charToByte = encoding === "utf16le" ? 2 : 1;
      const startByte = match.index * charToByte;
      const replacementBytes =
        encoding === "utf16le"
          ? Buffer.from(replacement, "utf16le")
          : Buffer.from(replacement, "latin1");
      if (replacementBytes.length !== dirPart.length * charToByte) continue;
      replacementBytes.copy(buf, startByte);
      changed += 1;
      report.push({ file: label, encoding, original: value.length, replaced: replacement.length });
    }
  }
  return changed;
}

/**
 * Scrub every unpacked native binary under `distDir`. Exported so the packaging
 * config can call it inside afterPack, before the installer archive is built;
 * the CLI entry point below exists for auditing a tree that was already built.
 */
export function scrubNativeBuildPaths({ distDir, root, log = console.log }) {
  const resolvedDist = resolve(distDir);
  const roots = machineRoots(resolve(root ?? "."));
  if (!roots.length) return { ok: false, reason: "no machine roots resolved", files: 0, paths: 0 };

  const dirs = findUnpackedDirs(resolvedDist);
  if (!dirs.length) return { ok: true, reason: `no app.asar.unpacked under ${resolvedDist}`, files: 0, paths: 0 };

  const report = [];
  let filesChanged = 0;
  for (const dir of dirs) {
    for (const file of nativeFiles(dir, [])) {
      const buf = readFileSync(file);
      const before = buf.length;
      const changed = scrubBuffer(buf, roots, file, report);
      if (!changed) continue;
      if (buf.length !== before) {
        return { ok: false, reason: `length changed in ${file}`, files: filesChanged, paths: report.length };
      }
      writeFileSync(file, buf);
      filesChanged += 1;
    }
  }

  if (report.length) {
    log(`[scrub-native] rewrote ${report.length} path(s) in ${filesChanged} file(s)`);
  }
  return { ok: true, reason: report.length ? "scrubbed" : "already clean", files: filesChanged, paths: report.length };
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  const root = resolve(args.root ?? ".");
  const distDir = resolve(args.dist ?? "packages/desktop/dist");
  const result = scrubNativeBuildPaths({ distDir, root });
  if (!result.ok) {
    console.error(`[scrub-native] ${result.reason}`);
    return 1;
  }
  if (!result.paths) console.log(`[scrub-native] ${result.reason}`);
  return 0;
}

// Only run the CLI when invoked directly. The packaging config imports this
// module and calls the function itself; an unconditional main() would scrub the
// wrong directory first and then exit the packaging process.
const invokedDirectly =
  process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (invokedDirectly) process.exit(main());

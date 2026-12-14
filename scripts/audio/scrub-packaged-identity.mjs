#!/usr/bin/env node
/**
 * Remove this machine's account name from the packaged `resources` tree.
 *
 * The privacy gate originally inspected `app.asar` only. electron-builder also
 * copies whole directory trees next to it (`router/`, `glm/`, `tools/`), and
 * the rebuilt installer carried the operator's account name 429 times in that
 * space -- a third-party Next.js build records its `outputFileTracingRoot`,
 * and a bundled skill keeps the launchers of the machine that installed it.
 *
 * The rewrite is length-preserving on purpose. Every one of these paths names
 * `C:\Users\<this machine>` and is therefore already invalid on any other
 * computer: the router resolves its fallback inside a try/catch, and the
 * launchers are rendered per install by the canonical installer. Replacing the
 * account token with an equally long neutral token cannot change behaviour
 * that worked, because on a different machine that path never resolved either.
 *
 * The router's Next output may have been built on an entirely different
 * machine. Its build-only profile prefix has an independent scrub below.
 */
import { readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import process from "node:process";
import {
  buildAccountPreFilterNeedles,
  findAccountPathByteOffsets,
} from "./scan-text.mjs";

/** Entries that have their own, stricter pass and must not be touched here. */
const DEDICATED = new Set(["app.asar", "app.asar.unpacked"]);

// Keep byte offsets stable even for non-ASCII UTF-8 names and nested JSON
// escapes. Restrict changes to the router's generated build references.
export function scrubRouterBuildRoots(buf) {
  if (!buf.includes("9router_WatchEdit")) return 0;
  const root = /[a-z]:[\\/]+Users[\\/]+([^\\/:*?"<>|\r\n]{1,255})(?=[\\/]+AppData[\\/]+Local[\\/]+9router_WatchEdit[\\/]+engine[\\/]+build\b)/gi;
  let count = 0;
  for (const match of buf.toString("latin1").matchAll(root)) {
    const start = match.index + match[0].search(/Users/i);
    buf.write("Build", start, "latin1");
    const end = match.index + match[0].length;
    buf.fill(0x78, end - match[1].length, end);
    count++;
  }
  return count;
}

/** A token of the same length keeps every offset valid. */
function neutralToken(accountName) {
  const fill = accountName.toLowerCase() === "x".repeat(accountName.length) ? "_" : "x";
  return fill.repeat(accountName.length);
}

/**
 * Collect distinct account names to scrub (explicit name plus homedir leaf if
 * a Windows account rename caused USERNAME and C:\Users\<dir> to differ).
 */
function resolveAccountNames(accountName, homeDir) {
  const names = [];
  const seen = new Set();
  for (const candidate of [accountName, homeDir ? homeDir.split(/[\\/]/).filter(Boolean).at(-1) : null]) {
    if (!candidate || candidate.length < 2) continue;
    const key = candidate.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    names.push(candidate);
  }
  return names;
}

/**
 * @param {{ resourcesDir: string, accountName: string | null, homeDir?: string | null, log?: (line: string) => void }} options
 * @returns {{ ok: boolean, reason?: string, files: number, tokens: number, touched: string[] }}
 */
export function scrubPackagedIdentity({
  resourcesDir,
  accountName,
  homeDir = undefined,
  log = console.log,
}) {
  const dir = resolve(resourcesDir);
  const resolvedHome = homeDir === undefined ? homedir() : homeDir;
  const targets = resolveAccountNames(accountName, homeDir === undefined ? resolvedHome : homeDir).map(
    (name) => ({
      name,
      needles: buildAccountPreFilterNeedles(name),
      // `x` is deliberate: a human reading the artifact should see that the value
      // was removed, not mistake it for a real name.
      latin1Token: Buffer.from(neutralToken(name), "latin1"),
      utf16Token: Buffer.from(neutralToken(name), "utf16le"),
    }),
  );
  const touched = [];
  let tokens = 0;
  const stack = [dir];
  while (stack.length) {
    const current = stack.pop();
    let entries;
    try {
      entries = readdirSync(current, { withFileTypes: true });
    } catch {
      return { ok: false, reason: `cannot read ${current}`, files: touched.length, tokens, touched };
    }
    for (const entry of entries) {
      const full = resolve(current, entry.name);
      if (current === dir && DEDICATED.has(entry.name)) continue;
      if (entry.isDirectory()) {
        stack.push(full);
        continue;
      }
      let info;
      try {
        info = statSync(full);
      } catch {
        return { ok: false, reason: `cannot stat ${full}`, files: touched.length, tokens, touched };
      }
      if (!info.isFile() || info.size > 64 * 1024 * 1024) continue;

      const buf = readFileSync(full);
      const before = buf.length;
      const relativePath = full.slice(dir.length + 1).replaceAll("\\", "/");
      let fileTokens = relativePath.startsWith("router/9router/app/") ? scrubRouterBuildRoots(buf) : 0;
      for (const target of targets) {
        const { latin1: latinOffsets, utf16le: utf16Offsets } = findAccountPathByteOffsets(
          buf,
          target.name,
          { homeDir: resolvedHome, needles: target.needles },
        );
        if (latinOffsets.length === 0 && utf16Offsets.length === 0) continue;
        for (const at of latinOffsets) target.latin1Token.copy(buf, at);
        for (const at of utf16Offsets) target.utf16Token.copy(buf, at);
        fileTokens += latinOffsets.length + utf16Offsets.length;
      }
      if (fileTokens === 0) continue;
      if (buf.length !== before) {
        return { ok: false, reason: `length changed in ${full}`, files: touched.length, tokens, touched };
      }
      writeFileSync(full, buf);
      tokens += fileTokens;
      touched.push(relativePath);
    }
  }

  log(`scrubbed account name from ${touched.length} packaged resource file(s), ${tokens} occurrence(s)`);
  return { ok: true, files: touched.length, tokens, touched };
}

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === "--resources") out.resources = argv[++i];
    else if (argv[i] === "--account") out.account = argv[++i];
  }
  return out;
}

const invokedDirectly =
  process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (invokedDirectly) {
  const args = parseArgs(process.argv.slice(2));
  if (!args.resources) {
    console.error("usage: node scrub-packaged-identity.mjs --resources <dir> [--account <name>]");
    process.exit(2);
  }
  const result = scrubPackagedIdentity({
    resourcesDir: args.resources,
    accountName: args.account ?? process.env.USERNAME ?? process.env.USER ?? null,
  });
  if (!result.ok) {
    console.error(`FAIL ${result.reason}`);
    process.exit(1);
  }
  process.exit(0);
}

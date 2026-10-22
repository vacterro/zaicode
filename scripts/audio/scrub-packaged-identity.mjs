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
 * Only the account token is rewritten, in both encodings a path can appear in.
 * Separators and directory names stay, so the bytes still look like the kind
 * of path they were.
 */
import { readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import process from "node:process";

/** Entries that have their own, stricter pass and must not be touched here. */
const DEDICATED = new Set(["app.asar", "app.asar.unpacked"]);

/** A token of the same length keeps every offset valid. */
function neutralToken(length) {
  return "x".repeat(length);
}

/**
 * Every byte offset where `needle` starts, for one encoding.
 *
 * Reads the ORIGINAL buffer. The two encodings are resolved independently and
 * applied together, because rewriting one first would move the bytes the other
 * is still looking for.
 */
function offsetsOf(buf, needle, encoding) {
  const charToByte = encoding === "utf16le" ? 2 : 1;
  const haystack = buf.toString(encoding).toLowerCase();
  const lowered = needle.toLowerCase();
  const offsets = [];
  let at = haystack.indexOf(lowered);
  while (at >= 0) {
    offsets.push(at * charToByte);
    at = haystack.indexOf(lowered, at + lowered.length);
  }
  return offsets;
}

/**
 * @param {{ resourcesDir: string, accountName: string | null, log?: (line: string) => void }} options
 * @returns {{ ok: boolean, reason?: string, files: number, tokens: number, touched: string[] }}
 */
export function scrubPackagedIdentity({ resourcesDir, accountName, log = console.log }) {
  const dir = resolve(resourcesDir);
  if (!accountName || accountName.length < 3) {
    return { ok: true, reason: "no account name resolved", files: 0, tokens: 0, touched: [] };
  }

  // `x` is deliberate: a human reading the artifact should see that the value
  // was removed, not mistake it for a real name.
  const latin1Token = Buffer.from(neutralToken(accountName.length), "latin1");
  const utf16Token = Buffer.from(neutralToken(accountName.length), "utf16le");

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
      const latinOffsets = offsetsOf(buf, accountName, "latin1");
      const utf16Offsets = offsetsOf(buf, accountName, "utf16le");
      if (latinOffsets.length === 0 && utf16Offsets.length === 0) continue;

      for (const at of latinOffsets) latin1Token.copy(buf, at);
      for (const at of utf16Offsets) utf16Token.copy(buf, at);
      if (buf.length !== before) {
        return { ok: false, reason: `length changed in ${full}`, files: touched.length, tokens, touched };
      }
      writeFileSync(full, buf);
      tokens += latinOffsets.length + utf16Offsets.length;
      touched.push(full.slice(dir.length + 1).replaceAll("\\", "/"));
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

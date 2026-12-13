#!/usr/bin/env node
/**
 * Scan `app.asar.unpacked` for this machine's identity.
 *
 * The asar-only scan had a blind spot exactly where the last leak survived:
 * `app.asar.unpacked` holds the compiled native addons, and their `__FILE__`
 * strings and CodeView records embed the building machine's absolute paths.
 * Those bytes are not JavaScript, not text, and not covered by the source
 * check, so they are scanned here by the signal that cannot be a false
 * positive -- the machine's own account name, in both encodings a PE image uses.
 *
 * A file that cannot be read is a finding, never a silent skip: an inspector
 * that cannot inspect has proved nothing.
 */
import { readdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { buildAccountPreFilterNeedles, hasAccountPathLeak } from "./scan-text.mjs";

/** Normalise paths for substring comparison: lowercase, backslashes, no trailing separator. */
export function normaliseRoots(values) {
  const roots = new Set();
  for (const value of values) {
    if (!value || value.length < 4) continue;
    roots.add(value.toLowerCase().replaceAll("/", "\\").replace(/\\+$/, ""));
  }
  return [...roots];
}

/**
 * @param {string} unpackedDir absolute path to app.asar.unpacked
 * @param {{ accountName: string | null, roots: string[], redact: (s: string) => string }} context
 * @returns {Array<{ kind: string, document: string, sample?: string }>}
 */
export function scanUnpackedDir(unpackedDir, context) {
  const findings = [];
  const { accountName, roots, redact } = context;
  const accountNeedles = buildAccountPreFilterNeedles(accountName);
  const stack = [unpackedDir];
  while (stack.length) {
    const current = stack.pop();
    let entries;
    try {
      entries = readdirSync(current, { withFileTypes: true });
    } catch {
      findings.push({ kind: "UNREADABLE_PAYLOAD_DIR", document: current });
      continue;
    }
    for (const entry of entries) {
      const full = resolve(current, entry.name);
      if (entry.isDirectory()) {
        stack.push(full);
        continue;
      }
      const relative = full.slice(unpackedDir.length + 1).replaceAll("\\", "/");
      let buf;
      try {
        buf = readFileSync(full);
      } catch {
        findings.push({ kind: "UNREADABLE_PAYLOAD_FILE", document: relative });
        continue;
      }
      if (accountName && hasAccountPathLeak(buf, accountName, { needles: accountNeedles })) {
        findings.push({ kind: "MACHINE_ACCOUNT_IN_PAYLOAD", document: relative });
        continue;
      }
      // A NUL in a binary terminates the string it sits in; treating it as a
      // line break keeps a path match from bleeding into the next literal.
      const text = buf.toString("latin1").toLowerCase().replaceAll("\u0000", "\n");
      for (const root of roots) {
        const at = text.indexOf(root);
        if (at < 0) continue;
        const tail = text.slice(at).split(/["',;\r\n]/)[0];
        findings.push({ kind: "OPERATOR_HOME_PATH", document: relative, sample: redact(tail) });
        break;
      }
    }
  }
  return findings;
}

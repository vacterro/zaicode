/**
 * Scan a packaged resources tree for this machine's identity.
 *
 * The gate originally answered "is app.asar clean", which is not the same
 * question as "is the payload clean". electron-builder also copies whole
 * directory trees into `resources/` (`router/`, `glm/`, `tools/`), and those
 * bytes never enter the asar. The rebuilt installer carried the operator's
 * account name 429 times in exactly that space: a third-party Next.js build
 * records its `outputFileTracingRoot`, and a bundled skill keeps the
 * launchers of the machine that installed it.
 *
 * Precision: only two signals are applied here, and both name *this* machine,
 * so neither can fire on a legitimate vendored file:
 *
 *   - the account name, in latin1 and utf16le, in any file of any type;
 *   - the absolute home directory or checkout path this build ran from.
 *
 * The generic path shapes stay in the artifact rules, where they read
 * first-party text only.
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { resolve } from "node:path";
import { buildAccountPreFilterNeedles, hasAccountPathLeak } from "./scan-text.mjs";

/** Files the asar scan already covers; walking them again only duplicates findings. */
const ASAR_OWNED = new Set(["app.asar", "app.asar.unpacked"]);

/**
 * @param {string} resourcesDir absolute path to the packaged `resources` directory
 * @param {{ accountName: string | null, roots: string[], redact: (s: string) => string }} context
 * @returns {Array<{ kind: string, document: string, sample?: string }>}
 */
export function scanResourcesTree(resourcesDir, context) {
  const findings = [];
  const { accountName, roots, redact } = context;
  const accountNeedles = buildAccountPreFilterNeedles(accountName);
  const stack = [resourcesDir];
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
        if (current === resourcesDir && ASAR_OWNED.has(entry.name)) continue;
        stack.push(full);
        continue;
      }
      if (current === resourcesDir && ASAR_OWNED.has(entry.name)) continue;
      const relative = full.slice(resourcesDir.length + 1).replaceAll("\\", "/");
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
      // A NUL terminates the string a path sits in; treating it as a newline
      // keeps a match from bleeding into the next literal in a binary.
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

/** True when `dir` is a directory, without throwing on a missing path. */
export function isDirectory(dir) {
  try {
    return statSync(dir).isDirectory();
  } catch {
    return false;
  }
}

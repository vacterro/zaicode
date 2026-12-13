#!/usr/bin/env node
/**
 * Inspect a built payload (app.asar plus app.asar.unpacked) for this machine's
 * identity. Split out of verify-private-data.mjs so each half stays readable:
 * this file answers "what is in the artifact", the parent answers "what is in
 * the tracked defaults document".
 *
 * The published 3.14.0 installer carried the developer's profile name, avatar,
 * absolute workspace paths and account inventory. A source-only check cannot
 * see that, because the renderer inlines the defaults JSON into its chunks and
 * escapes it in the process -- so the payload is the unit of acceptance.
 *
 * Precision is part of the contract. The first version reported 951 findings
 * against a real payload, almost all of them minified third-party code, and a
 * gate that reports those is a gate people learn to ignore. So:
 *
 *   - vendored `node_modules/` entries are never path-scanned; they contain
 *     example paths by design and say nothing about this build;
 *   - `C:\Program Files`, `C:\ProgramData`, `C:\Windows` and the documented
 *     `/Users/name`, `/home/web_user` placeholders are product code, not
 *     identity;
 *   - what remains is exactly what the defect looked like: another drive's
 *     developer tree, a real user-profile path, a shipped avatar, a person's
 *     name in the shipped profile, and populated account/meter inventories.
 */
import { createHash } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname, resolve } from "node:path";
import {
  buildAccountPreFilterNeedles,
  hasAccountPathLeak,
  machineAccountName,
  MACHINE_ROOTS,
  redact,
  scanMachineRoots,
  scanText,
  unescapeLayers,
} from "./scan-text.mjs";
import { normaliseRoots, scanUnpackedDir } from "./scan-unpacked-payload.mjs";
import { isDirectory, scanResourcesTree } from "./scan-resources-tree.mjs";

/**
 * Path shapes that identify one machine or one person inside the payload.
 *
 * A Windows path under C:\Program Files or C:\ProgramData is where the product
 * legitimately looks for Docker, Git and the SAI tool chain. A drive letter
 * other than C:, or a C:\Users\<name> that is not a Windows built-in, is a
 * developer machine -- which is precisely what shipped.
 *
 * UNC is not an artifact rule. On-disk bundle bytes are full of minified regex
 * escapes (`\\_a`, `\\WQ`) that look exactly like a share path; the only place a
 * real share path can legitimately appear is the settings document, and the
 * source rule and the embedded-document check already cover that.
 */
const ARTIFACT_PATTERNS = [
  {
    kind: "OPERATOR_HOME_PATH",
    re: /[A-Za-z]:\\Users\\(?!(?:Public|Default|Default User|All Users|WDAGUtilityAccount)\b)[A-Za-z0-9_.$-]{2,}[^"',;\r\n]{2,}/gi,
  },
  {
    // `(?i:\bvalues\b)` in bundled regex source reads as drive `i:` plus two
    // segments. A real path never starts right after an opening paren.
    kind: "FOREIGN_DRIVE_PATH",
    re: /(?<!\()[D-Zd-z]:\\(?:[A-Za-z0-9_. -]{2,}\\){1,}[A-Za-z0-9_. -]{2,}/g,
  },
];

/** Text-like extensions. Anything else is scanned as bytes for the account name. */
const TEXTISH = /\.(m?js|cjs|json|html|css|txt|md|yml|yaml|xml|sh|ps1|cmd|bat|ini|cfg|conf|log)$/i;

export function asarFromDist(distDir) {
  const roots = [
    resolve(distDir, "resources/app.asar"),
    resolve(distDir, "win-unpacked/resources/app.asar"),
    resolve(distDir, "linux-unpacked/resources/app.asar"),
  ];
  for (const candidate of roots) {
    try {
      if (statSync(candidate).isFile()) return candidate;
    } catch {
      // Try the next layout.
    }
  }
  throw new Error(`no app.asar under ${resolve(distDir)}`);
}

function parseAsar(asarPath) {
  const raw = readFileSync(asarPath);
  if (raw.length < 16) throw new Error(`asar too small: ${asarPath}`);
  const headerSize = raw.readUInt32LE(12);
  const header = JSON.parse(raw.subarray(16, 16 + headerSize).toString("utf8"));
  const dataStart = 8 + raw.readUInt32LE(4);
  return { raw, header, dataStart };
}

function walkHeader(node, prefix, out) {
  for (const [name, entry] of Object.entries(node.files ?? {})) {
    const rel = `${prefix}${name}`;
    if (entry.files) {
      walkHeader(entry, `${rel}/`, out);
      continue;
    }
    if (entry.unpacked) {
      out.push({ path: rel, unpacked: true, size: entry.size });
      continue;
    }
    if (entry.offset === undefined || entry.size === undefined) continue;
    out.push({ path: rel, offset: Number(entry.offset), size: Number(entry.size) });
  }
}

/**
 * Native modules ship compiler intermediates that record the building machine's
 * absolute paths. They are not source, not text, and not needed at runtime, but
 * they are inside `node_modules/` and a path scan of vendored code deliberately
 * skips those entries. The machine's own user name is the one value that must
 * never appear anywhere in a payload, so it is checked in every entry,
 * including binaries, and the check does not depend on the text patterns.
 */
function scanMachineName(raw, file, dataStart, findings, accountContext) {
  if (!accountContext.name) return;
  const slice = raw.subarray(dataStart + file.offset, dataStart + file.offset + file.size);
  if (hasAccountPathLeak(slice, accountContext.name, { needles: accountContext.needles })) {
    findings.push({ kind: "MACHINE_ACCOUNT_IN_PAYLOAD", document: file.path });
  }
}

/**
 * Inspect every entry in the asar. A real operator path inside the payload is
 * the failure this gate exists for; the source check cannot see it because the
 * bundler inlines JSON into the renderer chunks.
 */
export function checkArtifact(distDir) {
  const asarPath = asarFromDist(distDir);
  const { raw, header, dataStart } = parseAsar(asarPath);
  const files = [];
  walkHeader(header, "", files);
  const findings = [];
  const accountName = machineAccountName();
  const accountContext = {
    name: accountName,
    needles: buildAccountPreFilterNeedles(accountName),
  };
  let scanned = 0;
  for (const file of files) {
    if (file.unpacked) continue;
    // The machine name is checked in every entry, text or binary: compiler
    // intermediates and source maps carry it and are exactly what a text-only
    // scan misses.
    scanMachineName(raw, file, dataStart, findings, accountContext);
    if (!TEXTISH.test(file.path)) continue;
    const start = dataStart + file.offset;
    const text = raw.subarray(start, start + file.size).toString("latin1");
    scanned += 1;
    // Vendored code carries example paths by design. Scanning it produces
    // hundreds of findings that are not evidence about this build. The canaries
    // still apply: no real dependency contains them.
    if (file.path.startsWith("node_modules/")) {
      for (const finding of scanText(text, file.path, [])) findings.push(finding);
      continue;
    }
    for (const finding of scanText(text, file.path, ARTIFACT_PATTERNS)) findings.push(finding);
    for (const finding of scanMachineRoots(text, file.path)) findings.push(finding);
  }
  findings.push(...checkEmbeddedSettingsDocuments(raw, files, dataStart));
  findings.push(...checkUnpackedSiblings(asarPath));
  findings.push(...checkExtraResources(asarPath));
  return {
    artifact: resolve(asarPath),
    artifact_size: statSync(asarPath).size,
    artifact_sha256: createHash("sha256").update(raw).digest("hex"),
    files_scanned: scanned,
    findings,
  };
}

/**
 * `app.asar.unpacked` holds native binaries next to the asar. They are part of
 * the installed payload and were the last place this machine's build paths
 * survived; see scan-unpacked-payload.mjs for why they need their own pass.
 */
function checkUnpackedSiblings(asarPath) {
  const dir = resolve(dirname(asarPath), "app.asar.unpacked");
  if (!existsSync(dir)) return [];
  return scanUnpackedDir(dir, {
    accountName: machineAccountName(),
    roots: normaliseRoots(MACHINE_ROOTS),
    redact,
  });
}

/**
 * Everything else in the packaged `resources` directory.
 *
 * electron-builder copies whole trees next to the asar (`router/`, `glm/`,
 * `tools/`), and those bytes are part of the installed payload while never
 * being part of the asar. Scanning only the asar is what let this class of
 * leak survive a gate that otherwise reported PASS.
 */
function checkExtraResources(asarPath) {
  const dir = dirname(asarPath);
  if (!isDirectory(dir)) return [];
  return scanResourcesTree(dir, {
    accountName: machineAccountName(),
    roots: normaliseRoots(MACHINE_ROOTS),
    redact,
  });
}

/**
 * The renderer imports the defaults JSON, so it lands inside a JS chunk as a
 * template literal: `settings:JSON.parse(\`{"zaicode-profiles":"{\\"profiles\\":...}"}\`)`.
 * One level of escaping therefore sits between the bytes on disk and what the
 * app parses, and a regex written against clean JSON never matches. Unescape
 * first, then apply the structural rules the source check applies -- otherwise
 * "the source file was clean when the build ran" is the only thing standing
 * between a stale dist and a contaminated installer.
 *
 * The payload is not valid JSON after unescaping (the families are strings
 * inside strings), so this reads a bounded window around the profile array
 * instead of parsing. The window is anchored on the product's own marker plus
 * the settings anchor, which keeps it away from unrelated app code.
 */
function checkEmbeddedSettingsDocuments(raw, files, dataStart) {
  const findings = [];
  const marker = '"zaicode-profiles"';
  const anchor = "settings:JSON.parse(";
  for (const file of files) {
    if (file.unpacked) continue;
    if (!/\.(m?js|cjs|json)$/i.test(file.path)) continue;
    const text = raw
      .subarray(dataStart + file.offset, dataStart + file.offset + file.size)
      .toString("latin1");
    // The outer settings key survives unescaped at every layer, so the raw view
    // also contains the marker while its family payload is still escaped. Every
    // layer that carries the marker is inspected, deepest included, or the
    // structural rules only ever see the escaped text and match nothing.
    const seen = new Set();
    for (const view of unescapeLayers(text)) {
      const markerAt = view.indexOf(marker);
      if (markerAt < 0) continue;
      const anchorAt = view.lastIndexOf(anchor, markerAt);
      // No anchor means the document got there some other way; still inspect it.
      const from = anchorAt < 0 ? Math.max(0, markerAt - 4096) : anchorAt;
      const window = view.slice(from, markerAt + 65536);

      if (window.includes("data:image/") && !seen.has("avatar")) {
        seen.add("avatar");
        findings.push({ kind: "SHIPPED_AVATAR", document: file.path });
      }
      for (const match of window.matchAll(/"id"\s*:\s*"[^"]*"\s*,\s*"name"\s*:\s*"([^"]{1,64})"/g)) {
        const name = match[1];
        if (name === "Profile" || name === "Default") continue;
        const sample = redact(name);
        const key = `name:${sample}`;
        if (seen.has(key)) continue;
        seen.add(key);
        findings.push({ kind: "SHIPPED_PROFILE_NAME", document: file.path, sample });
      }
      // Only high-signal, app-specific inventory fields: a populated array is a
      // list of the developer's real accounts or hidden meter keys.
      for (const field of ["accountOrder", "meterHidden"]) {
        const key = `field:${field}`;
        if (seen.has(key)) continue;
        if (new RegExp(`"${field}"\\s*:\\s*\\[\\s*"`).test(window)) {
          seen.add(key);
          findings.push({ kind: "OPERATOR_IDENTITY_FIELD", document: file.path, field });
        }
      }
    }
  }
  return findings;
}

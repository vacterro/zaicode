#!/usr/bin/env node
/**
 * Inspect what a built ZAICODE actually contains, not what the source tree says.
 *
 * `verify-fallback-sounds.mjs` answers the source question: what audio exists in
 * this repository, and is each file named in the allowlist? That question was
 * green while a published installer carried 1258 third-party WAVs, because the
 * installer is built from `app.asar`, and an asar is assembled by electron-builder
 * from resolved module trees, not from the repository file listing. Nothing
 * compared the two.
 *
 * This script closes that gap. It parses `resources/app.asar` directly, hashes
 * every audio entry, and requires:
 *
 *   1. every audio entry to be byte-identical to a file under
 *      `packages/ui/src/assets/fastprompter-sounds/` or to a sanctioned file in
 *      `ALLOWED_ELSEWHERE`,
 *   2. that file to be named in the allowlist,
 *   3. no audio entry outside those two source locations.
 *
 * A file with no source counterpart is a failure, not a warning: nothing in a
 * build is allowed to invent audio the repository does not own.
 *
 * Modes (kept separate so a source PASS can never be read as a release PASS):
 *
 *   --mode artifact     (default) inspect a built app.asar
 *   --mode acceptance   additionally require a boot receipt whose appAsarBytes
 *                       matches this asar, i.e. the packaged app was started
 *
 * Fail-closed: an unparsable asar exits 2. A gate that passes when it cannot see
 * inside the artifact is worse than no gate.
 *
 * Usage:
 *   node scripts/audio/audit-release-artifact.mjs \
 *     [--dist packages/desktop/dist] [--asar <path>] \
 *     [--receipt <path>] \
 *     [--mode artifact|acceptance] [--json-out FILE]
 *
 * `--dist` finds `resources/app.asar` in whichever layout electron-builder
 * produced, and defaults the receipt to `<dist>/boot-receipt.json`.
 */
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import process from "node:process";

const SOUNDS_REL = "packages/ui/src/assets/fastprompter-sounds";
const MANIFEST_REL = "scripts/audio/fallback-sounds.manifest";
const AUDIO = /\.(wav|mp3|ogg|flac|aif|aiff|m4a)$/i;
const DEFAULT_ASAR = "packages/desktop/dist/win-unpacked/resources/app.asar";
const DEFAULT_RECEIPT = "packages/desktop/dist/boot-receipt.json";

/**
 * Locate the asar inside an electron-builder output directory. The layout is
 * per-platform (`win-unpacked/resources`, `mac/ZAICODE.app/Contents/Resources`,
 * `linux-unpacked/resources`), and `bundle:zaicode` may stage into `dist-next`,
 * so the caller passes the dist directory rather than a fixed path.
 */
function asarFromDist(distDir) {
  const roots = [
    resolve(distDir, "resources/app.asar"),
    resolve(distDir, "win-unpacked/resources/app.asar"),
    resolve(distDir, "linux-unpacked/resources/app.asar"),
  ];
  try {
    for (const name of readdirSync(distDir)) {
      if (name.startsWith("mac") || name.endsWith(".app")) {
        roots.push(resolve(distDir, name, "Contents/Resources/app.asar"));
        roots.push(resolve(distDir, name, "ZAICODE.app/Contents/Resources/app.asar"));
      }
    }
  } catch {
    // Missing directory is reported by the caller through the stat below.
  }
  for (const candidate of roots) {
    try {
      if (statSync(candidate).isFile()) return candidate;
    } catch {
      // Try the next layout.
    }
  }
  throw new Error(`no app.asar under ${resolve(distDir)}`);
}

/**
 * Audio sanctioned outside the fallback folder. Mirrors
 * `ALLOWED_ELSEWHERE` in verify-fallback-sounds.mjs so the two gates cannot
 * disagree about what is allowed; adding a row here without adding it there
 * (or the reverse) is itself a finding.
 */
const ALLOWED_ELSEWHERE = new Map([
  [
    "packages/ui/src/assets/notification-sounds/task-notification-pop.mp3",
    "upstream ZAICODE notification cue, present since the initial open-source commit 872ad960",
  ],
]);

const sha256 = (buffer) => createHash("sha256").update(buffer).digest("hex");

function parseArgs(argv) {
  const out = { mode: "artifact" };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--mode") out.mode = argv[++i];
    else if (arg === "--asar") out.asar = argv[++i];
    else if (arg === "--dist") out.dist = argv[++i];
    else if (arg === "--receipt") out.receipt = argv[++i];
    else if (arg === "--json-out") out.jsonOut = argv[++i];
    else if (arg === "--root") out.root = argv[++i];
    else if (arg === "--skip-installers") out.skipInstallers = true;
  }
  return out;
}

/** Split an asar into its header tree and the concatenated data region. */
function parseAsar(asarPath) {
  const raw = readFileSync(asarPath);
  if (raw.length < 16) throw new Error(`asar too small: ${asarPath}`);
  const headerSize = raw.readUInt32LE(12);
  const header = JSON.parse(raw.subarray(16, 16 + headerSize).toString("utf8"));
  const dataStart = 8 + raw.readUInt32LE(4);
  return { raw, header, dataStart };
}

/** Walk the header, yielding { path, offset, size } for stored files. */
function walkHeader(node, prefix, out) {
  for (const [name, entry] of Object.entries(node.files ?? {})) {
    const rel = `${prefix}${name}`;
    if (entry.files) {
      walkHeader(entry, `${rel}/`, out);
      continue;
    }
    // Unpacked files live on disk next to the asar, not in its data region.
    // They still ship, so they are reported with their on-disk identity.
    if (entry.unpacked) {
      out.push({ path: rel, unpacked: true, size: entry.size });
      continue;
    }
    if (entry.offset === undefined || entry.size === undefined) continue;
    out.push({ path: rel, offset: Number(entry.offset), size: Number(entry.size) });
  }
}

function listAudio(asarPath) {
  const { raw, header, dataStart } = parseAsar(asarPath);
  const files = [];
  walkHeader(header, "", files);
  const audio = [];
  // Vite inlines an asset under `build.assetsInlineLimit` (4 KiB by default) as
  // a `data:audio/...;base64,` URI inside the JS chunk, so a small WAV never
  // becomes an asar file entry. Ignoring that would leave most of this
  // project's sound pack outside the gate: 20 of 35 files ship that way.
  const inlined = [];
  for (const file of files) {
    if (file.unpacked) continue;
    const start = dataStart + file.offset;
    const data = raw.subarray(start, start + file.size);
    if (AUDIO.test(file.path)) {
      audio.push({ path: file.path, size: file.size, sha256: sha256(data) });
      continue;
    }
    if (!/\.(m?js|cjs)$/i.test(file.path)) continue;
    for (const match of data.toString("latin1").matchAll(/data:audio\/[a-z0-9.+-]+;base64,([A-Za-z0-9+/=]+)/gi)) {
      const payload = Buffer.from(match[1], "base64");
      inlined.push({
        path: `${file.path}#inline@${match.index}`,
        size: payload.length,
        sha256: sha256(payload),
        inlined: true,
      });
    }
  }
  return { audio, inlined, totalFiles: files.length, asarSha256: sha256(raw) };
}

/** rel path -> sha256 for the shipped fallback folder, plus sanctioned extras. */
function sourceAudio(root) {
  const index = new Map();
  const walk = (dir, prefix) => {
    let entries;
    try {
      entries = readdirSync(dir);
    } catch {
      return;
    }
    for (const name of entries) {
      const full = resolve(dir, name);
      const st = statSync(full);
      if (st.isDirectory()) {
        walk(full, `${prefix}${name}/`);
        continue;
      }
      if (!AUDIO.test(name)) continue;
      index.set(`${prefix}${name}`.toLowerCase(), sha256(readFileSync(full)));
    }
  };
  walk(resolve(root, SOUNDS_REL), "");
  for (const rel of ALLOWED_ELSEWHERE.keys()) {
    const full = resolve(root, rel);
    try {
      index.set(rel.toLowerCase(), sha256(readFileSync(full)));
    } catch {
      // A sanctioned file that is no longer present is reported by the source
      // guard; the artifact gate only needs what actually exists.
    }
  }
  return index;
}

function allowlistedNames(root) {
  const text = readFileSync(resolve(root, MANIFEST_REL), "utf8");
  return new Set(
    text
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line && !line.startsWith("#"))
      .map((line) => line.replaceAll("\\", "/").toLowerCase()),
  );
}

function normalise(entryPath) {
  const clean = entryPath.replaceAll("\\", "/");
  // Bundlers flatten directories and emit content-hashed names:
  //   packages/ui/src/assets/fastprompter-sounds/problip/blip_bonk.wav
  //   -> out/renderer/assets/blip_bonk-rkjaff1D.wav
  // The source identity is therefore the basename with the hash suffix removed;
  // the directory part is not recoverable from the bundle and is matched by hash.
  const base = clean.slice(clean.lastIndexOf("/") + 1);
  const dot = base.lastIndexOf(".");
  const stem = dot >= 0 ? base.slice(0, dot) : base;
  const ext = dot >= 0 ? base.slice(dot).toLowerCase() : "";
  const dehashed = stem.replace(/-[A-Za-z0-9_-]{8}$/, "");
  return { name: `${dehashed}${ext}`.toLowerCase() };
}

function audit(root, asarPath) {
  const { audio, inlined, totalFiles, asarSha256 } = listAudio(asarPath);
  const source = sourceAudio(root);
  const allowed = allowlistedNames(root);
  const sanctioned = new Set([...ALLOWED_ELSEWHERE.keys()].map((rel) => rel.toLowerCase()));
  const isAllowed = (rel) => allowed.has(rel) || sanctioned.has(rel);
  const findings = [];
  // Presence is decided by content, not by filename: an asset the bundler
  // dedupes, renames or inlines still ships exactly those bytes.
  const shippedDigests = new Set();

  // Source rels grouped by content digest: several names can share one blob.
  const byDigest = new Map();
  // Basename -> source rels, used only to tell "the build corrupted a file we
  // know" apart from "the build invented a file we have never seen".
  const byName = new Map();
  for (const [rel, digest] of source) {
    if (!byDigest.has(digest)) byDigest.set(digest, []);
    byDigest.get(digest).push(rel);
    const base = rel.slice(rel.lastIndexOf("/") + 1);
    if (!byName.has(base)) byName.set(base, []);
    byName.get(base).push(rel);
  }

  for (const entry of audio.concat(inlined)) {
    if (entry.unpacked) {
      findings.push({ kind: "UNPACKED_AUDIO_CANNOT_BE_VERIFIED", entry: entry.path });
      continue;
    }
    const rels = byDigest.get(entry.sha256) ?? [];
    if (rels.length === 0) {
      const { name } = normalise(entry.path);
      const named = entry.inlined ? [] : (byName.get(name) ?? []);
      if (named.length > 0) {
        findings.push({
          kind: "PAYLOAD_DIFFERS_FROM_SOURCE",
          entry: entry.path,
          payload_sha256: entry.sha256,
          sources: named,
        });
      } else {
        findings.push({
          kind: "AUDIO_NOT_IN_SOURCE_TREE",
          entry: entry.path,
          sha256: entry.sha256,
        });
      }
      continue;
    }
    if (!rels.some(isAllowed)) {
      findings.push({
        kind: "SHIPPED_BUT_NOT_ALLOWLISTED",
        entry: entry.path,
        sources: rels,
      });
      continue;
    }
    shippedDigests.add(entry.sha256);
  }

  // Every allowlisted file should actually ride in the installer; a manifest
  // entry whose bytes are absent means the allowlist drifted from the build.
  for (const name of allowed) {
    const digest = source.get(name);
    if (!digest) {
      findings.push({ kind: "ALLOWLIST_NAMES_ABSENT_SOURCE", entry: name });
      continue;
    }
    if (!shippedDigests.has(digest)) {
      findings.push({ kind: "ALLOWLISTED_BUT_NOT_SHIPPED", entry: name });
    }
  }

  return {
    mode: "artifact",
    artifact: resolve(asarPath),
    artifact_size: statSync(asarPath).size,
    artifact_sha256: asarSha256,
    asar_files: totalFiles,
    audio_entries: audio.length,
    inlined_audio_entries: inlined.length,
    allowlist_entries: allowed.size,
    findings,
    ok: findings.length === 0,
  };
}

/**
 * Inspect every installer sitting in the output directory, not only the asar
 * the build just produced.
 *
 * The asar is not the artifact people receive: electron-builder embeds a copy
 * of it inside a 7z payload appended to the NSIS stub, and the dist directory
 * accumulates installers from earlier builds. A stale installer is still a
 * published artifact if someone picks it up, and it was: an unremoved 3.14.0
 * installer in a staging directory carried the whole pre-remediation library
 * inside its own embedded asar, while the current build audited clean.
 *
 * Each installer's own embedded `resources/app.asar` is extracted and audited
 * with the same rules as the live asar. An installer that cannot be read is a
 * finding: a gate that passes what it cannot see is worse than no gate.
 */
function auditInstallers(distDir, root) {
  const findings = [];
  const report = { inspected: [], skipped: [], findings };
  let names;
  try {
    names = readdirSync(distDir);
  } catch {
    report.skipped.push("installer scan skipped: the output directory is unreadable");
    return report;
  }
  const installers = names.filter((name) => /\.(exe|msi|dmg|AppImage|deb|rpm|zip)$/i.test(name));
  for (const name of installers) {
    const file = resolve(distDir, name);
    let stat;
    try {
      stat = statSync(file);
    } catch {
      findings.push({ kind: "INSTALLER_UNREADABLE", installer: name });
      continue;
    }
    if (!stat.isFile()) continue;
    // A Windows installer is the only shape this host can unpack; the others
    // are reported as not inspected rather than silently counted as clean.
    if (!/\.exe$/i.test(name)) {
      report.skipped.push(`${name}: not inspected on this host (no unpacker)`);
      continue;
    }
    const extracted = extractInstallerAsar(file, name);
    if (extracted.error) {
      findings.push({ kind: "INSTALLER_NOT_INSPECTED", installer: name, error: extracted.error });
      continue;
    }
    try {
      const inner = auditPayload(resolve(root), extracted.asar, name);
      report.inspected.push({ installer: name, audio_entries: inner.audio_entries });
      for (const finding of inner.findings) {
        findings.push({ ...finding, installer: name });
      }
    } finally {
      extracted.cleanup();
    }
  }
  return report;
}

/** Pull `resources/app.asar` out of an NSIS/7z installer into a temp directory. */
function extractInstallerAsar(file, name) {
  const outDir = mkdtempSync(join(tmpdir(), "zaicode-installer-"));
  const result = spawnSync(
    process.env.PYTHON ?? "python",
    [
      resolve("scripts/audio/extract-7z-entry.py"),
      "--archive",
      file,
      "--entry",
      "resources/app.asar",
      "--out",
      outDir,
    ],
    { encoding: "utf8" },
  );
  if (result.status !== 0) {
    rmSync(outDir, { recursive: true, force: true });
    return { error: (result.stderr || result.stdout || `exit ${result.status}`).trim().slice(0, 400) };
  }
  const asar = join(outDir, "resources", "app.asar");
  try {
    statSync(asar);
  } catch {
    rmSync(outDir, { recursive: true, force: true });
    return { error: `${name}: extraction produced no resources/app.asar` };
  }
  return { asar, cleanup: () => rmSync(outDir, { recursive: true, force: true }) };
}

/**
 * The per-payload rules, applied to one asar. Shared by the live artifact and
 * every installer's embedded copy so the two cannot drift apart.
 */
function auditPayload(root, asarPath, label) {
  try {
    return audit(root, asarPath);
  } catch (error) {
    return {
      audio_entries: 0,
      findings: [{ kind: "UNREADABLE_ARTIFACT", error: String(error).slice(0, 300), label }],
    };
  }
}

function requireAcceptanceEvidence(receiptPath, asarSize) {
  const findings = [];
  let receipt;
  try {
    receipt = JSON.parse(readFileSync(receiptPath, "utf8"));
  } catch (error) {
    findings.push({ kind: "BOOT_RECEIPT_MISSING", path: resolve(receiptPath), error: String(error) });
    return findings;
  }
  if (receipt.ok !== true) findings.push({ kind: "BOOT_RECEIPT_NOT_PASSING", path: resolve(receiptPath) });
  if (receipt.appAsarBytes !== asarSize) {
    findings.push({
      kind: "BOOT_RECEIPT_MEASURED_ANOTHER_ASAR",
      receipt_bytes: receipt.appAsarBytes,
      artifact_bytes: asarSize,
    });
  }
  return findings;
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  if (!["artifact", "acceptance"].includes(args.mode)) {
    console.error(`unknown --mode ${args.mode}`);
    return 2;
  }
  const root = resolve(args.root ?? ".");
  const asarPath = args.dist ? asarFromDist(resolve(args.dist)) : resolve(args.asar ?? DEFAULT_ASAR);
  const receiptPath = resolve(
    args.receipt ?? (args.dist ? resolve(args.dist, "boot-receipt.json") : DEFAULT_RECEIPT),
  );

  let report;
  try {
    report = audit(root, asarPath);
  } catch (error) {
    report = {
      ok: false,
      error: String(error),
      findings: [{ kind: "UNREADABLE_ARTIFACT" }],
    };
    if (args.jsonOut) writeJson(args.jsonOut, report);
    console.error(`FAIL ${error}`);
    return 2;
  }

  if (args.mode === "acceptance") {
    report.mode = "acceptance";
    report.findings.push(...requireAcceptanceEvidence(receiptPath, report.artifact_size));
    report.ok = report.findings.length === 0;
  }

  // The installers beside the asar are artifacts too. Only a real output
  // directory has them; an explicit --asar has no neighbours to check.
  if (args.dist && !args.skipInstallers) {
    report.installers = auditInstallers(resolve(args.dist), root);
    report.findings.push(...report.installers.findings);
    report.ok = report.findings.length === 0;
  }

  if (args.jsonOut) writeJson(args.jsonOut, report);

  if (!report.ok) {
    console.error(`FAIL artifact rejected: ${report.findings.length} finding(s)`);
    for (const finding of report.findings.slice(0, 20)) {
      const detail = Object.entries(finding)
        .filter(([key]) => key !== "kind")
        .map(([key, value]) => `${key}=${value}`)
        .join(", ");
      console.error(`  ${finding.kind}: ${detail}`);
    }
    return 1;
  }

  console.log(
    `PASS artifact inspection: ${report.audio_entries} audio file entries + ` +
      `${report.inlined_audio_entries} inlined data URIs, ${report.asar_files} asar files, ` +
      `all byte-identical to the allowlisted source tree`,
  );
  if (args.mode === "acceptance") console.log("PASS release acceptance: boot receipt matches this asar");
  return 0;
}

function writeJson(path, value) {
  mkdirSync(dirname(resolve(path)), { recursive: true });
  writeFileSync(resolve(path), `${JSON.stringify(value, null, 2)}\n`);
}

process.exit(main());

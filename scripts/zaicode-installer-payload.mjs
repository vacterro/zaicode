import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import {
  createReadStream,
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, resolve, sep } from "node:path";

/**
 * Installer provenance (SAIHANDOFF 2026-12-16 P0).
 *
 * The boot gate attests win-unpacked: the receipt binds the SHA-256 of the
 * ZAICODE.exe and app.asar it booted. The NSIS installer is a separate
 * artifact that electron-builder assembled from win-unpacked earlier in the
 * same run. Nothing used to prove the two still agree: bundle-zaicode applied
 * its own icon/version edit to win-unpacked/ZAICODE.exe AFTER the installer
 * existed, so the installed exe (81ad9ef4...) was not the gated one
 * (2169431f...), with the same app.asar.
 *
 * This module reads the installer back: 7-Zip opens the NSIS executable,
 * takes `$PLUGINSDIR/app-<arch>.7z` (the application payload NSIS unpacks
 * into the install folder) and that archive is compared file for file with
 * the gated win-unpacked. Only an installer whose payload equals the attested
 * tree, built by this generation, is publishable.
 */

export const INSTALLER_PROVENANCE_FILE = "installer-provenance.json";
export const INSTALLER_PROVENANCE_SCHEMA = "zaicode-installer-provenance/1";

const INSTALLER_NAME = /^ZAICODE.*-win-(?:x64|arm64|ia32).*\.exe$/i;

/** Installer executables in distRoot (top level only, uninstallers excluded). */
export function listInstallers(distRoot) {
  let names;
  try {
    names = readdirSync(distRoot);
  } catch {
    return [];
  }
  return names
    .filter((name) => INSTALLER_NAME.test(name) && !name.includes("__uninstaller"))
    .sort();
}

/**
 * Remove the previous generation's publishable files before packaging, so an
 * installer left by an older or failed build can never be mistaken for this
 * one ("Installer files already in that directory belong to the previous
 * build" used to be only a warning).
 */
export function removeStaleInstallerArtifacts(distRoot) {
  const removed = [];
  let names;
  try {
    names = readdirSync(distRoot);
  } catch {
    return removed;
  }
  for (const name of names) {
    const installerLike =
      (INSTALLER_NAME.test(name) || /^ZAICODE.*-win-.*\.exe\.blockmap$/i.test(name)) ||
      /^__uninstaller-.*\.exe$/i.test(name) ||
      name === "latest.yml" ||
      name === INSTALLER_PROVENANCE_FILE;
    if (!installerLike) continue;
    const path = resolve(distRoot, name);
    try {
      if (!statSync(path).isFile()) continue;
      unlinkSync(path);
      removed.push(name);
    } catch {
      // A locked file stays; verifyInstallerPayload refuses it as stale.
    }
  }
  return removed;
}

/** 7-Zip with NSIS support (7z.exe; the standalone 7za cannot open NSIS). */
export function findSevenZip({
  env = process.env,
  platform = process.platform,
  exists = existsSync,
} = {}) {
  // A copied env (bundle-zaicode passes one) is a plain object: its keys keep the
  // case the parent shell gave them (Git Bash exports PROGRAMFILES), so look up
  // Windows variable names case-insensitively as Windows itself does.
  const read = (name) => {
    if (platform !== "win32") return env[name];
    const key = Object.keys(env).find((candidate) => candidate.toUpperCase() === name.toUpperCase());
    return key === undefined ? undefined : env[key];
  };
  const candidates = [];
  if (read("ZAICODE_7Z")) candidates.push(read("ZAICODE_7Z"));
  if (platform === "win32") {
    for (const base of [read("ProgramFiles"), read("ProgramW6432"), read("ProgramFiles(x86)")]) {
      if (base) candidates.push(join(base, "7-Zip", "7z.exe"));
    }
  } else {
    candidates.push("/usr/bin/7z", "/usr/local/bin/7z", "/opt/homebrew/bin/7z");
  }
  return candidates.find((candidate) => candidate && exists(candidate)) ?? null;
}

export async function sha256File(file) {
  return await new Promise((resolveHash, reject) => {
    const hash = createHash("sha256");
    const stream = createReadStream(file);
    stream.on("data", (chunk) => hash.update(chunk));
    stream.on("error", reject);
    stream.on("end", () => resolveHash(hash.digest("hex")));
  });
}

function walkFiles(root) {
  const files = [];
  const pending = [root];
  while (pending.length > 0) {
    const dir = pending.pop();
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) pending.push(path);
      else if (entry.isFile()) files.push(path);
      else files.push(path); // links and specials are listed so a difference is visible
    }
  }
  return files;
}

/** Map of forward-slash relative path -> { sha256, bytes } for every file under root. */
export async function hashTree(root) {
  const tree = new Map();
  for (const file of walkFiles(root)) {
    const rel = relative(root, file).split(sep).join("/");
    tree.set(rel, { sha256: await sha256File(file), bytes: statSync(file).size });
  }
  return tree;
}

/** One digest over the sorted (path, sha256) list: a stable identity of a tree. */
export function treeDigest(tree) {
  const hash = createHash("sha256");
  for (const path of [...tree.keys()].sort()) {
    hash.update(`${path}\0${tree.get(path).sha256}\n`);
  }
  return hash.digest("hex");
}

/** Paths are compared case-insensitively: both trees live on Windows file systems. */
export function compareTrees(expected, actual) {
  const fold = (tree) => new Map([...tree].map(([path, value]) => [path.toLowerCase(), { path, ...value }]));
  const want = fold(expected);
  const have = fold(actual);
  const missing = [];
  const changed = [];
  const extra = [];
  for (const [key, entry] of want) {
    const other = have.get(key);
    if (!other) missing.push(entry.path);
    else if (other.sha256 !== entry.sha256 || other.bytes !== entry.bytes) changed.push(entry.path);
  }
  for (const [key, entry] of have) if (!want.has(key)) extra.push(entry.path);
  return {
    ok: missing.length === 0 && changed.length === 0 && extra.length === 0,
    missing: missing.sort(),
    changed: changed.sort(),
    extra: extra.sort(),
  };
}

function runSevenZip(sevenZip, args, spawn) {
  const result = spawn(sevenZip, args, { encoding: "utf8", windowsHide: true, maxBuffer: 64 * 1024 * 1024 });
  if (result.error || result.status !== 0) {
    const detail = String(result.stderr || result.stdout || result.error?.message || "").trim().split(/\r?\n/).slice(-3).join(" | ");
    throw new Error(`7-Zip ${args[0]} failed (exit ${result.status ?? "signal"}): ${detail}`);
  }
  return String(result.stdout ?? "");
}

/**
 * Unpack the application payload of an NSIS installer into workDir/payload and
 * return that directory. The installer must hold exactly one app-*.7z.
 */
export function extractNsisPayload({ sevenZip, installer, workDir, spawn = spawnSync }) {
  const listing = runSevenZip(sevenZip, ["l", "-slt", "-ba", installer], spawn);
  const payloadEntries = listing
    .split(/\r?\n/)
    .filter((line) => line.startsWith("Path = "))
    .map((line) => line.slice("Path = ".length).trim())
    .filter((path) => /(^|[\\/])\$PLUGINSDIR[\\/]app-[a-z0-9]+\.7z$/i.test(path));
  if (payloadEntries.length !== 1) {
    throw new Error(
      `installer must carry exactly one $PLUGINSDIR/app-*.7z payload, found ${payloadEntries.length}`,
    );
  }
  const outer = join(workDir, "nsis");
  runSevenZip(sevenZip, ["x", "-y", `-o${outer}`, installer, payloadEntries[0]], spawn);
  const archive = join(outer, ...payloadEntries[0].split(/[\\/]/));
  if (!existsSync(archive)) throw new Error(`payload archive was not extracted: ${payloadEntries[0]}`);
  const payload = join(workDir, "payload");
  runSevenZip(sevenZip, ["x", "-y", `-o${payload}`, archive], spawn);
  rmSync(outer, { recursive: true, force: true });
  return { payloadRoot: payload, payloadEntry: payloadEntries[0] };
}

/**
 * Prove the single installer of this generation ships exactly the gated tree.
 *
 * expected: { executableSha256, appAsarSha256 } from the verified boot receipt.
 * Never trusts the receipt alone: the gated tree is hashed here as well.
 */
export async function verifyInstallerPayload({
  distRoot,
  unpackedRoot = resolve(distRoot, "win-unpacked"),
  buildStartedMs,
  expected,
  sevenZip,
  tmpRoot = tmpdir(),
  spawn = spawnSync,
  toleranceMs = 5_000,
  exeName = "ZAICODE.exe",
}) {
  const problems = [];
  const installers = listInstallers(distRoot);
  if (installers.length === 0) return { ok: false, problems: ["installer-missing"], installers };
  if (installers.length > 1) return { ok: false, problems: ["installer-ambiguous"], installers };
  const installerName = installers[0];
  const installer = resolve(distRoot, installerName);
  const blockmap = `${installer}.blockmap`;
  if (!existsSync(blockmap)) problems.push("installer-blockmap-missing");
  if (Number.isFinite(buildStartedMs) && statSync(installer).mtimeMs < buildStartedMs - toleranceMs) {
    problems.push("installer-stale");
  }
  if (!sevenZip) return { ok: false, problems: [...problems, "seven-zip-missing"], installers };

  const workDir = mkdtempSync(join(tmpRoot, "zaicode-installer-payload-"));
  try {
    const gated = await hashTree(unpackedRoot);
    const { payloadRoot, payloadEntry } = extractNsisPayload({ sevenZip, installer, workDir, spawn });
    const shipped = await hashTree(payloadRoot);
    const comparison = compareTrees(gated, shipped);
    if (!comparison.ok) problems.push("installer-payload-differs");
    const exe = shipped.get(exeName);
    const asar = shipped.get("resources/app.asar");
    if (!exe || exe.sha256 !== expected?.executableSha256) problems.push("installer-executable-digest");
    if (!asar || asar.sha256 !== expected?.appAsarSha256) problems.push("installer-app-asar-digest");
    const installerStat = statSync(installer);
    const provenance = {
      schema: INSTALLER_PROVENANCE_SCHEMA,
      buildStartedAt: Number.isFinite(buildStartedMs) ? new Date(buildStartedMs).toISOString() : null,
      verifiedAt: new Date().toISOString(),
      installer: {
        name: installerName,
        bytes: installerStat.size,
        sha256: await sha256File(installer),
        blockmapSha256: existsSync(blockmap) ? await sha256File(blockmap) : null,
        payloadEntry,
      },
      payload: {
        files: shipped.size,
        bytes: [...shipped.values()].reduce((sum, entry) => sum + entry.bytes, 0),
        treeSha256: treeDigest(shipped),
        executableSha256: exe?.sha256 ?? null,
        appAsarSha256: asar?.sha256 ?? null,
      },
      gated: {
        files: gated.size,
        treeSha256: treeDigest(gated),
        executableSha256: expected?.executableSha256 ?? null,
        appAsarSha256: expected?.appAsarSha256 ?? null,
      },
      comparison: {
        missing: comparison.missing.slice(0, 50),
        changed: comparison.changed.slice(0, 50),
        extra: comparison.extra.slice(0, 50),
      },
    };
    return { ok: problems.length === 0, problems, installers, provenance, comparison };
  } catch (error) {
    return {
      ok: false,
      problems: [...problems, `installer-unreadable: ${error instanceof Error ? error.message : String(error)}`],
      installers,
    };
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
}

export function writeInstallerProvenance(distRoot, provenance) {
  writeFileSync(resolve(distRoot, INSTALLER_PROVENANCE_FILE), `${JSON.stringify(provenance, null, 2)}\n`);
}

/**
 * Read the provenance file back and re-check it against the files now present:
 * used by release tooling so a hash quoted to a reviewer is the file on disk.
 */
export async function provenanceMatchesDisk(distRoot) {
  let provenance;
  try {
    provenance = JSON.parse(readFileSync(resolve(distRoot, INSTALLER_PROVENANCE_FILE), "utf8"));
  } catch {
    return { ok: false, problem: "provenance-missing" };
  }
  if (provenance?.schema !== INSTALLER_PROVENANCE_SCHEMA) return { ok: false, problem: "provenance-schema" };
  const installer = resolve(distRoot, String(provenance.installer?.name ?? ""));
  if (!existsSync(installer)) return { ok: false, problem: "provenance-installer-missing" };
  const sha256 = await sha256File(installer);
  if (sha256 !== provenance.installer.sha256) return { ok: false, problem: "provenance-installer-digest" };
  return { ok: true, provenance };
}

export const INSTALLER_REFUSED_FILE = "installer-refused.json";

/** Take every installer artifact out of dist and say why; the generation is unpacked-only. */
export function refuseInstallerArtifacts(distRoot, reason, details = null, now = new Date()) {
  const removed = removeStaleInstallerArtifacts(distRoot);
  writeFileSync(
    resolve(distRoot, INSTALLER_REFUSED_FILE),
    `${JSON.stringify({ refusedAt: now.toISOString(), reason, removed, details }, null, 2)}\n`,
  );
  return removed;
}

/**
 * The installer is publishable only when its payload IS the gated tree: read it
 * back with 7-Zip and compare every file. Success writes the provenance file;
 * any problem refuses (removes) the installer artifacts.
 */
export async function gateInstallerPayload({ distRoot, unpackedRoot, buildStartedMs, expected, sevenZip, tmpRoot, spawn }) {
  const payload = await verifyInstallerPayload({ distRoot, unpackedRoot, buildStartedMs, expected, sevenZip, tmpRoot, spawn });
  if (payload.ok) {
    writeInstallerProvenance(distRoot, payload.provenance);
    return { ok: true, provenance: payload.provenance, removed: [] };
  }
  const reason = `installer payload check failed (${payload.problems.join(", ")})`;
  const removed = refuseInstallerArtifacts(distRoot, reason, payload.comparison ?? null);
  return { ok: false, reason, problems: payload.problems, removed };
}

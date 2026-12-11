/**
 * Packaging toolchain preflight.
 *
 * `bundle-zaicode.mjs` used to spawn the bare name `pnpm.cmd` and let the
 * operating system decide what that meant. When the pinned package manager was
 * absent from the inherited PATH the packaging step died with `spawn ENOENT`,
 * which reads like a product failure but is an environment fact: the repository
 * declares `packageManager: pnpm@10.33.2`, and a valid installation of exactly
 * that version may simply live somewhere PATH does not look.
 *
 * So the executable is resolved BEFORE packaging, from a declared order, and the
 * resolved directory is prepended to the PATH the packaging child inherits.
 * Nothing is installed here and no newer pnpm is preferred: an arbitrary newer
 * major does not honour `package.json#pnpm` overrides (see KNOWLEDGE/traps.md),
 * so it is never a substitute for the pin.
 *
 * The resolution and the report are pure given injected filesystem facts, which
 * is what makes them cheap to test without a real pnpm.
 */

import { existsSync, readFileSync } from "node:fs";
import { delimiter, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const TOOLCHAIN_PREFLIGHT_SCHEMA = "zaicode-toolchain-preflight/1";

/** Explicit operator override; a deliberate choice beats discovery. */
export const PNPM_ENV_OVERRIDE = "ZAICODE_PNPM_EXECUTABLE";

/**
 * Directory name of the workspace-local install used on this machine
 * (`_ZAICODE/.tools/pnpm10`, `pnpm@10.33.2`). It is a candidate, not a rule:
 * any directory that actually holds the pinned executable wins the same way.
 */
export const PINNED_LOCAL_DIR = join(".tools", "pnpm10");

/** `pnpm@10.33.2` -> `10.33.2`; anything else is not a pin this script can use. */
export function readPinnedPnpmVersion(packageJsonText) {
  let parsed;
  try {
    parsed = JSON.parse(packageJsonText);
  } catch {
    return null;
  }
  const declared = typeof parsed?.packageManager === "string" ? parsed.packageManager.trim() : "";
  const match = /^pnpm@(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)$/.exec(declared);
  return match ? match[1] : null;
}

/** The executable names pnpm ships under, per platform. */
export function pnpmExecutableNames(platform) {
  return platform === "win32" ? ["pnpm.cmd", "pnpm.CMD", "pnpm.exe"] : ["pnpm"];
}

/** Directories searched before PATH, most specific first. */
export function pinnedLocalDirs({ workspaceRoot, repoRoot }) {
  const roots = [workspaceRoot, repoRoot].filter((root) => typeof root === "string" && root.length > 0);
  const dirs = [];
  for (const root of roots) {
    const dir = join(root, PINNED_LOCAL_DIR, "node_modules", ".bin");
    if (!dirs.includes(dir)) dirs.push(dir);
  }
  return dirs;
}

function firstExisting(dir, names, exists) {
  for (const name of names) {
    const candidate = join(dir, name);
    if (exists(candidate)) return candidate;
  }
  return null;
}

/**
 * Where the pinned package manager actually is.
 *
 * Order: explicit override, then the workspace-local pinned install, then PATH.
 * The local install comes before PATH on purpose -- a global pnpm major on PATH
 * must not shadow a correct local one.
 *
 * Returns `{ executable, source }` or `null`; the caller decides what a missing
 * package manager means, so this stays a fact and not a policy.
 */
export function resolvePnpmExecutable({
  platform,
  pathEntries = [],
  workspaceRoot,
  repoRoot,
  env = {},
  exists = existsSync,
}) {
  const names = pnpmExecutableNames(platform);

  const override = env[PNPM_ENV_OVERRIDE];
  if (typeof override === "string" && override.trim().length > 0) {
    const explicit = override.trim();
    return exists(explicit) ? { executable: explicit, source: "override" } : null;
  }

  for (const dir of pinnedLocalDirs({ workspaceRoot, repoRoot })) {
    const hit = firstExisting(dir, names, exists);
    if (hit) return { executable: hit, source: "workspace-pinned" };
  }

  for (const dir of pathEntries) {
    if (typeof dir !== "string" || dir.length === 0) continue;
    const hit = firstExisting(dir, names, exists);
    if (hit) return { executable: hit, source: "path" };
  }

  return null;
}

function numeric(version) {
  const match = /^v?(\d+)\.(\d+)\.(\d+)/.exec(String(version ?? "").trim());
  return match ? [Number(match[1]), Number(match[2]), Number(match[3])] : null;
}

/** `>=24.0.0` is the only engine form the repository declares; other forms stay unknown. */
export function nodeSatisfiesEngines(nodeVersion, engineRange) {
  const wanted = /^>=\s*v?(\d+\.\d+\.\d+)$/.exec(String(engineRange ?? "").trim());
  const actual = numeric(nodeVersion);
  if (!wanted || !actual) return null;
  const floor = numeric(wanted[1]);
  if (!floor) return null;
  for (let index = 0; index < 3; index += 1) {
    if (actual[index] > floor[index]) return true;
    if (actual[index] < floor[index]) return false;
  }
  return true;
}

function readTextFile(path, readText) {
  try {
    return readText(path);
  } catch {
    return null;
  }
}

/**
 * The whole preflight as data.
 *
 * Every field answers a question an operator actually asks when packaging
 * fails: which node, which package manager (and why that one), which workspace
 * topology, what the Windows packaging step needs, what is missing, and the one
 * supported recovery. `ok: false` never means "the product is broken".
 */
export function buildToolchainPreflight({
  repoRoot,
  workspaceRoot,
  platform = process.platform,
  arch = process.arch,
  nodeVersion = process.version,
  nodeExecutable = process.execPath,
  pathEntries = [],
  env = process.env,
  exists = existsSync,
  readText = (path) => readFileSync(path, "utf8"),
  dirExists = existsSync,
}) {
  const packageJsonText = readTextFile(join(repoRoot, "package.json"), readText) ?? "";
  let packageJson = {};
  try {
    packageJson = JSON.parse(packageJsonText);
  } catch {
    packageJson = {};
  }

  const expectedPnpm = readPinnedPnpmVersion(packageJsonText);
  const pnpm = resolvePnpmExecutable({ platform, pathEntries, workspaceRoot, repoRoot, env, exists });

  const lockfileText = readTextFile(join(repoRoot, "pnpm-lock.yaml"), readText);
  const lockfileVersion = lockfileText ? /^lockfileVersion:\s*'?([^'\s]+)'?/m.exec(lockfileText)?.[1] ?? null : null;
  const nodeModules = join(repoRoot, "node_modules");
  const electronBuilder = join(nodeModules, ".bin", platform === "win32" ? "electron-builder.cmd" : "electron-builder");

  const missing = [];
  const recovery = [];

  if (!pnpm) {
    missing.push(`package-manager pnpm@${expectedPnpm ?? "<declared>"} not found (no override, no workspace-local install, not on PATH)`);
    recovery.push(
      `Install the pinned manager into the workspace tools dir: npm install --prefix "${join(
        workspaceRoot ?? repoRoot,
        PINNED_LOCAL_DIR,
      )}" pnpm@${expectedPnpm ?? "10.33.2"}`,
    );
    recovery.push(`Or point ${PNPM_ENV_OVERRIDE} at an existing pnpm ${expectedPnpm ?? "10.33.2"} executable.`);
  }

  if (!dirExists(nodeModules)) {
    missing.push("workspace dependencies are not installed (no node_modules)");
    recovery.push(`Run the canonical install from "${repoRoot}": pnpm install --frozen-lockfile`);
  } else if (!exists(electronBuilder)) {
    missing.push("electron-builder is not installed in node_modules/.bin");
    recovery.push(`Run the canonical install from "${repoRoot}": pnpm install --frozen-lockfile`);
  }

  const nodeRange = typeof packageJson?.engines?.node === "string" ? packageJson.engines.node : null;
  const enginesOk = nodeSatisfiesEngines(nodeVersion, nodeRange);
  if (enginesOk === false) {
    missing.push(`node ${nodeVersion} does not satisfy engines.node "${nodeRange}"`);
    recovery.push(`Run the packaging step under a node that satisfies "${nodeRange}".`);
  }

  const pnpmDir = pnpm ? dirname(pnpm.executable) : null;

  return {
    schema: TOOLCHAIN_PREFLIGHT_SCHEMA,
    ok: missing.length === 0,
    node: {
      version: nodeVersion,
      executable: nodeExecutable,
      platform,
      arch,
      engines: nodeRange,
      enginesSatisfied: enginesOk,
    },
    packageManager: {
      expected: expectedPnpm,
      effective: pnpm?.executable ?? null,
      effectiveSource: pnpm?.source ?? null,
      effectiveDirectory: pnpmDir,
    },
    workspace: {
      repoRoot,
      workspaceRoot: workspaceRoot ?? null,
      lockfileVersion,
      packageJsonVersion: typeof packageJson.version === "string" ? packageJson.version : null,
      installed: dirExists(nodeModules),
      electronBuilder: exists(electronBuilder),
    },
    windows: {
      // electron-builder fetches its own toolset on demand; the only part this
      // machine has to supply is a Windows account allowed to extract the
      // winCodeSign archive (its Darwin symlinks need a symlink privilege that a
      // non-elevated account lacks -- a warning, not a failed build).
      buildDependencies: ["electron-builder", "electron", "node-gyp toolchain for native search tools"],
      symlinkPrivilegeRequired: platform === "win32",
    },
    missing,
    recovery,
  };
}

/** One line for a log, never a wall of JSON. */
export function formatToolchainPreflightLine(report) {
  const pm = report.packageManager;
  const source = pm.effectiveSource ?? "missing";
  return `[toolchain] node ${report.node.version} (${report.node.executable}); pnpm ${pm.expected ?? "?"} -> ${
    pm.effective ?? "not found"
  } (${source}); deps installed ${report.workspace.installed ? "yes" : "no"}`;
}

/** The exact refusal text for a preflight that cannot continue. */
export function formatToolchainRefusal(report) {
  const lines = [formatToolchainPreflightLine(report), "[toolchain] packaging cannot start:"];
  for (const item of report.missing) lines.push(`  - ${item}`);
  lines.push("[toolchain] supported recovery:");
  for (const item of report.recovery) lines.push(`  - ${item}`);
  return lines.join("\n");
}

const invokedDirectly =
  typeof process.argv[1] === "string" && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));

if (invokedDirectly) {
  const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
  const report = buildToolchainPreflight({
    repoRoot,
    workspaceRoot: resolve(repoRoot, ".."),
    pathEntries: String(process.env.PATH ?? "").split(delimiter),
  });
  process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  process.exit(report.ok ? 0 : 1);
}

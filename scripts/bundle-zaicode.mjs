import { closeSync, existsSync, readFileSync, mkdirSync, openSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { resolve, dirname, join, delimiter as pathDelimiter } from "node:path";
import { fileURLToPath } from "node:url";
import { withZaicodeEnv, assertZaicodeEnv } from "./zaicode-env.mjs";
import { withPinnedNodePath } from "./mise-toolchain-env.mjs";
import { runBootGate } from "./zaicode-boot-gate.mjs";
import { findRcedit, settleExecutableIdentity } from "./zaicode-exe-metadata.mjs";
import {
  INSTALLER_PROVENANCE_FILE,
  INSTALLER_REFUSED_FILE,
  findSevenZip,
  gateInstallerPayload,
  listInstallers,
  refuseInstallerArtifacts,
  removeStaleInstallerArtifacts,
  sha256File,
} from "./zaicode-installer-payload.mjs";
import {
  buildToolchainPreflight,
  formatToolchainPreflightLine,
  formatToolchainRefusal,
  PNPM_ENV_OVERRIDE,
} from "./toolchain-preflight.mjs";
import {
  classifyStagedBytes,
  classifyStagedOutcome,
  hasPublishableArtifacts,
  rejectStagedBuild,
  stagedGenerationFresh,
  verifyBootReceipt,
  writeStagedBuildCompletion,
} from "./zaicode-staged-build.mjs";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const zaicodeEnv = withPinnedNodePath(withZaicodeEnv(process.env), process.execPath);
assertZaicodeEnv(zaicodeEnv);

/**
 * Windows exe identity (icon + version strings) is settled before the boot gate
 * attests the exe, and never after an installer was built from it: see
 * settleExecutableIdentity in zaicode-exe-metadata.mjs. The installer is then
 * read back and compared with the gated tree file for file (gateInstallerPayload).
 */
const extra = process.argv.slice(2);
const isWin = process.platform === "win32";
// P0 (WAVE A): the pinned package manager is RESOLVED, not assumed.
// `spawn("pnpm.cmd")` used to die with ENOENT whenever the pin was absent from
// the inherited PATH, which reads like a product failure although the repository
// pins pnpm@10.33.2 in package.json and a valid installation of exactly that
// version may simply live where PATH does not look.
const toolchain = buildToolchainPreflight({
  repoRoot,
  workspaceRoot: resolve(repoRoot, ".."),
  platform: process.platform,
  arch: process.arch,
  nodeVersion: process.version,
  nodeExecutable: process.execPath,
  // Windows preserves the environment block's original key case (`Path`, not
  // `PATH`). Reading only `PATH` silently dropped every inherited directory, so
  // a pnpm that WAS reachable looked missing and a child that spawned bare
  // `node` died with "'node' is not recognized". Both spellings are one
  // variable to Windows; the resolver must read whichever one is present.
  pathEntries: String(zaicodeEnv.PATH ?? zaicodeEnv.Path ?? "").split(pathDelimiter),
  env: zaicodeEnv,
});
if (!toolchain.ok) {
  console.error(formatToolchainRefusal(toolchain));
  // Exit 2 means "the environment could not start packaging"; 1 stays "the build
  // ran and failed". Conflating them is what let a missing executable look like a
  // product defect for several snapshots.
  process.exit(2);
}
const pnpmExec = toolchain.packageManager.effective;
const pnpmDir = toolchain.packageManager.effectiveDirectory;
const pnpmProbe = spawnSync(pnpmExec, ["-v"], { shell: isWin, encoding: "utf8" });
const effectivePnpmVersion = String(pnpmProbe.stdout ?? "").trim();
if (pnpmProbe.status !== 0 || effectivePnpmVersion !== toolchain.packageManager.expected) {
  const detail = `[toolchain] ${pnpmExec} reports "${
    effectivePnpmVersion || `exit ${pnpmProbe.status ?? "signal"}`
  }", the repository pins ${toolchain.packageManager.expected}`;
  if (toolchain.packageManager.effectiveSource === "override") {
    console.warn(`${detail}; continuing because ${PNPM_ENV_OVERRIDE} was set explicitly.`);
  } else {
    console.error(`${detail}. A different major does not honour package.json#pnpm overrides.`);
    console.error(
      formatToolchainRefusal({
        ...toolchain,
        ok: false,
        missing: [...toolchain.missing, `effective pnpm is not ${toolchain.packageManager.expected}`],
        recovery: [
          `Install the pin: npm install --prefix "${join(
            resolve(repoRoot, ".."),
            ".tools",
            "pnpm10",
          )}" pnpm@${toolchain.packageManager.expected}`,
          `Or set ${PNPM_ENV_OVERRIDE} to a pnpm ${toolchain.packageManager.expected} executable, deliberately.`,
        ],
      }),
    );
    process.exit(2);
  }
}
console.log(formatToolchainPreflightLine(toolchain));

async function run(cmd, cmdArgs, env2) {
  const { spawn } = await import("node:child_process");
  const { quoteArgsForWindowsShell } = await import("./spawn-command.mjs");
  const spawnArgs = isWin ? quoteArgsForWindowsShell(cmdArgs) : cmdArgs;
  await new Promise((resolve2, reject) => {
    const child = spawn(cmd, spawnArgs, {
      cwd: repoRoot,
      env: env2,
      stdio: "inherit",
      shell: isWin,
    });
    child.on("error", reject);
    child.on("exit", (code, signal) =>
      code === 0 ? resolve2() : reject(new Error(`${cmd} exit ${code ?? signal}`)),
    );
  });
}

// 上游 bundle 默认 mac/arm64；ZAICODE 是本机产物，未显式指定时按当前主机打包。
const hostOs = { win32: "win", darwin: "mac", linux: "linux" }[process.platform] ?? "linux";
const hostArch = process.arch === "arm64" ? "arm64" : "x64";
const hasTarget = (flags) =>
  extra.some((arg) => flags.some((flag) => arg === flag || arg.startsWith(`${flag}=`)));
const targetArgs = [
  ...(hasTarget(["--os", "-o"]) || zaicodeEnv.ZCODE_TARGET_OS ? [] : ["--os", hostOs]),
  ...(hasTarget(["--arch", "-a"]) || zaicodeEnv.ZCODE_TARGET_ARCH ? [] : ["--arch", hostArch]),
];

// 运行中的 ZAICODE.exe 会锁住 dist/win-unpacked；此时改为打包到 dist-next（staged），
// 由根目录 ZAICODE.exe 启动器在下次启动、应用未运行时原子替换。不需要为打包关掉应用。
function isLockedByRunningApp(exePath) {
  if (!isWin || !existsSync(exePath)) return false;
  try {
    closeSync(openSync(exePath, "r+"));
    return false;
  } catch (error) {
    return error?.code === "EBUSY" || error?.code === "EPERM";
  }
}
const liveExe = resolve(repoRoot, "packages/desktop/dist/win-unpacked/ZAICODE.exe");
const bundleEnv = { ...zaicodeEnv };
// The packaging child resolves `pnpm` through this PATH, so the directory the
// preflight proved goes first: the pin that was verified is the one that runs.
// The inherited tail comes from whichever spelling this platform actually
// carries; using `bundleEnv.PATH` alone replaced the whole PATH with the pnpm
// directory on Windows, and every child that spawned bare `node` failed.
if (pnpmDir) {
  const inheritedPath = bundleEnv.PATH ?? bundleEnv.Path ?? "";
  bundleEnv.PATH = [pnpmDir, inheritedPath].filter(Boolean).join(pathDelimiter);
  if (isWin) bundleEnv.Path = bundleEnv.PATH;
}
if (!bundleEnv.ZCODE_DESKTOP_DIST_DIR && isLockedByRunningApp(liveExe)) {
  bundleEnv.ZCODE_DESKTOP_DIST_DIR = "dist-next";
  console.log(
    "[bundle:zaicode] ZAICODE is running -> staging into packages/desktop/dist-next; " +
      "the root ZAICODE.exe launcher swaps it in on the next start.",
  );
}

const distName = bundleEnv.ZCODE_DESKTOP_DIST_DIR || "dist";
const distRoot = resolve(repoRoot, "packages/desktop", distName);
const buildStartedMs = Date.now();
mkdirSync(distRoot, { recursive: true });
// T-591: a receipt from a previous generation must never authorize this one.
// Archive it (evidence stays) and record the start of this generation so the
// post-packaging check can prove win-unpacked was written by THIS run.
const staleReceipt = resolve(distRoot, "boot-receipt.json");
if (existsSync(staleReceipt)) {
  const stamp = new Date(buildStartedMs).toISOString().replace(/\D/g, "").slice(0, 14);
  renameSync(staleReceipt, resolve(distRoot, `boot-receipt.stale-${stamp}.json`));
}
writeFileSync(
  resolve(distRoot, "build-started.json"),
  `${JSON.stringify({ schema: "zaicode-build-start/1", startedAt: new Date(buildStartedMs).toISOString(), pid: process.pid }, null, 2)}\n`,
);
// T-660: a completion marker from the previous generation must never authorise
// this one. The new marker is written only after every post-boot gate passed.
rmSync(resolve(distRoot, "build-complete.json"), { force: true });
rmSync(resolve(distRoot, INSTALLER_REFUSED_FILE), { force: true });
// An installer left by an earlier or failed generation must never sit beside
// this one: only the installer electron-builder writes now can be verified.
const removedInstallerFiles = removeStaleInstallerArtifacts(distRoot);
if (removedInstallerFiles.length > 0) {
  console.log(`[bundle:zaicode] removed the previous generation's installer files: ${removedInstallerFiles.join(", ")}`);
}

let packaged = true;
let packagingError = null;
try {
  await run(
    pnpmExec,
    ["--filter", "@zcode/desktop", "run", "bundle", "--", ...targetArgs, ...extra],
    bundleEnv,
  );
} catch (error) {
  // T-588 / SRC-431: electron-builder can fail AFTER win-unpacked is complete --
  // on a Windows account without symlink privilege its winCodeSign toolset
  // extraction dies on two Darwin symlinks, before the NSIS installer exists.
  // The unpacked build is still what the launcher swaps in, but only after the
  // freshness check below proves its bytes belong to this generation and the
  // boot gate actually PASSES.
  packaged = false;
  packagingError = error;
  console.error(
    `[bundle:zaicode] packaging step failed: ${error?.message ?? error}. ` +
      "The unpacked output is checked against this build generation and booted before anything is left in place.",
  );
}

// PACKAGING_ONLY_FAILURE is the only failure class that may still yield a
// swap-ready build. A stale/incomplete staging is BUILD_INCOMPLETE/UNKNOWN and
// must never inherit the previous generation's receipt or verdict.
const builtRoot = resolve(distRoot, "win-unpacked");
const stagedAsar = resolve(builtRoot, "resources", "app.asar");
const freshness = stagedGenerationFresh(distRoot, buildStartedMs);
const staleOutcome = classifyStagedBytes({ packaged, fresh: freshness.ok });
if (staleOutcome) {
  console.error(
    `[bundle:zaicode] ${staleOutcome.status}: ${staleOutcome.detail}. ` +
      `Stale or missing: ${freshness.stale.join(", ") || "unknown"}. ` +
      "The previous generation stays live; nothing is gated, swapped or reported as verified.",
  );
  if (isWin) rejectStagedBuild(distRoot, `${staleOutcome.status}: stale staged bytes`);
  process.exit(staleOutcome.exitCode);
}

// Icon/product metadata for the exe itself, before the gate attests its bytes.
// With an installer built, electron-builder's own edit is final and is only
// checked; the fallback edit runs only for a generation without an installer.
const builtExePath = join(builtRoot, "ZAICODE.exe");
let builtAppVersion = "0.0.0";
try {
  const buildMeta = JSON.parse(readFileSync(join(builtRoot, "resources", "build-meta.json"), "utf8"));
  if (typeof buildMeta.appVersion === "string") builtAppVersion = buildMeta.appVersion;
} catch (error) {
  console.warn(`[bundle:zaicode] build-meta unreadable: ${error instanceof Error ? error.message : String(error)}`);
}
function refuseInstaller(reason, details) {
  const removed = refuseInstallerArtifacts(distRoot, reason, details);
  console.error(
    `[bundle:zaicode] INSTALLER_REFUSED: ${reason}. Removed ${removed.join(", ") || "nothing"}; ` +
      "this generation is unpacked-only and must not be published.",
  );
}
if (isWin && existsSync(builtExePath)) {
  const identity = settleExecutableIdentity({
    exePath: builtExePath,
    iconPath: resolve(repoRoot, "packages", "desktop", "build", "icon.ico"),
    productName: "ZAICODE",
    companyName: "ZAICODE",
    appVersion: builtAppVersion,
    hasInstaller: packaged && listInstallers(distRoot).length > 0,
    onRefuse: (reason) => refuseInstaller(reason),
    rcedit: findRcedit(zaicodeEnv),
    env: zaicodeEnv,
  });
  if (identity.edited) console.log(`[bundle:zaicode] fallback icon/metadata edit (no installer): ${identity.edited}`);
  if (identity.problems.length > 0) {
    console.warn(`[bundle:zaicode] ZAICODE.exe identity problems: ${identity.problems.join(", ")}`);
  } else {
    const info = identity.versionInfo;
    console.log(
      `[bundle:zaicode] ZAICODE.exe identity: ${info.productName} ${info.productVersion} ` +
        `(file ${info.fileVersion}, company ${info.companyName}), product icon embedded.`,
    );
  }
}

// A build that cannot start must never be left where the launcher swaps it in.
const gate = runBootGate({
  repoRoot,
  distName,
  isWin,
  env: zaicodeEnv,
});
const bootPassed = gate.action === "passed";
// Non-Windows hosts have no receipt-based launcher swap; a skipped gate cannot
// authorize one on Windows and is therefore a hard failure there.
const nonWindowsWithoutSwap = !isWin && gate.action === "skipped";
if (!gate.ok || (!bootPassed && !nonWindowsWithoutSwap)) {
  console.error(
    `[bundle:zaicode] the boot gate did not pass (action=${gate.action}); ` +
      "this generation is not swap-ready and no receipt is published.",
  );
  if (isWin) rejectStagedBuild(distRoot, `boot gate action=${gate.action}`);
  process.exit(1);
}

let receiptOk = false;
let asarSha256 = null;
let executableSha256 = null;
if (bootPassed) {
  asarSha256 = await sha256File(stagedAsar);
  executableSha256 = await sha256File(resolve(builtRoot, "ZAICODE.exe"));
  const verification = verifyBootReceipt(distRoot, {
    appAsarSha256: asarSha256,
    appAsarBytes: statSync(stagedAsar).size,
    executableSha256,
  });
  receiptOk = verification.ok;
  if (!receiptOk) {
    console.error(
      `[bundle:zaicode] the boot receipt does not match the final staged bytes ` +
        `(${verification.problems.join(", ")}); the launcher would refuse it. ` +
        "Not reporting a verified build.",
    );
    rejectStagedBuild(distRoot, `boot receipt mismatch: ${verification.problems.join(", ")}`);
    process.exit(1);
  }
  console.log(
    `[bundle:zaicode] boot receipt binds app.asar sha256 ${asarSha256} and ZAICODE.exe sha256 ` +
      `${executableSha256} to this generation.`,
  );
}

// The installer is publishable only when its payload IS the gated tree.
let installerVerified = false;
if (isWin && bootPassed && receiptOk && listInstallers(distRoot).length > 0) {
  const payload = await gateInstallerPayload({
    distRoot,
    unpackedRoot: builtRoot,
    buildStartedMs,
    expected: { executableSha256, appAsarSha256: asarSha256 },
    sevenZip: findSevenZip({ env: zaicodeEnv }),
  });
  installerVerified = payload.ok;
  if (payload.ok) {
    const { installer, payload: tree } = payload.provenance;
    console.log(
      `[bundle:zaicode] installer payload equals the gated tree (${tree.files} files): ${installer.name} ` +
        `sha256 ${installer.sha256}; ZAICODE.exe ${executableSha256}; app.asar ${asarSha256}. ` +
        `Written to ${INSTALLER_PROVENANCE_FILE}.`,
    );
  } else {
    console.error(
      `[bundle:zaicode] INSTALLER_REFUSED: ${payload.reason}. Removed ${payload.removed.join(", ") || "nothing"}; ` +
        "this generation is unpacked-only and must not be published.",
    );
  }
}

const outcome = classifyStagedOutcome({
  isWin,
  packaged,
  gateAction: gate.action,
  receiptOk,
  publishableArtifacts: installerVerified && hasPublishableArtifacts(distRoot),
});
if (outcome.status === "VERIFIED_UNPACKED_ONLY") {
  console.warn(
    `[bundle:zaicode] VERIFIED_UNPACKED_ONLY: ${distName} holds win-unpacked, the content-hashed boot ` +
      `receipt and all gates (packaging ` +
      `${packaged ? "produced no installer+blockmap" : `failed: ${packagingError?.message ?? packagingError}`}). ` +
      "The launcher may swap it in locally; it is NOT a publishable release artifact. " +
      "No installer of this generation is kept (stale ones were removed before packaging).",
  );
} else if (outcome.status === "PUBLISHABLE_PACKAGE") {
  console.log(`[bundle:zaicode] PUBLISHABLE_PACKAGE: installer + blockmap present in ${distName}.`);
}

// The boot gate answers "does it start". This answers "what audio does it
// carry": it reads app.asar back and requires every audio entry, including the
// base64 data URIs Vite inlines, to be byte-identical to the allowlisted source
// tree. A staged build that cannot be inspected is rejected like a fatal one --
// `sounds:verify` alone was green while 1258 third-party WAVs shipped.
const artifactGate = spawnSync(
  process.execPath,
  [
    resolve(repoRoot, "scripts/audio/audit-release-artifact.mjs"),
    "--dist",
    resolve(repoRoot, "packages/desktop", distName),
    "--mode",
    "acceptance",
  ],
  { cwd: repoRoot, env: zaicodeEnv, stdio: "inherit" },
);
if (artifactGate.status !== 0) {
  console.error(
    `[bundle:zaicode] artifact gate rejected the build (exit ${artifactGate.status ?? "signal"}). ` +
      "The staged output must not be installed or published.",
  );
  rejectStagedBuild(distRoot, "artifact gate rejected the staged build");
  process.exit(1);
}

// The same payload also has to be free of operator identity. `sounds:verify`
// answers "what audio ships"; this answers "whose machine ships", reading the
// same app.asar. The published 3.14.0 installer carried the developer's profile
// name, avatar and absolute workspace paths; a source-only check missed it
// because the renderer inlines that JSON into its chunks.
//
// Native addons carry this checkout's absolute paths too; the packaging config
// rewrites those bytes in afterPack, before the installer archive exists. This
// gate is what proves that step ran and worked.
const privacyGate = spawnSync(
  process.execPath,
  [
    resolve(repoRoot, "scripts/audio/verify-private-data.mjs"),
    "--dist",
    resolve(repoRoot, "packages/desktop", distName),
    "--mode",
    "both",
  ],
  { cwd: repoRoot, env: zaicodeEnv, stdio: "inherit" },
);
if (privacyGate.status !== 0) {
  console.error(
    `[bundle:zaicode] privacy gate rejected the build (exit ${privacyGate.status ?? "signal"}). ` +
      "The staged output carries operator identity and must not be installed or published.",
  );
  rejectStagedBuild(distRoot, "privacy gate rejected the staged build");
  process.exit(1);
}
// 打包命令退出 0 不等于产出了可运行的构建：目标目录没有 exe 时启动器会继续跑旧包，
// 而操作者会以为源码改动已经生效。这里必须显式失败，不能只报告 "done"。
if (isWin) {
  const builtExe = resolve(repoRoot, "packages/desktop", distName, "win-unpacked", "ZAICODE.exe");
  if (!existsSync(builtExe)) {
    console.error(
      `[bundle:zaicode] bundle reported success but ${builtExe} does not exist: ` +
        "the launcher will keep running the previous build.",
    );
    rejectStagedBuild(distRoot, "desktop executable missing from the staged build");
    process.exit(1);
  }
}

// T-660: everything above has passed -- boot receipt bound to the final bytes,
// artifact gate, privacy gate and the executable-exists gate. Only now may the
// generation be declared finished for the launcher. A crash or rejection above
// leaves the start marker newer than any completion marker, so the swap refuses.
writeStagedBuildCompletion(distRoot, buildStartedMs, outcome.status);
console.log(
  `[bundle:zaicode] ${outcome.status}: post-gate completion marker written to ${resolve(distRoot, "build-complete.json")}.`,
);

// T-588: the unpacked build is verified and swap-ready, but the installer/update
// artifact does not exist for this generation. A separate exit code keeps that
// visible to REBUILD (which reports it and continues) and to any pipeline (which
// must not treat it as a publishable release build).
process.exit(outcome.exitCode);

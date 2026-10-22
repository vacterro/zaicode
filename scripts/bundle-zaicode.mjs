import { closeSync, existsSync, openSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { withZaicodeEnv, assertZaicodeEnv } from "./zaicode-env.mjs";
import { withPinnedNodePath } from "./mise-toolchain-env.mjs";
import { runBootGate } from "./zaicode-boot-gate.mjs";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const zaicodeEnv = withPinnedNodePath(withZaicodeEnv(process.env), process.execPath);
assertZaicodeEnv(zaicodeEnv);

const extra = process.argv.slice(2);
const isWin = process.platform === "win32";
const pnpmExec = isWin ? "pnpm.cmd" : "pnpm";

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
if (!bundleEnv.ZCODE_DESKTOP_DIST_DIR && isLockedByRunningApp(liveExe)) {
  bundleEnv.ZCODE_DESKTOP_DIST_DIR = "dist-next";
  console.log(
    "[bundle:zaicode] ZAICODE is running -> staging into packages/desktop/dist-next; " +
      "the root ZAICODE.exe launcher swaps it in on the next start.",
  );
}

await run(
  pnpmExec,
  ["--filter", "@zcode/desktop", "run", "bundle", "--", ...targetArgs, ...extra],
  bundleEnv,
);

// A build that cannot start must never be left where the launcher swaps it in.
const distName = bundleEnv.ZCODE_DESKTOP_DIST_DIR || "dist";
const gate = runBootGate({
  repoRoot,
  distName,
  isWin,
  env: zaicodeEnv,
});
if (!gate.ok) process.exit(1);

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
    process.exit(1);
  }
}

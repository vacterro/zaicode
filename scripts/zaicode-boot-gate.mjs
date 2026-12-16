import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";

/**
 * Boot gate for a freshly bundled ZAICODE.
 *
 * A build that cannot start must never sit where the launcher will swap it in:
 * Wave 3 staged a window that opened on "Cannot access 'Pr' before
 * initialization" while 765 unit tests and tsc were green. The packaged app is
 * started on a throw-away profile (verify-zaicode-boot.cjs) and has to reach a
 * mounted workspace shell. A staged build that fails is moved aside so the
 * launcher keeps the last good one; a live build that fails is reported loudly
 * (it cannot be un-applied) and the bundle exits non-zero either way.
 *
 * ZAICODE_SKIP_BOOT_SMOKE=1 skips the gate and says so.
 *
 * @returns {{ ok: boolean, action: "skipped" | "no-build" | "passed" | "rejected" | "failed-live" | "stuck", rejectedTo?: string }}
 */
export function runBootGate({
  repoRoot,
  distName,
  isWin,
  env,
  smoke = defaultSmoke,
  log = console,
  now = () => new Date(),
}) {
  if (!isWin) return { ok: true, action: "skipped" };
  if (env.ZAICODE_SKIP_BOOT_SMOKE === "1") {
    log.warn(
      "[bundle:zaicode] ZAICODE_SKIP_BOOT_SMOKE=1: the boot gate did NOT run for this build.",
    );
    return { ok: true, action: "skipped" };
  }
  const builtDir = resolve(repoRoot, "packages/desktop", distName, "win-unpacked");
  const builtExe = resolve(builtDir, "ZAICODE.exe");
  const parent = dirname(builtDir);
  // 安装器的 app 检查只看 exe 是否存在；门禁失败的构建留下标记，直到某次构建通过启动门禁。
  // staged 目录的标记还兼作「启动器不得换上」的否决票：失败的分级构建被移走后，
  // 目录里什么都不剩，只有这个标记能证明「上一次重建没有到达运行中的进程」。
  const failedMarker = resolve(parent, "boot-failed.json");
  // A crashed earlier gate can leave its hiding place behind; it is never applied, only in the way.
  rmSync(`${builtDir}.verifying`, { recursive: true, force: true, maxRetries: 3 });
  if (!existsSync(builtExe)) return { ok: true, action: "no-build" };

  // The launcher applies whatever sits at dist-next\win-unpacked once the installer's blockmap is
  // newer than the package, and the bundle has just written that blockmap. While the smoke runs the
  // build is hidden under another name, so a restart in this minute cannot pick up an untested build.
  const staged = distName !== "dist";
  // 标记只描述「最近一次分级构建的裁决」：新一次尝试开始时先失效旧的，
  // 否则一次通过的分级构建会永远被上一次的失败标记挡住。
  if (staged) {
    try {
      rmSync(failedMarker, { force: true });
    } catch (error) {
      log.warn(`[bundle:zaicode] could not clear the previous boot marker (${error.message}).`);
    }
  }
  const verifying = `${builtDir}.verifying`;
  let hidden = false;
  if (staged) {
    try {
      renameSync(builtDir, verifying);
      hidden = true;
    } catch (error) {
      log.warn(
        `[bundle:zaicode] could not hide the staged build while it is tested (${error.message}); testing it in place.`,
      );
    }
  }
  const executable = hidden ? resolve(verifying, "ZAICODE.exe") : builtExe;
  // Windows still holds the folder for a moment after Electron quits (scanners, handles): retry the move.
  const move = (from, to) => {
    for (let attempt = 1; ; attempt++) {
      try {
        renameSync(from, to);
        return;
      } catch (error) {
        if (attempt >= 10) throw error;
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 300);
      }
    }
  };

  const outDir = env.ZAICODE_BOOT_OUT_DIR
    ? resolve(env.ZAICODE_BOOT_OUT_DIR)
    : resolve(repoRoot, "..", ".zaicode", "smoke", "boot");
  mkdirSync(outDir, { recursive: true });
  log.log(`[bundle:zaicode] boot gate: starting ${executable} on a throw-away profile`);
  let result;
  try {
    result = smoke({ repoRoot, executable, outDir, env });
  } catch (error) {
    result = { status: null, error };
  }
  if (result.status === 0) {
    rmSync(failedMarker, { force: true });
    if (hidden) {
      try {
        move(verifying, builtDir);
      } catch (error) {
        log.error(
          `[bundle:zaicode] boot gate passed but the build could not be put back (${error.message}): rename ${verifying} to win-unpacked by hand.`,
        );
        return { ok: false, action: "stuck" };
      }
    }
    return { ok: true, action: "passed" };
  }

  const failureDetail = formatSmokeFailureDetail(result);
  log.error(`[bundle:zaicode] boot gate smoke failed (${failureDetail}).`);

  if (!staged) {
    try {
      writeFileSync(
        failedMarker,
        JSON.stringify(
          { executable: builtExe, failedAt: now().toISOString(), detail: failureDetail, screenshots: outDir },
          null,
          2,
        ),
      );
    } catch (error) {
      log.warn(`[bundle:zaicode] could not record the failed boot (${error.message}).`);
    }
    log.error(
      "[bundle:zaicode] boot gate FAILED on the live build: do not start it; screenshots are in .zaicode/smoke/boot.",
    );
    return { ok: false, action: "failed-live" };
  }
  for (const name of readdirSync(parent)) {
    if (name.startsWith("win-unpacked.rejected-")) {
      rmSync(resolve(parent, name), { recursive: true, force: true, maxRetries: 3 });
    }
  }
  const rejectedTo = `${builtDir}.rejected-${now().toISOString().replace(/\D/g, "").slice(0, 14)}`;
  // 先写否决票再搬家：即使搬家失败（目录还在原地），启动器也不会把它换上。
  try {
    writeFileSync(
      failedMarker,
      JSON.stringify(
        { staged: true, failedAt: now().toISOString(), detail: failureDetail, screenshots: outDir, rejectedTo },
        null,
        2,
      ),
    );
  } catch (error) {
    log.warn(`[bundle:zaicode] could not record the failed staged boot (${error.message}).`);
  }
  try {
    move(hidden ? verifying : builtDir, rejectedTo);
    log.error(
      `[bundle:zaicode] boot gate FAILED: the staged build was moved to ${rejectedTo}; the launcher keeps the last good build.`,
    );
    return { ok: false, action: "rejected", rejectedTo };
  } catch (error) {
    log.error(
      `[bundle:zaicode] boot gate FAILED and the staged build could not be moved aside (${error.message}): the launcher refuses to apply it until a later build passes the gate.`,
    );
    return { ok: false, action: "rejected" };
  }
}

function formatSmokeFailureDetail(result) {
  const parts = [];
  if (result?.status !== undefined && result?.status !== null) parts.push(`status=${result.status}`);
  if (result?.signal) parts.push(`signal=${result.signal}`);
  if (result?.error) {
    const err = result.error;
    parts.push(`error=${err instanceof Error ? err.message : String(err)}`);
  }
  return parts.length > 0 ? parts.join(", ") : "status=null";
}

/**
 * Where the boot gate copies the build: a temp folder outside the source tree with
 * no node_modules on the way up, so a package app.asar lacks cannot be found by
 * Node walking up from the copy.
 */
export function bootSmokeStagingBase({ repoRoot, env = process.env, fallbackTemp = tmpdir(), exists = existsSync }) {
  const root = resolve(repoRoot);
  const candidates = [env?.LOCALAPPDATA, env?.TEMP, env?.TMP, fallbackTemp].filter(Boolean);
  for (const candidate of candidates) {
    const base = resolve(candidate, "zaicode-boot-smoke");
    const rel = relative(root, base);
    if (rel === "" || (!rel.startsWith("..") && !isAbsolute(rel))) continue;
    let dir = base;
    let shadowed = false;
    for (;;) {
      if (exists(join(dir, "node_modules"))) {
        shadowed = true;
        break;
      }
      const up = dirname(dir);
      if (up === dir) break;
      dir = up;
    }
    if (!shadowed) return base;
  }
  throw new Error(
    `boot gate: no temp folder outside the source tree ${root} without node_modules above it to stage the build in`,
  );
}

function defaultSmoke({ repoRoot, executable, outDir, env }) {
  const originalDir = dirname(executable);
  const receiptPath = resolve(dirname(originalDir), "boot-receipt.json");
  // Always boot a copy outside the source tree. Started in place, Node resolves a
  // package app.asar lacks by walking up into the build tree's node_modules, so a
  // package that cannot start anywhere else passed this gate (zod/croner/smol-toml).
  // Staging used to depend on the path containing "___vac", i.e. on one machine.
  const tempBase = bootSmokeStagingBase({ repoRoot, env });
  mkdirSync(tempBase, { recursive: true });
  const tempDir = resolve(tempBase, `smoke-${Date.now()}`);
  cpSync(originalDir, tempDir, { recursive: true });
  const targetExe = resolve(tempDir, "ZAICODE.exe");

  try {
    return spawnSync(
      process.execPath,
      [
        resolve(repoRoot, "packages/desktop/scripts/verify-zaicode-boot.cjs"),
        targetExe,
        "--out",
        outDir,
        "--receipt",
        receiptPath,
      ],
      { cwd: tempDir, stdio: "inherit", timeout: 420_000, env },
    );
  } finally {
    if (tempDir) {
      try {
        rmSync(tempDir, { recursive: true, force: true, maxRetries: 3 });
      } catch {}
    }
  }
}

import assert from "node:assert/strict";
import { join } from "node:path";
import test from "node:test";
import {
  buildToolchainPreflight,
  formatToolchainPreflightLine,
  formatToolchainRefusal,
  nodeSatisfiesEngines,
  PNPM_ENV_OVERRIDE,
  readPinnedPnpmVersion,
  resolvePnpmExecutable,
} from "./toolchain-preflight.mjs";

/**
 * The packaging step used to spawn the bare name `pnpm.cmd` and accept whatever
 * PATH answered. These tests pin the replacement: the pin is read from the
 * repository, the executable is resolved from a declared order, a workspace
 * install beats a global major, and a missing manager is a named environment
 * fact with one supported recovery rather than a `spawn ENOENT` mid-build.
 */

const platform = "win32";
const repoRoot = join("/repo", "zcode");
const workspaceRoot = "/repo";
const localDir = join(workspaceRoot, ".tools", "pnpm10", "node_modules", ".bin");
const pathDir = join("/global", "pnpm");

function fakeFs(paths) {
  const known = new Set(paths);
  return {
    exists: (path) => known.has(path),
    dirExists: (path) => known.has(path),
    readText: (path) => {
      throw Object.assign(new Error(`ENOENT ${path}`), { code: "ENOENT" });
    },
  };
}

const packageJson = JSON.stringify({ name: "zcode", version: "3.14.0", packageManager: "pnpm@10.33.2", engines: { node: ">=24.0.0" } });

function preflight(paths, overrides = {}) {
  const fs = fakeFs(paths);
  return buildToolchainPreflight({
    repoRoot,
    workspaceRoot,
    platform,
    arch: "x64",
    nodeVersion: "v24.14.0",
    nodeExecutable: "C:/nodejs/node.exe",
    pathEntries: [pathDir],
    env: {},
    exists: fs.exists,
    dirExists: fs.dirExists,
    readText: (path) => {
      if (path === join(repoRoot, "package.json")) return packageJson;
      if (path === join(repoRoot, "pnpm-lock.yaml")) return "lockfileVersion: '9.0'\n";
      return fs.readText(path);
    },
    ...overrides,
  });
}

test("1. the pin is read from package.json#packageManager", () => {
  assert.equal(readPinnedPnpmVersion(packageJson), "10.33.2");
  assert.equal(readPinnedPnpmVersion(JSON.stringify({ packageManager: "npm@10.0.0" })), null);
  assert.equal(readPinnedPnpmVersion("not json"), null);
});

test("2. a workspace-local pinned install beats a global pnpm on PATH", () => {
  const local = join(localDir, "pnpm.cmd");
  const global = join(pathDir, "pnpm.cmd");
  const resolved = resolvePnpmExecutable({
    platform,
    workspaceRoot,
    repoRoot,
    pathEntries: [pathDir],
    env: {},
    exists: fakeFs([local, global]).exists,
  });
  assert.deepEqual(resolved, { executable: local, source: "workspace-pinned" });
});

test("3. PATH is still used when no local install exists", () => {
  const global = join(pathDir, "pnpm.cmd");
  const resolved = resolvePnpmExecutable({
    platform,
    workspaceRoot,
    repoRoot,
    pathEntries: [pathDir],
    env: {},
    exists: fakeFs([global]).exists,
  });
  assert.deepEqual(resolved, { executable: global, source: "path" });
});

test("4. an explicit override wins over discovery", () => {
  const local = join(localDir, "pnpm.cmd");
  const explicit = join("/opt", "pnpm.cmd");
  const resolved = resolvePnpmExecutable({
    platform,
    workspaceRoot,
    repoRoot,
    pathEntries: [pathDir],
    env: { [PNPM_ENV_OVERRIDE]: explicit },
    exists: fakeFs([local, explicit]).exists,
  });
  assert.deepEqual(resolved, { executable: explicit, source: "override" });
});

test("5. a missing package manager is a named environment fact with one supported recovery", () => {
  const report = preflight([join(repoRoot, "node_modules"), join(repoRoot, "node_modules", ".bin", "electron-builder.cmd")]);
  assert.equal(report.ok, false);
  assert.equal(report.packageManager.expected, "10.33.2");
  assert.equal(report.packageManager.effective, null);
  assert.ok(report.missing.some((item) => item.includes("pnpm@10.33.2")));
  assert.ok(report.recovery.some((item) => item.includes("npm install --prefix")));
  assert.ok(report.recovery.some((item) => item.includes(PNPM_ENV_OVERRIDE)));
  assert.match(formatToolchainRefusal(report), /packaging cannot start/);
  assert.match(formatToolchainRefusal(report), /supported recovery/);
});

test("6. installed workspace with a missing electron-builder is reported, not assumed", () => {
  const report = preflight([join(localDir, "pnpm.cmd"), join(repoRoot, "node_modules")]);
  assert.equal(report.ok, false);
  assert.equal(report.packageManager.effectiveSource, "workspace-pinned");
  assert.ok(report.missing.some((item) => item.includes("electron-builder")));
  assert.ok(report.recovery.some((item) => item.includes("pnpm install --frozen-lockfile")));
});

test("7. a complete environment passes and names the topology", () => {
  const report = preflight([
    join(localDir, "pnpm.cmd"),
    join(repoRoot, "node_modules"),
    join(repoRoot, "node_modules", ".bin", "electron-builder.cmd"),
  ]);
  assert.equal(report.ok, true);
  assert.equal(report.workspace.lockfileVersion, "9.0");
  assert.equal(report.node.enginesSatisfied, true);
  assert.match(formatToolchainPreflightLine(report), /pnpm 10\.33\.2 .*workspace-pinned/);
});

test("8. engines.node is compared, never assumed", () => {
  assert.equal(nodeSatisfiesEngines("v24.14.0", ">=24.0.0"), true);
  assert.equal(nodeSatisfiesEngines("v22.1.0", ">=24.0.0"), false);
  assert.equal(nodeSatisfiesEngines("v22.1.0", "some-floating-range"), null);
});

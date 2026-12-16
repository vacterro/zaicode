import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  managedSuiteFromEnv,
  saipenChildEnvironment,
  resolveSaipenLauncher,
} from "@zcode/shared/node";
import { applyManagedSuiteEnvironment } from "../src/main/zaicodeManagedSuite.js";

test("direct launch binds each marked suite to its own private runtime", (t) => {
  const parent = mkdtempSync(join(tmpdir(), "zaicode-suite-"));
  t.after(() => rmSync(parent, { recursive: true, force: true }));
  const inherited: NodeJS.ProcessEnv = {
    SAIPEN_HOME: "elsewhere",
    Saipen_Host_Session: "stale",
    SAIPEN_TASK_FILE: "stale",
    SAIMAIL_WORKSPACE: "global",
    ZAICODE_SAIMAIL_CLI: "external",
    PYTHONPATH: "global",
    ZAICODE_ROUTER_URL: "external",
    ZAICODE_ROUTER_PACKAGE: "external",
    Path: "external",
    ZAICODE_INSTALL_ROOT: "other",
    ZAICODE_INSTALL_POLICY: "EXTERNAL_INTEGRATION",
    KEEP: "yes",
  };
  for (const name of ["Suite 1", "Suite Два"]) {
    const root = join(parent, name);
    const exe = join(root, "zcode", "packages", "desktop", "dist", "win-unpacked", "ZAICODE.exe");
    const env: NodeJS.ProcessEnv = { ...inherited };
    assert.equal(applyManagedSuiteEnvironment(exe, env), false);
    assert.deepEqual(env, inherited);
    mkdirSync(join(root, "install"), { recursive: true });
    const pending = join(root, "install", "payload-pending.json");
    writeFileSync(pending, "{}");
    assert.throws(() => applyManagedSuiteEnvironment(exe, env), /pending/);
    rmSync(pending);
    writeFileSync(join(root, "install", "payload-meta.json"), "{}");
    assert.throws(() => applyManagedSuiteEnvironment(exe, env), /Incomplete/);
    writeFileSync(
      join(root, "install", "install-state.json"),
      '\uFEFF{"policy":"MANAGED_INSTALL"}',
    );
    assert.equal(applyManagedSuiteEnvironment(exe, env), true);
    assert.equal(env.ZAICODE_INSTALL_ROOT, root);
    assert.equal(env.ZAICODE_INSTALL_POLICY, "MANAGED_INSTALL");
    assert.equal(env.ZAICODE_SAIMAIL_CLI, join(root, ".venv", "Scripts", "saimail-local.exe"));
    // SAIPEN 0.x only: no 8.x home, Python or ingress hook variable, and an inherited one is dropped.
    for (const key of [
      "SAIPEN_HOME",
      "SAIPEN_PYTHON",
      "SAIPEN_INGRESS_HOOK",
      "Saipen_Host_Session",
      "SAIPEN_TASK_FILE",
      "SAIMAIL_WORKSPACE",
      "PYTHONPATH",
      "ZAICODE_ROUTER_URL",
      "ZAICODE_ROUTER_PACKAGE",
      "Path",
    ]) {
      assert.equal(env[key], undefined);
    }
    assert.equal(env.KEEP, "yes");
    assert.equal(env.PATH?.split(";")[0], join(root, ".venv", "Scripts"));
    assert.ok(!env.PATH?.split(";").includes(join(root, "saipen", "bin")), "no SAIPEN 8.x bin on PATH");
    const profile = join(root, ".zaicode", "home");
    const child = saipenChildEnvironment({
      ...env,
      UserProfile: "elsewhere",
      HOME: "other",
      SAIPEN_HOST_SESSION: "current",
    });
    assert.equal(child.USERPROFILE, profile);
    assert.equal(child.HOME, profile);
    assert.equal(child.ZAICODE_HOME, profile);
    assert.equal(child.SAIPEN_HOST_SESSION, "current");
    assert.equal(child.UserProfile, undefined);
    assert.equal(env.USERPROFILE, undefined);
    assert.ok(managedSuiteFromEnv(env));
    assert.equal(resolveSaipenLauncher("other", "win32", env), null);
    // An 8.x launcher an older suite left behind is never used.
    mkdirSync(join(root, "saipen", "bin"), { recursive: true });
    writeFileSync(join(root, "saipen", "bin", "saipen.cmd"), "");
    assert.equal(resolveSaipenLauncher(join(root, "saipen"), "win32", env), null);
    const first = { ...env };
    applyManagedSuiteEnvironment(exe, env);
    assert.deepEqual(env, first);
  }
});

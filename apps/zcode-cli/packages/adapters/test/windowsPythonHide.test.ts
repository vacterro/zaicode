import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import {
  applyWindowsPythonNoWindowEnv,
  ensureWindowsPythonNoWindowDir,
  WINDOWS_HIDE_SUBPROCESS_ENV,
} from "../src/exec/windows-python-hide.js";

test("applyWindowsPythonNoWindowEnv injects sitecustomize dir idempotently on win32", () => {
  const env: Record<string, string | undefined> = {
    PYTHONPATH: "C:\\existing\\lib",
  };
  applyWindowsPythonNoWindowEnv(env, "win32");
  const dir = ensureWindowsPythonNoWindowDir();
  assert.ok(dir, "helper dir created");
  assert.equal(env[WINDOWS_HIDE_SUBPROCESS_ENV], "1");
  assert.ok(env.PYTHONPATH?.startsWith(`${dir};`), "helper dir prepended to PYTHONPATH");
  assert.ok(env.PYTHONPATH?.includes("C:\\existing\\lib"), "existing PYTHONPATH preserved");
  assert.equal(existsSync(join(dir!, "sitecustomize.py")), true);
  assert.ok(readFileSync(join(dir!, "sitecustomize.py"), "utf8").includes("CREATE_NO_WINDOW"));

  const before = env.PYTHONPATH;
  applyWindowsPythonNoWindowEnv(env, "win32");
  assert.equal(env.PYTHONPATH, before, "idempotent on repeated calls");
});

test("applyWindowsPythonNoWindowEnv is a no-op on non-win32 platforms", () => {
  const env: Record<string, string | undefined> = { PYTHONPATH: "/usr/lib/py" };
  applyWindowsPythonNoWindowEnv(env, "linux");
  assert.equal(env[WINDOWS_HIDE_SUBPROCESS_ENV], undefined);
  assert.equal(env.PYTHONPATH, "/usr/lib/py");
});

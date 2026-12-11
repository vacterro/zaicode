import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  getInkwellDir,
  resolveInkwellDir,
  setInkwellDir,
} from "../src/paths.js";
import { prepareInkwellDirUpdate } from "../src/setting/inkwellDir.js";

/**
 * T-675: the agent inkwell is a configurable scratch root. The default must
 * work with zero configuration, a custom folder must be created and verified,
 * and it must stay a separate setting from the sessions database folder.
 */

function scratch<T>(run: (root: string) => Promise<T>): Promise<T> {
  const root = mkdtempSync(join(tmpdir(), "zaicode-inkwell-"));
  return run(root).finally(() => rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 }));
}

/**
 * Hermetic: the host that spawns an agent exports ZCODE_INKWELL_DIR, so a test
 * of the zero-configuration default must not inherit that value.
 */
function withoutHostInkwell<T>(run: () => T): T {
  const saved = process.env.ZCODE_INKWELL_DIR;
  delete process.env.ZCODE_INKWELL_DIR;
  try {
    return run();
  } finally {
    if (saved === undefined) delete process.env.ZCODE_INKWELL_DIR;
    else process.env.ZCODE_INKWELL_DIR = saved;
  }
}

test("T-675: the default inkwell lives under the system temp folder and needs no setting", () => {
  withoutHostInkwell(() => {
    setInkwellDir(null);
    assert.equal(getInkwellDir(), null, "no custom folder until the operator sets one");
    const resolved = resolveInkwellDir();
    assert.equal(resolved, join(tmpdir(), "zcode-inkwell"));
    assert.ok(resolved.startsWith(tmpdir()), "default sits on the system temp drive, in one named folder");
  });
});

test("T-675: a custom inkwell overrides the default and reset restores it", () => {
  withoutHostInkwell(() => {
    setInkwellDir("V:\\_SAVE_V\\ZAICODE_INKWELL");
    assert.equal(getInkwellDir(), "V:\\_SAVE_V\\ZAICODE_INKWELL");
    assert.equal(resolveInkwellDir(), "V:\\_SAVE_V\\ZAICODE_INKWELL");
    setInkwellDir("  ");
    assert.equal(getInkwellDir(), null, "blank input is not a custom folder");
    setInkwellDir(null);
  });
});

test("T-675: a custom inkwell folder is created when it does not exist yet", async () => {
  await scratch(async (root) => {
    const target = join(root, "deep", "inkwell");
    const prepared = await prepareInkwellDirUpdate(target);
    assert.equal(prepared.isDefault, false);
    assert.equal(prepared.created, true);
    assert.equal(prepared.dir, target);
    assert.equal(existsSync(target), true, "the folder exists after the update");
  });
});

test("T-675: an existing inkwell folder is reused, never recreated or copied into", async () => {
  await scratch(async (root) => {
    const first = await prepareInkwellDirUpdate(root);
    assert.equal(first.created, false, "an existing folder is not reported as created");
    const second = await prepareInkwellDirUpdate(root);
    assert.equal(second.created, false);
    assert.equal(second.dir, root);
  });
});

test("T-675: relative paths are refused with a readable reason", async () => {
  await assert.rejects(
    () => prepareInkwellDirUpdate("relative\\inkwell"),
    /absolute path/,
  );
});

test("T-675: resetting to the default still guarantees the default folder exists", async () => {
  const prepared = await prepareInkwellDirUpdate("");
  assert.equal(prepared.isDefault, true);
  assert.equal(prepared.dir, resolveInkwellDir());
  assert.equal(existsSync(prepared.dir), true);
});

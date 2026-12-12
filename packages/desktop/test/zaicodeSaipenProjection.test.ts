import assert from "node:assert/strict";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { getZaicodeSaipenProjection, zaicodeSaipenProjections } from "../src/main/zaicodeSaipenProjection.js";

// T-43 fault matrix, stale-snapshot: a SAIPEN launcher that failed once must be
// asked again without waiting for STATE / BOARD / LOG to change.

const LAUNCHER = [
  "@echo off",
  'if exist "%~dp0fail.flag" exit /b 1',
  'echo {"ok":true,"phase":"BUILD","claimed_ticket":"T-1"}',
  "",
].join("\r\n");

test("a failed projection is retried after a few seconds, a good one is kept until the files change", { skip: process.platform !== "win32" }, async () => {
  const base = mkdtempSync(join(tmpdir(), "zaicode-projection-"));
  const home = join(base, "home");
  const project = join(base, "project");
  const saved = process.env.SAIPEN_HOME;
  try {
    mkdirSync(join(home, "bin"), { recursive: true });
    writeFileSync(join(home, "bin", "saipen.cmd"), LAUNCHER);
    mkdirSync(join(project, ".saipen"), { recursive: true });
    for (const name of ["STATE.md", "BOARD.md", "LOG.md"]) writeFileSync(join(project, ".saipen", name), `# ${name}\n`);
    process.env.SAIPEN_HOME = home;

    const flag = join(home, "bin", "fail.flag");
    writeFileSync(flag, "");
    assert.equal(await getZaicodeSaipenProjection(project), null, "the failing launcher gives no projection");
    unlinkSync(flag);
    assert.equal(await getZaicodeSaipenProjection(project), null, "within the retry window the failure is still cached");

    await new Promise((resolve) => setTimeout(resolve, 5200));
    const back = await getZaicodeSaipenProjection(project);
    assert.equal(back?.phase, "BUILD", "after the retry window SAIPEN is asked again, with no file change");
    assert.equal(back?.claimedTicket, "T-1");

    writeFileSync(flag, "");
    assert.equal((await getZaicodeSaipenProjection(project))?.phase, "BUILD", "a good answer stays cached while the files are unchanged");
  } finally {
    if (saved === undefined) delete process.env.SAIPEN_HOME;
    else process.env.SAIPEN_HOME = saved;
    rmSync(base, { recursive: true, force: true });
  }
});

test("full quit waits for the live Windows status helper to exit", { skip: process.platform !== "win32" }, async () => {
  const base = mkdtempSync(join(tmpdir(), "zaicode status shutdown-"));
  const saved = process.env.SAIPEN_HOME;
  const marker = join(base, "running");
  try {
    mkdirSync(join(base, "bin"));
    mkdirSync(join(base, ".saipen"));
    writeFileSync(join(base, ".saipen", "STATE.md"), "# test");
    writeFileSync(join(base, "bin", "saipen.cmd"), '@echo off\r\n"' + process.execPath + '" helper.cjs\r\n');
    writeFileSync(join(base, "helper.cjs"), [
      'require("node:fs").writeFileSync("running", String(process.pid))',
      'setTimeout(() => console.log(\'{"ok":true,"phase":"BUILD"}\'), 5000)',
    ].join("\n"));
    process.env.SAIPEN_HOME = base;
    const result = getZaicodeSaipenProjection(base, 42);
    for (let i = 0; i < 250 && !existsSync(marker); i++) await delay(20);
    assert.ok(existsSync(marker), "the helper started");
    const helper = Number(readFileSync(marker, "utf8"));
    assert.ok(Number.isInteger(helper) && helper > 0);
    const start = Date.now();
    await zaicodeSaipenProjections.shutdown();
    assert.equal(await result, null);
    assert.ok(Date.now() - start < 4000, "shutdown cancelled the command before its natural exit");
    assert.throws(() => process.kill(helper, 0), { code: "ESRCH" });
    assert.equal(await getZaicodeSaipenProjection(base, 42), null);
  } finally {
    await zaicodeSaipenProjections.shutdown();
    if (saved === undefined) delete process.env.SAIPEN_HOME;
    else process.env.SAIPEN_HOME = saved;
    rmSync(base, { recursive: true, force: true });
  }
});

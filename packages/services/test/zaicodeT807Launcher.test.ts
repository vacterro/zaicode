import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { runLauncherDefault, SaipenWriteUnconfirmed, shutdownSaipenLaunchers } from "../src/zaicode/zaicodeSaipenOwnership.js";

test("Windows status jobs drain descendants and preserve committed writes", { skip: process.platform !== "win32" }, async () => {
  const root = mkdtempSync(join(tmpdir(), "T807 & launcher "));
  const cmd = join(root, "probe.cmd");
  writeFileSync(cmd, '@echo off\r\n"' + process.execPath + '" worker.cjs %*\r\n');
  const run = (kind: string, ms = 5000) => runLauncherDefault(cmd, [kind], root, ms);
  try {
    writeFileSync(join(root, "worker.cjs"), [
      'const fs = require("node:fs")',
      'process.stderr.write("x".repeat(4 * 1024 * 1024))',
      'if (process.argv[2] === "status") {',
      ' const helper = require("node:child_process").spawn(process.execPath, ["-e", "setTimeout(()=>{},7000)"], {stdio:"ignore"})',
      ' fs.writeFileSync("tree", [process.pid, helper.pid].join(","))',
      '} else setTimeout(()=>fs.writeFileSync("receipt","ok"),450)',
    ].join("\n"));
    await assert.rejects(run("status", 1800), /job empty/);
    for (const id of readFileSync(join(root, "tree"), "utf8").split(",")) {
      assert.throws(() => process.kill(Number(id), 0), { code: "ESRCH" });
    }
    await assert.rejects(run("collect", 100), SaipenWriteUnconfirmed);
    await assert.rejects(run("collect"), /still pending/);
    await shutdownSaipenLaunchers();
    assert.equal(readFileSync(join(root, "receipt"), "utf8"), "ok");
    await assert.rejects(run("status"), /shutting down/);
  } finally {
    await shutdownSaipenLaunchers().catch(() => undefined);
    rmSync(root, { recursive: true, force: true });
  }
});

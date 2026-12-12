import { test } from "node:test";
import assert from "node:assert/strict";
import { attachProcessToWindowsJobObject } from "../../adapters/src/mcp/windows-job-object.js";
import { runOperatorIngressHookProcess } from "../src/zcode-protocol-v4/commands/operator-ingress-process.js";

const run = (script: string, ms = 5000) =>
  runOperatorIngressHookProcess(process.execPath, ["-e", script], "{}", process.cwd(), process.env, ms);

test("failed detach never closes a kill-on-close job", async () => {
  let closed = 0;
  let attempts = 0;
  const job = await attachProcessToWindowsJobObject(1234, {
    platform: "win32",
    api: {
      create: () => ({}),
      assign: () => true,
      terminate() { assert.fail(); },
      close() { closed++; },
      detach() {
        if (++attempts === 1) throw Error("denied");
      },
    },
  });
  assert.ok(job);
  job.detachAndClose();
  assert.equal(closed, 0);
  job.detachAndClose();
  job.detachAndClose();
  assert.equal(closed, 1);
});

test("ingress drains noisy stderr while reading UTF-8 output", async () => {
  const result = await run("process.stderr.write('x'.repeat(4*1024*1024)); process.stdout.write('Õя')");
  assert.deepEqual(result, { stdout: "Õя", exitCode: 0, error: null });
});

test("oversized ingress answers fail closed", async () => {
  const result = await run("process.stdout.write('x'.repeat(4*1024*1024))");
  assert.match(result.error ?? "", /limit/);
  assert.equal(result.stdout, "");
});

test("ingress reports missing interpreter", async () => {
  const result = await runOperatorIngressHookProcess("no-interpreter-T807", [], "{}", process.cwd(), process.env, 3000);
  assert.match(result.error ?? "", /could not be started/);
});

test("Windows ingress timeout confirms job exit even when descendants ignore pipes", {
  skip: process.platform !== "win32",
}, async () => {
  const result = await run(`
    const child = require("node:child_process").spawn(process.execPath,
      ["-e", "setTimeout(()=>{},6000)"], {stdio: "ignore", windowsHide: true});
    process.stdout.write(JSON.stringify([process.pid,child.pid]));
    setTimeout(()=>{},6000);
  `, 1200);
  assert.match(result.error ?? "", /job empty/);
  for (const id of JSON.parse(result.stdout)) {
    assert.throws(() => process.kill(id, 0), { code: "ESRCH" });
  }
});

test("admitted hook may complete during shutdown grace", async () => {
  const result = await run("setTimeout(() => process.stdout.write('committed'), 300)", 200);
  assert.deepEqual(result, { stdout: "committed", exitCode: 0, error: null });
});

test("broker startup leaves an independent child alive after launcher exit", {
  skip: process.platform !== "win32",
}, async () => {
  const result = await runOperatorIngressHookProcess(process.execPath, ["-e", `
    const child = require("node:child_process").spawn(process.execPath,
      ["-e", "setTimeout(()=>{},1200)"], {detached: true, stdio: "ignore", windowsHide: true});
    child.unref();
    process.stdout.write(String(child.pid));
  `], "", process.cwd(), process.env, 3000, "independent-service");
  assert.equal(result.error, null);
  const id = Number(result.stdout);
  assert.ok(Number.isInteger(id) && id > 0);
  assert.equal(process.kill(id, 0), true);
  await new Promise((resolve) => setTimeout(resolve, 2000));
  assert.throws(() => process.kill(id, 0), { code: "ESRCH" });
});

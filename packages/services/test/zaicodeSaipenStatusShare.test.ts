import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  SAIPEN_STATUS_SHARE_TTL_MS,
  SaipenStatusShare,
  runSaipenStatus,
  saipenStatusStamp,
} from "../src/zaicode/zaicodeSaipenStatusShare.js";

/**
 * SRC-610:R007 (performance audit H2): the audit-loop ownership check and the
 * autopilot grant each spawned their own `saipen status --json` (5.8-6.2
 * CPU-seconds a run) and shared nothing.
 */

function counting(output = '{"ok":true}') {
  const calls: string[][] = [];
  const runner = async (_launcher: string, args: string[]) => {
    calls.push(args);
    return output;
  };
  return { calls, runner };
}

test("two callers inside the window with unchanged files share one run", async () => {
  let now = 0;
  const share = new SaipenStatusShare({ stamp: () => "s1", now: () => now });
  const { calls, runner } = counting();
  const [a, b] = await Promise.all([
    share.status(runner, "L", "V:/p"),
    share.status(runner, "L", "V:/p"),
  ]);
  assert.equal(a, b);
  now += SAIPEN_STATUS_SHARE_TTL_MS - 1;
  await share.status(runner, "L", "V:/p");
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0], ["status", "--json", "--project-root", "V:/p"]);
});

test("a changed stamp, an expired window or another project is a new run", async () => {
  let now = 0;
  let stamp = "s1";
  const share = new SaipenStatusShare({ stamp: () => stamp, now: () => now });
  const { calls, runner } = counting();
  await share.status(runner, "L", "V:/p");
  stamp = "s2";
  await share.status(runner, "L", "V:/p");
  assert.equal(calls.length, 2, "a checkpoint moved the files");
  now += SAIPEN_STATUS_SHARE_TTL_MS;
  await share.status(runner, "L", "V:/p");
  assert.equal(calls.length, 3, "the window expired");
  await share.status(runner, "L", "V:/q");
  assert.equal(calls.length, 4, "another project");
});

test("a failed run allows one prompt retry", async () => {
  const share = new SaipenStatusShare({ stamp: () => "s1", now: () => 0 });
  let calls = 0;
  const failing = async () => {
    calls += 1;
    throw new Error("launcher busy");
  };
  await assert.rejects(share.status(failing, "L", "V:/p"), /launcher busy/);
  await assert.rejects(share.status(failing, "L", "V:/p"), /launcher busy/);
  assert.equal(calls, 2);
});

test("a slow read remains single-flight beyond TTL, then TTL starts at completion", async () => {
  let now = 0;
  const share = new SaipenStatusShare({ stamp: () => "s", now: () => now, ttlMs: 10 });
  const gate = Promise.withResolvers<string>();
  let calls = 0;
  const read = () =>
    share.status(
      () => {
        calls++;
        return gate.promise;
      },
      "L",
      "V:/p",
    );
  const first = read();
  now = 20;
  const second = read();
  gate.resolve("answer");
  assert.deepEqual(await Promise.all([first, second, read()]), ["answer", "answer", "answer"]);
  now = 29;
  await read();
  assert.equal(calls, 1);
  now = 30;
  await read();
  assert.equal(calls, 2);
});

test("changed generations coalesce behind a slow read and cannot consume the stale result", async () => {
  let stamp = "A";
  const share = new SaipenStatusShare({ stamp: () => stamp });
  const gate = Promise.withResolvers<string>();
  const calls: string[] = [];
  const read = () =>
    share.status(
      async () => {
        calls.push(stamp);
        return calls.length === 1 ? gate.promise : stamp;
      },
      "L",
      "V:/p",
    );
  const old = read();
  stamp = "B";
  const next = read();
  stamp = "C";
  const last = read();
  assert.deepEqual(calls, ["A"]);
  gate.resolve("A");
  await assert.rejects(old, /stale/i);
  assert.deepEqual(await Promise.all([next, last]), ["C", "C"]);
  assert.deepEqual(calls, ["A", "C"]);
});

test("repeated failures back off on demand, even during stamp churn, then recover", async () => {
  let now = 0;
  let calls = 0;
  const share = new SaipenStatusShare({ stamp: () => String(now), now: () => now });
  const read = () =>
    share.status(
      async () => {
        if (++calls <= 2) throw new Error("busy");
        return "ok";
      },
      "L",
      "V:/p",
    );
  for (now = 0; now < 100; now++) await assert.rejects(read(), /busy/);
  assert.equal(calls, 2);
  now = 60_000;
  assert.equal(await read(), "ok");
  assert.equal(calls, 3);
});

test(
  "Windows spelling variants share only the same launcher and project",
  { skip: process.platform !== "win32" },
  async () => {
    const share = new SaipenStatusShare({ stamp: () => "s" });
    const { calls, runner } = counting();
    await share.status(runner, process.execPath, process.cwd());
    await share.status(
      runner,
      process.execPath.toUpperCase(),
      process.cwd().toLowerCase().replaceAll("\\", "/") + "/",
    );
    await share.status(runner, "different.cmd", process.cwd());
    assert.equal(calls.length, 2);
  },
);

test("an injected runner is run as before, unshared", async () => {
  const injected = counting();
  const fallback = counting();
  await runSaipenStatus(injected.runner, fallback.runner, "L", "V:/p");
  await runSaipenStatus(injected.runner, fallback.runner, "L", "V:/p");
  assert.equal(injected.calls.length, 2);
  assert.equal(fallback.calls.length, 0);
});

test("the stamp moves with STATE, BOARD, LOG and the recovery journal", () => {
  const base = mkdtempSync(join(tmpdir(), "zaicode-status-share-"));
  try {
    const memory = join(base, ".saipen");
    mkdirSync(join(memory, "recovery", "ops"), { recursive: true });
    for (const name of ["STATE.md", "BOARD.md", "LOG.md"]) writeFileSync(join(memory, name), "x");
    const before = saipenStatusStamp(base);
    assert.equal(saipenStatusStamp(base), before, "unchanged files, same stamp");
    const later = new Date(Date.now() + 60_000);
    utimesSync(join(memory, "LOG.md"), later, later);
    const afterLog = saipenStatusStamp(base);
    assert.notEqual(afterLog, before);
    writeFileSync(join(memory, "recovery", "ops", "op-1.json"), "{}");
    assert.notEqual(saipenStatusStamp(base), afterLog);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test("both production callers go through the shared path", async () => {
  const { readFileSync } = await import("node:fs");
  for (const file of ["zaicodeSaipenOwnership.ts", "zaicodeSaipenGrant.ts"]) {
    const source = readFileSync(new URL(`../src/zaicode/${file}`, import.meta.url), "utf8");
    assert.match(
      source,
      /runSaipenStatus\(runner, runLauncherDefault, launcher, workspacePath\)/,
      file,
    );
    assert.doesNotMatch(source, /runner\(launcher, \["status", "--json"/, file);
  }
});

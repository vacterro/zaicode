import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readdir, rm, stat, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import test from "node:test";
import { acquireFileLock } from "@zcode/shared/node";
import { ZCODE_FILE_LOCK_TIMEOUT_ERROR_CODE } from "@zcode/shared";

/**
 * A writer can die in every window of acquireFileLock. Each test leaves the
 * lock exactly as that crash would and proves the next writer still gets in:
 * a lock that outlives its owner must never block forever.
 */
const DELAYS = [10, 20, 40] as const;
const GRACE_MS = 100;
const MAX_WAIT_MS = 4_000;
const LOCK_MODULE = pathToFileURL(
  fileURLToPath(new URL("../src/node/atomicFileLock.ts", import.meta.url)),
).href;

async function scratch(t: test.TestContext): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "zcode-lock-crash-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

async function backdate(path: string): Promise<void> {
  const past = new Date(Date.now() - 60_000);
  await utimes(path, past, past);
}

test("a crash between mkdir and the owner write leaves a lock the next writer reclaims", async (t) => {
  const target = join(await scratch(t), "state.json");
  await mkdir(`${target}.lock`);
  await backdate(`${target}.lock`);

  const release = await acquireFileLock(target, DELAYS, GRACE_MS, MAX_WAIT_MS);
  await release();
  await assert.rejects(stat(`${target}.lock`), { code: "ENOENT" });
});

test("a torn owner file left by a crash mid-write is reclaimed after the grace", async (t) => {
  const target = join(await scratch(t), "state.json");
  await mkdir(`${target}.lock`);
  const owner = join(`${target}.lock`, "owner-crashed.json");
  await writeFile(owner, '{"pid":', "utf-8");
  await backdate(owner);

  const release = await acquireFileLock(target, DELAYS, GRACE_MS, MAX_WAIT_MS);
  const owners = await readdir(`${target}.lock`);
  assert.equal(owners.length, 1);
  assert.notEqual(owners[0], "owner-crashed.json");
  await release();
});

test("a fresh ownerless lock is respected until its grace runs out", async (t) => {
  const target = join(await scratch(t), "state.json");
  await mkdir(`${target}.lock`);
  const startedAt = Date.now();

  const release = await acquireFileLock(target, DELAYS, GRACE_MS, MAX_WAIT_MS);
  // A writer between mkdir and its owner write is alive: it gets the grace.
  assert.ok(Date.now() - startedAt >= GRACE_MS - 20, "reclaimed before the grace");
  await release();
});

test("a writer process killed while holding the lock does not strand it", async (t) => {
  const target = join(await scratch(t), "state.json");
  const script = join(await scratch(t), "hold-and-die.mjs");
  await writeFile(
    script,
    [
      `const { acquireFileLock } = await import(${JSON.stringify(LOCK_MODULE)});`,
      `await acquireFileLock(${JSON.stringify(target)}, [10], 100, 4000);`,
      // Dies holding the lock: no release, no finally, no exit handlers.
      "process.exit(9);",
    ].join("\n"),
    "utf-8",
  );
  const child = spawnSync(process.execPath, ["--import", "tsx", script], {
    cwd: fileURLToPath(new URL("..", import.meta.url)),
    encoding: "utf-8",
    windowsHide: true,
    timeout: 60_000,
  });
  assert.equal(child.status, 9, child.stderr);
  const left = await readdir(`${target}.lock`);
  assert.equal(left.length, 1, "the dead writer left its owner file");

  // The owner PID is dead: no grace is owed, the lock is taken at once.
  const startedAt = Date.now();
  const release = await acquireFileLock(target, DELAYS, 60_000, MAX_WAIT_MS);
  assert.ok(Date.now() - startedAt < 2_000, "a dead owner held the lock");
  await release();
});

test("a live owner is never evicted: the waiter times out instead", async (t) => {
  const target = join(await scratch(t), "state.json");
  const releaseFirst = await acquireFileLock(target, DELAYS, GRACE_MS, MAX_WAIT_MS);

  await assert.rejects(acquireFileLock(target, DELAYS, GRACE_MS, 300), {
    code: ZCODE_FILE_LOCK_TIMEOUT_ERROR_CODE,
  });
  await releaseFirst();

  const releaseSecond = await acquireFileLock(target, DELAYS, GRACE_MS, MAX_WAIT_MS);
  await releaseSecond();
});

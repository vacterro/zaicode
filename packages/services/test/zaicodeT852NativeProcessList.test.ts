// Run: node --import tsx --test test/zaicodeT852NativeProcessList.test.ts
// T-852 (X-2 §12, T818-W6): the process table comes from the native reader when it is there, and from
// PowerShell/CIM otherwise. Same identities either way; the native read is fast enough for the sweep budget.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  readWindowsProcessListAsync,
  resolveWindowsProcessListHelper,
  verifyWindowsProcessIdentityAsync,
} from "../src/process/windowsProcessListAsync.js";

const helper = fileURLToPath(
  new URL("../../desktop/bundled-tools/zaicode-process-list.exe", import.meta.url),
);
const WINDOWS_WITH_HELPER =
  process.platform !== "win32"
    ? { skip: "Windows process table" }
    : existsSync(helper)
      ? {}
      : {
          skip: "the native reader is not built (packages/desktop/scripts/build-process-list.mjs)",
        };

function withHelper<T>(value: string | undefined, run: () => Promise<T>): Promise<T> {
  const before = process.env.ZAICODE_PROCESS_LIST_HELPER;
  if (value === undefined) delete process.env.ZAICODE_PROCESS_LIST_HELPER;
  else process.env.ZAICODE_PROCESS_LIST_HELPER = value;
  return run().finally(() => {
    if (before === undefined) delete process.env.ZAICODE_PROCESS_LIST_HELPER;
    else process.env.ZAICODE_PROCESS_LIST_HELPER = before;
  });
}

function cimRows(): Map<number, string> {
  const out = execFileSync(
    "powershell.exe",
    [
      "-NoLogo",
      "-NoProfile",
      "-NonInteractive",
      "-Command",
      "Get-CimInstance Win32_Process | ForEach-Object { '{0} {1} {2}' -f $_.ProcessId, $_.ParentProcessId, $_.CreationDate.ToUniversalTime().Ticks }",
    ],
    { encoding: "utf8", windowsHide: true },
  );
  return new Map(
    out
      .split(/\r?\n/)
      .map((line) => line.trim().split(/\s+/))
      .filter((parts) => parts.length === 3)
      .map((parts) => [Number(parts[0]), parts.join(" ")]),
  );
}

test(
  "T-852 W6: the native reader prints what CIM prints, for every process both see",
  WINDOWS_WITH_HELPER,
  () => {
    const native = new Map(
      execFileSync(helper, [], { encoding: "utf8", windowsHide: true })
        .split(/\r?\n/)
        .filter(Boolean)
        .map((line) => [Number(line.split(" ")[0]), line]),
    );
    const cim = cimRows();
    const both = [...native.keys()].filter((pid) => cim.has(pid));
    assert.ok(both.length > 20, `a real table (${both.length} shared processes)`);
    // CIM's CreationDate carries microseconds: compare pid, parent and creation time at that precision.
    const micro = (line: string) => {
      const [pid, parent, ticks] = line.split(" ");
      return `${pid} ${parent} ${BigInt(ticks!) / 10n}`;
    };
    const differ = both.filter((pid) => micro(native.get(pid)!) !== micro(cim.get(pid)!));
    assert.deepEqual(differ, [], "parent and creation time agree");
    // Processes only one side saw are the ones that started or ended between the two reads.
    assert.ok(
      native.size >= cim.size - 20,
      `nothing systematically missing (${native.size} vs ${cim.size})`,
    );
    assert.ok(native.has(process.pid) && native.has(4), "this process and System are listed");
  },
);

test("T-852 W6: pids given as arguments are the only ones printed", WINDOWS_WITH_HELPER, () => {
  const out = execFileSync(helper, [String(process.pid), "999999999"], {
    encoding: "utf8",
    windowsHide: true,
  });
  const lines = out.split(/\r?\n/).filter(Boolean);
  assert.equal(lines.length, 1);
  assert.equal(Number(lines[0]!.split(" ")[0]), process.pid);
});

test(
  "T-852 W6: the sweep's reads use the native reader, well inside the 2.5 s budget",
  WINDOWS_WITH_HELPER,
  async () => {
    await withHelper(helper, async () => {
      assert.equal(resolveWindowsProcessListHelper(), helper);
      const started = Date.now();
      const list = await readWindowsProcessListAsync({});
      const elapsed = Date.now() - started;
      const self = list.find((row) => row.pid === process.pid);
      assert.ok(self, "this process is in the table");
      assert.ok(elapsed < 1_000, `read in ${elapsed} ms`);
      assert.equal(
        await verifyWindowsProcessIdentityAsync(self!, 2_500),
        true,
        "its identity verifies",
      );
      assert.equal(
        await verifyWindowsProcessIdentityAsync({ ...self!, startTime: "windows-utc-us:1" }, 2_500),
        false,
        "a different start time is a different process",
      );
    });
  },
);

test("T-852 W6: a process that ended does not verify, at once", WINDOWS_WITH_HELPER, async () => {
  await withHelper(helper, async () => {
    const child = spawn(process.execPath, ["-e", "setTimeout(()=>{},60000)"], {
      windowsHide: true,
      stdio: "ignore",
    });
    try {
      await new Promise((resolve) => setTimeout(resolve, 300));
      const identity = (
        await readWindowsProcessListAsync({ ownedProcessStartedAtMs: Date.now() - 1 })
      ).find((row) => row.pid === child.pid);
      assert.ok(identity, "the child is in the table");
      assert.equal(await verifyWindowsProcessIdentityAsync(identity!, 2_500), true);
      child.kill();
      await new Promise((resolve) => child.once("exit", resolve));
      assert.equal(await verifyWindowsProcessIdentityAsync(identity!, 5_000), false);
    } finally {
      if (child.exitCode === null) child.kill();
    }
  });
});

test(
  "T-852 W6: without the reader, or when it fails, the CIM read answers",
  { skip: process.platform !== "win32" && "Windows process table" },
  async () => {
    for (const value of [
      "",
      join(process.env.SystemRoot ?? "C:\\Windows", "System32", "where.exe"),
    ]) {
      await withHelper(value, async () => {
        // An empty value turns the reader off; where.exe stands for a reader that fails (it exits 1 on a pid).
        if (value === "") assert.equal(resolveWindowsProcessListHelper(), null);
        const list = await readWindowsProcessListAsync({ ownedProcessStartedAtMs: Date.now() - 1 });
        const self = list.find((row) => row.pid === process.pid);
        assert.ok(self, `CIM listed this process (${value || "no reader"})`);
        assert.equal(await verifyWindowsProcessIdentityAsync(self!, 5_000), true);
      });
    }
  },
);

test(
  "T-852 W6: a reader Windows refuses to start (spawn throws at once) falls back to CIM instead of hanging",
  { skip: process.platform !== "win32" && "Windows process table" },
  async () => {
    // Node refuses to spawn a .cmd without a shell and throws synchronously (EINVAL), as it does for
    // other spawn failures (an antivirus or AppLocker block of an unsigned exe).
    const folder = mkdtempSync(join(tmpdir(), "zaicode-t852-helper-"));
    const blocked = join(folder, "zaicode-process-list.cmd");
    writeFileSync(blocked, "@echo off\r\nexit /b 0\r\n");
    try {
      await withHelper(blocked, async () => {
        const hang = new Promise<"hang">((resolve) =>
          setTimeout(() => resolve("hang"), 20_000).unref(),
        );
        const list = await Promise.race([
          readWindowsProcessListAsync({ ownedProcessStartedAtMs: Date.now() - 1 }),
          hang,
        ]);
        assert.notEqual(list, "hang", "the read settled");
        const self = (list as Awaited<ReturnType<typeof readWindowsProcessListAsync>>).find(
          (row) => row.pid === process.pid,
        );
        assert.ok(self, "CIM listed this process");
        const verified = await Promise.race([
          verifyWindowsProcessIdentityAsync(self!, 5_000),
          hang,
        ]);
        assert.equal(verified, true);
      });
    } finally {
      rmSync(folder, { recursive: true, force: true });
    }
  },
);

test("T-858: after a failed native read, CIM gets the time that is really left", async () => {
  const { windowsCimFallbackTimeoutMs } = await import("../src/process/windowsProcessListAsync.js");
  // The reader failed after 1.5 s; the cleanup deadline is 2 s after the lookup began,
  // so 0.5 s is left. The earlier form took the elapsed time off twice and left 0.
  assert.equal(
    windowsCimFallbackTimeoutMs(10_000, 11_500, { windowsCleanupDeadlineAtMs: 12_000 }),
    500,
  );
  // No deadline: the rest of the 2.5 s lookup budget.
  assert.equal(windowsCimFallbackTimeoutMs(10_000, 11_500, {}), 1_000);
  // A far deadline does not extend the lookup budget.
  assert.equal(
    windowsCimFallbackTimeoutMs(10_000, 11_500, { windowsCleanupDeadlineAtMs: 60_000 }),
    1_000,
  );
  // Past either bound: nothing, never negative.
  assert.equal(windowsCimFallbackTimeoutMs(10_000, 13_000, {}), 0);
  assert.equal(
    windowsCimFallbackTimeoutMs(10_000, 11_000, { windowsCleanupDeadlineAtMs: 10_500 }),
    0,
  );
});

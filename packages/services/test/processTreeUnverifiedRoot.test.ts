import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import test from "node:test";
import { terminateProcessTreeAndWait } from "../src/process/processTreeTerminator.js";
import type { WindowsTaskkillRequest } from "../src/process/processTreeTypes.js";

// Under heavy load the Windows identity query (CIM) times out. No bare PID may then be signalled,
// but the root used to be left alive for good: the Director's abort-ignoring workers survived every
// cleanup attempt and stayed quarantined. The live ChildProcess handle ends the root safely.
test(
  "an unverified live root is ended through its own handle, and no bare PID is signalled",
  { skip: process.platform !== "win32" && "Windows identity path" },
  async () => {
    const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore", windowsHide: true });
    await new Promise<void>((resolve) => child.once("spawn", () => resolve()));
    const taskkills: WindowsTaskkillRequest[] = [];
    try {
      const result = await terminateProcessTreeAndWait(child, {
        snapshot: { rootPid: child.pid!, descendantPids: [], identities: [], identityVerification: "unavailable" },
        forceAfterMs: 200,
        windowsTaskkillRunner: async (request) => {
          taskkills.push(request);
          return {};
        },
      });
      assert.deepEqual(result.remainingPids, []);
      assert.ok(child.exitCode !== null || child.signalCode !== null, "the root exited");
      assert.deepEqual(taskkills, [], "no taskkill reached an unverified bare PID");
    } finally {
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    }
  },
);

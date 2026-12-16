import assert from "node:assert/strict";
import { test } from "node:test";
import { localRouterListenerPid, parseZaicodeNetstatListener } from "../src/main/zaicodeRouterHealth.js";

// T-845: zaicodeManagedRouter:48 failed in a full run with "listener ownership could not be
// verified": every cold PowerShell lookup ran past its 4 s budget until the admit deadline.
const NETSTAT = [
  "",
  "Active Connections",
  "",
  "  Proto  Local Address          Foreign Address        State           PID",
  "  TCP    0.0.0.0:135            0.0.0.0:0              LISTENING       1696",
  "  TCP    127.0.0.1:20128        127.0.0.1:53011        ESTABLISHED     7777",
  "  TCP    127.0.0.1:20128        0.0.0.0:0              ABHÖREN         4242",
  "  TCP    [::]:20129             [::]:0                 LISTENING       5151",
  "  UDP    0.0.0.0:20130          *:*                                    6161",
].join("\r\n");

test("netstat output names the listener by its zero remote end, in any Windows language", () => {
  assert.equal(parseZaicodeNetstatListener(NETSTAT, 20128), 4242, "an established connection on the port is not the listener");
  assert.equal(parseZaicodeNetstatListener(NETSTAT, 20129), 5151);
  assert.equal(parseZaicodeNetstatListener(NETSTAT, 20130), null, "UDP is not a TCP listener");
  assert.equal(parseZaicodeNetstatListener(NETSTAT, 1), null);
});

test("a listener netstat names is answered without waiting for PowerShell", async () => {
  const calls: string[] = [];
  const run = async (file: string) => {
    calls.push(file);
    if (file === "netstat.exe") return { stdout: NETSTAT };
    throw Object.assign(new Error("Command timed out"), { killed: true });
  };
  assert.equal(await localRouterListenerPid("http://127.0.0.1:20128", [], run, "win32"), 4242);
  assert.deepEqual(calls, ["netstat.exe"]);
});

test("no listener in netstat, or no netstat, still asks PowerShell to tell absent from unknown", async () => {
  const answers: Record<string, () => string> = { "netstat.exe": () => NETSTAT, "powershell.exe": () => "absent" };
  const run = async (file: string) => ({ stdout: answers[file]!() });
  assert.equal(await localRouterListenerPid("http://127.0.0.1:20131", [], run, "win32"), null);
  answers["powershell.exe"] = () => "unknown";
  assert.equal(await localRouterListenerPid("http://127.0.0.1:20131", [], run, "win32"), undefined);
  answers["netstat.exe"] = () => { throw new Error("netstat missing"); };
  answers["powershell.exe"] = () => "9001";
  assert.equal(await localRouterListenerPid("http://127.0.0.1:20128", [], run, "win32"), 9001);
});

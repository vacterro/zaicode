import assert from "node:assert/strict";
import test from "node:test";
import {
  canInheritElevatedContext,
  parseEnabledPrivileges,
  probeWindowsPrivileges,
  WINDOWS_PRIVILEGE_PROBE_SCRIPT,
  type PrivilegeProbe,
} from "../src/main/windowsPrivilegeDiagnostics.js";

const NOW = () => new Date("2026-11-23T00:00:00.000Z");

function elevatedProbe(): PrivilegeProbe {
  return async () => ({
    stdout: [
      "PRINCIPAL=VAC34-PC\\vac34",
      "ADMIN=True",
      "INTEGRITY=S-1-16-12288",
      "Privilege Name,Description,State",
      '"SeDebugPrivilege",Debug programs,Enabled',
      '"SeLoadDriverPrivilege",Load and unload device drivers,Disabled',
    ].join("\r\n"),
    stderr: "",
  });
}

test("probe reports an elevated token with only actually enabled privileges", async () => {
  const snapshot = await probeWindowsPrivileges(elevatedProbe(), NOW);
  assert.equal(snapshot.state, "ELEVATED");
  assert.equal(snapshot.isAdministrator, true);
  assert.equal(snapshot.integrityLevel, "S-1-16-12288");
  assert.equal(snapshot.principal, "VAC34-PC\\vac34");
  assert.deepEqual(snapshot.enabledPrivileges, ["SeDebugPrivilege"]);
  assert.equal(snapshot.queriedAt, "2026-11-23T00:00:00.000Z");
  assert.equal(canInheritElevatedContext(snapshot), true);
});

test("a non-administrator token is truthful and never claims inheritance", async () => {
  const probe: PrivilegeProbe = async () => ({
    stdout: ["PRINCIPAL=VAC34-PC\\vac34", "ADMIN=False", "INTEGRITY=S-1-16-8192"].join("\n"),
    stderr: "",
  });
  const snapshot = await probeWindowsPrivileges(probe, NOW);
  assert.equal(snapshot.state, "NOT_ELEVATED");
  assert.equal(snapshot.isAdministrator, false);
  assert.equal(canInheritElevatedContext(snapshot), false);
});

test("probe failure, malformed output and missing role are distinct refusals", async () => {
  const failing = await probeWindowsPrivileges(async () => {
    throw new Error("powershell unavailable");
  }, NOW);
  assert.equal(failing.state, "QUERY_FAILED");
  assert.match(failing.reason, /powershell unavailable/);
  assert.equal(canInheritElevatedContext(failing), false);

  const empty = await probeWindowsPrivileges(async () => ({ stdout: "", stderr: "" }), NOW);
  assert.equal(empty.state, "UNAVAILABLE");
  assert.equal(empty.isAdministrator, null);

  const noRole = await probeWindowsPrivileges(async () => ({
    stdout: "PRINCIPAL=VAC34-PC\\vac34\nADMIN=maybe",
    stderr: "",
  }), NOW);
  assert.equal(noRole.state, "UNAVAILABLE");
});

test("probe is read-only and does not change UAC or launch processes", () => {
  assert.match(WINDOWS_PRIVILEGE_PROBE_SCRIPT, /IsInRole/);
  assert.match(WINDOWS_PRIVILEGE_PROBE_SCRIPT, /whoami \/priv/);
  assert.doesNotMatch(WINDOWS_PRIVILEGE_PROBE_SCRIPT, /Start-Process/i);
  assert.doesNotMatch(WINDOWS_PRIVILEGE_PROBE_SCRIPT, /Set-ItemProperty/i);
  assert.doesNotMatch(WINDOWS_PRIVILEGE_PROBE_SCRIPT, /reg add/i);
  assert.deepEqual(parseEnabledPrivileges(""), []);
});

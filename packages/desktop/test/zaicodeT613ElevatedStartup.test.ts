import assert from "node:assert/strict";
import test from "node:test";
import {
  buildElevatedStartCommand,
  elevatedRestartDiagnostic,
  ELEVATED_START_SCRIPT,
  type WindowsElevatedStartTarget,
} from "../src/main/windowsElevatedStartup.js";

const TARGET: WindowsElevatedStartTarget = {
  executablePath: "C:\\Program Files\\ZAICODE\\ZAICODE.exe",
  arguments: ["--workspace", "V:\\projects\\demo"],
};

test("elevated start uses the standard RunAs verb and never bypasses UAC", () => {
  const command = buildElevatedStartCommand(TARGET);
  assert.equal(command.verb, "RunAs");
  assert.match(command.script, /Start-Process/i);
  assert.match(command.script, /-Verb RunAs/i);
  assert.doesNotMatch(command.script, /runas\/savecred/i);
  assert.doesNotMatch(command.script, /UACDisable/i);
  assert.doesNotMatch(command.script, /Enable-Lua/i);
  assert.doesNotMatch(command.script, /Set-ItemProperty/i);
  assert.match(command.script, /-FilePath/);
});

test("command builder quotes paths and arguments without shell injection", () => {
  const command = buildElevatedStartCommand({
    executablePath: "C:\\Program Files\\ZAICODE\\ZAICODE.exe",
    arguments: ["--workspace", 'V:\\a path\\demo; calc.exe'],
  });
  assert.match(command.script, /'C:\\Program Files\\ZAICODE\\ZAICODE\.exe'/);
  assert.match(command.script, /'V:\\a path\\demo; calc\.exe'/);
  assert.equal(command.executablePath, "C:\\Program Files\\ZAICODE\\ZAICODE.exe");
  assert.deepEqual(command.arguments, ["--workspace", 'V:\\a path\\demo; calc.exe']);
});

test("an empty or relative executable path is refused", () => {
  assert.throws(() => buildElevatedStartCommand({ executablePath: "", arguments: [] }), /absolute/);
  assert.throws(
    () => buildElevatedStartCommand({ executablePath: "ZAICODE.exe", arguments: [] }),
    /absolute/,
  );
});

test("diagnostic is explicit about the interactive UAC confirmation", () => {
  const text = elevatedRestartDiagnostic("NOT_ELEVATED");
  assert.match(text, /UAC/i);
  assert.match(text, /confirm/i);
  assert.match(text, /elevated/i);
});

test("script template carries no stored credentials or privileged listener", () => {
  assert.doesNotMatch(ELEVATED_START_SCRIPT, /password/i);
  assert.doesNotMatch(ELEVATED_START_SCRIPT, /SecureString/i);
  assert.doesNotMatch(ELEVATED_START_SCRIPT, /TcpListener/i);
  assert.doesNotMatch(ELEVATED_START_SCRIPT, /SYSTEM/i);
});

import assert from "node:assert/strict";
import test from "node:test";
import {
  EMPTY_FORM,
  formToConfig,
  serverToForm,
} from "../src/settings/mcpSettingsShared.js";

// T-593: the 30s MCP call budget is a per-server default, not a hard cap.
// The Settings form already exposes `Timeout MS`; this pins that a long IDA
// budget (15 min) survives the form -> config -> form trip, and that leaving
// the field empty still means "use the transport default".
test("T-593: the MCP Timeout MS field carries a 15-minute IDA budget", () => {
  const config = formToConfig({
    ...EMPTY_FORM,
    name: "ida",
    type: "stdio",
    command: "C:\\Users\\vac34\\.local\\bin\\uvx.exe",
    args: "--exclude-newer=1s ida-mcp stdio --agent=zcode",
    timeoutMs: "900000",
  });
  assert.equal(config.timeoutMs, 900000);

  const form = serverToForm({
    name: "ida",
    scope: "user",
    config,
  } as any);
  assert.equal(form.timeoutMs, "900000");
});

test("T-593: an empty Timeout MS keeps the MCP transport default", () => {
  const config = formToConfig({
    ...EMPTY_FORM,
    name: "ida",
    type: "stdio",
    command: "C:\\Users\\vac34\\.local\\bin\\uvx.exe",
  });
  assert.equal("timeoutMs" in config, false);
});

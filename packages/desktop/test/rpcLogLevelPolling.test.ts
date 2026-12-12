import assert from "node:assert/strict";
import test from "node:test";
import { resolveRpcLogLevel } from "../src/host/rpcLogLevel.js";

/**
 * SRC-610:R008 (performance audit H3): the renderer polls SAIPEN STATE.md,
 * the subs directory and each OUTBOX.md on timers. The day log of 2026-12-12
 * held 54,685 `file.readTextFile OK` and 3,060 `file.readdir OK` info lines,
 * plus 2,944 ENOENT failures logged at warn with a full stack.
 */

const enoent = Object.assign(new Error("ENOENT: no such file or directory, stat 'V:\\p\\.saipen\\STATE.md'"), {
  code: "ENOENT",
});

test("polled file read successes are debug", () => {
  for (const command of ["readTextFile", "readdir", "stat", "exists"]) {
    assert.equal(resolveRpcLogLevel(`[rpc:call] file.${command} OK (2.0ms)`), "debug", command);
  }
});

test("a polled read of a missing path is debug, by code or by message", () => {
  assert.equal(resolveRpcLogLevel("[rpc:call] file.readTextFile FAIL (0.3ms)", enoent), "debug");
  assert.equal(
    resolveRpcLogLevel("[rpc:call] file.readdir FAIL (0.4ms)", { name: "Error", message: "ENOENT: no such file" }),
    "debug",
  );
});

test("any other file failure keeps its warn", () => {
  const eacces = Object.assign(new Error("EACCES: permission denied"), { code: "EACCES" });
  assert.equal(resolveRpcLogLevel("[rpc:call] file.readTextFile FAIL (0.3ms)", eacces), "warn");
  assert.equal(resolveRpcLogLevel("[rpc:call] file.readTextFile FAIL (0.3ms)"), "warn");
});

test("non-polled file commands and other channels are unchanged", () => {
  assert.equal(resolveRpcLogLevel("[rpc:call] file.writeTextFile OK (1.0ms)"), "info");
  assert.equal(resolveRpcLogLevel("[rpc:call] file.ensureConversationWorkspace OK (1.0ms)"), "info");
  assert.equal(resolveRpcLogLevel("[rpc:call] file.writeTextFile FAIL (1.0ms)", enoent), "warn");
  assert.equal(resolveRpcLogLevel("[rpc:call] zcode-task.listTasks OK (3.1ms)"), "info");
  assert.equal(resolveRpcLogLevel("[rpc:call] zcode-agent.backgroundBashOutputV4 OK (1.2ms)"), "debug");
  // A channel whose name merely starts with "file" is not the file service.
  assert.equal(resolveRpcLogLevel("[rpc:call] fileWatch.readdir OK (1.0ms)"), "info");
});

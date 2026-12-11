import assert from "node:assert/strict";
import test from "node:test";
import {
  captureSaipenSource,
  saipenSourceCaptureArgv,
} from "../src/zaicode/zaicodeSaipenSourceIngress.js";

// T-640 / SRC-474 §5: an operator file becomes a SAIPEN receipt through the
// original-byte transport. The renderer names a project and a path; the Host
// runs one fixed argv, never a command line assembled from UI text.

const WS = "C:\\work\\proj";
const FILE = "C:\\work\\docs\\brief.md";

function deps(overrides: Partial<Parameters<typeof captureSaipenSource>[1]> = {}) {
  const calls: Array<{ launcher: string; args: string[]; cwd: string }> = [];
  return {
    calls,
    value: {
      exists: (path: string) => path === WS || path === `${WS}\\.saipen` || path === FILE,
      isDirectory: () => false,
      resolveHome: async () => "C:\\saipen-home",
      resolveLauncher: () => "C:\\saipen-home\\bin\\saipen.cmd",
      runLauncher: async (launcher: string, args: string[], cwd: string) => {
        calls.push({ launcher, args, cwd });
        return JSON.stringify({
          ok: true,
          receipt: "SRC-900",
          source_sha256: "a".repeat(64),
        });
      },
      ...overrides,
    },
  };
}

test("T640: the fixed argv carries the file through --file with no shell text", () => {
  assert.deepEqual(saipenSourceCaptureArgv(FILE), [
    "source",
    "capture",
    "--file",
    FILE,
    "--kind",
    "user_instruction",
    "--json",
  ]);
});

test("T640: a real local file is captured and the receipt identity is returned", async () => {
  const { calls, value } = deps();
  const result = await captureSaipenSource({ workspacePath: WS, filePath: FILE }, value);
  assert.equal(result.ok, true);
  assert.equal(result.receipt, "SRC-900");
  assert.equal(calls.length, 1);
  assert.equal(calls[0]!.cwd, WS);
  assert.deepEqual(calls[0]!.args, saipenSourceCaptureArgv(FILE));
});

test("T640: a workspace without .saipen is refused before any launcher runs", async () => {
  const { calls, value } = deps({ exists: (path: string) => path === WS || path === FILE });
  const result = await captureSaipenSource({ workspacePath: WS, filePath: FILE }, value);
  assert.equal(result.ok, false);
  assert.equal(result.code, "NOT_SAIPEN_PROJECT");
  assert.equal(calls.length, 0);
});

test("T640: a pasted artifact (no local path) is refused", async () => {
  const { value } = deps();
  const result = await captureSaipenSource({ workspacePath: WS, filePath: "" }, value);
  assert.equal(result.ok, false);
  assert.equal(result.code, "PATH_UNAVAILABLE");
});

test("T640: launcher refusals keep their own code and detail", async () => {
  const { value } = deps({
    runLauncher: async () =>
      JSON.stringify({ ok: false, code: "INGRESS_PENDING", detail: "owed digest" }),
  });
  const result = await captureSaipenSource({ workspacePath: WS, filePath: FILE }, value);
  assert.equal(result.ok, false);
  assert.equal(result.code, "INGRESS_PENDING");
  assert.equal(result.detail, "owed digest");
});

test("T640: unsafe paths never reach the Windows launcher", async () => {
  const { calls, value } = deps({
    exists: (path: string) => path === WS || path === `${WS}\\.saipen` || path === "C:\\x%TEMP%\\a.md",
  });
  const result = await captureSaipenSource(
    { workspacePath: WS, filePath: "C:\\x%TEMP%\\a.md" },
    value,
  );
  assert.equal(result.ok, false);
  assert.equal(result.code, "PATH_UNSAFE_FOR_LAUNCHER");
  assert.equal(calls.length, 0);
});

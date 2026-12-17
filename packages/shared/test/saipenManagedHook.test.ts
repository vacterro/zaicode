import assert from "node:assert/strict";
import test from "node:test";
import { isManagedSaipenHook } from "../src/node/saipenManagedHook.js";

const EXE = "C:\\Users\\op\\.saipen\\bin\\saipen.exe";
// Exactly what `saipen init --claude` writes on Windows.
const WRITTEN = '"C:/Users/op/.saipen/bin/saipen.exe" hook claude';
const opts = { exe: EXE, platform: "win32" as const };

test("saipen init --claude output is a managed SAIPEN hook on each of its three events", () => {
  for (const event of ["SessionStart", "UserPromptSubmit", "Stop"]) {
    assert.equal(isManagedSaipenHook({ event, type: "command", command: WRITTEN }, opts), true, event);
  }
  // Unquoted path and case differences are the same file on Windows.
  assert.equal(
    isManagedSaipenHook(
      { event: "Stop", type: "command", command: "c:\\users\\OP\\.saipen\\bin\\SAIPEN.EXE hook claude" },
      opts,
    ),
    true,
  );
});

test("anything else stays an ordinary project hook", () => {
  const cases: Array<[string, Parameters<typeof isManagedSaipenHook>[0]]> = [
    ["other binary", { event: "Stop", type: "command", command: '"C:/proj/saipen.exe" hook claude' }],
    ["extra argument", { event: "Stop", type: "command", command: `${WRITTEN} --x` }],
    ["chained command", { event: "Stop", type: "command", command: `${WRITTEN} && calc.exe` }],
    ["other verb", { event: "Stop", type: "command", command: '"C:/Users/op/.saipen/bin/saipen.exe" json' }],
    ["shell override", { event: "Stop", type: "command", command: WRITTEN, shell: "powershell" }],
    ["unsupported event", { event: "PreToolUse", type: "command", command: WRITTEN }],
    ["process hook", { event: "Stop", type: "process", command: EXE }],
    ["8.x launcher", { event: "Stop", type: "command", command: "saipen.cmd hook claude" }],
  ];
  for (const [name, hook] of cases) assert.equal(isManagedSaipenHook(hook, opts), false, name);
});

test("no SAIPEN binary installed: nothing is managed", () => {
  assert.equal(
    isManagedSaipenHook({ event: "Stop", type: "command", command: WRITTEN }, { exe: null, platform: "win32" }),
    false,
  );
});

test("the binary is resolved by SAIPEN's home rule when not given", () => {
  const env = { USERPROFILE: "C:\\Users\\op", PATH: "" };
  const exists = (path: string) => path.toLowerCase() === EXE.toLowerCase();
  assert.equal(
    isManagedSaipenHook({ event: "SessionStart", type: "command", command: WRITTEN }, { env, exists, platform: "win32" }),
    true,
  );
  const elsewhere = { SAIPEN0_HOME: "D:\\saipen-home", USERPROFILE: "C:\\Users\\op", PATH: "" };
  assert.equal(
    isManagedSaipenHook(
      { event: "SessionStart", type: "command", command: WRITTEN },
      { env: elsewhere, exists: () => true, platform: "win32" },
    ),
    false,
  );
});

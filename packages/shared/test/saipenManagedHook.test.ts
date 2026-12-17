import assert from "node:assert/strict";
import test from "node:test";
import { win32 } from "node:path";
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

test("T42: a relative path never passes for SAIPEN's binary, even when it resolves to it here", {
  // The relative cases must resolve to the binary from this process's folder,
  // which takes a Windows folder with a drive.
  skip: process.platform !== "win32" && "the cases resolve from a Windows working folder",
}, () => {
  // The predicate compares from this process's folder; the hook runs from the
  // project's, where a relative path finds whatever the project put there.
  const here = win32.resolve(process.cwd());
  const exeHere = win32.join(here, "saipen.exe");
  const exeOnDrive = win32.join(win32.parse(here).root, "Users", "op", ".saipen", "bin", "saipen.exe");
  const cases: Array<[string, string, string]> = [
    ["bare name", "saipen.exe hook claude", exeHere],
    ["dot path", '".\\saipen.exe" hook claude', exeHere],
    ["parent path", `"${win32.relative(here, exeOnDrive)}" hook claude`, exeOnDrive],
    ["root-relative", '"\\Users\\op\\.saipen\\bin\\saipen.exe" hook claude', exeOnDrive],
    ["drive-relative", `"${here.slice(0, 2)}saipen.exe" hook claude`, exeHere],
  ];
  for (const [name, command, exe] of cases) {
    assert.equal(
      isManagedSaipenHook({ event: "SessionStart", type: "command", command }, { exe, platform: "win32" }),
      false,
      `pre-fix: ${name} was admitted as SAIPEN's own hook`,
    );
  }
  assert.equal(
    isManagedSaipenHook({ event: "SessionStart", type: "command", command: `"${exeOnDrive}" hook claude` }, { exe: exeOnDrive, platform: "win32" }),
    true,
    "the fully qualified path still is",
  );
  assert.equal(
    isManagedSaipenHook({ event: "Stop", type: "command", command: "bin/saipen hook claude" }, { exe: "/home/op/.saipen/bin/saipen", platform: "linux" }),
    false,
  );
});

import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { readSaipenBackgroundAwait, resolveSaipenLauncher } from "../src/runtime/saipen-inflight.js";

function fixture(stateTask: string) {
  const root = mkdtempSync(join(tmpdir(), "t765-inflight-"));
  const home = join(root, "saipen-home");
  mkdirSync(join(home, "bin"), { recursive: true });
  writeFileSync(join(home, "bin", process.platform === "win32" ? "saipen.cmd" : "saipen"), "", "utf8");
  const project = join(root, "project");
  mkdirSync(join(project, ".saipen"), { recursive: true });
  writeFileSync(
    join(project, ".saipen", "STATE.md"),
    `---\nphase: REVIEW\ntask: ${stateTask}\nsaipen_home: "${home}"\n---\n`,
    "utf8",
  );
  // SAIPEN 8.x runs only from the home the operator names in SAIPEN_HOME.
  const saved = process.env.SAIPEN_HOME;
  process.env.SAIPEN_HOME = home;
  const dispose = () => {
    if (saved === undefined) delete process.env.SAIPEN_HOME;
    else process.env.SAIPEN_HOME = saved;
    rmSync(root, { recursive: true, force: true });
  };
  return { root, home, project, dispose };
}

const lane = {
  kind: "core-unit",
  ticket: "T-2328",
  pid: 27732,
  since: "2026-12-07T22:19:40Z",
  tree_frozen: true,
  refusal_code: "TREE_UNDER_TEST",
  await: "await the gate's completion through the host's background-job signal",
  parallel_lane: [],
};

function portReturning(text: string, exitCode = 0) {
  return {
    run: async () => ({
      status: exitCode === 0 ? "completed" : "failed",
      exitCode,
      stdout: { text, bytes: text.length, truncated: false },
      stderr: { text: "", bytes: 0, truncated: false },
      durationMs: 1,
      timedOut: false,
      cancelled: false,
      startedAt: new Date(),
      completedAt: new Date(),
    }),
  } as never;
}

test("XXVII: the host reads the canonical inflight lane for the current task", async () => {
  const { home, project, dispose } = fixture("T-2328");
  try {
    assert.deepEqual(resolveSaipenLauncher(project, {}), null, "the old STATE.md names no home");
    mkdirSync(join(project, ".saipen0"));
    assert.equal(resolveSaipenLauncher(project), null, "a SAIPEN 0.x store wins over the 8.x memory");
    rmSync(join(project, ".saipen0"), { recursive: true, force: true });
    assert.deepEqual(resolveSaipenLauncher(project), {
      home,
      launcher: join(home, "bin", process.platform === "win32" ? "saipen.cmd" : "saipen"),
    });
    const result = await readSaipenBackgroundAwait(portReturning(JSON.stringify({ inflight: lane })), project);
    assert.deepEqual(result, {
      kind: "core-unit",
      ticket: "T-2328",
      pid: 27732,
      since: "2026-12-07T22:19:40Z",
      treeFrozen: true,
      refusalCode: "TREE_UNDER_TEST",
      awaitRule: "await the gate's completion through the host's background-job signal",
    });
  } finally {
    dispose();
  }
});

test("XXVII: a sibling ticket's gate does not park the current objective", async () => {
  const { project, dispose } = fixture("T-9999");
  try {
    const result = await readSaipenBackgroundAwait(portReturning(JSON.stringify({ inflight: lane })), project);
    assert.equal(result, null);
  } finally {
    dispose();
  }
});

test("XXVII: probe failure and an ungoverned directory fail open", async () => {
  const { project, dispose } = fixture("T-2328");
  try {
    assert.equal(await readSaipenBackgroundAwait(portReturning("not json"), project), null);
    assert.equal(await readSaipenBackgroundAwait(portReturning(JSON.stringify({ inflight: lane }), 1), project), null);
    assert.equal(await readSaipenBackgroundAwait(portReturning(JSON.stringify({ inflight: null })), project), null);
    const bare = mkdtempSync(join(tmpdir(), "t765-bare-"));
    try {
      assert.equal(await readSaipenBackgroundAwait(portReturning(JSON.stringify({ inflight: lane })), bare), null);
    } finally {
      rmSync(bare, { recursive: true, force: true });
    }
  } finally {
    dispose();
  }
});

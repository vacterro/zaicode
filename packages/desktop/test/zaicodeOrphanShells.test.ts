import assert from "node:assert/strict";
import test from "node:test";
import {
  ZAICODE_ORPHAN_SHELL_MIN_AGE_MS,
  buildZaicodeOrphanSweepDeps,
  collectZaicodeOwnedDescendants,
  isZaicodeAgentShell,
  isZaicodeOwnedTree,
  isZaicodeTreeExited,
  parseZaicodeProcessTable,
  selectZaicodeOrphanAgentShells,
  sweepZaicodeOrphanAgentShells,
  verifyZaicodeOrphansAgainstRows,
  type ZaicodeOrphanProcessAdapter,
  type ZaicodeOrphanSweepDeps,
  type ZaicodeOrphanTerminationTarget,
  type ZaicodeProcessRow,
} from "../src/main/zaicodeOrphanShells.js";

const BASH = "C:\\Program Files\\Git\\bin\\..\\usr\\bin\\bash.exe";
const agentCommand = (tail: string) =>
  `"${BASH}" -c ". /c/Users/op/.zcode/cli/exec/shell-snapshots/snapshot-bash-1-x.sh 2>/dev/null || true\n. /c/Users/op/.zcode/cli/exec/bash-startup/sess_e8/embedded-search-startup-5d.sh\n${tail}"`;
const at = (iso: string) => Date.parse(iso);

function row(pid: number, parentPid: number, name: string, createdAt: string, commandLine = ""): ZaicodeProcessRow {
  return { pid, parentPid, name, commandLine, createdAtMs: at(createdAt) };
}

const sameRow = (left: ZaicodeProcessRow, right: ZaicodeProcessRow): boolean =>
  left.pid === right.pid &&
  left.createdAtMs === right.createdAtMs &&
  left.parentPid === right.parentPid &&
  left.commandLine === right.commandLine;

// The machine on 2026-09-30: what three agent `node --test` pipelines of 27.09 left behind, next to a live agent.
const live = [
  row(60020, 63208, "ZAICODE.exe", "2026-09-29T19:51:23Z"),
  row(55996, 60020, "ZAICODE.exe", "2026-09-29T19:51:25Z"),
  row(36292, 55996, "ZAICODE.exe", "2026-09-29T19:51:31Z", ""),
  row(70001, 36292, "bash.exe", "2026-09-29T21:00:00Z", agentCommand("pnpm test")),
  row(70002, 70001, "node.exe", "2026-09-29T21:00:01Z"),
  row(38228, 26508, "bash.exe", "2026-09-27T16:19:23Z", agentCommand("for i in 1 2 3; do node --test | grep -E x; done")),
  row(67172, 38228, "bash.exe", "2026-09-27T16:20:27Z", agentCommand("for i in 1 2 3; do node --test | grep -E x; done")),
  row(27548, 38228, "bash.exe", "2026-09-27T16:20:27Z", agentCommand("for i in 1 2 3; do node --test | grep -E x; done")),
  row(33296, 67172, "node.exe", "2026-09-27T16:20:27Z"),
  row(55432, 32424, "ugrep.exe", "2026-09-27T16:20:27Z"),
  row(32424, 27548, "bash.exe", "2026-09-27T16:20:27Z", agentCommand("for i in 1 2 3; do node --test | grep -E x; done")),
  row(47956, 44188, "bash.exe", "2026-09-27T16:20:38Z", agentCommand("node --test w7.test.js 2>&1 | head -60")),
  row(33208, 47956, "bash.exe", "2026-09-27T16:20:39Z", agentCommand("node --test w7.test.js 2>&1 | head -60")),
  row(80001, 99999, "bash.exe", "2026-09-27T10:00:00Z", `"${BASH}" --login -i`),
  row(53112, 32960, "node.exe", "2026-09-27T04:02:12Z"),
];
const NOW = at("2026-09-29T22:00:00Z");
const APP_STARTED = at("2026-09-29T19:51:23Z");

function targetFor(candidate: ZaicodeProcessRow, rows: readonly ZaicodeProcessRow[]): ZaicodeOrphanTerminationTarget | undefined {
  const identity = rows.find((entry) => sameRow(entry, candidate));
  return identity
    ? { candidate, identity, descendants: collectZaicodeOwnedDescendants(identity, rows) }
    : undefined;
}

function completeDeps(
  table: () => readonly ZaicodeProcessRow[],
  overrides: Partial<ZaicodeOrphanSweepDeps> = {},
): ZaicodeOrphanSweepDeps {
  return {
    scan: async () => table(),
    kill: async () => true,
    log: () => {},
    now: () => NOW,
    verifyIdentity: async (candidates) => verifyZaicodeOrphansAgainstRows(candidates, table()),
    fenceIdentity: async (candidate) => targetFor(candidate, table()),
    verifyOwnership: async (target) => isZaicodeOwnedTree(target, table()),
    verifyDescendants: async (target) => isZaicodeTreeExited(target, table()),
    terminate: async () => ({
      outcome: "TREE_EXIT_CONFIRMED",
      requestAccepted: true,
      rootExited: true,
      treeExited: true,
    }),
    ...overrides,
  };
}

test("O1 an agent shell whose owner is gone is selected; its forks and children ride along with the root", () => {
  const picked = selectZaicodeOrphanAgentShells(live, NOW - ZAICODE_ORPHAN_SHELL_MIN_AGE_MS).map((shell) => shell.pid);
  assert.deepEqual(picked, [38228, 47956]);
});

test("O2 a shell whose owner lives is never selected, however old", () => {
  const picked = selectZaicodeOrphanAgentShells(live, NOW).map((shell) => shell.pid);
  assert.ok(!picked.includes(70001), "this app's running agent command");
  assert.ok(!picked.includes(67172) && !picked.includes(33208), "a fork of an orphan is killed with its root, not listed");
});

test("O3 only agent shells: a terminal's bash and an orphaned non-shell are left alone", () => {
  const picked = selectZaicodeOrphanAgentShells(live, NOW).map((shell) => shell.pid);
  assert.ok(!picked.includes(80001));
  assert.ok(!picked.includes(53112));
  assert.equal(isZaicodeAgentShell({ name: "bash.exe", commandLine: `"${BASH}" --login -i` }), false);
  assert.equal(isZaicodeAgentShell({ name: "node.exe", commandLine: agentCommand("x") }), false, "the image must be a shell");
  assert.equal(isZaicodeAgentShell({ name: "sh.exe", commandLine: agentCommand("x") }), true);
  assert.equal(
    isZaicodeAgentShell({ name: "bash", commandLine: "bash -c '. /home/op/.zcode/cli/exec/bash-startup/s/e.sh\nls'" }),
    true,
  );
});

test("O4 a reused parent PID is not an owner: the process that holds it now is younger than the shell", () => {
  const rows = [
    row(500, 400, "bash.exe", "2026-09-27T10:00:00Z", agentCommand("sleep 999")),
    row(400, 4, "notepad.exe", "2026-09-28T10:00:00Z"),
  ];
  assert.deepEqual(selectZaicodeOrphanAgentShells(rows, NOW).map((shell) => shell.pid), [500]);
  const owned = [row(500, 400, "bash.exe", "2026-09-27T10:00:00Z", agentCommand("sleep 999")), row(400, 4, "ZAICODE.exe", "2026-09-27T09:00:00Z")];
  assert.deepEqual(selectZaicodeOrphanAgentShells(owned, NOW), []);
});

test("O5 a shell born after the cutoff waits: its owner may be killing its own tree right now", () => {
  const rows = [row(600, 1, "bash.exe", "2026-09-29T21:58:00Z", agentCommand("sleep 999"))];
  assert.deepEqual(selectZaicodeOrphanAgentShells(rows, NOW - ZAICODE_ORPHAN_SHELL_MIN_AGE_MS), []);
  assert.deepEqual(selectZaicodeOrphanAgentShells(rows, NOW).map((shell) => shell.pid), [600]);
  const unknownAge = [{ ...rows[0]!, createdAtMs: 0 }];
  assert.deepEqual(selectZaicodeOrphanAgentShells(unknownAge, NOW), [], "no creation time, no verdict");
});

test("O6 the scan's JSON: an array, a single object, missing command lines and junk rows", () => {
  const many = parseZaicodeProcessTable(
    JSON.stringify([
      { p: 1, pp: 0, n: "System", c: "", us: 0 },
      { p: 38228, pp: 26508, n: "bash.exe", c: agentCommand("ls"), us: 1790525963530123 },
      { p: "x", pp: 1, n: "bad" },
      { p: 7, pp: 1, n: "node.exe", c: null, us: 5000 },
    ]),
  );
  assert.deepEqual(
    many.map((entry) => [entry.pid, entry.parentPid, entry.name, entry.commandLine.length > 0, entry.createdAtMs]),
    [
      [1, 0, "System", false, 0],
      [38228, 26508, "bash.exe", true, 1790525963530.123],
      [7, 1, "node.exe", false, 5],
    ],
  );
  assert.deepEqual(parseZaicodeProcessTable(JSON.stringify({ p: 9, pp: 1, n: "bash.exe", c: "x", us: 1000 })).map((entry) => entry.pid), [9]);
  assert.deepEqual(parseZaicodeProcessTable("  "), []);
});

test("O7 a sweep terminates every legitimate owned orphan and reports each typed outcome", async () => {
  const killed: number[] = [];
  const logs: string[] = [];
  const deps = completeDeps(() => live, {
    log: (message) => logs.push(message),
    now: () => APP_STARTED + 20_000,
    terminate: async (candidate) => {
      killed.push(candidate.pid);
      return {
        outcome: candidate.pid === 47956 ? "TERMINATION_FAILED" : "TREE_EXIT_CONFIRMED",
        requestAccepted: candidate.pid !== 47956,
        rootExited: candidate.pid !== 47956,
        treeExited: candidate.pid !== 47956,
      };
    },
  });
  const result = await sweepZaicodeOrphanAgentShells(APP_STARTED, deps);
  assert.deepEqual(killed, [38228, 47956]);
  assert.deepEqual(result.killed, [38228]);
  assert.deepEqual(result.released, [38228]);
  assert.deepEqual(result.failed, [47956]);
  assert.deepEqual(result.unconfirmed, [47956]);
  assert.deepEqual(result.outcomes, { 38228: "TREE_EXIT_CONFIRMED", 47956: "TERMINATION_FAILED" });
  assert.ok(logs.some((entry) => /complete owned tree exit confirmed: pid 38228/.test(entry)));
  assert.ok(logs.some((entry) => /kill failed for pid 47956/.test(entry)));

  const failing = await sweepZaicodeOrphanAgentShells(APP_STARTED, {
    ...deps,
    scan: async () => {
      throw new Error("powershell missing");
    },
  });
  assert.deepEqual(failing, { found: [], killed: [], failed: [], unconfirmed: [], released: [], outcomes: {} });
  assert.match(logs.at(-1)!, /process scan failed: powershell missing/);
});

test("O8 a PID reused between scan and kill is never signalled; stable identity still terminates", async () => {
  const candidates = [row(38228, 26508, "bash.exe", "2026-09-27T16:19:23Z", agentCommand("stale"))];
  const reused = [row(38228, 11111, "bash.exe", "2026-09-26T08:00:00Z", agentCommand("unrelated"))];
  const killed: number[] = [];
  const logs: string[] = [];
  const verify = (candidateList: readonly { pid: number; parentPid: number; createdAtMs: number; commandLine: string }[], rows: readonly ZaicodeProcessRow[]) =>
    verifyZaicodeOrphansAgainstRows(candidateList, rows);

  // `reused` is younger than the app, so selection filters it out. Keep the
  // scanned row's identity but use a later clock to exercise scan-to-kill reuse.
  const reusedNow = APP_STARTED + 24 * 60 * 60_000;
  const reusedResult = await sweepZaicodeOrphanAgentShells(APP_STARTED, completeDeps(() => reused, {
    log: (message) => logs.push(message),
    now: () => reusedNow,
    verifyIdentity: async () => new Set<number>(),
    fenceIdentity: async (candidate) => targetFor(candidate, reused),
    terminate: async (candidate) => {
      killed.push(candidate.pid);
      return { outcome: "TERMINATION_REQUESTED", requestAccepted: true, rootExited: false, treeExited: false };
    },
  }));
  assert.deepEqual(killed, [], "a reused PID must not be killed");
  assert.deepEqual(reusedResult.unconfirmed, [38228]);
  assert.ok(logs.some((entry) => /identity changed before kill, skipped pid 38228/.test(entry)));

  const unavailable = await sweepZaicodeOrphanAgentShells(APP_STARTED, completeDeps(() => candidates, {
    log: (message) => logs.push(message),
    now: () => at("2026-11-25T08:01:00Z"),
    verifyIdentity: async () => {
      throw new Error("CIM unavailable");
    },
  }));
  assert.deepEqual(killed, [], "an unavailable identity read grants no kills");
  assert.deepEqual(unavailable.unconfirmed, [38228]);
  assert.ok(logs.some((entry) => /identity recheck failed: CIM unavailable/.test(entry)));

  const passed = await sweepZaicodeOrphanAgentShells(APP_STARTED, completeDeps(() => candidates, {
    now: () => at("2026-11-25T08:01:00Z"),
    verifyIdentity: async (found) => verify(found, candidates),
  }));
  assert.deepEqual(passed.released, [38228], "unchanged identity may terminate and settle");
  assert.deepEqual(passed.unconfirmed, []);
});

test("O9 termination fences identity, ownership and descendants at each kill boundary", async () => {
  const first = row(38228, 26508, "bash.exe", "2026-09-27T16:19:23Z", agentCommand("stale A"));
  const second = row(47956, 44188, "bash.exe", "2026-09-27T16:20:38Z", agentCommand("stale B"));
  const stable = [first, second];
  const now = () => at("2026-11-25T08:01:00Z");

  const beforeFence: number[] = [];
  const changedSecond = [first, { ...second, createdAtMs: at("2026-11-25T07:00:00Z") }];
  const beforeFenceResult = await sweepZaicodeOrphanAgentShells(APP_STARTED, completeDeps(() => stable, {
    now,
    fenceIdentity: async (candidate) => targetFor(candidate, changedSecond),
    terminate: async (candidate) => {
      beforeFence.push(candidate.pid);
      return { outcome: "TREE_EXIT_CONFIRMED", requestAccepted: true, rootExited: true, treeExited: true };
    },
  }));
  assert.deepEqual(beforeFence, [first.pid], "second identity changed before its own fence");
  assert.deepEqual(beforeFenceResult.unconfirmed, [second.pid]);

  const delayed: number[] = [];
  let boundaryRows: readonly ZaicodeProcessRow[] = stable;
  const delayedResult = await sweepZaicodeOrphanAgentShells(APP_STARTED, completeDeps(() => stable, {
    now,
    fenceIdentity: async (candidate) => targetFor(candidate, boundaryRows),
    terminate: async (candidate) => {
      delayed.push(candidate.pid);
      if (candidate.pid === first.pid) {
        await new Promise((resolve) => setTimeout(resolve, 5));
        boundaryRows = changedSecond;
      }
      return { outcome: "TREE_EXIT_CONFIRMED", requestAccepted: true, rootExited: true, treeExited: true };
    },
  }));
  assert.deepEqual(delayed, [first.pid]);
  assert.deepEqual(delayedResult.unconfirmed, [second.pid], "later candidate re-fenced after slow earlier kill");

  const unavailable = await sweepZaicodeOrphanAgentShells(APP_STARTED, completeDeps(() => stable, {
    now,
    fenceIdentity: async () => {
      throw new Error("identity unavailable");
    },
  }));
  assert.deepEqual(unavailable.killed, [], "unavailable boundary identity grants no kill");
  assert.deepEqual(unavailable.unconfirmed, [first.pid, second.pid]);

  const ownershipChanged = [row(38228, 4, "bash.exe", "2026-09-29T10:00:00Z", agentCommand("reparented"))];
  assert.equal(
    isZaicodeOwnedTree({ candidate: first, identity: first, descendants: [] }, ownershipChanged),
    false,
    "a changed root identity must not authorize termination",
  );
  const denied = await sweepZaicodeOrphanAgentShells(APP_STARTED, completeDeps(() => [first], {
    now,
    verifyOwnership: async () => false,
  }));
  assert.deepEqual(denied.killed, [], "unknown ownership fails closed");
  assert.deepEqual(denied.unconfirmed, [first.pid]);

  const unknownDescendant = row(91000, first.pid, "node.exe", "2026-09-27T16:20:00Z");
  const changedDescendant = { ...unknownDescendant, createdAtMs: at("2026-11-25T07:00:00Z") };
  const unverifiedTarget: ZaicodeOrphanTerminationTarget = {
    candidate: first,
    identity: first,
    descendants: [unknownDescendant],
  };
  const descendantDenied = await sweepZaicodeOrphanAgentShells(APP_STARTED, completeDeps(() => [first], {
    now,
    fenceIdentity: async () => unverifiedTarget,
    verifyOwnership: async (target) => isZaicodeOwnedTree(target, [first, changedDescendant]),
  }));
  assert.deepEqual(descendantDenied.killed, [], "an unverified descendant must not be assumed owned");

  const failed = await sweepZaicodeOrphanAgentShells(APP_STARTED, completeDeps(() => [first], {
    now,
    terminate: async () => ({ outcome: "TERMINATION_FAILED", requestAccepted: false, rootExited: false, treeExited: false }),
  }));
  assert.deepEqual(failed.failed, [first.pid]);
  assert.deepEqual(failed.unconfirmed, [first.pid], "a failed kill is never a confirmed release");

  const thrown = await sweepZaicodeOrphanAgentShells(APP_STARTED, completeDeps(() => stable, {
    now,
    terminate: async (candidate) => {
      if (candidate.pid === first.pid) throw new Error("taskkill crashed");
      return { outcome: "TREE_EXIT_CONFIRMED", requestAccepted: true, rootExited: true, treeExited: true };
    },
  }));
  assert.deepEqual(thrown.failed, [first.pid]);
  assert.deepEqual(thrown.released, [second.pid], "one failed candidate cannot block independent candidates");

  const leftover = await sweepZaicodeOrphanAgentShells(APP_STARTED, completeDeps(() => [first], {
    now,
    terminate: async () => ({ outcome: "ROOT_EXIT_CONFIRMED", requestAccepted: true, rootExited: true, treeExited: false }),
    verifyDescendants: async () => false,
  }));
  assert.deepEqual(leftover.killed, [first.pid], "root kill may succeed");
  assert.deepEqual(leftover.released, []);
  assert.deepEqual(leftover.unconfirmed, [first.pid], "a surviving descendant leaves settlement unconfirmed");
  assert.ok(leftover.unconfirmed.every((pid) => leftover.released.includes(pid) === false), "unconfirmed is never a verified release");
});

test("O10 production dependency builder wires fresh identity, ownership, termination and tree settlement", async () => {
  const first = row(38228, 26508, "bash.exe", "2026-09-27T16:19:23Z", agentCommand("stale A"));
  const second = row(47956, 44188, "bash.exe", "2026-09-27T16:20:38Z", agentCommand("stale B"));
  let table: readonly ZaicodeProcessRow[] = [first, second];
  const calls: string[] = [];
  const adapter: ZaicodeOrphanProcessAdapter = {
    readFreshRows: async () => {
      calls.push("read");
      return table;
    },
    verifyIdentity: async () => {
      calls.push("verify");
      return true;
    },
    currentIdentities: async (identities) => {
      calls.push("current");
      return identities;
    },
    captureDescendants: async () => {
      calls.push("descendants");
      return [];
    },
    terminate: async ({ candidate }) => {
      calls.push(`terminate:${candidate.pid}`);
      table = table.filter((entry) => entry.pid !== candidate.pid);
      return { requestAccepted: true, rootExited: true, treeExited: false };
    },
  };
  const deps = buildZaicodeOrphanSweepDeps({ appStartedAtMs: APP_STARTED, log: () => {} }, adapter);
  const result = await sweepZaicodeOrphanAgentShells(APP_STARTED, {
    ...deps,
    scan: adapter.readFreshRows,
    now: () => NOW,
  });
  assert.deepEqual(result.released, [first.pid, second.pid]);
  assert.deepEqual(result.unconfirmed, []);
  assert.equal(calls.filter((entry) => entry.startsWith("terminate:")).length, 2);
  assert.ok(calls.includes("verify") && calls.includes("current") && calls.includes("descendants"));
});

// T-845: taskkill returns before Windows reaps the process. One reading right after it may
// still list the pid; the sweep then reported a real exit as unconfirmed (T818-W6, full run).
test("O11 a killed tree that leaves the table a moment later is confirmed; one that stays is not", async () => {
  const first = row(38228, 26508, "bash.exe", "2026-09-27T16:19:23Z", agentCommand("stale A"));
  const build = (reapAfterReads: number) => {
    let table: readonly ZaicodeProcessRow[] = [first];
    let readsAfterKill = -1;
    const adapter: ZaicodeOrphanProcessAdapter = {
      readFreshRows: async () => {
        if (readsAfterKill >= 0 && ++readsAfterKill > reapAfterReads) table = [];
        return table;
      },
      verifyIdentity: async () => true,
      currentIdentities: async (identities) => identities,
      captureDescendants: async () => [],
      terminate: async () => {
        readsAfterKill = 0;
        return { requestAccepted: true, rootExited: false, treeExited: false };
      },
    };
    const sleeps: number[] = [];
    const deps = buildZaicodeOrphanSweepDeps({
      appStartedAtMs: APP_STARTED,
      log: () => {},
      exitSettle: { timeoutMs: 1_000, intervalMs: 100, sleep: async (ms) => void sleeps.push(ms) },
    }, adapter);
    return { deps: { ...deps, scan: adapter.readFreshRows, now: () => NOW }, sleeps };
  };
  const late = build(3);
  const reaped = await sweepZaicodeOrphanAgentShells(APP_STARTED, late.deps);
  assert.deepEqual(reaped.released, [first.pid], "reaped a moment after taskkill returned");
  assert.deepEqual(reaped.unconfirmed, []);

  const stuck = build(Number.POSITIVE_INFINITY);
  const kept = await sweepZaicodeOrphanAgentShells(APP_STARTED, stuck.deps);
  assert.deepEqual(kept.released, []);
  assert.deepEqual(kept.unconfirmed, [first.pid], "still listed after the window: unconfirmed, never assumed");
  assert.equal(stuck.sleeps.length, 10, "the wait is bounded");
});

import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { test } from "node:test";
import {
  agentsTreeExists,
  agentsTreeHasSessionState,
  inspectZcodeStateTree,
} from "../src/app/zaicodeStateTreeGuard.js";

/**
 * T-683 (R1-R3): a state tree recreated beside an intact session database must
 * never pass silently. The incident looked like a first launch while 163
 * sessions and every `agents/sess_*` directory were gone.
 */

const INPUT = {
  agentsTreeExisted: false,
  sessionCount: 163,
  dbPath: "V:\\__SAVE_V\\ZAICODE_SESSIONS\\db.sqlite",
  agentsPath: "C:\\Users\\me\\.zcode\\cli\\agents",
};

test("T-683: a recreated tree over live sessions is reported and names the database", () => {
  const verdict = inspectZcodeStateTree(INPUT);
  assert.equal(verdict.code, "STATE_TREE_RECREATED");
  assert.equal(verdict.event, "state_tree_recreated");
  assert.equal(verdict.refuse, false, "warn by default, so no profile is bricked");
  assert.match(verdict.message, /163 session/);
  assert.match(verdict.message, /db\.sqlite/);
  assert.match(verdict.hint ?? "", /robocopy/);
});

test("T-683: R1 refusal is available when the operator opts in", () => {
  const verdict = inspectZcodeStateTree({ ...INPUT, mode: "refuse" });
  assert.equal(verdict.refuse, true, "STATE_TREE_MISSING becomes fatal");
  assert.match(verdict.message, /damaged or partial restore/);
});

test("T-683: a genuine first run and a reused tree are not alarms", () => {
  assert.equal(
    inspectZcodeStateTree({ ...INPUT, sessionCount: 0 }).code,
    "STATE_TREE_CREATED",
  );
  const reused = inspectZcodeStateTree({ ...INPUT, agentsTreeExisted: true });
  assert.equal(reused.code, "OK");
  assert.equal(reused.event, "state_tree_reused");
  assert.equal(reused.hint, null);
});

test("T-683: the pre-start tree state is read from disk, not assumed", () => {
  const root = mkdtempSync(join(tmpdir(), "zaicode-state-tree-"));
  try {
    assert.equal(agentsTreeExists(root), false);
    assert.equal(agentsTreeHasSessionState(join(root, "agents")), false);
    mkdirSync(join(root, "agents", "sess_abc"), { recursive: true });
    assert.equal(agentsTreeExists(root), true);
    assert.equal(agentsTreeHasSessionState(join(root, "agents")), true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

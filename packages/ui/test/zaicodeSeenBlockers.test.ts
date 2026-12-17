import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { zaicodeProjectRuntimeState, ZAICODE_RUNTIME_STATE_COLOR } from "@zcode/shared";
import { MESSAGES } from "../src/i18n/messages.js";
import { assembleZaicodeProjectRuntime } from "../src/zaicode/zaicodeProjectRuntime.js";
import { zaicodeSaipenSnapshotFromV1 } from "../src/zaicode/zaicodeSaipenModel.js";
import { resolveZaicodeLiveStatus } from "../src/zaicode/zaicodeSaipenStatusModel.js";
import { parseZaicodeSeenBlockers, useZaicodeSeenBlockers, zaicodeBlockerMark } from "../src/zaicode/zaicodeSeenBlockers.js";
import { saipenV1Fixture } from "./zaicodeSaipenV1Fixture.js";

const blocked = (reason: string, id = "g1") =>
  zaicodeSaipenSnapshotFromV1(
    saipenV1Fixture({ goal: { id, status: "blocked", auto: true, objective: "x", constraints: [], acceptance: [], blocked: reason } }),
    1,
  );

const verdict = (saipen: ReturnType<typeof blocked>, blockerSeen: boolean, running = 0, waiting = 0) => {
  const at = (n: number) => Array.from({ length: n }, () => ({ workspacePath: "V:/proj" }));
  return zaicodeProjectRuntimeState(
    assembleZaicodeProjectRuntime({ projectPath: "V:/proj", saipen, running: at(running), waiting: at(waiting), workers: [], blockerSeen }),
  );
};

test("a seen block is not an alarm: no colour, the reason stays", () => {
  for (const reason of ["needs a signed build", "OPERATOR_REQUIRED: choose a key"]) {
    const saipen = blocked(reason);
    assert.notEqual(ZAICODE_RUNTIME_STATE_COLOR[verdict(saipen, false).state], null);
    const seen = verdict(saipen, true);
    assert.equal(ZAICODE_RUNTIME_STATE_COLOR[seen.state], null);
    assert.equal(seen.label, "BLOCKED · SEEN");
    assert.equal(seen.reason, reason);
    assert.equal(resolveZaicodeLiveStatus(saipen, seen, undefined, true).variant, "default");
  }
  assert.equal(resolveZaicodeLiveStatus(blocked("needs a signed build"), null).variant, "danger");
});

test("a seen block never hides a session that runs or asks", () => {
  const saipen = blocked("needs a signed build");
  assert.equal(verdict(saipen, true, 1).state, "working");
  assert.equal(verdict(saipen, true, 1, 1).state, "waiting");
});

test("the mark covers one reason of one goal and can be taken back", () => {
  const first = zaicodeBlockerMark(blocked("needs a signed build"))!;
  const { setSeen } = useZaicodeSeenBlockers.getState();
  setSeen(first, true);
  setSeen(first, true);
  assert.deepEqual(useZaicodeSeenBlockers.getState().marks, [first]);
  assert.notEqual(zaicodeBlockerMark(blocked("needs another thing")), first);
  assert.notEqual(zaicodeBlockerMark(blocked("needs a signed build", "g2")), first);
  setSeen(first, false);
  assert.deepEqual(useZaicodeSeenBlockers.getState().marks, []);
  assert.equal(zaicodeBlockerMark(zaicodeSaipenSnapshotFromV1(saipenV1Fixture(), 1)), null);
  assert.equal(zaicodeBlockerMark(null), null);
});

test("stored marks survive damage and stay bounded", () => {
  assert.deepEqual(parseZaicodeSeenBlockers("{not json"), []);
  assert.deepEqual(parseZaicodeSeenBlockers('{"a":1}'), []);
  assert.deepEqual(parseZaicodeSeenBlockers('["g1\\nwhy",7,null]'), ["g1\nwhy"]);
  assert.equal(parseZaicodeSeenBlockers(JSON.stringify(Array.from({ length: 500 }, (_, i) => `g${i}`))).length, 100);
});

test("every red surface of a blocked goal follows the mark, and the goal popover and the pane offer the actions", () => {
  const source = (path: string) => readFileSync(new URL(path, import.meta.url), "utf8");
  assert.match(source("../src/prompt-editor/ZaicodeSaipenControls.tsx"), /showBlocker && !runtime\?\.snapshot\.blockerSeen/);
  assert.match(source("../src/zaicode/ZaicodeSaipenLiveStatusStrip.tsx"), /fmt, blockerSeen\)/);
  assert.match(source("../src/zaicode/ZaicodeSaipenStatusExpanded.tsx"), /fmt, blockerSeen\)/);
  for (const path of ["../src/zaicode/ZaicodeSaipenTasksButton.tsx", "../src/zaicode/ZaicodeSaipenSidePane.tsx"]) {
    assert.match(source(path), /<ZaicodeSaipenBlockerActions/);
  }
  // Closing a goal asks first; taking a block off clears its mark, so the same reason coming back shows again.
  const actions = source("../src/zaicode/ZaicodeSaipenBlockerActions.tsx");
  assert.match(actions, /action === "done"[\s\S]*requestConfirmation[\s\S]*if \(!confirmed\) return;[\s\S]*changeZaicodeSaipenGoal\([\s\S]*setSeen\(mark, false\)/);
});

test("every locale names the actions", () => {
  const keys = ["seen", "seenTitle", "unseenTitle", "unblock", "unblockTitle", "close", "closeTitle", "closeConfirm", "closeConfirmBody", "actionFailed"];
  for (const [locale, messages] of Object.entries(MESSAGES)) {
    for (const key of keys) {
      assert.ok((messages as Record<string, string>)[`zaicode.saipenTasks.${key}`], `${locale}: ${key}`);
    }
  }
});

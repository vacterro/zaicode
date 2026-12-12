import assert from "node:assert/strict";
import test from "node:test";
import {
  mayContinueZaicodeGoal,
  recordZaicodeGoalContinuation,
  registerZaicodeGoalIntent,
  settleZaicodeGoalContinuation,
} from "../src/zaicode/zaicodeGoalSupervisor.js";
import { zaicodeGoalContinuationLimitFor } from "../src/zaicode/zaicodeQualityPolicy.js";
import { normalizeZaicodeUiPrefs, useZaicodeUiPrefs } from "../src/zaicode/zaicodeUiPrefs.js";

/**
 * T-650 §19: an authorized multi-day campaign must not silently terminate at
 * the unrelated fixed 20-continuation constant. The allowance is derived from
 * the effective quality policy's hour budget; with no policy the legacy ceiling
 * stays, so an existing installation does not change behavior behind the
 * operator's back.
 */

const QUALITY_MAX_72H = {
  version: 1 as const,
  global: { level: "QUALITY_MAX" as const, budgetHours: 72 },
  projects: { "proj-quality": { level: "QUALITY_MAX" as const, budgetHours: 72 } },
  sessions: { "sess-fast": { level: "FAST" as const } },
  tasks: {},
};

function newIntent(projectKey: string, sessionId: string | null) {
  return registerZaicodeGoalIntent({
    projectKey,
    sessionId,
    objective: "T-650 campaign",
    fresh: true,
  }).intent;
}

test("T650-U1: no saved policy resolves unified QUALITY_MAX 72h default; questions keep legacy 20 ceiling", () => {
  useZaicodeUiPrefs.setState({ qualityPolicy: null });
  assert.equal(zaicodeGoalContinuationLimitFor("proj-legacy", "sess-legacy"), 432);
  assert.equal(
    zaicodeGoalContinuationLimitFor("proj-legacy", "sess-legacy", null, "What does this module export?"),
    undefined,
  );

  const intent = newIntent("proj-legacy", "sess-legacy");
  for (let index = 0; index < 20; index += 1) {
    recordZaicodeGoalContinuation(intent.intentId);
    settleZaicodeGoalContinuation(intent.intentId);
  }
  assert.deepEqual(mayContinueZaicodeGoal(intent.intentId), {
    send: false,
    reason: "continuation budget exhausted",
    reasonId: "zaicode.goalReason.budgetExhausted",
  });
});

test("T650-U2: a 72h QUALITY_MAX policy earns a multi-day allowance", () => {
  useZaicodeUiPrefs.setState({ qualityPolicy: QUALITY_MAX_72H });
  const limit = zaicodeGoalContinuationLimitFor("proj-quality", "sess-quality-2");
  assert.equal(limit, 432, "72h derives 432 continuations");

  const intent = newIntent("proj-quality", "sess-quality-2");
  for (let index = 0; index < 21; index += 1) {
    recordZaicodeGoalContinuation(intent.intentId);
    settleZaicodeGoalContinuation(intent.intentId);
  }
  assert.deepEqual(
    mayContinueZaicodeGoal(intent.intentId, limit),
    { send: true, reason: "the goal is still open", reasonId: "zaicode.goalReason.stillOpen" },
    "the old ceiling no longer cuts the campaign off",
  );
});

test("T650-U3: a FAST session override stays lightweight", () => {
  useZaicodeUiPrefs.setState({ qualityPolicy: QUALITY_MAX_72H });
  assert.equal(
    zaicodeGoalContinuationLimitFor("proj-quality", "sess-fast"),
    undefined,
    "a lightweight session keeps the legacy ceiling instead of inheriting the campaign budget",
  );
});

test("T650-U5: the durable pref keeps a valid policy and refuses a malformed one", () => {
  const kept = normalizeZaicodeUiPrefs({ qualityPolicy: QUALITY_MAX_72H });
  assert.deepEqual(kept.qualityPolicy?.global, { level: "QUALITY_MAX", budgetHours: 72 });
  const refused = normalizeZaicodeUiPrefs({ qualityPolicy: { version: 2, global: {} } });
  assert.equal(refused.qualityPolicy, null, "an unknown version falls back to no policy");
});

test("T650-U4: an exhausted derived allowance still refuses", () => {
  useZaicodeUiPrefs.setState({ qualityPolicy: QUALITY_MAX_72H });
  const limit = zaicodeGoalContinuationLimitFor("proj-quality", "sess-quality-4")!;
  const intent = newIntent("proj-quality", "sess-quality-4");
  for (let index = 0; index < limit; index += 1) {
    recordZaicodeGoalContinuation(intent.intentId);
    settleZaicodeGoalContinuation(intent.intentId);
  }
  assert.equal(mayContinueZaicodeGoal(intent.intentId, limit).send, false);
});

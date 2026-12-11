import assert from "node:assert/strict";
import test from "node:test";
import type { ZaicodeDirectorBudgetState } from "@zcode/shared";
import type { ZaicodeDirectorMissionPolicy } from "../src/zaicode/zaicodeDirectorMission.js";
import {
  admitDirectorMission,
  revokeDirectorMission,
  withProviderCooldown,
} from "../src/zaicode/zaicodeDirectorMission.js";

const NOW = "2026-11-30T12:00:00.000Z";
const budget = (over: Partial<ZaicodeDirectorBudgetState> = {}): ZaicodeDirectorBudgetState => ({
  modelCallsUsed: 0,
  modelCallLimit: 100,
  costKnown: false,
  cost: null,
  ...over,
});
const policy = (over: Partial<ZaicodeDirectorMissionPolicy> = {}): ZaicodeDirectorMissionPolicy => ({
  authorityId: "goal-authorized-mission",
  startedAt: "2026-11-30T00:00:00.000Z",
  until: "2026-12-07T00:00:00.000Z",
  maxModelCalls: 24,
  maxCost: 10,
  nextEligibleAt: null,
  revokedAt: null,
  budgetFingerprint: "campaign-budget-1",
  ...over,
});

test("T-685 §10 D07: mission policy and cumulative usage persist in one identity", () => {
  const result = admitDirectorMission({
    policy: policy({ budgetFingerprint: "campaign-budget-1" }),
    budget: budget({ modelCallsUsed: 12 }),
    nowIso: NOW,
    requiredCalls: 3,
  });
  assert.deepEqual(result, { allowed: true });
});

test("T-685 §10 D08: provider cooldown resumes only at the exact eligibility time", () => {
  const cooled = withProviderCooldown(policy(), NOW, 90_000);
  assert.equal(cooled.nextEligibleAt, "2026-11-30T12:01:30.000Z");
  assert.equal(admitDirectorMission({ policy: cooled, budget: budget(), nowIso: NOW }).allowed, false);
  assert.equal(
    admitDirectorMission({ policy: cooled, budget: budget(), nowIso: "2026-11-30T12:01:29.000Z" }).allowed,
    false,
  );
  assert.equal(
    admitDirectorMission({ policy: cooled, budget: budget(), nowIso: "2026-11-30T12:01:30.000Z" }).allowed,
    true,
  );
});

test("T-685 §10 D09: budget exhaustion and expiry remain authoritative", () => {
  const calls = admitDirectorMission({ policy: policy(), budget: budget({ modelCallsUsed: 24 }), nowIso: NOW, requiredCalls: 1 });
  assert.equal(calls.allowed, false);
  if (!calls.allowed) assert.equal(calls.reason, "CALL_CEILING");
  const expired = admitDirectorMission({ policy: policy({ until: "2026-11-30T11:00:00.000Z" }), budget: budget(), nowIso: NOW });
  assert.equal(expired.allowed, false);
  if (!expired.allowed) assert.equal(expired.reason, "HORIZON_EXPIRED");
  const cost = admitDirectorMission({
    policy: policy(),
    budget: budget({ costKnown: true, cost: 10 }),
    nowIso: NOW,
  });
  assert.equal(cost.allowed, false);
  if (!cost.allowed) assert.equal(cost.reason, "COST_CEILING");
});

test("T-685 §10: Stop/revoke is explicit and no mission is never authorized", () => {
  const revoked = revokeDirectorMission(policy(), NOW);
  const result = admitDirectorMission({ policy: revoked, budget: budget(), nowIso: NOW });
  assert.equal(result.allowed, false);
  if (!result.allowed) assert.equal(result.reason, "REVOKED");
  assert.equal(admitDirectorMission({ policy: null, budget: budget(), nowIso: NOW }).allowed, false);
});

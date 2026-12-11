import assert from "node:assert/strict";
import test from "node:test";
import type { ZaicodeAuditCampaign } from "@zcode/shared";
import {
  ZAICODE_DIRECTOR_QUICK3_WAVE_CALLS,
  canAffordDirectorDispatch,
  countAuditWaveDispatches,
  createInitialDirectorBudget,
  directorCommittedCalls,
  normalizeDirectorBudget,
  releaseDirectorReservation,
  reserveDirectorDispatches,
  resolveDirectorModelCallLimit,
  settleDirectorAuditReservation,
} from "../src/zaicode/zaicodeDirectorBudget.js";

const NOW = "2026-11-22T00:00:00.000Z";

function audit(campaignId: string, waves: { attempt?: number; jobId?: string; status?: string }[]): ZaicodeAuditCampaign {
  return {
    campaignId,
    waves: waves.map((wave, index) => ({
      waveId: `w${index + 1}`,
      status: wave.status ?? "pending",
      jobId: wave.jobId ?? null,
      attempt: wave.attempt ?? 0,
    })),
  } as unknown as ZaicodeAuditCampaign;
}

function budget(mode: "UNTIL_CLEAN" | "BOUNDED" = "BOUNDED", maxIterations: number | null = 3, limit?: number) {
  return createInitialDirectorBudget(mode, maxIterations, limit ? ({ budgets: { maxModelCalls: limit } } as never) : undefined);
}

test("Quick3 reserves exactly three wave dispatches per iteration and exposes the wave count as the reservation unit", () => {
  const state = budget();
  assert.equal(ZAICODE_DIRECTOR_QUICK3_WAVE_CALLS, 3);
  assert.equal(resolveDirectorModelCallLimit("BOUNDED", 3), 9);
  assert.equal(resolveDirectorModelCallLimit("UNTIL_CLEAN", null), 24);
  assert.equal(resolveDirectorModelCallLimit("BOUNDED", 3, 4), 4);

  const first = reserveDirectorDispatches(state, {
    reservationKey: "camp-1:quick3",
    auditCampaignId: "camp-1",
    workspaceKey: "wk-a",
    calls: 3,
    isNewIteration: true,
    costCeiling: null,
    at: NOW,
  });
  assert.deepEqual(first, { reserved: true, duplicate: false, reason: "NONE" });
  assert.equal(state.auditIterationsOpened, 1);
  assert.equal(state.modelDispatchesReserved, 3);
  assert.equal(directorCommittedCalls(state), 3);
});

test("a retried wave is a separate reservation and is charged once", () => {
  const state = budget("UNTIL_CLEAN", null);
  reserveDirectorDispatches(state, { reservationKey: "c:quick3", auditCampaignId: "c", workspaceKey: "wk", calls: 3, isNewIteration: true, costCeiling: null, at: NOW });
  settleDirectorAuditReservation(state, audit("c", [{ attempt: 1 }, { attempt: 1 }, { attempt: 1 }]), NOW);
  assert.equal(state.modelDispatchesCompleted, 3);
  assert.equal(state.modelDispatchesReserved, 0);

  const retry = reserveDirectorDispatches(state, { reservationKey: "c:w3:retry:2", auditCampaignId: "c", workspaceKey: "wk", calls: 1, isNewIteration: false, costCeiling: null, at: NOW });
  assert.equal(retry.reserved, true);
  assert.equal(state.modelDispatchesReserved, 1);
  settleDirectorAuditReservation(state, audit("c", [{ attempt: 1 }, { attempt: 1 }, { attempt: 2 }]), NOW);
  assert.equal(state.modelDispatchesCompleted, 4, "three waves plus the retry, never a duplicate charge for the first attempt");
});

test("a dispatch that failed before any wave started releases its reservation", () => {
  const state = budget();
  reserveDirectorDispatches(state, { reservationKey: "c:quick3", auditCampaignId: "c", workspaceKey: "wk", calls: 3, isNewIteration: true, costCeiling: null, at: NOW });
  assert.equal(state.modelDispatchesReserved, 3);
  assert.equal(releaseDirectorReservation(state, "c:quick3", NOW), true);
  assert.equal(state.modelDispatchesReserved, 0);
  assert.equal(state.modelDispatchesCompleted, 0);
  assert.equal(state.auditIterationsOpened, 1, "an opened iteration is not refunded by a release");
});

test("a crash after reservation survives restart without double-charging or losing the reservation", () => {
  const state = budget();
  reserveDirectorDispatches(state, { reservationKey: "c:quick3", auditCampaignId: "c", workspaceKey: "wk", calls: 3, isNewIteration: true, costCeiling: null, at: NOW });
  // Persisted and re-read by a cold process: no recomputation may invent or drop calls.
  const restored = normalizeDirectorBudget(JSON.parse(JSON.stringify(state)));
  assert.equal(restored.modelDispatchesReserved, 3);
  assert.equal(restored.modelCallsUsed, 3);
  const again = reserveDirectorDispatches(restored, { reservationKey: "c:quick3", auditCampaignId: "c", workspaceKey: "wk", calls: 3, isNewIteration: true, costCeiling: null, at: NOW });
  assert.equal(again.duplicate, true);
  assert.equal(restored.auditIterationsOpened, 1, "a replayed reservation never opens a second iteration");
});

test("a crash after the first dispatched wave settles only the waves that actually ran", () => {
  const state = budget("UNTIL_CLEAN", null);
  reserveDirectorDispatches(state, { reservationKey: "c:quick3", auditCampaignId: "c", workspaceKey: "wk", calls: 3, isNewIteration: true, costCeiling: null, at: NOW });
  settleDirectorAuditReservation(state, audit("c", [{ attempt: 1, jobId: "j1", status: "complete" }, { status: "pending" }, { status: "pending" }]), NOW);
  assert.equal(state.modelDispatchesCompleted, 1, "spent calls stay charged");
  assert.equal(state.modelDispatchesReserved, 0, "un-dispatched pending waves are freed");
});

test("a legacy budget without reservation arrays normalizes to a conservative commitment", () => {
  const legacy = {
    modelCallsUsed: 7,
    modelCallLimit: 9,
    costKnown: false,
    cost: null,
  } as never;
  const normalized = normalizeDirectorBudget(legacy);
  assert.equal(normalized.modelDispatchesCompleted, 7);
  assert.equal(normalized.auditIterationsOpened, 0);

  const withReserved = normalizeDirectorBudget({ modelCallsUsed: 2, modelCallLimit: 9, modelDispatchesReserved: 3, costKnown: false, cost: null } as never);
  assert.equal(directorCommittedCalls(withReserved), 5, "unknown reserved work is never assumed free");
  assert.equal(withReserved.modelDispatchesUncertain, 3);
  reserveDirectorDispatches(withReserved, {
    reservationKey: "after-migration", auditCampaignId: "c", workspaceKey: "wk", calls: 1,
    isNewIteration: false, costCeiling: null, at: NOW,
  });
  assert.equal(directorCommittedCalls(normalizeDirectorBudget(JSON.parse(JSON.stringify(withReserved)))), 6);
});

test("several projects keep independent reservations and share one global call limit", () => {
  const state = budget("UNTIL_CLEAN", null, 7);
  for (const workspace of ["wk-a", "wk-b", "wk-c"]) {
    reserveDirectorDispatches(state, { reservationKey: `${workspace}:quick3`, auditCampaignId: `${workspace}-camp`, workspaceKey: workspace, calls: 3, isNewIteration: true, costCeiling: null, at: NOW });
  }
  assert.equal(state.auditIterationsOpened, 2, "the third project was refused before opening an iteration");
  assert.deepEqual(state.reservations?.map((entry) => entry.workspaceKey), ["wk-a", "wk-b"]);
  // 9 committed > 7 limit: the third reservation was refused, never silently queued.
  assert.equal(state.modelDispatchesReserved, 6);
  assert.equal(canAffordDirectorDispatch(state, null, 3).allowed, false);
});

test("lowering the operator limit mid-run stops the next dispatch without rewriting spent calls", () => {
  const state = budget("UNTIL_CLEAN", null, 24);
  reserveDirectorDispatches(state, { reservationKey: "a:quick3", auditCampaignId: "a", workspaceKey: "wk", calls: 3, isNewIteration: true, costCeiling: null, at: NOW });
  state.modelCallLimit = 3;
  const next = reserveDirectorDispatches(state, { reservationKey: "b:quick3", auditCampaignId: "b", workspaceKey: "wk2", calls: 3, isNewIteration: true, costCeiling: null, at: NOW });
  assert.deepEqual(next, { reserved: false, duplicate: false, reason: "MODEL_CALL_LIMIT" });
  assert.equal(state.modelDispatchesReserved, 3, "existing reservations are not silently released");
  assert.equal(state.modelDispatchesCompleted, 0);
});

test("an exhausted budget refuses with the exact reason and never opens another iteration", () => {
  const state = budget();
  state.modelCallLimit = 3;
  const first = reserveDirectorDispatches(state, { reservationKey: "a:quick3", auditCampaignId: "a", workspaceKey: "wk", calls: 3, isNewIteration: true, costCeiling: null, at: NOW });
  assert.equal(first.reserved, true);
  const second = reserveDirectorDispatches(state, { reservationKey: "b:quick3", auditCampaignId: "b", workspaceKey: "wk2", calls: 3, isNewIteration: true, costCeiling: null, at: NOW });
  assert.deepEqual(second, { reserved: false, duplicate: false, reason: "MODEL_CALL_LIMIT" });
  assert.equal(state.auditIterationsOpened, 1);
});

test("unknown monetary cost never fabricates an enforced cost ceiling; the call budget still binds", () => {
  const state = budget("UNTIL_CLEAN", null, 3);
  state.costKnown = false;
  state.cost = 99;
  assert.equal(
    reserveDirectorDispatches(state, { reservationKey: "a:quick3", auditCampaignId: "a", workspaceKey: "wk", calls: 3, isNewIteration: true, costCeiling: 1, at: NOW }).reserved,
    true,
    "an unknown cost cannot prove the ceiling was crossed",
  );
  assert.equal(
    reserveDirectorDispatches(state, { reservationKey: "b:quick3", auditCampaignId: "b", workspaceKey: "wk2", calls: 3, isNewIteration: true, costCeiling: 1, at: NOW }).reason,
    "MODEL_CALL_LIMIT",
  );
  state.costKnown = true;
  state.costActual = 5;
  assert.deepEqual(
    canAffordDirectorDispatch(state, 1, 1),
    { allowed: false, reason: "COST_CEILING" },
    "a known cost above the ceiling refuses before the call limit is consulted",
  );
});

test("wave dispatch counting ignores pending waves and includes every retry attempt", () => {
  assert.equal(countAuditWaveDispatches(audit("c", [{ status: "pending" }, { status: "pending" }, { status: "pending" }])), 0);
  assert.equal(countAuditWaveDispatches(audit("c", [{ attempt: 1, jobId: "j1" }, { attempt: 1, jobId: "j2" }, { attempt: 2, jobId: "j3" }])), 4);
});

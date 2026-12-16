import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after } from "node:test";
import { zaicodeAuditAutopilotNewCampaign } from "@zcode/shared";
import {
  createZaicodeAuditAutopilotStore,
  type ZaicodeAuditAutopilotStore,
} from "../src/zaicode/zaicodeAuditAutopilotStore.js";

// Every temp folder a test makes is removed when the file's tests end.
const scratchDirs: string[] = [];
function scratch(dir: string): string {
  scratchDirs.push(dir);
  return dir;
}
after(() => {
  for (const dir of scratchDirs) rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

const OLD = "2026-01-01T00:00:00.000Z";

function freshStore(): ZaicodeAuditAutopilotStore {
  const root = scratch(mkdtempSync(join(tmpdir(), "zcode-audit-slots-")));
  return createZaicodeAuditAutopilotStore({ rootDir: () => root });
}

function acquire(
  store: ZaicodeAuditAutopilotStore,
  autopilotId: string,
  capacity = 4,
  at = new Date().toISOString(),
) {
  return store.acquireAuditSlot({
    autopilotId,
    workspaceKey: `wk-${autopilotId}`,
    capacity,
    at,
  });
}

function saveCampaign(
  store: ZaicodeAuditAutopilotStore,
  autopilotId: string,
  auditCampaignId: string,
  state: "RUNNING" | "WAITING_EXECUTOR" | "CLEAN_VERIFIED" | "STOPPED",
): void {
  const campaign = zaicodeAuditAutopilotNewCampaign({
    autopilotId,
    operatorActionId: `op-${autopilotId}`,
    mode: "UNTIL_CLEAN",
    projects: [
      {
        workspaceKey: `wk-${autopilotId}`,
        workspacePath: `/repo/${autopilotId}`,
        projectName: autopilotId,
      },
    ],
    now: OLD,
  });
  campaign.state = state;
  campaign.projects[0]!.state = state;
  campaign.projects[0]!.campaignId = auditCampaignId;
  store.save(campaign);
}

test("unlimited admission takes slots beyond four without duplicates", () => {
  const store = freshStore();
  const now = new Date().toISOString();
  // SAIHANDOFF XXVI §1: four is no longer a global ceiling. Each campaign has
  // its own (absent) custom limit, so eight independent campaigns are admitted.
  for (let index = 0; index < 8; index += 1) {
    const result = acquire(store, `ap-${index}`, null, now);
    assert.equal(result.acquired, true);
  }
  assert.deepEqual(
    store.listAuditSlots().map((owner) => owner.slot).sort(),
    [1, 2, 3, 4, 5, 6, 7, 8],
  );
  assert.equal(new Set(store.listAuditSlots().map((owner) => owner.leaseId)).size, 8);
});

test("a released slot is reused by the next admitted project", () => {
  const store = freshStore();
  const now = new Date().toISOString();
  // A CUSTOM limit is per campaign, so a fifth campaign is admitted under the
  // default unlimited mode.
  const first = acquire(store, "ap-1", null, now);
  assert.equal(first.acquired, true);
  for (const id of ["ap-2", "ap-3", "ap-4", "ap-5"]) assert.equal(acquire(store, id, null, now).acquired, true);
  if (!first.acquired) return;
  assert.equal(store.releaseAuditSlot({ leaseId: first.lease.leaseId }), 1);
  const admitted = acquire(store, "ap-6", null, now);
  assert.equal(admitted.acquired, true);
  const slots = store.listAuditSlots().map((owner) => owner.slot);
  assert.equal(new Set(slots).size, slots.length, "the released slot is reused, never duplicated");
});

test("a campaign cannot exceed its own configured concurrency", () => {
  const store = freshStore();
  const now = new Date().toISOString();
  assert.equal(acquire(store, "ap-1", 2, now).acquired, true);
  assert.equal(acquire(store, "ap-1", 2, now).acquired, true);
  assert.deepEqual(acquire(store, "ap-1", 2, now), {
    acquired: false,
    reason: "CAMPAIGN_CAP",
  });
});

test("two campaigns request admission and both win under unlimited mode", () => {
  const store = freshStore();
  const now = new Date().toISOString();
  for (const id of ["ap-1", "ap-2", "ap-3"]) assert.equal(acquire(store, id, null, now).acquired, true);
  // The old test asserted a shared "last slot". A custom cap belongs to one
  // campaign, so two independent campaigns can both be admitted.
  const left = acquire(store, "campaign-a", null, now);
  const right = acquire(store, "campaign-b", null, now);
  assert.equal([left.acquired, right.acquired].filter(Boolean).length, 2);
  assert.equal(store.listAuditSlots().length, 5);
  assert.equal(new Set(store.listAuditSlots().map((owner) => owner.slot)).size, 5);
});

test("a lease bound to a stopped campaign is reclaimed instead of blocking a slot", () => {
  const store = freshStore();
  saveCampaign(store, "ap-stopped", "audit-stopped", "STOPPED");
  const held = acquire(store, "ap-stopped", 4, OLD);
  assert.equal(held.acquired, true);
  if (!held.acquired) return;
  assert.notEqual(store.bindAuditSlot(held.lease.leaseId, "audit-stopped"), null);
  assert.equal(store.reconcileAuditSlots(), 1);
  assert.equal(store.listAuditSlots().length, 0);
});

test("a lease whose audit campaign is still open survives reconciliation", () => {
  const store = freshStore();
  saveCampaign(store, "ap-live", "audit-live", "RUNNING");
  const held = acquire(store, "ap-live", 1, OLD);
  assert.equal(held.acquired, true);
  if (!held.acquired) return;
  assert.notEqual(store.bindAuditSlot(held.lease.leaseId, "audit-live"), null);
  assert.equal(store.reconcileAuditSlots(), 0);
  assert.deepEqual(acquire(store, "ap-live", 1, new Date().toISOString()), {
    acquired: false,
    reason: "CAMPAIGN_CAP",
  });
});

test("a fresh unbound lease is protected by the admission settle window", () => {
  const store = freshStore();
  const now = new Date().toISOString();
  assert.equal(acquire(store, "ap-settling", 4, now).acquired, true);
  assert.equal(store.reconcileAuditSlots(), 0);
  assert.equal(store.listAuditSlots().length, 1);
});

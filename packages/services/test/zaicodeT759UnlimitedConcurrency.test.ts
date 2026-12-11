import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createZaicodeAuditAutopilotStore } from "../src/zaicode/zaicodeAuditAutopilotStore.js";

// The store judges lease liveness against the real clock, so a frozen fixture
// timestamp turns stale after the two-minute settle window and silently reaps
// every lease. Use the current time: these tests are about capacity, not age.
const AT = new Date().toISOString();

// SAIHANDOFF XXVI §1/§2: the durable lease layer must not stop at four, and a
// CUSTOM campaign limit must still be the thing that stops it.
test("T-759 U01-U04: unlimited admission grows past four durable audit leases", () => {
  const root = mkdtempSync(join(tmpdir(), "zcode-t759-slots-"));
  try {
    const store = createZaicodeAuditAutopilotStore({ rootDir: () => root });
    const leaseIds: string[] = [];
    for (let index = 0; index < 8; index += 1) {
      const acquired = store.acquireAuditSlot({
        autopilotId: `ap-${index}`,
        workspaceKey: `wk-${index}`,
        capacity: null,
        at: AT,
      });
      assert.equal(acquired.acquired, true, `lease ${index + 1} must be admitted`);
      if (acquired.acquired) leaseIds.push(acquired.lease.leaseId);
    }
    const owners = store.listAuditSlots();
    assert.equal(owners.length, 8, "eight independent audits hold eight distinct leases");
    assert.equal(new Set(owners.map((owner) => owner.slot)).size, 8, "no duplicate slot allocation");
    assert.deepEqual(
      owners.map((owner) => owner.slot).sort((left, right) => left - right),
      [1, 2, 3, 4, 5, 6, 7, 8],
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("T-759 U05: a CUSTOM limit still stops that campaign at its own number", () => {
  const root = mkdtempSync(join(tmpdir(), "zcode-t759-custom-"));
  try {
    const store = createZaicodeAuditAutopilotStore({ rootDir: () => root });
    const first = store.acquireAuditSlot({
      autopilotId: "ap-custom",
      workspaceKey: "wk-a",
      capacity: 1,
      at: AT,
    });
    assert.equal(first.acquired, true);
    const second = store.acquireAuditSlot({
      autopilotId: "ap-custom",
      workspaceKey: "wk-b",
      capacity: 1,
      at: AT,
    });
    assert.deepEqual(second, { acquired: false, reason: "CAMPAIGN_CAP" });
    // Unlimited campaigns are unaffected by another campaign's custom limit.
    const free = store.acquireAuditSlot({
      autopilotId: "ap-unlimited",
      workspaceKey: "wk-c",
      capacity: null,
      at: AT,
    });
    assert.equal(free.acquired, true);
    assert.equal(store.listAuditSlots().length, 2);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

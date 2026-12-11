// T-708: an executing lease whose terminal event was lost must not hold a
// session's Host-owned execution authority forever.
//
// Run: node --import tsx --test test/zaicodeT708LostTerminalRecovery.test.ts
import assert from "node:assert/strict";
import { closeSync, fsyncSync, mkdtempSync, openSync, rmSync, writeSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createHostExecutionLeaseStore } from "../src/main/hostExecutionLeaseStore.js";

function leaseFile(t: { after: (fn: () => void) => void }): string {
  const base = mkdtempSync(join(tmpdir(), "zaicode-t708-lease-"));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  return join(base, "zaicode-host-execution-leases.json");
}

function clock(start = 1_000_000): { now: () => number; advance: (ms: number) => void } {
  let current = start;
  return { now: () => current, advance: (ms) => (current += ms) };
}

function store(t: { after: (fn: () => void) => void }, time: { now: () => number }) {
  return createHostExecutionLeaseStore({ filePath: leaseFile(t), now: time.now });
}

const REQUEST = {
  projectKey: "V:\\_TEMP_\\t708",
  sessionId: "sess_t708",
  commandId: "cmd-t708",
  sweepGeneration: 7,
  ttlMs: 60_000,
};
const OWNER = "owner-2";

function executingStore(t: { after: (fn: () => void) => void }, time: ReturnType<typeof clock>, withBinding = true) {
  const leases = store(t, time);
  const admitted = leases.admit(REQUEST, OWNER);
  assert.equal(admitted.outcome, "ADMITTED");
  const leaseId = admitted.lease?.leaseId;
  assert.ok(leaseId);
  assert.equal(leases.markAccepted(leaseId, OWNER).outcome, "IDEMPOTENT");
  const marked = leases.markExecuting(
    leaseId,
    withBinding ? { executionId: "exec-t708", fencingToken: "fence-t708", ownerId: OWNER } : undefined,
  );
  assert.equal(marked.outcome, "ADMITTED");
  return { leases, leaseId };
}

test("T-708 L1: an expired executing lease with a dead execution is recovered and stops blocking sends", (t) => {
  const time = clock();
  const { leases, leaseId } = executingStore(t, time);
  // A live send is refused while the lost execution holds the session.
  const blocked = leases.admit({ ...REQUEST, commandId: "cmd-next" }, OWNER);
  assert.equal(blocked.outcome, "REFUSED_EXECUTING");

  time.advance(61_000);
  const recovery = leases.recoverLostExecutions({ isExecutionLive: () => false });
  assert.equal(recovery.refused, false);
  assert.equal(recovery.recovered.length, 1);
  assert.equal(recovery.recovered[0]?.leaseId, leaseId);
  assert.equal(recovery.recovered[0]?.state, "terminal");
  assert.equal(recovery.recovered[0]?.executionId, "exec-t708", "the binding stays as the audit fact");

  const next = leases.admit({ ...REQUEST, commandId: "cmd-next" }, OWNER);
  assert.equal(next.outcome, "ADMITTED", "recovery frees the session for the next send");
});

test("T-708 L2: a live execution is never overridden by expiry", (t) => {
  const time = clock();
  const { leases } = executingStore(t, time);
  time.advance(120_000);
  const recovery = leases.recoverLostExecutions({ isExecutionLive: () => true });
  assert.equal(recovery.recovered.length, 0);
  const blocked = leases.admit({ ...REQUEST, commandId: "cmd-next" }, OWNER);
  assert.equal(blocked.outcome, "REFUSED_EXECUTING");
});

test("T-708 L3: an executing lease inside its window is left alone", (t) => {
  const time = clock();
  const { leases } = executingStore(t, time);
  time.advance(10_000);
  const recovery = leases.recoverLostExecutions({ isExecutionLive: () => false });
  assert.equal(recovery.recovered.length, 0);
});

test("T-708 L4: recovery is idempotent", (t) => {
  const time = clock();
  const { leases } = executingStore(t, time);
  time.advance(61_000);
  assert.equal(leases.recoverLostExecutions({ isExecutionLive: () => false }).recovered.length, 1);
  assert.equal(leases.recoverLostExecutions({ isExecutionLive: () => false }).recovered.length, 0);
});

test("T-708 L5: an executing lease with no bound execution is recovered too", (t) => {
  const time = clock();
  const { leases } = executingStore(t, time, false);
  time.advance(61_000);
  const recovery = leases.recoverLostExecutions({ isExecutionLive: () => false });
  assert.equal(recovery.recovered.length, 1);
  assert.equal(recovery.recovered[0]?.executionId, null);
});

test("T-708 L6: a persistence failure recovers nothing and keeps the lease executing", (t) => {
  const time = clock();
  const base = mkdtempSync(join(tmpdir(), "zaicode-t708-fail-"));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const filePath = join(base, "leases.json");
  let failWrites = false;
  const leases = createHostExecutionLeaseStore({
    filePath,
    now: time.now,
    io: {
      writeDurable: (path, data) => {
        if (failWrites) throw new Error("ENOSPC: simulated");
        const handle = openSync(path, "w");
        try {
          writeSync(handle, data, null, "utf8");
          fsyncSync(handle);
        } finally {
          closeSync(handle);
        }
      },
    },
  });
  const admitted = leases.admit(REQUEST, OWNER);
  const leaseId = admitted.lease?.leaseId;
  assert.ok(leaseId);
  leases.markAccepted(leaseId, OWNER);
  leases.markExecuting(leaseId, { executionId: "exec-t708", fencingToken: "fence", ownerId: OWNER });
  time.advance(61_000);
  failWrites = true;
  const recovery = leases.recoverLostExecutions({ isExecutionLive: () => false });
  assert.equal(recovery.refused, true);
  assert.equal(recovery.recovered.length, 0);
  assert.equal(leases.get(leaseId)?.state, "executing", "fail-closed: nothing was settled");
});

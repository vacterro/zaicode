import assert from "node:assert/strict";
import { closeSync, fsyncSync, mkdtempSync, openSync, readFileSync, renameSync, rmSync, writeFileSync, writeSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  createHostExecutionLeaseStore,
  type HostExecutionLeaseStoreIo,
} from "../src/main/hostExecutionLeaseStore.js";

/** Fault-injecting file layer: proves the fail-closed paths instead of trusting them. */
function faultyIo() {
  let failure: "write" | "rename" | "directory" | null = null;
  const io: Partial<HostExecutionLeaseStoreIo> = {
    writeDurable: (path, data) => {
      const handle = openSync(path, "w");
      try {
        if (failure === "write") {
          // A partial write followed by a disk error: the temp file is torn.
          writeSync(handle, data.slice(0, 16), null, "utf8");
          throw new Error("ENOSPC: simulated partial write");
        }
        writeSync(handle, data, null, "utf8");
        fsyncSync(handle);
      } finally {
        closeSync(handle);
      }
    },
    rename: (from, to) => {
      if (failure === "rename") throw new Error("EPERM: simulated rename failure");
      renameSync(from, to);
    },
    fsyncDirectory: () => {
      if (failure === "directory") throw new Error("EIO: simulated directory fsync failure");
    },
  };
  return {
    io,
    fail: (kind: "write" | "rename" | "directory" | null) => {
      failure = kind;
    },
  };
}

// SRC-358/T-510: the execution lease used to be a localStorage read-modify-write
// in the renderer, so two windows could both admit the same episode, an expired
// renderer record could override a live Host run, and a stale owner's release
// could delete a newer owner. Each block fails on that earlier behaviour.

function leaseFile(t: { after: (fn: () => void) => void }): string {
  const base = mkdtempSync(join(tmpdir(), "zaicode-host-lease-"));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  return join(base, "zaicode-host-execution-leases.json");
}

function clock(start = 1_000_000): { now: () => number; advance: (ms: number) => void } {
  let current = start;
  return { now: () => current, advance: (ms) => (current += ms) };
}

const REQUEST = {
  projectKey: "proj_alpha",
  sessionId: "sess_alpha",
  commandId: "auto-goal:1",
  sweepGeneration: 1,
};

test("a competing owner is refused while the admitted owner is live", (t) => {
  const store = createHostExecutionLeaseStore({ filePath: leaseFile(t), hostGeneration: "host-1" });
  const first = store.admit(REQUEST, "window-1");
  assert.equal(first.outcome, "ADMITTED");
  assert.ok(first.lease);

  const second = store.admit({ ...REQUEST, commandId: "auto-goal:2" }, "window-2");
  assert.equal(second.outcome, "REFUSED_ACTIVE");
  assert.equal(second.lease?.leaseId, first.lease.leaseId, "only one logical execution");

  const repeat = store.admit(REQUEST, "window-1");
  assert.equal(repeat.outcome, "IDEMPOTENT");
  assert.equal(repeat.lease?.leaseId, first.lease.leaseId, "same owner, same episode, one lease");
});

test("an acceptance acknowledgement from another window cannot take ownership", (t) => {
  const store = createHostExecutionLeaseStore({ filePath: leaseFile(t), hostGeneration: "host-1" });
  const admitted = store.admit(REQUEST, "window-1");
  assert.ok(admitted.lease);

  const stolen = store.markAccepted(admitted.lease.leaseId, "window-2");
  assert.equal(stolen.outcome, "REFUSED_STALE_OWNER");
  assert.equal(stolen.lease?.state, "attempted");

  const accepted = store.markAccepted(admitted.lease.leaseId, "window-1");
  assert.equal(accepted.lease?.state, "accepted");
  assert.ok((accepted.lease?.acceptedAt ?? 0) > 0);
});

test("a release while the Host is executing only records intent", (t) => {
  const store = createHostExecutionLeaseStore({ filePath: leaseFile(t), hostGeneration: "host-1" });
  const admitted = store.admit(REQUEST, "window-1");
  assert.ok(admitted.lease);
  const executing = store.markExecuting(admitted.lease.leaseId);
  assert.equal(executing.lease?.state, "executing");

  const released = store.release(admitted.lease.leaseId, "window-1");
  assert.equal(released.outcome, "RELEASE_DEFERRED");
  assert.equal(released.lease?.state, "executing", "a send ACK is not proof the run finished");
  assert.equal(released.lease?.releaseRequested, true);

  const settled = store.settle(admitted.lease.leaseId);
  assert.equal(settled.outcome, "SETTLED");
  assert.equal(settled.lease?.releaseRequested, false);
});

test("expired renderer metadata never overrides a still-running Host operation", (t) => {
  const time = clock();
  const store = createHostExecutionLeaseStore({
    filePath: leaseFile(t),
    hostGeneration: "host-1",
    now: time.now,
  });
  const admitted = store.admit({ ...REQUEST, ttlMs: 5_000 }, "window-1");
  assert.ok(admitted.lease);
  store.markExecuting(admitted.lease.leaseId);

  time.advance(120_000); // far beyond the sixty second window
  const contender = store.admit({ ...REQUEST, commandId: "auto-goal:2", sweepGeneration: 9 }, "window-2");
  assert.equal(contender.outcome, "REFUSED_EXECUTING");
  assert.equal(store.get(admitted.lease.leaseId)?.state, "executing");
});

test("an abandoned claim is reclaimed only after its window elapses", (t) => {
  const time = clock();
  const store = createHostExecutionLeaseStore({
    filePath: leaseFile(t),
    hostGeneration: "host-1",
    now: time.now,
  });
  const first = store.admit({ ...REQUEST, ttlMs: 5_000 }, "window-1");
  assert.ok(first.lease);

  const refused = store.admit({ ...REQUEST, commandId: "auto-goal:2" }, "window-2");
  assert.equal(refused.outcome, "REFUSED_ACTIVE");

  time.advance(5_001);
  const reclaimed = store.admit({ ...REQUEST, commandId: "auto-goal:2" }, "window-2");
  assert.equal(reclaimed.outcome, "ADMITTED");
  assert.equal(store.get(first.lease.leaseId)?.state, "reconciled", "the old claim stays auditable");
});

test("a stale owner cannot delete the newer owner's lease", (t) => {
  const store = createHostExecutionLeaseStore({ filePath: leaseFile(t), hostGeneration: "host-1" });
  const older = store.admit(REQUEST, "window-1");
  assert.ok(older.lease);

  const newer = store.admit({ ...REQUEST, commandId: "auto-goal:2", sweepGeneration: 2 }, "window-2");
  assert.equal(newer.outcome, "ADMITTED");
  assert.ok(newer.lease);

  const staleRelease = store.release(older.lease.leaseId, "window-1");
  assert.equal(staleRelease.outcome, "REFUSED_STALE_OWNER");
  assert.equal(store.get(newer.lease.leaseId)?.state, "attempted");
  assert.equal(store.get(older.lease.leaseId)?.state, "reconciled");
});

test("a released lease frees the episode for the next sweep", (t) => {
  const store = createHostExecutionLeaseStore({ filePath: leaseFile(t), hostGeneration: "host-1" });
  const admitted = store.admit(REQUEST, "window-1");
  assert.ok(admitted.lease);
  assert.equal(store.release(admitted.lease.leaseId, "window-1").outcome, "RELEASED");

  const next = store.admit({ ...REQUEST, commandId: "auto-goal:2" }, "window-1");
  assert.equal(next.outcome, "ADMITTED");
});

test("a restarted Host reconciles the previous generation's claim", (t) => {
  const filePath = leaseFile(t);
  const first = createHostExecutionLeaseStore({ filePath, hostGeneration: "host-1" });
  const admitted = first.admit(REQUEST, "window-1");
  assert.ok(admitted.lease);
  first.markExecuting(admitted.lease.leaseId);

  const restarted = createHostExecutionLeaseStore({ filePath, hostGeneration: "host-2" });
  assert.equal(restarted.get(admitted.lease.leaseId)?.state, "reconciled");
  const readmitted = restarted.admit({ ...REQUEST, commandId: "auto-goal:2" }, "window-2");
  assert.equal(readmitted.outcome, "ADMITTED", "a host crash cannot leave a permanent block");
});

test("only the owning renderer can settle an execution", (t) => {
  const store = createHostExecutionLeaseStore({ filePath: leaseFile(t), hostGeneration: "host-1" });
  const admitted = store.admit(REQUEST, "window-1");
  assert.ok(admitted.lease);
  store.markExecuting(admitted.lease.leaseId);

  const stolen = store.settleByOwner(admitted.lease.leaseId, "window-2");
  assert.equal(stolen.outcome, "REFUSED_STALE_OWNER");
  assert.equal(store.get(admitted.lease.leaseId)?.state, "executing");

  const settled = store.settleByOwner(admitted.lease.leaseId, "window-1");
  assert.equal(settled.outcome, "SETTLED");
  assert.equal(settled.lease?.state, "terminal");
});

test("a destroyed owner's claims are reconciled, other owners are untouched", (t) => {
  const store = createHostExecutionLeaseStore({ filePath: leaseFile(t), hostGeneration: "host-1" });
  const doomed = store.admit(REQUEST, "window-1");
  const survivor = store.admit({ ...REQUEST, sessionId: "sess_beta" }, "window-2");
  assert.ok(doomed.lease && survivor.lease);
  store.markExecuting(doomed.lease.leaseId);
  store.markExecuting(survivor.lease.leaseId);

  const reconciled = store.reconcileOwner("window-1", "renderer destroyed");
  assert.equal(reconciled.length, 1);
  assert.equal(store.get(doomed.lease.leaseId)?.state, "reconciled");
  assert.equal(store.get(survivor.lease.leaseId)?.state, "executing", "another window keeps its run");

  const reclaim = store.admit({ ...REQUEST, commandId: "auto-goal:2", sweepGeneration: 2 }, "window-3");
  assert.equal(reclaim.outcome, "ADMITTED", "a dead renderer cannot block the episode forever");
});

test("a terminal execution settles the session's live lease durably", (t) => {
  const store = createHostExecutionLeaseStore({ filePath: leaseFile(t), hostGeneration: "host-1" });
  const admitted = store.admit(REQUEST, "window-1");
  assert.ok(admitted.lease);
  store.markExecuting(admitted.lease.leaseId);

  const settled = store.settleActiveForSession(REQUEST.sessionId, "execution succeeded");
  assert.equal(settled.outcome, "SETTLED");
  assert.equal(store.get(admitted.lease.leaseId)?.state, "terminal");
  assert.equal(
    store.settleActiveForSession(REQUEST.sessionId, "duplicate").outcome,
    "ALREADY_SETTLED",
    "a second terminal execution cannot settle twice",
  );
});

test("the Host adopts an admitted lease when the executor's run starts", (t) => {
  const store = createHostExecutionLeaseStore({ filePath: leaseFile(t), hostGeneration: "host-1" });
  const admitted = store.admit(REQUEST, "window-1");
  assert.ok(admitted.lease);

  const adopted = store.bindSessionExecution({
    sessionId: REQUEST.sessionId,
    executionId: "run-1",
    ownerId: "renderer-7",
    fencingToken: "host-1:run-1",
  });
  assert.equal(adopted.outcome, "ADMITTED");
  assert.equal(adopted.lease?.state, "executing");
  assert.equal(adopted.lease?.executionId, "run-1");
  assert.equal(adopted.lease?.executionFencingToken, "host-1:run-1");
  assert.equal(
    store.bindSessionExecution({
      sessionId: REQUEST.sessionId,
      executionId: "run-1",
      ownerId: "renderer-7",
      fencingToken: "host-1:run-1",
    }).outcome,
    "IDEMPOTENT",
    "the same run reported twice is one binding",
  );
  assert.equal(
    store.bindSessionExecution({
      sessionId: REQUEST.sessionId,
      executionId: "run-2",
      ownerId: "renderer-8",
      fencingToken: "host-1:run-2",
    }).outcome,
    "REFUSED_EXECUTING",
    "a live execution is never replaced by a same-session start",
  );

  const settled = store.settleExecution({
    sessionId: REQUEST.sessionId,
    executionId: "run-1",
    ownerId: "renderer-7",
    fencingToken: "host-1:run-1",
  });
  assert.equal(settled.outcome, "SETTLED");
  assert.equal(store.get(admitted.lease.leaseId)?.state, "terminal");
  assert.equal(
    store.bindSessionExecution({
      sessionId: REQUEST.sessionId,
      executionId: "run-2",
      ownerId: "renderer-8",
      fencingToken: "host-1:run-2",
    }).outcome,
    "NO_MATCHING_EXECUTION",
    "a settled lease is never adopted by a later run",
  );
});

// SRC-372/T-520 P0-A: the pre-fix store caught the write error and still
// answered ADMITTED, and it turned corrupt or invalid state into an empty
// authority. Every test below fails on that earlier behaviour.

test("corrupt state refuses admission instead of becoming an empty authority", (t) => {
  const filePath = leaseFile(t);
  writeFileSync(filePath, "{ not json", "utf8");
  const warnings: string[] = [];
  const store = createHostExecutionLeaseStore({
    filePath,
    hostGeneration: "host-1",
    logger: { warn: (message) => warnings.push(message) },
  });
  assert.equal(store.admit(REQUEST, "window-1").outcome, "REFUSED_STATE_UNAVAILABLE");
  assert.equal(store.status().status, "unavailable");
  assert.match(store.status().lastError ?? "", /not JSON/);
  assert.equal(readFileSync(filePath, "utf8"), "{ not json", "the evidence stays put");
  assert.equal(warnings.length, 1);
});

test("state with an invalid schema or ambiguous leases is never trusted", (t) => {
  const schemaFilePath = leaseFile(t);
  writeFileSync(schemaFilePath, JSON.stringify({ schemaVersion: 1, hostGeneration: "host-0" }), "utf8");
  const schemaStore = createHostExecutionLeaseStore({ filePath: schemaFilePath, hostGeneration: "host-1" });
  assert.equal(schemaStore.admit(REQUEST, "window-1").outcome, "REFUSED_STATE_UNAVAILABLE");

  const ambiguousPath = leaseFile(t);
  const seed = createHostExecutionLeaseStore({ filePath: ambiguousPath, hostGeneration: "host-1" });
  const first = seed.admit(REQUEST, "window-1");
  assert.ok(first.lease);
  const duplicated = JSON.parse(readFileSync(ambiguousPath, "utf8")) as {
    leases: unknown[];
  };
  duplicated.leases.push(duplicated.leases[0]); // one lease id, twice
  writeFileSync(ambiguousPath, JSON.stringify(duplicated), "utf8");
  const ambiguousStore = createHostExecutionLeaseStore({ filePath: ambiguousPath, hostGeneration: "host-2" });
  assert.equal(ambiguousStore.admit({ ...REQUEST, commandId: "auto-goal:2" }, "window-2").outcome, "REFUSED_STATE_UNAVAILABLE");
  assert.equal(ambiguousStore.status().status, "unavailable");
});

test("recovery is explicit, quarantines the evidence and lifts the refusal", (t) => {
  const filePath = leaseFile(t);
  writeFileSync(filePath, "{ not json", "utf8");
  const store = createHostExecutionLeaseStore({ filePath, hostGeneration: "host-1" });
  assert.equal(store.admit(REQUEST, "window-1").outcome, "REFUSED_STATE_UNAVAILABLE");

  const refusedRecovery = store.recover({ reason: "operator repair" });
  assert.equal(refusedRecovery.status, "unavailable", "recovery is never implicit");

  const recovered = store.recover({ reason: "operator repair", quarantine: true });
  assert.equal(recovered.status, "absent");
  assert.ok(recovered.quarantinedFile);
  assert.equal(readFileSync(recovered.quarantinedFile!, "utf8"), "{ not json");
  assert.equal(store.admit(REQUEST, "window-1").outcome, "ADMITTED");
  assert.equal(store.status().status, "loaded");
});

test("a failed durable write admits nothing and leaves the committed file intact", (t) => {
  const filePath = leaseFile(t);
  const faults = faultyIo();
  const store = createHostExecutionLeaseStore({
    filePath,
    hostGeneration: "host-1",
    io: faults.io,
  });
  const admitted = store.admit(REQUEST, "window-1");
  assert.equal(admitted.outcome, "ADMITTED");
  const committedBefore = readFileSync(filePath, "utf8");

  faults.fail("write");
  const refused = store.admit({ ...REQUEST, commandId: "auto-goal:2", sweepGeneration: 2 }, "window-2");
  assert.equal(refused.outcome, "REFUSED_STATE_UNAVAILABLE");
  assert.equal(readFileSync(filePath, "utf8"), committedBefore, "no torn commit");
  assert.equal(store.list().length, 1, "the refused try is rolled back, not remembered");

  faults.fail(null);
  const retried = store.admit({ ...REQUEST, commandId: "auto-goal:2", sweepGeneration: 2 }, "window-2");
  assert.equal(retried.outcome, "ADMITTED", "a transient disk fault is not a permanent lock");
});

test("a failed rename admits nothing and keeps the previous generation's file", (t) => {
  const filePath = leaseFile(t);
  const faults = faultyIo();
  const store = createHostExecutionLeaseStore({ filePath, hostGeneration: "host-1", io: faults.io });
  assert.equal(store.admit(REQUEST, "window-1").outcome, "ADMITTED");
  const committedBefore = readFileSync(filePath, "utf8");

  faults.fail("rename");
  assert.equal(
    store.admit({ ...REQUEST, sessionId: "sess_beta", commandId: "auto-goal:2" }, "window-1").outcome,
    "REFUSED_STATE_UNAVAILABLE",
  );
  assert.equal(readFileSync(filePath, "utf8"), committedBefore);
});

test("a directory fsync failure is reported and never duplicated", (t) => {
  const filePath = leaseFile(t);
  const faults = faultyIo();
  const store = createHostExecutionLeaseStore({ filePath, hostGeneration: "host-1", io: faults.io });
  faults.fail("directory");
  const attempted = store.admit(REQUEST, "window-1");
  assert.equal(attempted.outcome, "REFUSED_STATE_UNAVAILABLE", "not reported as admitted");
  assert.ok(attempted.lease, "the caller learns which record became uncertain");

  faults.fail(null);
  const competitor = store.admit({ ...REQUEST, commandId: "auto-goal:2" }, "window-2");
  assert.equal(competitor.outcome, "REFUSED_ACTIVE", "an uncertain started run is not duplicated");
});

test("an ACL failure on the committed file refuses admission", (t) => {
  const filePath = leaseFile(t);
  const faults = faultyIo();
  const denied = {
    ...faults.io,
    readFile: () => {
      const error = new Error("EACCES: permission denied") as NodeJS.ErrnoException;
      error.code = "EACCES";
      throw error;
    },
  };
  const store = createHostExecutionLeaseStore({ filePath, hostGeneration: "host-1", io: denied });
  assert.equal(store.admit(REQUEST, "window-1").outcome, "REFUSED_STATE_UNAVAILABLE");
  assert.match(store.status().lastError ?? "", /could not be read/);
});

test("an absent file is still a legitimate first run", (t) => {
  const store = createHostExecutionLeaseStore({ filePath: leaseFile(t), hostGeneration: "host-1" });
  assert.equal(store.status().status, "absent");
  assert.equal(store.admit(REQUEST, "window-1").outcome, "ADMITTED");
  assert.equal(store.status().status, "loaded");
});

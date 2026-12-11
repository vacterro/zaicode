import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import vm from "node:vm";
import ts from "typescript";
import * as shared from "@zcode/shared";
import {
  createHostExecutionLeaseStore,
  type HostExecutionLeaseStore,
} from "../src/main/hostExecutionLeaseStore.js";
import { createHostRetryScheduler } from "../src/main/hostRetryScheduler.js";
import { createHostExecutionLifecycle } from "../src/main/hostExecutionLifecycle.js";
import { TaskRealtimeBus } from "../src/main/taskRealtimeBus.js";

/**
 * Wave 3 (SRC-373/T-521 settlement correctness): the Host must settle a
 * terminal execution by its proven identity — the lease bound at
 * `markExecuting` — and never by session proximity. Each block fails on the
 * pre-fix behavior, where `onTerminal` settled the newest same-session lease
 * regardless of project, attempt, owner or fencing token, and where a run
 * lease deleted before its release made the terminal unreachable.
 */

function workDir(t: { after: (fn: () => void) => void }): string {
  const base = mkdtempSync(join(tmpdir(), "zaicode-exec-settlement-"));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  return base;
}

const silentLogger = { info: () => {}, warn: () => {}, error: () => {} };

const ADMIT = {
  projectKey: "proj_alpha",
  sessionId: "sess_shared",
  commandId: "auto-goal:1",
  sweepGeneration: 1,
};

function bind(store: HostExecutionLeaseStore, leaseId: string, executionId: string): void {
  const result = store.markExecuting(leaseId, {
    executionId,
    fencingToken: `host-1:${executionId}`,
    ownerId: "host-1",
  });
  assert.equal(result.outcome, "ADMITTED");
}

// ── Exact settlement by project/execution/owner/fencing ──────────────────────

test("a terminal execution settles exactly its own project's lease", (t) => {
  const store = createHostExecutionLeaseStore({
    filePath: join(workDir(t), "leases.json"),
    hostGeneration: "host-1",
  });
  const alpha = store.admit(ADMIT, "window-1");
  const beta = store.admit({ ...ADMIT, projectKey: "proj_beta" }, "window-2");
  assert.ok(alpha.lease && beta.lease);
  bind(store, alpha.lease.leaseId, "run-alpha");
  bind(store, beta.lease.leaseId, "run-beta");

  const settled = store.settleExecution({
    sessionId: "sess_shared",
    executionId: "run-alpha",
    ownerId: "host-1",
    fencingToken: "host-1:run-alpha",
  });
  assert.equal(settled.outcome, "SETTLED");
  assert.equal(settled.lease?.projectKey, "proj_alpha");
  assert.equal(
    store.get(beta.lease.leaseId)?.state,
    "executing",
    "the same session in another project is untouched",
  );

  const betaSettled = store.settleExecution({
    sessionId: "sess_shared",
    executionId: "run-beta",
    ownerId: "host-1",
    fencingToken: "host-1:run-beta",
  });
  assert.equal(betaSettled.outcome, "SETTLED");
});

test("a terminal cannot settle a lease outside its project even with the execution id", (t) => {
  const store = createHostExecutionLeaseStore({
    filePath: join(workDir(t), "leases.json"),
    hostGeneration: "host-1",
  });
  const admitted = store.admit(ADMIT, "window-1");
  assert.ok(admitted.lease);
  bind(store, admitted.lease.leaseId, "run-1");

  const wrongProject = store.settleExecution({
    sessionId: "sess_shared",
    executionId: "run-1",
    ownerId: "host-1",
    fencingToken: "host-1:run-1",
    projectKey: "proj_beta",
  });
  assert.equal(wrongProject.outcome, "REFUSED_STALE_OWNER");
  assert.equal(store.get(admitted.lease.leaseId)?.state, "executing");
});

test("a stale attempt cannot settle a newer lease of the same episode", (t) => {
  const store = createHostExecutionLeaseStore({
    filePath: join(workDir(t), "leases.json"),
    hostGeneration: "host-1",
  });
  const first = store.admit(ADMIT, "window-1");
  assert.ok(first.lease);
  bind(store, first.lease.leaseId, "run-old");

  // The old attempt's renderer is destroyed while it was executing, so the
  // claim is reconciled and the next sweep admits a fresh lease.
  assert.equal(store.reconcileOwner("window-1", "renderer destroyed").length, 1);
  const newer = store.admit({ ...ADMIT, commandId: "auto-goal:2", sweepGeneration: 2 }, "window-2");
  assert.equal(newer.outcome, "ADMITTED", "the next sweep takes the episode");
  assert.ok(newer.lease);
  bind(store, newer.lease.leaseId, "run-new");
  assert.equal(store.get(first.lease.leaseId)?.state, "reconciled");

  const stale = store.settleExecution({
    sessionId: "sess_shared",
    executionId: "run-old",
    ownerId: "host-1",
    fencingToken: "host-1:run-old",
  });
  assert.equal(stale.outcome, "REFUSED_STALE_OWNER");
  assert.equal(
    store.get(newer.lease.leaseId)?.state,
    "executing",
    "the old attempt must not close the new run",
  );

  const fresh = store.settleExecution({
    sessionId: "sess_shared",
    executionId: "run-new",
    ownerId: "host-1",
    fencingToken: "host-1:run-new",
  });
  assert.equal(fresh.outcome, "SETTLED");
});

test("a wrong fencing token or owner is refused; the bound one settles", (t) => {
  const store = createHostExecutionLeaseStore({
    filePath: join(workDir(t), "leases.json"),
    hostGeneration: "host-1",
  });
  const admitted = store.admit(ADMIT, "window-1");
  assert.ok(admitted.lease);
  bind(store, admitted.lease.leaseId, "run-1");

  const forgedToken = store.settleExecution({
    sessionId: "sess_shared",
    executionId: "run-1",
    ownerId: "host-1",
    fencingToken: "host-1:run-other",
  });
  assert.equal(forgedToken.outcome, "REFUSED_STALE_OWNER");

  const forgedOwner = store.settleExecution({
    sessionId: "sess_shared",
    executionId: "run-1",
    ownerId: "host-9",
    fencingToken: "host-1:run-1",
  });
  assert.equal(forgedOwner.outcome, "REFUSED_STALE_OWNER");

  const proven = store.settleExecution({
    sessionId: "sess_shared",
    executionId: "run-1",
    ownerId: "host-1",
    fencingToken: "host-1:run-1",
  });
  assert.equal(proven.outcome, "SETTLED");
});

test("a duplicate terminal is idempotent and settles nothing twice", (t) => {
  const store = createHostExecutionLeaseStore({
    filePath: join(workDir(t), "leases.json"),
    hostGeneration: "host-1",
  });
  const admitted = store.admit(ADMIT, "window-1");
  assert.ok(admitted.lease);
  bind(store, admitted.lease.leaseId, "run-1");

  const request = {
    sessionId: "sess_shared",
    executionId: "run-1",
    ownerId: "host-1",
    fencingToken: "host-1:run-1",
  };
  assert.equal(store.settleExecution(request).outcome, "SETTLED");
  const duplicate = store.settleExecution(request);
  assert.equal(duplicate.outcome, "ALREADY_SETTLED");
  assert.equal(store.list().filter((l) => l.state === "terminal").length, 1);
});

test("an execution that was never bound settles nothing and is reported", (t) => {
  const store = createHostExecutionLeaseStore({
    filePath: join(workDir(t), "leases.json"),
    hostGeneration: "host-1",
  });
  const admitted = store.admit(ADMIT, "window-1");
  assert.ok(admitted.lease);
  const executing = store.markExecuting(admitted.lease.leaseId);
  assert.equal(executing.outcome, "ADMITTED");

  const result = store.settleExecution({
    sessionId: "sess_shared",
    executionId: "run-unknown",
    ownerId: "host-1",
    fencingToken: "host-1:run-unknown",
  });
  assert.equal(result.outcome, "NO_MATCHING_EXECUTION");
  assert.equal(
    store.get(admitted.lease.leaseId)?.state,
    "executing",
    "an unbound terminal is not authority over any lease",
  );
});

test("a Host restart reconciles the bound executing lease; only the new generation settles", (t) => {
  const filePath = join(workDir(t), "leases.json");
  const first = createHostExecutionLeaseStore({ filePath, hostGeneration: "host-1" });
  const admitted = first.admit(ADMIT, "window-1");
  assert.ok(admitted.lease);
  bind(first, admitted.lease.leaseId, "run-1");

  const restarted = createHostExecutionLeaseStore({ filePath, hostGeneration: "host-2" });
  assert.equal(restarted.get(admitted.lease.leaseId)?.state, "reconciled");
  const ghost = restarted.settleExecution({
    sessionId: "sess_shared",
    executionId: "run-1",
    ownerId: "host-1",
    fencingToken: "host-1:run-1",
  });
  assert.equal(
    ghost.outcome,
    "ALREADY_SETTLED",
    "a dead generation's terminal cannot settle the episode",
  );

  const reAdmitted = restarted.admit(
    { ...ADMIT, commandId: "auto-goal:2", sweepGeneration: 2 },
    "window-2",
  );
  assert.equal(reAdmitted.outcome, "ADMITTED");
  assert.ok(reAdmitted.lease);
  bind(restarted, reAdmitted.lease.leaseId, "run-2");
  assert.equal(
    restarted.settleExecution({
      sessionId: "sess_shared",
      executionId: "run-2",
      ownerId: "host-1",
      fencingToken: "host-1:run-2",
    }).outcome,
    "SETTLED",
  );
});

test("the settlement binding is durable", (t) => {
  const filePath = join(workDir(t), "leases.json");
  const store = createHostExecutionLeaseStore({ filePath, hostGeneration: "host-1" });
  const admitted = store.admit(ADMIT, "window-1");
  assert.ok(admitted.lease);
  bind(store, admitted.lease.leaseId, "run-1");

  const onDisk = JSON.parse(readFileSync(filePath, "utf8")) as {
    leases: Array<{ executionId: string | null; executionFencingToken: string | null }>;
  };
  assert.equal(onDisk.leases[0]?.executionId, "run-1");
  assert.equal(onDisk.leases[0]?.executionFencingToken, "host-1:run-1");
});

// ── Bus → lifecycle → lease bridge, on real main-process modules ─────────────

interface FakeChild {
  postMessage(message: unknown): void;
  on(event: string, listener: (message: unknown) => void): void;
  once(event: string, listener: () => void): void;
  off?(event: string, listener: unknown): void;
}

function fakeHostChild() {
  const listeners = new Map<string, Array<(...args: unknown[]) => void>>();
  const sent: unknown[] = [];
  const child: FakeChild = {
    postMessage: (message) => sent.push(message),
    on: (event, listener) => {
      const current = listeners.get(event) ?? [];
      current.push(listener);
      listeners.set(event, current);
    },
    once: (event, listener) => child.on(event, listener),
    off: (event, listener) => {
      listeners.set(
        event,
        (listeners.get(event) ?? []).filter((l) => l !== listener),
      );
    },
  };
  return {
    child: child as unknown as Parameters<TaskRealtimeBus["registerHost"]>[0]["child"],
    sent,
    emit: (event: string, message?: unknown) => {
      for (const listener of listeners.get(event) ?? []) listener(message);
    },
  };
}

/**
 * Loads the real `hostExecutionLifecycleHost.ts` singleton with a fake
 * `electron`, so the bridge wiring under test is the shipped code, not a
 * re-implementation of it.
 */
function loadHostBridge(consumers: {
  leases: HostExecutionLeaseStore;
  retries: ReturnType<typeof createHostRetryScheduler>;
}) {
  const source = readFileSync(
    join(import.meta.dirname, "../src/main/hostExecutionLifecycleHost.ts"),
    "utf8",
  );
  const compiled = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const exports: {
    hostExecutionLifecycle: () => ReturnType<typeof createHostExecutionLifecycle>;
    registerHostExecutionLifecycleConsumers: (next: unknown) => void;
  } = {} as never;
  vm.runInNewContext(
    compiled,
    {
      exports,
      require: (id: string) => {
        if (id === "electron") return { BrowserWindow: { getAllWindows: () => [] } };
        if (id === "node:crypto") return { randomUUID: () => "epoch-bridge" };
        if (id === "@zcode/shared") return shared;
        if (id === "./hostExecutionLifecycle.js") return { createHostExecutionLifecycle };
        throw new Error(`unexpected require ${id}`);
      },
      process: { platform: "win32", env: {} },
    },
    { filename: "hostExecutionLifecycleHost.cjs" },
  );
  exports.registerHostExecutionLifecycleConsumers({
    ...consumers,
    logger: { warn: () => {} },
  });
  return exports.hostExecutionLifecycle();
}

interface BusHarness {
  leases: HostExecutionLeaseStore;
  retries: ReturnType<typeof createHostRetryScheduler>;
  lifecycle: ReturnType<typeof createHostExecutionLifecycle>;
  bus: TaskRealtimeBus;
  emitHostMessage: (message: unknown) => void;
  sentHostMessages: unknown[];
  hostLost: () => void;
}

function busHarness(
  t: { after: (fn: () => void) => void },
  episodeReports: Array<{ projectKey: string; sessionId: string; commandId: string }> = [],
): BusHarness {
  const base = workDir(t);
  const leases = createHostExecutionLeaseStore({
    filePath: join(base, "leases.json"),
    hostGeneration: "host-1",
  });
  const retries = createHostRetryScheduler({
    filePath: join(base, "retries.json"),
    logger: { warn: () => {} },
  });
  for (const report of episodeReports) {
    retries.reportFailure({
      ...report,
      failureKind: "transient",
      reason: "transient failure",
      // The smallest deadline the Host honours, so a test can put the episode
      // into a live dispatch instead of waiting out the 15 s backoff.
      baseDelayMs: 1,
    });
  }
  // Wait out that 1 ms deadline on the real clock this harness scheduler uses.
  const earliest = retries.list().reduce((min, episode) => Math.min(min, episode.nextAt), Infinity);
  if (earliest !== Infinity) {
    while (Date.now() < earliest) {
      // A bounded spin: the deadline is at most 1 ms in the future.
    }
  }
  const lifecycle = loadHostBridge({ leases, retries });
  const bus = new TaskRealtimeBus({
    logger: silentLogger,
    executionLifecycle: lifecycle,
  });
  const host = fakeHostChild();
  bus.registerHost({
    hostId: "host-1",
    windowId: 1,
    child: host.child,
    workspaceKeys: ["V:/ws-alpha"],
    deliveryKind: "desktop_window",
  });
  return {
    leases,
    retries,
    lifecycle,
    bus,
    emitHostMessage: (message) => host.emit("message", message),
    sentHostMessages: host.sent,
    hostLost: () => host.emit("exit"),
  };
}

const WORKSPACE = {
  workspacePath: "V:/ws-alpha",
  workspaceKey: "V:/ws-alpha",
};

function acquireMessage(taskId: string, runId: string) {
  return {
    type: "task-run-lease-acquire",
    request: {
      ...WORKSPACE,
      taskId,
      runId,
      traceId: runId,
      ownerClientId: "renderer-7",
      leaseRequestId: `lease-${runId}`,
    },
  };
}

function releaseMessage(taskId: string, runId: string) {
  return {
    type: "task-run-lease-release",
    target: { ...WORKSPACE, taskId, runId, traceId: runId, ownerClientId: "renderer-7" },
  };
}

function streamOp(
  taskId: string,
  runId: string,
  type: string,
  extra: Record<string, unknown> = {},
) {
  return {
    type: "task-stream-op-publish",
    target: { ...WORKSPACE, taskId, runId, traceId: runId, ownerClientId: "renderer-7" },
    op: { kind: "stream_event", event: { type, taskId, traceId: runId, ...extra } },
  };
}

/** Admits the durable lease for the episode and binds it to the bus run. */
function admitAndBind(harness: BusHarness, runId: string, projectKey = "proj_alpha"): string {
  const admitted = harness.leases.admit(
    { projectKey, sessionId: "task-1", commandId: `auto-goal:${runId}`, sweepGeneration: 1 },
    "window-1",
  );
  assert.equal(admitted.outcome, "ADMITTED");
  assert.ok(admitted.lease);
  const binding = harness.leases.markExecuting(admitted.lease.leaseId, {
    executionId: runId,
    fencingToken: `host-1:${runId}`,
    ownerId: "renderer-7",
  });
  assert.equal(binding.outcome, "ADMITTED");
  return admitted.lease.leaseId;
}

test("a real run start reaches the recorder and settles on terminal release", (t) => {
  const harness = busHarness(t, [
    { projectKey: "proj_alpha", sessionId: "task-1", commandId: "auto-goal:run-1" },
  ]);
  const leaseId = admitAndBind(harness, "run-1");

  harness.emitHostMessage(acquireMessage("task-1", "run-1"));
  assert.equal(
    harness.lifecycle.get("run-1")?.state,
    "running",
    "the run lease acquisition is the actual start",
  );
  assert.equal(harness.lifecycle.get("run-1")?.ownerId, "renderer-7");
  assert.equal(harness.lifecycle.get("run-1")?.fencingToken, "host-1:run-1");

  // Terminal batch: the bus deletes the run lease here, so the later release
  // finds no in-memory lease — the lifecycle record must still be reachable.
  harness.emitHostMessage(streamOp("task-1", "run-1", "task_complete"));
  assert.equal(harness.lifecycle.get("run-1")?.state, "settling");

  harness.emitHostMessage(releaseMessage("task-1", "run-1"));
  assert.equal(harness.lifecycle.get("run-1")?.state, "succeeded");
  assert.equal(harness.leases.get(leaseId)?.state, "terminal");
  const episode = harness.retries
    .list()
    .find((e) => e.projectKey === "proj_alpha" && e.sessionId === "task-1");
  assert.equal(episode?.status, "settled", "the retry episode of the settled project closes");
});

test("an unbound autonomous lease is adopted by the real run start and settled by its terminal", (t) => {
  const harness = busHarness(t);
  // The supervisor admits the lease but never learns the executor's run id;
  // the binding must come from the Host's own run-start signal.
  const admitted = harness.leases.admit(
    {
      projectKey: "proj_alpha",
      sessionId: "task-1",
      commandId: "auto-recover:run-1",
      sweepGeneration: 1,
    },
    "window-1",
  );
  assert.equal(admitted.outcome, "ADMITTED");
  assert.ok(admitted.lease);
  const leaseId = admitted.lease.leaseId;
  assert.equal(harness.leases.get(leaseId)?.executionId ?? null, null);

  harness.emitHostMessage(acquireMessage("task-1", "run-1"));
  const adopted = harness.leases.get(leaseId);
  assert.equal(adopted?.state, "executing", "the run start binds the admitted lease");
  assert.equal(adopted?.executionId, "run-1");
  assert.equal(adopted?.executionFencingToken, "host-1:run-1");

  harness.emitHostMessage(streamOp("task-1", "run-1", "task_error", { error: "boom" }));
  harness.emitHostMessage(releaseMessage("task-1", "run-1"));
  assert.equal(harness.lifecycle.get("run-1")?.state, "failed");
  assert.equal(
    harness.leases.get(leaseId)?.state,
    "terminal",
    "the real terminal settles the adopted lease instead of leaving it executing",
  );
});

test("the executor's own run watch binds and settles the admitted lease", (t) => {
  const harness = busHarness(t);
  const admitted = harness.leases.admit(
    {
      projectKey: "proj_alpha",
      sessionId: "task-1",
      commandId: "replay-recovery-task-1",
      sweepGeneration: 1,
    },
    "window-1",
  );
  assert.equal(admitted.outcome, "ADMITTED");
  assert.ok(admitted.lease);
  const leaseId = admitted.lease.leaseId;

  // Main arms the executor's own observation before the dispatch can start.
  assert.equal(
    harness.bus.watchSessionExecution("host-1", {
      requestId: leaseId,
      sessionId: "task-1",
      workspaceKey: "proj_alpha",
    }),
    true,
  );
  assert.deepEqual(harness.sentHostMessages.at(-1), {
    type: "session-execution-watch",
    requestId: leaseId,
    sessionId: "task-1",
    workspaceKey: "proj_alpha",
  });
  assert.equal(
    harness.bus.watchSessionExecution("host-missing", {
      requestId: leaseId,
      sessionId: "task-1",
      workspaceKey: "proj_alpha",
    }),
    false,
  );

  harness.emitHostMessage({
    type: "session-execution-observed",
    requestId: leaseId,
    sessionId: "task-1",
    workspaceKey: "proj_alpha",
    kind: "started",
    executionId: "run-watched",
    at: Date.now(),
  });
  const bound = harness.leases.get(leaseId);
  assert.equal(bound?.state, "executing", "the watched start binds the admitted lease");
  assert.equal(bound?.executionId, "run-watched");
  assert.equal(bound?.executionFencingToken, "host-1:run-watched");

  harness.emitHostMessage({
    type: "session-execution-observed",
    requestId: leaseId,
    sessionId: "task-1",
    workspaceKey: "proj_alpha",
    kind: "terminal",
    executionId: "run-watched",
    outcome: "failed",
    reason: "task_terminal_error",
    at: Date.now(),
  });
  assert.equal(harness.lifecycle.get("run-watched")?.state, "failed");
  assert.equal(
    harness.leases.get(leaseId)?.state,
    "terminal",
    "the watched terminal settles the lease it was bound to",
  );
});

test("a task_error terminal preserves the failure through release", (t) => {
  const harness = busHarness(t);
  const leaseId = admitAndBind(harness, "run-err");

  harness.emitHostMessage(acquireMessage("task-1", "run-err"));
  harness.emitHostMessage(streamOp("task-1", "run-err", "task_error", { error: "boom" }));
  harness.emitHostMessage(releaseMessage("task-1", "run-err"));

  const record = harness.lifecycle.get("run-err");
  assert.equal(record?.state, "failed", "an error terminal is never mapped to success");
  assert.equal(record?.reason, "terminal_stream_batch:failed");
  assert.equal(harness.leases.get(leaseId)?.state, "terminal");
});

test("a duplicate release after terminal is a no-op", (t) => {
  const harness = busHarness(t);
  const leaseId = admitAndBind(harness, "run-dup");

  harness.emitHostMessage(acquireMessage("task-1", "run-dup"));
  harness.emitHostMessage(streamOp("task-1", "run-dup", "task_complete"));
  harness.emitHostMessage(releaseMessage("task-1", "run-dup"));
  harness.emitHostMessage(releaseMessage("task-1", "run-dup"));

  assert.equal(harness.lifecycle.get("run-dup")?.state, "succeeded");
  assert.equal(harness.leases.get(leaseId)?.state, "terminal");
  assert.equal(
    harness.leases.list().filter((l) => l.leaseId === leaseId && l.state === "terminal").length,
    1,
  );
});

test("an oversized terminal batch still reaches the lifecycle", (t) => {
  const harness = busHarness(t);
  const leaseId = admitAndBind(harness, "run-big");

  harness.emitHostMessage(acquireMessage("task-1", "run-big"));
  harness.emitHostMessage(
    streamOp("task-1", "run-big", "task_complete", { giant: "x".repeat(600_000) }),
  );
  assert.equal(
    harness.lifecycle.get("run-big")?.state,
    "settling",
    "an oversized batch takes the same lifecycle path",
  );

  harness.emitHostMessage(releaseMessage("task-1", "run-big"));
  assert.equal(harness.lifecycle.get("run-big")?.state, "succeeded");
  assert.equal(harness.leases.get(leaseId)?.state, "terminal");
});

test("an executor crash makes the run uncertain and settles nothing; explicit reconcile closes it", (t) => {
  const harness = busHarness(t);
  const leaseId = admitAndBind(harness, "run-lost");

  harness.emitHostMessage(acquireMessage("task-1", "run-lost"));
  harness.hostLost();

  const record = harness.lifecycle.get("run-lost");
  assert.equal(record?.state, "unknown_requires_reconcile");
  assert.equal(
    harness.leases.get(leaseId)?.state,
    "executing",
    "uncertainty never settles the lease",
  );

  const reconciled = harness.lifecycle.reconcile("run-lost", "succeeded", "host journal");
  assert.equal(reconciled.accepted, true);
  assert.equal(harness.leases.get(leaseId)?.state, "terminal");
});

// ── SRC-385/T-539: the terminal's own identity fences its retry settlement ───

test("a terminal execution does not close another window's live retry dispatch", (t) => {
  const harness = busHarness(t, [
    { projectKey: "proj_alpha", sessionId: "task-1", commandId: "auto-goal:run-1" },
  ]);
  admitAndBind(harness, "run-1");
  const episode = harness.retries.list()[0];
  assert.ok(episode);
  // window-2 is dispatching this very retry while the run-1 execution (owned by
  // renderer-7, the bound lease owner) reaches its terminal.
  assert.equal(harness.retries.claim(episode.episodeId, "window-2").status, "claimed");

  harness.emitHostMessage(acquireMessage("task-1", "run-1"));
  harness.emitHostMessage(streamOp("task-1", "run-1", "task_complete"));
  harness.emitHostMessage(releaseMessage("task-1", "run-1"));

  assert.equal(harness.lifecycle.get("run-1")?.state, "succeeded");
  const survivor = harness.retries.list()[0];
  assert.equal(survivor?.status, "claimed", "the live dispatch survives the terminal");
  assert.equal(survivor?.ownerId, "window-2");
  assert.equal(
    harness.retries.settle(episode.episodeId, "window-2").status,
    "settled",
    "its own owner still settles it",
  );
});

test("a terminal execution closes the retry work that predates it", (t) => {
  const harness = busHarness(t, [
    { projectKey: "proj_alpha", sessionId: "task-1", commandId: "auto-goal:run-1" },
  ]);
  admitAndBind(harness, "run-1");
  const episode = harness.retries.list()[0];
  assert.equal(episode?.status, "scheduled", "the failure predates the run's terminal");

  harness.emitHostMessage(acquireMessage("task-1", "run-1"));
  harness.emitHostMessage(streamOp("task-1", "run-1", "task_complete"));
  harness.emitHostMessage(releaseMessage("task-1", "run-1"));

  assert.equal(harness.retries.list()[0]?.status, "settled");
});

test("a terminal execution does not close retry work reported after it ended", (t) => {
  const harness = busHarness(t, [
    { projectKey: "proj_alpha", sessionId: "task-1", commandId: "auto-goal:run-1" },
  ]);
  admitAndBind(harness, "run-1");
  harness.emitHostMessage(acquireMessage("task-1", "run-1"));
  harness.emitHostMessage(streamOp("task-1", "run-1", "task_complete"));
  harness.emitHostMessage(releaseMessage("task-1", "run-1"));
  assert.equal(harness.retries.list()[0]?.status, "settled");

  // A later failure of the same session is newer than the settled execution:
  // it must stay scheduled, not be read as closed by the terminal that already ran.
  const later = harness.retries.reportFailure({
    projectKey: "proj_alpha",
    sessionId: "task-1",
    commandId: "auto-goal:run-2",
    failureKind: "transient",
    reason: "transient failure",
  });
  assert.equal(later.episode.status, "scheduled");
  assert.equal(
    harness.retries.list().find((episode) => episode.commandId === "auto-goal:run-2")?.status,
    "scheduled",
    "newer retry work is not settled by an earlier terminal",
  );
});

test("a terminal for an unbound lease settles no lease but the run still ends", (t) => {
  const harness = busHarness(t);
  const admitted = harness.leases.admit(
    {
      projectKey: "proj_alpha",
      sessionId: "task-1",
      commandId: "auto-goal:no-bind",
      sweepGeneration: 1,
    },
    "window-1",
  );
  assert.ok(admitted.lease);
  assert.equal(harness.leases.markExecuting(admitted.lease.leaseId).outcome, "ADMITTED");

  harness.emitHostMessage(acquireMessage("task-1", "run-unbound"));
  harness.emitHostMessage(streamOp("task-1", "run-unbound", "task_complete"));
  harness.emitHostMessage(releaseMessage("task-1", "run-unbound"));

  assert.equal(harness.lifecycle.get("run-unbound")?.state, "succeeded");
  assert.equal(
    harness.leases.get(admitted.lease.leaseId)?.state,
    "executing",
    "an execution that was never bound is not proof this lease ran",
  );
});

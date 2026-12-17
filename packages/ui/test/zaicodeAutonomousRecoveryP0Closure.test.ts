// In-memory localStorage mock for Node test runner
if (typeof (globalThis as any).localStorage === "undefined" || !(globalThis as any).localStorage?.getItem) {
  const memStore = new Map<string, string>();
  (globalThis as any).localStorage = {
    getItem: (key: string) => (memStore.has(key) ? memStore.get(key)! : null),
    setItem: (key: string, val: string) => {
      memStore.set(key, String(val));
    },
    removeItem: (key: string) => {
      memStore.delete(key);
    },
    clear: () => {
      memStore.clear();
    },
    get length() {
      return memStore.size;
    },
    key: (i: number) => Array.from(memStore.keys())[i] ?? null,
  };
}

import assert from "node:assert/strict";
import test from "node:test";
import {
  executeZaicodeProviderProbe,
  scheduleHeadlessProviderProbe,
  resolveSessionRouteIdentity,
  getPersistedProbeTime,
  clearPersistedProbeTime,
  getPersistedProbeOutcome,
  setPersistedProbeOutcome,
  clearPersistedProbeOutcome,
  globalProjectsInFlight,
  PROJECT_SWEEP_TIMEOUT_MS,
  dispatchBackgroundRecovery,
  isHostExecutionInFlight,
  globalHostExecutionLeases,
  acquireHostExecutionLease,
  releaseHostExecutionLease,
  getHostExecutionLease,
} from "../src/zaicode/zaicodeBackgroundSupervisor.js";
import { ConversationProjectionStore } from "../src/v4/conversationProjectionStore.js";
import type { ConversationTransport } from "../src/v4/transport.js";
import {
  pickZaicodeFallbackModel,
} from "../src/zaicode/zaicodeModelFallback.js";
import {
  getRouteHealth,
  permitHalfOpenProbe,
  recordRouteFailure,
  recordRouteSuccess,
  resetAllRouteHealth,
  buildRouteKey,
  type RouteIdentity,
} from "@zcode/shared";
import { SessionsIndexStore, type SessionsIndexTransport } from "../src/v4/sessionsIndexStore.js";
import {
  zaicodeReplaySafetyAllowsQueuePromotion,
} from "../src/zaicode/zaicodeReplaySafety.js";
import type {
  ZaicodeSessionFailureBrief,
  ZaicodeSessionBrief,
} from "../src/zaicode/zaicodeSessionBrief.js";

function baseBrief(overrides: Partial<ZaicodeSessionBrief> = {}): ZaicodeSessionBrief {
  return {
    sessionId: "sess_p0",
    title: "Session P0",
    projectKey: "proj_p0",
    workspacePath: "V:/mock/project",
    running: false,
    waiting: false,
    failed: false,
    interrupted: false,
    manuallyStopped: false,
    crashCut: false,
    updatedAt: 1000,
    model: "sairoute/SAIFREN",
    unreadAt: null,
    goalStatus: null,
    goalObjective: null,
    ...overrides,
  };
}

function baseFailure(overrides: Partial<ZaicodeSessionFailureBrief> = {}): ZaicodeSessionFailureBrief {
  return {
    code: "insufficient_quota",
    at: 1000,
    ...overrides,
  };
}

test("R04: Hidden quota-limited session receives probe schedule headlessly", () => {
  clearPersistedProbeTime("sess_hidden");
  const brief = baseBrief({
    sessionId: "sess_hidden",
    failed: true,
    model: "sairoute/SAIFREN",
    failure: baseFailure({
      code: "insufficient_quota",
      providerFailureClass: "quota",
      statusCode: 429,
    }),
  });

  const now = 200_000;
  const probeAt = scheduleHeadlessProviderProbe(brief, now);
  assert.ok(probeAt > now, "Probe schedule must be bounded in the future");
  assert.equal(getPersistedProbeTime("sess_hidden"), probeAt, "Scheduled probe must be persisted");
});

test("R05 & R06: Probe exception catches safely and releases HALF_OPEN claim without deadlock", async () => {
  resetAllRouteHealth();
  clearPersistedProbeTime("sess_ex");
  clearPersistedProbeOutcome("sess_ex");

  const route: RouteIdentity = { comboId: "test_combo", modelId: "test_model" };
  const now = 300_000;

  // Put route into COOLDOWN then transition to HALF_OPEN
  recordRouteFailure(route, { providerCode: "rate_limit_error" }, now - 100_000);
  const healthAtCooldownExpiry = getRouteHealth(route, now);
  assert.equal(healthAtCooldownExpiry.state, "HALF_OPEN", "Route in expired cooldown must be HALF_OPEN");

  const brief = baseBrief({
    sessionId: "sess_ex",
    failed: true,
    model: "test_combo/test_model",
    failure: baseFailure({ providerId: "test_combo", modelId: "test_model" }),
  });

  // Probe throws network/timeout exception
  const result = await executeZaicodeProviderProbe(
    brief,
    { path: "V:/mock/project" },
    now,
    {
      testConnectivity: async () => {
        throw new Error("Network timeout: host dropped probe");
      },
    },
  );

  assert.equal(result, false, "Probe must report false on thrown exception");
  const postHealth = getRouteHealth(route, now);
  assert.equal(postHealth.halfOpenProbeInFlight, false, "HALF_OPEN probe in-flight claim MUST be released");
  assert.equal(postHealth.state, "COOLDOWN", "Route must be returned to COOLDOWN");

  const outcome = getPersistedProbeOutcome("sess_ex");
  assert.equal(outcome?.success, false, "Outcome must record probe failure");
  assert.ok(outcome?.error?.includes("Network timeout"), "Outcome must capture exact exception message");
});

test("R08: Multiple sessions sharing one provider route share deduplicated probe schedule and outcome", async () => {
  resetAllRouteHealth();
  clearPersistedProbeTime("sess_a");
  clearPersistedProbeTime("sess_b");

  const briefA = baseBrief({
    sessionId: "sess_a",
    model: "shared_provider/model_x",
    failure: baseFailure({ providerId: "shared_provider", modelId: "model_x", providerFailureClass: "quota" }),
  });
  const briefB = baseBrief({
    sessionId: "sess_b",
    model: "shared_provider/model_x",
    failure: baseFailure({ providerId: "shared_provider", modelId: "model_x", providerFailureClass: "quota" }),
  });

  const now = 400_000;
  const probeAtA = scheduleHeadlessProviderProbe(briefA, now, [briefA, briefB]);
  const probeAtB = scheduleHeadlessProviderProbe(briefB, now, [briefA, briefB]);

  assert.equal(probeAtA, probeAtB, "Sessions sharing identical route must share deduplicated probe time");

  // Execute probe for briefA; both sessions must be updated on outcome
  const success = await executeZaicodeProviderProbe(
    briefA,
    { path: "V:/mock/project" },
    probeAtA,
    {
      testConnectivity: async () => ({ success: true }),
      allBriefs: [briefA, briefB],
    },
  );

  assert.equal(success, true);
  assert.equal(getPersistedProbeOutcome("sess_a")?.state, "HEALTHY");
  assert.equal(getPersistedProbeOutcome("sess_b")?.state, "HEALTHY", "Sibling session outcome must be updated");
});

test("R09 & R10: Fallback excludes exact composite route but allows healthy sibling models under same provider", () => {
  resetAllRouteHealth();
  const now = 500_000;
  const view = {
    providers: [
      {
        providerId: "sairoute",
        config: { api: { baseUrl: "https://api.tokenrouter.com/v1" } }, models: [
          { modelId: "SAIFREN" },
          { modelId: "SAIOPP" },
          { modelId: "deepseek/deepseek-v4.1-flash-1214-free", config: { properties: { supportsToolCall: true } } },
        ],
      },
      {
        providerId: "other_provider",
        models: [{ modelId: "backup_model" }],
      },
    ],
  };

  // Exclude exact composite route sairoute/SAIFREN
  const picked = pickZaicodeFallbackModel(view, "sairoute/SAIFREN", now);
  assert.ok(picked !== null);
  assert.equal(picked.providerId, "sairoute");
  assert.equal(picked.modelId, "deepseek/deepseek-v4.1-flash-1214-free", "Must select the healthy free sibling under the same provider");
  assert.notEqual(picked.modelId, "SAIFREN", "Must exclude exhausted failed route");
});

test("R18, R19 & R20: SessionsIndexStore generational terminal binding suppresses remount storm and recovers on upgrade", async () => {
  const store = new SessionsIndexStore();
  let faultListener: ((fault: any) => void) | null = null;
  let subscribeCallCount = 0;

  const mockTransport: SessionsIndexTransport = {
    subscribe: async () => {
      subscribeCallCount += 1;
      return {
        ack: {
          subscriptionId: "sub_1",
          mode: "snapshot",
          seq: 10,
          logEpoch: "epoch_1",
          at: 1000,
        },
      };
    },
    activate: () => {},
    resync: async () => ({
      ack: {
        subscriptionId: "sub_1",
        mode: "snapshot",
        seq: 10,
        logEpoch: "epoch_1",
        at: 1000,
      },
    }),
    unsubscribe: async () => {},
    onFrame: () => () => {},
    onAssemblyFault: (listener) => {
      faultListener = listener;
      return () => {
        faultListener = null;
      };
    },
    onRuntimeRestart: () => () => {},
  };

  // 1. Initial connect
  await store.connect(mockTransport);
  assert.equal(subscribeCallCount, 1);
  assert.equal(store.getStatus(), "live");

  // 2. Deterministic schema fault arrives
  faultListener?.({
    topic: "sessions-index",
    subscriptionId: "sub_1",
    reasonCode: "proto.frameAssemblyInvalidPayload",
    schemaIssue: "unrecognized_keys: unexpected corrupted_field",
  });

  assert.equal(store.getStatus(), "error");
  assert.equal(store.getRecoveryTerminalReason(), "proto.frameAssemblyInvalidPayload");

  // 3. R19: Component remounts with identical unchanged transport -> connect MUST be suppressed
  await store.connect(mockTransport);
  assert.equal(subscribeCallCount, 1, "Must NOT issue fresh subscribe on remount during terminal failure");
  assert.equal(store.getRecoveryTerminalReason(), "proto.frameAssemblyInvalidPayload", "Terminal failure retained");

  // 4. Section 5 RED CONTROL: Incompatible runtime receives repeated forceSnapshot -> connect MUST still be suppressed
  await store.connect(mockTransport, { forceSnapshot: true });
  assert.equal(subscribeCallCount, 1, "Must NOT issue fresh subscribe on forceSnapshot against unchanged incompatible runtime");
  assert.equal(store.getRecoveryTerminalReason(), "proto.frameAssemblyInvalidPayload", "Terminal failure retained");

  // 5. Section 5 GREEN CONTROL: Genuine compatible upgraded runtime replaces old generation -> recovers
  const upgradedTransport: SessionsIndexTransport = {
    ...mockTransport,
    runtimeFingerprint: "v4:wire=4;schema=compatible",
    runtimeGeneration: 2,
  };
  await store.connect(upgradedTransport, { runtimeUpgraded: true, forceSnapshot: true });
  assert.equal(subscribeCallCount, 2, "Must issue fresh subscribe when genuine compatible upgraded runtime arrives");
  assert.equal(store.getRecoveryTerminalReason(), null, "Terminal failure must be cleared on genuine recovery");
});

test("R01-R03: Multi-state reconciliation lifecycle gates queue promotion strictly", () => {
  // Committed tool result with pending reconciliation BLOCKS queue promotion
  const pendingFailure = baseFailure({
    commitProvenance: "TOOL_RESULT_COMMITTED",
    durableRecoveryAnchorId: "anchor_1",
    reconciliationState: "pending",
  });
  assert.equal(zaicodeReplaySafetyAllowsQueuePromotion(pendingFailure), false);

  // Committed tool result with failed reconciliation BLOCKS queue promotion
  const failedReconcileFailure = baseFailure({
    commitProvenance: "TOOL_RESULT_COMMITTED",
    durableRecoveryAnchorId: "anchor_1",
    reconciliationState: "failed",
  });
  assert.equal(zaicodeReplaySafetyAllowsQueuePromotion(failedReconcileFailure), false);

  // Committed tool result with verified completed reconciliation ADMITS queue promotion
  const completedFailure = baseFailure({
    commitProvenance: "TOOL_RESULT_COMMITTED",
    durableRecoveryAnchorId: "anchor_1",
    reconciliationState: "completed",
  });
  assert.equal(zaicodeReplaySafetyAllowsQueuePromotion(completedFailure), true);
});

test("R11: No real provider catalogue returns null without fabricating models", () => {
  assert.equal(pickZaicodeFallbackModel(null), null);
  assert.equal(pickZaicodeFallbackModel({ providers: [] }), null);
  // Only official GLM configured -> cannot fabricate external models
  assert.equal(
    pickZaicodeFallbackModel({
      providers: [
        {
          providerId: "account:zai-individual-coding-plan",
          models: [{ modelId: "GLM-5.3" }],
        },
      ],
    }),
    null,
  );
});

test("R21: Route identity and health isolation across multiple account/credential contexts", () => {
  resetAllRouteHealth();
  const sessionAcc1 = baseBrief({
    sessionId: "sess_acc1",
    model: "sairoute/GLM-4",
    failure: baseFailure({
      providerId: "sairoute",
      modelId: "GLM-4",
      accountId: "acc_alpha",
    } as any),
  });

  const sessionAcc2 = baseBrief({
    sessionId: "sess_acc2",
    model: "sairoute/GLM-4",
    failure: baseFailure({
      providerId: "sairoute",
      modelId: "GLM-4",
      accountId: "acc_beta",
    } as any),
  });

  const route1 = resolveSessionRouteIdentity(sessionAcc1)!;
  const route2 = resolveSessionRouteIdentity(sessionAcc2)!;

  assert.ok(route1 && route2);
  assert.equal(route1.connectionId, "acc_alpha");
  assert.equal(route2.connectionId, "acc_beta");

  const key1 = buildRouteKey(route1);
  const key2 = buildRouteKey(route2);
  assert.notEqual(key1, key2, "Keys for distinct accounts must differ");

  // Initially mark route2 as healthy
  const now = 600_000;
  recordRouteSuccess(route2, now - 1000);
  assert.equal(getRouteHealth(route2, now).state, "HEALTHY");

  // Fail route1
  recordRouteFailure(route1, { providerCode: "rate_limit_exceeded" }, now);

  assert.equal(getRouteHealth(route1, now).state, "COOLDOWN", "Failing account route must enter COOLDOWN");
  assert.equal(getRouteHealth(route2, now).state, "HEALTHY", "Route health must remain isolated across accounts");
});

test("R22: globalProjectsInFlight watchdog lease timeout prevents project starvation", () => {
  globalProjectsInFlight.clear();
  const projectKey = "proj_stuck_sweep";

  globalProjectsInFlight.add(projectKey);
  assert.equal(globalProjectsInFlight.has(projectKey), true, "Active lease must report present");

  const originalDateNow = Date.now;
  try {
    Date.now = () => originalDateNow() + PROJECT_SWEEP_TIMEOUT_MS + 1000;
    assert.equal(globalProjectsInFlight.has(projectKey), false, "Stale lease past timeout must be evicted");
    assert.equal(globalProjectsInFlight.size, 0, "Map must be cleared of expired lease");
  } finally {
    Date.now = originalDateNow;
    globalProjectsInFlight.clear();
  }
});

test("R23: Repeated sweeps after successful probe do not schedule new probe for settled failure", () => {
  resetAllRouteHealth();
  clearPersistedProbeTime("sess_settled");
  clearPersistedProbeOutcome("sess_settled");

  const brief = baseBrief({
    sessionId: "sess_settled",
    failed: true,
    model: "sairoute/SAIFREN",
    failure: baseFailure({
      code: "insufficient_quota",
      at: 1000,
      providerId: "sairoute",
      modelId: "SAIFREN",
    }),
  });

  // 1. Initial failure schedules probe
  const now = 700_000;
  const probeAt = scheduleHeadlessProviderProbe(brief, now);
  assert.ok(probeAt > now);

  // 2. Successful probe recorded at now + 50
  setPersistedProbeOutcome("sess_settled", {
    at: now + 50,
    success: true,
    state: "HEALTHY",
  });

  // 3. Subsequent sweep on same unchanged failure brief must NOT schedule another probe
  const nextProbe = scheduleHeadlessProviderProbe(brief, now + 100);
  assert.equal(nextProbe, 0, "Probe must be suppressed when episode is already successfully settled");
  assert.equal(getPersistedProbeTime("sess_settled"), null, "Persisted probe schedule must be cleared");
});

test("Section 4 RED/GREEN: delayed Host dispatch + watchdog timeout prevents duplicate dispatch (exactly one Host admission)", async () => {
  globalProjectsInFlight.clear();
  globalHostExecutionLeases.clear();

  const projectKey = "proj_watchdog_test";
  const sessionId = "sess_watchdog_1";

  const brief = baseBrief({
    sessionId,
    projectKey,
    failed: false,
    crashCut: true,
    updatedAt: 1000,
  });

  const project = {
    path: "V:/mock/project",
    hasSaipen: false,
    disabled: false,
  };

  let hostAdmissionCount = 0;
  let resolveFirstSend!: () => void;
  const firstSendDeferred = new Promise<void>((resolve) => {
    resolveFirstSend = resolve;
  });

  const mockHandle = {
    send: async () => {
      hostAdmissionCount += 1;
      await firstSendDeferred;
      return { accepted: true };
    },
  };

  const inFlight = new Set<string>();

  // 1. Sweep 1 initiates recovery dispatch (delayed Host dispatch)
  globalProjectsInFlight.add(projectKey);
  const sweep1Promise = dispatchBackgroundRecovery({
    brief,
    projectKey,
    project,
    allBriefs: [brief],
    inFlight,
    handle: mockHandle,
  });

  // SRC-358/T-510: admission is the Host's decision, delivered over an async
  // boundary, so the first send starts after the admission promise settles.
  // The guarantee under test here is unchanged: exactly one admission.
  await new Promise<void>((resolve) => setImmediate(resolve));

  // Host dispatch has commenced
  assert.equal(hostAdmissionCount, 1, "First sweep must admit to Host");
  assert.equal(isHostExecutionInFlight(projectKey), true, "Host execution lease must be held");

  // 2. Watchdog timeout expires on scheduling lease
  const originalDateNow = Date.now;
  try {
    Date.now = () => originalDateNow() + PROJECT_SWEEP_TIMEOUT_MS + 5000;
    // Even though scheduling lease expired, host execution lease preserves ownership
    assert.equal(globalProjectsInFlight.has(projectKey), true, "globalProjectsInFlight must report true while host execution is in flight");

    // 3. Sweep 2 is initiated while first dispatch is still pending in Host
    const sweep2CanDispatch = !isHostExecutionInFlight(projectKey);
    assert.equal(sweep2CanDispatch, false, "Sweep 2 must be suppressed by active host execution lease");

    // If second dispatch is attempted directly, session is already inFlight/leased
    const sweep2Result = await dispatchBackgroundRecovery({
      brief,
      projectKey,
      project,
      allBriefs: [brief],
      inFlight,
      handle: mockHandle,
    });
    assert.equal(sweep2Result.action, "held", "Duplicate dispatch must be held");
    assert.equal(hostAdmissionCount, 1, "Duplicate dispatch MUST NOT admit second command to Host");

    // 4. First dispatch finally resolves
    resolveFirstSend();
    const outcome1 = await sweep1Promise;
    assert.equal(outcome1.action, "dispatched");
    assert.equal(isHostExecutionInFlight(projectKey), false, "Host execution lease released after resolution");
    assert.equal(hostAdmissionCount, 1, "EXPECTED: exactly one authoritative Host admission");
  } finally {
    Date.now = originalDateNow;
    globalProjectsInFlight.clear();
    globalHostExecutionLeases.clear();
  }
});

test("Section 5: ConversationProjectionStore terminal schema mismatch suppresses reconnect storm and recovers on upgrade", async (t) => {
  let subscribeCount = 0;
  const mockTransport: ConversationTransport = {
    subscribe: async () => {
      subscribeCount += 1;
      return {
        ack: {
          subscriptionId: "sub_conv_1",
          mode: "snapshot",
          seq: 1,
          logEpoch: "epoch_conv_1",
          at: 1000,
        },
      };
    },
    activate: () => {},
    resync: async () => ({
      ack: {
        subscriptionId: "sub_conv_1",
        mode: "snapshot",
        seq: 1,
        logEpoch: "epoch_conv_1",
        at: 1000,
      },
    }),
    unsubscribe: async () => {},
    sendCommand: async () => ({
      accepted: true,
      commandId: "cmd_1",
      receivedAt: 1000,
    }),
    queryCommands: async () => ({ commands: [] }),
    rowsRange: async () => ({ rows: [] }),
    plans: async () => ({ plans: [] }),
    workflowRunEvents: async () => ({ events: [], totalEvents: 0 }),
    workflowRuns: async () => ({ runs: [] }),
    workflowRunArtifacts: async () => ({ artifacts: [] }),
    workflowRunArtifactData: async () => ({ items: [], total: 0 }),
    workflowRunArtifactRead: async () => ({ bytes: "", totalBytes: 0, mimeType: "text/plain" }),
    onAssemblyFault: () => () => {},
    onRuntimeRestart: () => () => {},
    runtimeFingerprint: "v4:wire=3;incompatible",
    runtimeGeneration: 1,
  };

  const store = new ConversationProjectionStore("v4/conversation/sess_conv_1", mockTransport);
  t.after(() => store.close());
  await store.connect();
  assert.equal(subscribeCount, 1);
  assert.equal(store.getState().status, "live");

  // Terminal schema assembly fault
  (store as any).failRecovery("proto.frameAssemblyInvalidPayload");
  assert.equal(store.getState().status, "error");
  assert.equal(store.getRecoveryTerminalReason(), "proto.frameAssemblyInvalidPayload");

  // Repeated connect with forceSnapshot against identical incompatible runtime -> SUPPRESSED
  await store.connect({ forceSnapshot: true });
  assert.equal(subscribeCount, 1, "Must NOT reconnect on forceSnapshot against incompatible schema");
  assert.equal(store.getRecoveryTerminalReason(), "proto.frameAssemblyInvalidPayload");

  // Upgraded compatible runtime arrives -> RECOVERS
  await store.connect({ forceSnapshot: true, runtimeUpgraded: true });
  assert.equal(subscribeCount, 2, "Must connect when runtimeUpgraded is asserted");
  assert.equal(store.getRecoveryTerminalReason(), null, "Terminal failure cleared on upgrade");
});

// --------------------------------------------------------------------------
// SECTION 3, 4 & 5 P0 CONTROLS (HANDOFF RED CONTROLS)
// --------------------------------------------------------------------------

test("Section 4 RED Control: HALF_OPEN acquired, supervisor cancels after request starts, request finishes later -> Route not permanently trapped", async () => {
  resetAllRouteHealth();
  const route: RouteIdentity = { comboId: "probe_cancel_combo", modelId: "model_cancel" };
  const now = 1_000_000;

  // Route in HALF_OPEN
  recordRouteFailure(route, { providerCode: "rate_limit_exceeded" }, now - 100_000);
  assert.equal(getRouteHealth(route, now).state, "HALF_OPEN");

  const brief = baseBrief({
    sessionId: "sess_cancel_test",
    model: "probe_cancel_combo/model_cancel",
    failure: baseFailure({ providerId: "probe_cancel_combo", modelId: "model_cancel" }),
  });

  const abortController = new AbortController();
  let connectivityPromiseResolve!: (val: { success: boolean }) => void;
  const connectivityPromise = new Promise<{ success: boolean }>((resolve) => {
    connectivityPromiseResolve = resolve;
  });

  // Launch probe
  const probePromise = executeZaicodeProviderProbe(
    brief,
    { path: "V:/mock/project" },
    now,
    {
      signal: abortController.signal,
      testConnectivity: async () => connectivityPromise,
    },
  );

  // Probe acquired HALF_OPEN and started request
  // Now abort signal is triggered while request is in flight
  abortController.abort();

  // Late response finishes later
  connectivityPromiseResolve({ success: true });
  const result = await probePromise;

  assert.equal(result, false, "Cancelled probe outcome must be discarded (not marked success)");

  // Critical verification: route MUST NOT remain trapped with halfOpenProbeInFlight = true
  const healthAfter = getRouteHealth(route, now);
  assert.equal(healthAfter.halfOpenProbeInFlight, false, "halfOpenProbeInFlight claim must be relinquished on cancellation");
  assert.equal(healthAfter.state, "COOLDOWN", "Route must be returned to bounded COOLDOWN, never trapped permanently in HALF_OPEN");

  // When cooldown expires, a subsequent probe can acquire HALF_OPEN again
  const afterCooldown = healthAfter.cooldownUntil! + 1000;
  assert.equal(getRouteHealth(route, afterCooldown).state, "HALF_OPEN");
  assert.equal(permitHalfOpenProbe(route), true, "Route can successfully acquire half-open probe again after cancellation");
});

test("Section 3 RED Control: Two independent renderers race across localStorage -> exactly one admitted Host execution", async () => {
  globalProjectsInFlight.clear();
  globalHostExecutionLeases.clear();
  localStorage.clear();

  const projectKey = "proj_race_test";
  const sessionId = "sess_race_1";
  const brief = baseBrief({ sessionId, projectKey, failed: false, crashCut: true, updatedAt: 2000 });
  const project = { path: "V:/mock/project", hasSaipen: false, disabled: false };

  let hostAdmissionCount = 0;
  const mockHandle = {
    send: async () => {
      hostAdmissionCount += 1;
      return { accepted: true };
    },
  };

  const inFlightA = new Set<string>();
  const inFlightB = new Set<string>();

  // Renderer A dispatches
  const promiseA = dispatchBackgroundRecovery({
    brief,
    projectKey,
    project,
    allBriefs: [brief],
    inFlight: inFlightA,
    handle: mockHandle,
  });

  // Simultaneously, Renderer B (separate process checking same durable state) attempts dispatch
  const promiseB = dispatchBackgroundRecovery({
    brief,
    projectKey,
    project,
    allBriefs: [brief],
    inFlight: inFlightB,
    handle: mockHandle,
  });

  const [resA, resB] = await Promise.all([promiseA, promiseB]);

  // Exactly one admitted Host execution
  assert.equal(hostAdmissionCount, 1, "Raced dispatch across renderers must admit exactly ONE command to Host");
  const actions = [resA.action, resB.action].sort();
  assert.deepEqual(actions, ["dispatched", "held"], "One renderer dispatched, peer renderer held");
});

test("Section 3 RED Control: Old owner cleanup with stale leaseId must NOT erase new replacement owner lease", () => {
  globalHostExecutionLeases.clear();
  localStorage.clear();

  const projectKey = "proj_fencing_test";
  const sessionId = "sess_fencing_1";

  // Owner 1 acquires lease
  const lease1 = acquireHostExecutionLease(projectKey, sessionId, "cmd_1", 1);
  assert.equal(isHostExecutionInFlight(projectKey), true);

  // Owner 2 establishes replacement lease
  const lease2 = acquireHostExecutionLease(projectKey, sessionId, "cmd_2", 2);
  assert.notEqual(lease1.leaseId, lease2.leaseId);

  // Owner 1 finishes late and runs cleanup with its old leaseId
  releaseHostExecutionLease(projectKey, sessionId, lease1.leaseId);

  // Replacement owner lease must STILL be active
  assert.equal(isHostExecutionInFlight(projectKey), true, "Old owner cleanup must NOT delete replacement owner's active lease");
  assert.equal(getHostExecutionLease(projectKey)?.commandId, "cmd_2", "Owner 2 lease remains authoritative");

  // Owner 2 cleans up with matching leaseId
  releaseHostExecutionLease(projectKey, sessionId, lease2.leaseId);
  assert.equal(isHostExecutionInFlight(projectKey), false, "Matching cleanup releases lease");
});

test("Section 5 RED Control: Explicit runtimeUpgraded with incompatible frames remains safely terminal", async (t) => {
  let faultCallback: ((fault: any) => void) | null = null;
  const mockTransport: ConversationTransport = {
    subscribe: async () => ({
      ack: {
        subscriptionId: "sub_incompat",
        mode: "snapshot",
        seq: 1,
        logEpoch: "epoch_1",
        at: 1000,
      },
    }),
    activate: () => {},
    resync: async () => ({
      ack: {
        subscriptionId: "sub_incompat",
        mode: "snapshot",
        seq: 1,
        logEpoch: "epoch_1",
        at: 1000,
      },
    }),
    unsubscribe: async () => {},
    sendCommand: async () => ({ accepted: true, commandId: "c1", receivedAt: 1000 }),
    queryCommands: async () => ({ commands: [] }),
    rowsRange: async () => ({ rows: [] }),
    plans: async () => ({ plans: [] }),
    workflowRunEvents: async () => ({ events: [], totalEvents: 0 }),
    workflowRuns: async () => ({ runs: [] }),
    workflowRunArtifacts: async () => ({ artifacts: [] }),
    workflowRunArtifactData: async () => ({ items: [], total: 0 }),
    workflowRunArtifactRead: async () => ({ bytes: "", totalBytes: 0, mimeType: "text/plain" }),
    onAssemblyFault: (cb) => {
      faultCallback = cb;
      return () => {
        faultCallback = null;
      };
    },
    onRuntimeRestart: () => () => {},
    runtimeFingerprint: "v4:wire=3;incompatible",
    runtimeGeneration: 1,
  };

  const store = new ConversationProjectionStore("v4/conversation/sess_incompat", mockTransport);
  t.after(() => store.close());
  await store.connect();

  // Set terminal failure
  (store as any).failRecovery("proto.frameAssemblyInvalidPayload");
  assert.equal(store.getState().status, "error");

  // Explicit runtimeUpgraded connect is initiated
  const connectPromise = store.connect({ forceSnapshot: true, runtimeUpgraded: true });

  // Incompatible frame assembly fault arrives from producer
  faultCallback?.({
    topic: "v4/conversation/sess_incompat",
    subscriptionId: "sub_incompat",
    reasonCode: "proto.frameAssemblyInvalidPayload",
    schemaIssue: "unrecognized_keys: unexpected incompatible_field",
  });

  await connectPromise;

  // Failure must remain safely terminal
  assert.equal(store.getState().status, "error", "Incompatible payload must keep store in error");
  assert.equal(store.getRecoveryTerminalReason(), "proto.frameAssemblyInvalidPayload", "Terminal failure retained");
});



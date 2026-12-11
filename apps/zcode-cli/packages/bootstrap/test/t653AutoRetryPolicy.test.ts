import assert from "node:assert/strict";
import test from "node:test";
import { parseZaicodePrivateSettingsAutoRetrySnapshot } from "@zcode/shared";
import {
  resolveHostAutoRetryPolicy,
  resolveQueueRecoveryPolicyForSession,
} from "../src/zcode-protocol/auto-retry-policy.js";
import {
  createHostQueueRecoverySweep,
  planHostQueueRecovery,
  type HostQueueRecoverySession,
} from "../src/zcode-protocol-v4/host-queue-recovery.js";

/**
 * T-653: the Host resolves the SAME effective Auto Retry projection the
 * renderer shows, from the durable settings document. Normal autoDrain delivery
 * is decided before the policy, so an OFF preference can never stop a valid
 * queue from draining.
 */

const DOCUMENT = {
  version: 1,
  settings: {
    "zaicode-ui-prefs-v1": JSON.stringify({
      autoRetry: false,
      autoRetryIntervalSec: 45,
      autoRetryMaxAttempts: 7,
      autoRetryProjects: { "proj-on": true },
      autoRetrySessions: { "sess-on": true, "sess-off": false },
    }),
  },
};

function held(overrides: Partial<HostQueueRecoverySession> = {}): HostQueueRecoverySession {
  return {
    sessionId: "sess-held",
    projectId: "proj-neutral",
    autoDrain: false,
    itemCount: 1,
    headItemId: "item-1",
    pauseReason: "system_error",
    pauseOrigin: "system",
    pauseReasonCode: "TurnToolFailed",
    ...overrides,
  };
}

test("T653-P1: the durable settings document parses into one snapshot", () => {
  const snapshot = parseZaicodePrivateSettingsAutoRetrySnapshot(DOCUMENT);
  assert.ok(snapshot);
  assert.deepEqual(snapshot.global, { enabled: false, intervalSec: 45, maxAttempts: 7 });
  assert.deepEqual(snapshot.projects, { "proj-on": { enabled: true } });
  assert.deepEqual(snapshot.sessions, { "sess-on": { enabled: true }, "sess-off": { enabled: false } });
});

test("T653-P2: an unreadable document is a null mirror, not an OFF", () => {
  assert.equal(parseZaicodePrivateSettingsAutoRetrySnapshot(null), null);
  assert.equal(parseZaicodePrivateSettingsAutoRetrySnapshot({}), null);
  assert.equal(
    parseZaicodePrivateSettingsAutoRetrySnapshot({ settings: { "zaicode-ui-prefs-v1": "{nope" } }),
    null,
  );
});

test("T653-P3: session override > project override > global", () => {
  const snapshot = parseZaicodePrivateSettingsAutoRetrySnapshot(DOCUMENT)!;
  assert.deepEqual(
    resolveHostAutoRetryPolicy({ policy: snapshot, projectID: "proj-neutral", sessionID: "sess-on" }),
    { deliveryEnabled: true, intervalSec: 45, maxAttempts: 7, source: "session" },
  );
  assert.deepEqual(
    resolveHostAutoRetryPolicy({ policy: snapshot, projectID: "proj-on", sessionID: "sess-neutral" }),
    { deliveryEnabled: true, intervalSec: 45, maxAttempts: 7, source: "project" },
  );
  assert.deepEqual(
    resolveHostAutoRetryPolicy({ policy: snapshot, projectID: "proj-neutral", sessionID: "sess-neutral" }),
    { deliveryEnabled: false, intervalSec: 45, maxAttempts: 7, source: "global" },
  );
});

test("T653-P4: a Host that never synced keeps the built-in delivery default", () => {
  const resolved = resolveHostAutoRetryPolicy({ policy: null, sessionID: "sess-anything" });
  assert.equal(resolved.deliveryEnabled, true);
  assert.equal(resolved.source, "host-default");
});

test("T653-P5: the planner names the preference source and holds on OFF", () => {
  const context = {
    appRuntimePreferences: { autoRetryPolicy: parseZaicodePrivateSettingsAutoRetrySnapshot(DOCUMENT) },
  } as never;
  const policy = resolveQueueRecoveryPolicyForSession(context, {
    projectID: "proj-neutral",
    sessionID: "sess-neutral",
  });
  const plan = planHostQueueRecovery({ session: held(), attempts: 0, policy, now: 1_000 });
  assert.equal(plan.action, "hold");
  assert.match(plan.reason, /auto-retry:global/);

  const enabled = resolveQueueRecoveryPolicyForSession(context, {
    projectID: "proj-on",
    sessionID: "sess-neutral",
  });
  assert.equal(planHostQueueRecovery({ session: held(), attempts: 0, policy: enabled }).action, "deliver");
});

test("T653-P6: OFF does not stop a normal autoDrain queue; ON recovers the held queue", async () => {
  const context = {
    appRuntimePreferences: { autoRetryPolicy: parseZaicodePrivateSettingsAutoRetrySnapshot(DOCUMENT) },
  } as never;
  const calls: string[] = [];
  const sweep = createHostQueueRecoverySweep({
    listPausedSessions: async () => [
      held({ sessionId: "sess-enabled", projectId: "proj-on", headItemId: "item-enabled" }),
    ],
    listQueuedSessions: async () => [
      {
        sessionId: "sess-normal",
        projectId: "proj-neutral",
        autoDrain: true,
        itemCount: 1,
        headItemId: "item-normal",
      },
    ],
    isLive: () => false,
    isBusy: () => false,
    resume: async () => true,
    clearPause: async (sessionId) => {
      calls.push(`clear:${sessionId}`);
      return true;
    },
    drain: async (sessionId) => {
      calls.push(`drain:${sessionId}`);
      return { stage: "INPUT_COMMITTED" as const };
    },
    resolvePolicy: (session) =>
      resolveQueueRecoveryPolicyForSession(context, {
        projectID: session.projectId ?? null,
        sessionID: session.sessionId,
      }),
    log: () => undefined,
    logWarn: () => undefined,
    intervalMs: 60_000,
    operationTimeoutMs: 100,
  });
  const result = await sweep.tick();
  assert.equal(result.delivered, 2, "the ON project and the normal queue both deliver");
  assert.deepEqual(calls.sort(), ["clear:sess-enabled", "drain:sess-enabled", "drain:sess-normal"]);
});

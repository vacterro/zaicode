import assert from "node:assert/strict";
import test from "node:test";
import { SessionsIndexStore } from "../src/v4/sessionsIndexStore.js";
import type { SessionsIndexTransport } from "../src/v4/agentSessionsIndexTransport.js";
import type { TopicFrameDeliveryKind } from "@zcode/shared/zcode-protocol-v4";
import { collectTerminalTaskNotificationPayloads } from "../src/lib/taskNotificationOrchestrator.js";

test("historical failures replace the notification baseline and live failures still alert", () => {
  const store = new SessionsIndexStore();
  const first = { sessionId: "old", title: "Previous task", phase: "running" } as const;
  const live = { sessionId: "live", title: "Active task", phase: "running" } as const;
  const sessions = [first, live] as unknown as ReturnType<typeof store.getSessions>;
  store.applyFrame({
    fromSeq: 0,
    toSeq: 1,
    payload: { kind: "snapshot", snapshot: { workspaceId: "workspace", logEpoch: "generation", sessions } },
  });
  const beforeReplay = store.getNotificationBaselineRevision();
  store.applyFrame({
    fromSeq: 1,
    toSeq: 2,
    payload: { kind: "deltas", deltas: [{ op: "session.upserted", session: { ...sessions[0]!, phase: "error" } }] },
  }, true);
  assert.equal(store.getNotificationBaselineRevision(), beforeReplay + 1);
  const baseline = new Map(store.getSessions().map((session) => [session.sessionId, session]));
  store.applyFrame({
    fromSeq: 2,
    toSeq: 3,
    payload: { kind: "deltas", deltas: [{ op: "session.upserted", session: { ...sessions[1]!, phase: "error" } }] },
  });
  assert.equal(store.getNotificationBaselineRevision(), beforeReplay + 1);
  const actual = collectTerminalTaskNotificationPayloads({
    previousBySessionId: baseline,
    sessions: store.getSessions(),
    formatMessage: ((message: { id: string }) => message.id) as Parameters<typeof collectTerminalTaskNotificationPayloads>[0]["formatMessage"],
  });
  assert.deepEqual(actual.map((entry) => [entry.taskId, entry.status]), [["live", "failed"]]);
});

function createMockTransport(overrides: Partial<SessionsIndexTransport> = {}): SessionsIndexTransport & {
  emitFault: (fault: { subscriptionId: string; deliveryKind?: TopicFrameDeliveryKind; reasonCode?: string; schemaIssue?: string }) => void;
  emitRestart: () => void;
  unsubscribedIds: string[];
} {
  let faultHandler: ((fault: any) => void) | null = null;
  let restartHandler: (() => void) | null = null;
  const unsubscribedIds: string[] = [];

  const transport: any = {
    subscribe: async () => ({
      ack: { subscriptionId: "sub-123", mode: "snapshot" as const },
    }),
    resync: async () => ({
      ack: { subscriptionId: "sub-123", mode: "snapshot" as const },
    }),
    unsubscribe: async (subId: string) => {
      unsubscribedIds.push(subId);
    },
    activate: () => {},
    onFrame: () => () => {},
    onAssemblyFault: (handler: (fault: any) => void) => {
      faultHandler = handler;
      return () => {
        faultHandler = null;
      };
    },
    onRuntimeRestart: (handler: () => void) => {
      restartHandler = handler;
      return () => {
        restartHandler = null;
      };
    },
    emitFault: (fault: any) => faultHandler?.(fault),
    emitRestart: () => restartHandler?.(),
    unsubscribedIds,
    ...overrides,
  };

  return transport;
}

test("P0 (Defect 3): SessionsIndexStore fails terminally on deterministic schema mismatch without reconnect storm", async () => {
  const transport = createMockTransport();
  const store = new SessionsIndexStore();

  await store.connect(transport);
  assert.equal(store.getStatus(), "live");

  // Pre-load state so we can prove last-good state is retained
  store.applyFrame({
    fromSeq: 0,
    toSeq: 1,
    payload: {
      kind: "snapshot",
      snapshot: {
        workspaceId: "w1",
        logEpoch: "epoch-1",
        sessions: [
          {
            sessionId: "session-1",
            projectKey: "p1",
            updatedAt: 1000,
            status: "active",
            summary: "Task 1",
          } as any,
        ],
      },
    },
  });

  const stateBefore = store.getState();
  assert.equal(stateBefore.sessions.size, 1);
  assert.ok(stateBefore.sessions.has("session-1"));

  // Deterministic schema mismatch fault arrives
  transport.emitFault({
    subscriptionId: "sub-123",
    reasonCode: "proto.frameAssemblyInvalidPayload",
    schemaIssue: "unrecognized_keys: unexpected field 'corrupted_field'",
  });

  // Store must be in terminal error state
  assert.equal(store.getStatus(), "error");
  assert.equal(store.getRecoveryTerminalReason(), "proto.frameAssemblyInvalidPayload");

  // Last-good state MUST be preserved (not wiped to empty)
  const stateAfter = store.getState();
  assert.equal(stateAfter.sessions.size, 1, "last-good items retained");
  assert.ok(stateAfter.sessions.has("session-1"));

  // Previous subscription was unsubscribed
  assert.ok(transport.unsubscribedIds.includes("sub-123"));

  // Subsequent faults or recovery requests must be dropped without scheduling reconnect
  transport.emitFault({
    subscriptionId: "sub-123",
    reasonCode: "proto.frameAssemblyInvalidPayload",
    schemaIssue: "invalid_type",
  });
  assert.equal(store.getStatus(), "error");

  // Runtime restart with unchanged fingerprint must NOT clear terminal reason (Section 5)
  transport.emitRestart();
  assert.equal(store.getRecoveryTerminalReason(), "proto.frameAssemblyInvalidPayload", "unchanged fingerprint suppresses restart");

  // Runtime restart with updated fingerprint clears terminal reason and allows reconnect
  transport.runtimeFingerprint = "v4:wire=2;schema=compatible";
  transport.emitRestart();
  assert.equal(store.getRecoveryTerminalReason(), null, "clears on upgraded fingerprint");
});

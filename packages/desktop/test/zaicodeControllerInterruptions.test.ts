import assert from "node:assert/strict";
import test from "node:test";
import type { ZCodeTaskMeta } from "@zcode/shared";
import {
  sessionsIndexTopic,
  V4_WIRE_PROTOCOL_VERSION,
  type SessionSummary,
  type SessionsIndexTopicWireCandidate,
} from "@zcode/shared/zcode-protocol-v4";
import { createWindowHostControllerRuntime } from "../src/host/windowHostControllerService.js";

test("controller replaces stale SQLite success with the runtime's interruption", async (t) => {
  const scope = {
    kind: "local",
    workspacePath: "V:/fixture",
    workspaceIdentity: "local:fixture",
  } as const;
  const outcomes = ["completed", "stopped", "interrupted"] as const;
  const sessions: SessionSummary[] = outcomes.map((outcome) => ({
    sessionId: outcome,
    workspaceId: scope.workspaceIdentity,
    title: outcome,
    phase: outcome === "completed" ? "completedSuccess" : "completedInterrupted",
    sessionEnded: outcome === "completed",
    hasBackgroundWork: false,
    foregroundTurn: { turnId: `turn-${outcome}`, outcome },
    lastActivityAt: 2,
    createdAt: 1,
  }));
  const rows: ZCodeTaskMeta[] = sessions.map(({ sessionId, title }) => ({
    workspacePath: scope.workspacePath,
    workspaceIdentity: scope.workspaceIdentity,
    taskId: sessionId,
    traceId: sessionId,
    title,
    createdAt: 1,
    updatedAt: 1,
    mode: "build",
    status: "completed",
  }));
  const topic = sessionsIndexTopic(scope.workspaceIdentity);
  const subscriptionId = "sub-fixture";
  const logEpoch = "epoch-fixture";
  let onFrame: ((wire: SessionsIndexTopicWireCandidate) => void) | undefined;
  const agentService = {
    onDynamicSessionsIndexFrame: () => (listener: typeof onFrame) => {
      onFrame = listener;
      return { dispose() {} };
    },
    onAgentRuntimeRestarted: () => ({ dispose() {} }),
    unsubscribeSessionsIndexV4: async () => {},
    subscribeSessionsIndexV4: async () => {
      onFrame?.({
        kind: "complete",
        wireVersion: V4_WIRE_PROTOCOL_VERSION,
        deliveryKind: "initial",
        logicalFrameId: "frame-fixture",
        logicalFrameOrdinal: 1,
        subscriptionId,
        topic,
        frame: {
          topic,
          subscriptionId,
          logEpoch,
          fromSeq: 0,
          toSeq: 0,
          sentAt: 2,
          payload: {
            kind: "snapshot",
            snapshot: { protocolVersion: 1, workspaceId: scope.workspaceIdentity, logEpoch, sessions },
          },
        },
      });
      return { ack: { subscriptionId } };
    },
  };
  type ResolveSource = Parameters<typeof createWindowHostControllerRuntime>[0]["resolveSource"];
  type Source = NonNullable<ReturnType<ResolveSource>>;
  const controller = createWindowHostControllerRuntime({
    createId: () => "fixture",
    resolveSource: () => ({
      scope,
      sourceAvailability: "online",
      agentService,
      taskService: {
        listTasks: async () => rows,
        listPinnedTasks: async () => [],
        listArchivedTasks: async () => [],
      },
    } as unknown as Source),
  });
  t.after(() => controller.dispose());

  const { items } = await controller.service.listTaskList({
    workspaceScopes: [scope],
    kind: "active",
    sortBy: "updated",
  });
  const byId = new Map(items.map((item) => [item.taskId, item]));
  assert.equal(byId.get("completed")?.status, "completed");
  assert.equal(byId.get("completed")?.liveStatus, "completed");
  for (const outcome of ["stopped", "interrupted"]) {
    assert.equal(byId.get(outcome)?.status, "interrupted");
    assert.equal(byId.get(outcome)?.liveStatus, "idle");
    assert.equal(byId.get(outcome)?.activity?.interruptionOutcome, outcome);
  }
});

import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setImmediate } from "node:timers/promises";
import {
  sessionsIndexTopic,
  V4_WIRE_PROTOCOL_VERSION,
  type SessionSummary,
  type SessionsIndexTopicFrame,
  type SessionsIndexTopicWireCandidate,
} from "@zcode/shared/zcode-protocol-v4";
import { TaskIndexRepo } from "../src/session/taskIndexRepo.js";
import type { IZCodeAgentService } from "../src/zcode-agent/zcodeAgent.js";
import { createZCodeTaskIndexSyncer } from "../src/zcode-agent/zcodeTaskIndexSyncer.js";

test("turn outcomes and readiness keep their input identity and SQLite survives a cold baseline", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "zaicode-interrupted-index-"));
  const workspace = { workspacePath: dir, workspaceIdentity: "fixture" };
  const dbPath = join(dir, "index.sqlite");
  let repo = new TaskIndexRepo(dbPath);
  const scope = { ...workspace, taskId: "session" };
  const topic = sessionsIndexTopic(workspace.workspaceIdentity);
  const logEpoch = "fixture";
  const subscriptionId = "sub-fixture";
  let listener: ((wire: SessionsIndexTopicWireCandidate) => void) | undefined;
  const quiet = () => ({ dispose() {} });
  const agentService = {
    onDynamicSessionsIndexFrame: () => (receive: typeof listener) => {
      listener = receive;
      return quiet();
    },
    onDynamicWorkspaceConfigFrame: () => quiet,
    subscribeSessionsIndexV4: async () => ({ ack: { subscriptionId, logEpoch } }),
    subscribeWorkspaceConfigV4: async () => ({ ack: { subscriptionId: "config", logEpoch } }),
    unsubscribeSessionsIndexV4: async () => {},
    unsubscribeWorkspaceConfigV4: async () => {},
    readSession: async () => ({
      session: { sessionId: scope.taskId, workspace, title: "Test", mode: "build", status: "completed",
        createdAt: 1, updatedAt: 2 },
      runtime: {},
      projection: {},
      settings: { model: { current: { providerId: "provider", modelId: "model" } },
        thoughtLevel: { current: "medium" } },
      messages: [],
    }),
  } as unknown as IZCodeAgentService;
  let syncer = createZCodeTaskIndexSyncer({ agentService, taskIndexRepo: repo });
  t.after(async () => {
    syncer.disposeAll();
    repo.close();
    await rm(dir, { recursive: true, force: true });
  });
  const terminal: Array<[string | undefined, string]> = [];
  const ready: Array<[string | undefined, string]> = [];
  syncer.onSessionTerminalEvent((event) => terminal.push([event.inputId, event.kind]));
  syncer.onSessionReadyEvent((event) => ready.push([event.inputId, event.reason]));

  const summary = (phase: SessionSummary["phase"], foregroundTurn?: SessionSummary["foregroundTurn"]): SessionSummary => ({
    sessionId: scope.taskId, title: "Test", workspaceId: workspace.workspaceIdentity,
    phase, foregroundTurn, sessionEnded: phase === "completedSuccess", hasBackgroundWork: false,
    createdAt: 1, lastActivityAt: 2,
  });
  let ordinal = 0;
  let seq = 0;
  function emit(payload: SessionsIndexTopicFrame["payload"], deliveryKind: "initial" | "online"): void {
    const fromSeq = seq;
    if (payload.kind === "deltas") seq += payload.deltas.length;
    listener?.({
      kind: "complete", wireVersion: V4_WIRE_PROTOCOL_VERSION, deliveryKind,
      logicalFrameId: `frame-${++ordinal}`, logicalFrameOrdinal: ordinal,
      topic, subscriptionId,
      frame: { topic, subscriptionId, logEpoch, fromSeq, toSeq: seq, sentAt: 2, payload },
    });
  }
  const baseline = (session: SessionSummary) => emit({
    kind: "snapshot",
    snapshot: { protocolVersion: 1, workspaceId: workspace.workspaceIdentity, logEpoch, sessions: [session] },
  }, "initial");
  const online = (session: SessionSummary) =>
    emit({ kind: "deltas", deltas: [{ op: "session.upserted", session }] }, "online");
  const status = async (expected: string) => {
    for (let tries = 0; tries < 40; tries += 1) {
      if ((await repo.getTaskMeta(scope))?.status === expected) break;
      await setImmediate();
    }
    // Let the full-state resync finish after the lightweight patch.
    await setImmediate();
    assert.equal((await repo.getTaskMeta(scope))?.status, expected);
  };
  syncer.ensureWorkspaceSubscription(workspace);
  baseline(summary("completedSuccess"));
  await status("completed");
  for (const [outcome, phase, stored] of [
    ["interrupted", "completedInterrupted", "interrupted"],
    ["stopped", "completedInterrupted", "interrupted"],
    ["failed", "error", "error"],
    ["completed", "completedSuccess", "completed"],
  ] as const) {
    const turn = { turnId: outcome, inputId: `input-${outcome}` };
    online(summary("running", turn));
    await status("running");
    const final = summary(phase, { ...turn, outcome });
    online(final);
    online(final);
    await status(stored);
  }
  assert.deepEqual(terminal, [
    ["input-interrupted", "turn.interrupted"], ["input-stopped", "turn.stopped"],
    ["input-failed", "turn.failed"], ["input-completed", "turn.completed"],
  ]);
  assert.deepEqual(ready, [
    ["input-interrupted", "prompt_interrupted"], ["input-stopped", "prompt_stopped"],
    ["input-failed", "prompt_failed"], ["input-completed", "prompt_completed"],
  ]);

  // An old build left a completed SQLite row for the interrupted session.
  syncer.disposeAll();
  repo.close();
  repo = new TaskIndexRepo(dbPath);
  syncer = createZCodeTaskIndexSyncer({ agentService, taskIndexRepo: repo });
  syncer.onSessionTerminalEvent(() => assert.fail("cold baseline replayed a historical terminal"));
  seq = 0;
  syncer.ensureWorkspaceSubscription(workspace);
  baseline(summary("completedInterrupted"));
  await status("interrupted");
});

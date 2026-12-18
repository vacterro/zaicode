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

test("a goal verifier running phase keeps the terminal status and a delayed snapshot still syncs the target", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "zaicode-verifier-index-"));
  const workspace = { workspacePath: dir, workspaceIdentity: "fixture-verifier" };
  const dbPath = join(dir, "index.sqlite");
  const repo = new TaskIndexRepo(dbPath);
  const scope = { ...workspace, taskId: "session-v" };
  const topic = sessionsIndexTopic(workspace.workspaceIdentity);
  const logEpoch = "fixture";
  const subscriptionId = "sub-fixture";
  let listener: ((wire: SessionsIndexTopicWireCandidate) => void) | undefined;
  const quiet = () => ({ dispose() {} });
  let gate: Promise<void> | undefined;
  let release: (() => void) | undefined;
  let snapshot: Record<string, unknown> = {};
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
    readSession: async () => {
      if (gate) await gate;
      return snapshot;
    },
  } as unknown as IZCodeAgentService;
  const syncer = createZCodeTaskIndexSyncer({ agentService, taskIndexRepo: repo });
  t.after(async () => {
    syncer.disposeAll();
    repo.close();
    await rm(dir, { recursive: true, force: true });
  });
  const terminal: Array<[string | undefined, string]> = [];
  syncer.onSessionTerminalEvent((event) => terminal.push([event.inputId, event.kind]));

  const summary = (phase: SessionSummary["phase"], foregroundTurn?: SessionSummary["foregroundTurn"]): SessionSummary => ({
    sessionId: scope.taskId, title: "Test", workspaceId: workspace.workspaceIdentity,
    phase, foregroundTurn, sessionEnded: phase === "completedSuccess", hasBackgroundWork: false,
    createdAt: 1, lastActivityAt: 2,
  });
  const withGoal = (foregroundTurn: NonNullable<SessionSummary["foregroundTurn"]>, status: "active" | "paused") => ({
    session: { sessionId: scope.taskId, workspace, title: "Test", mode: "build", status: "completed", createdAt: 1, updatedAt: 2 },
    runtime: {},
    projection: {
      foregroundTurn,
      target: { sessionId: scope.taskId, targetId: "target-v", objective: "finish", summaryTitle: null,
        status, tokenBudget: null, tokensUsed: 0, timeUsedSeconds: 0, createdAt: 1, updatedAt: 2 },
    },
    settings: { model: { current: { providerId: "provider", modelId: "model" } }, thoughtLevel: { current: "medium" } },
    messages: [],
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
  const online = (value: SessionSummary) =>
    emit({ kind: "deltas", deltas: [{ op: "session.upserted", session: value }] }, "online");
  const settle = async () => { for (let i = 0; i < 8; i += 1) await setImmediate(); };
  const meta = async () => repo.getTaskMeta(scope);

  snapshot = withGoal({ turnId: "turn-A", inputId: "input-A", outcome: "completed" }, "active");
  syncer.ensureWorkspaceSubscription(workspace);
  emit({ kind: "snapshot", snapshot: { protocolVersion: 1, workspaceId: workspace.workspaceIdentity, logEpoch,
    sessions: [summary("running", { turnId: "turn-A", inputId: "input-A" })] } }, "initial");
  await settle();
  assert.equal((await meta())?.status, "running");
  online(summary("completedSuccess", { turnId: "turn-A", inputId: "input-A", outcome: "completed" }));
  await settle();
  assert.equal((await meta())?.status, "completed");
  assert.equal((await meta())?.target?.status, "active");
  assert.deepEqual(terminal, [["input-A", "turn.completed"]]);

  // Verifier started: phase running, the finished foreground turn is unchanged.
  online(summary("running", { turnId: "turn-A", inputId: "input-A", outcome: "completed" }));
  await settle();
  assert.equal((await meta())?.status, "completed");
  assert.deepEqual(terminal, [["input-A", "turn.completed"]]);

  // Turn B starts, then ends while its snapshot read is still in flight; the
  // verifier-started summary arrives before the read resolves.
  online(summary("running", { turnId: "turn-B", inputId: "input-B" }));
  await settle();
  assert.equal((await meta())?.status, "running");
  gate = new Promise<void>((resolve) => { release = resolve; });
  snapshot = withGoal({ turnId: "turn-B", inputId: "input-B", outcome: "completed" }, "active");
  online(summary("completedSuccess", { turnId: "turn-B", inputId: "input-B", outcome: "completed" }));
  online(summary("running", { turnId: "turn-B", inputId: "input-B", outcome: "completed" }));
  await settle();
  release?.();
  gate = undefined;
  await settle();
  assert.equal((await meta())?.status, "completed");
  assert.equal((await meta())?.target?.status, "active");
  assert.deepEqual(terminal.filter(([input]) => input === "input-B"), [["input-B", "turn.completed"]]);
});

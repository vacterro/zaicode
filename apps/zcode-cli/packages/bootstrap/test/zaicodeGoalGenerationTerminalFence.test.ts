import assert from "node:assert/strict";
import { test } from "node:test";
import { NATIVE_HANDLERS } from "../src/zcode-protocol-v4/commands/handlers/index.js";
import { V4GoalCompactRejectedError } from "../src/zcode-protocol-v4/commands/handlers/goal-compact.js";
import { CommandInbox } from "../src/zcode-protocol-v4/command-inbox.js";
import { inputIntentMetadata, inputIntentMetadataFromQueueItem } from "../src/zcode-protocol-v4/commands/input-intent.js";

// Wave 1 terminal fence（T-529）：一条在 generation A 还活着时被 admission 的自动
// /goal 命令，可能在 verifier 把 A 落成 complete 之后才被提升。提升路径必须显式
// 拒绝，A 保持 complete，且什么都不执行；人工命令仍然写新一代。
//
// 这些用例驱动真实的 handler（sendGoalCommand / sendQueuedNow）与真实的
// CommandInbox，任何绕过生产的路径都会让它们变红。

const SESSION = "s-1";
const OBJECTIVE = "ship the widget";

function goalRow(status: string, targetID = "t-A"): any {
  return {
    sessionID: SESSION,
    targetID,
    objective: OBJECTIVE,
    summaryTitle: null,
    status,
    tokenBudget: null,
    tokensUsed: 3,
    timeUsedSeconds: 7,
    time: { created: 111, updated: 222 },
  };
}

function subject(options: { goal?: any } = {}): any {
  const goal = options.goal === undefined ? goalRow("active") : options.goal;
  // A real operator ingress, recorded AFTER the generation's terminal write.
  // The fence reads this at admission; without it an automatic command may not
  // write over a terminal goal at all.
  const latestHumanIngress: { id: string; time: { created: number } } | null = {
    id: "input_operator_1",
    time: { created: 300 },
  };
  const counters = {
    setTarget: 0,
    status: 0,
    router: 0,
    modelReady: 0,
    mutation: 0,
    remove: 0,
    reserve: 0,
    release: 0,
    promoting: 0,
  };
  const writes: any[] = [];
  const queueItems = new Map<string, any>();
  let generations = 0;
  const record: any = {
    app: {
      sessionId: SESSION,
      getMode: () => "build",
      getModel: () => "fixture:model",
      runtime: {
        getPlanEnabled: () => false,
        getSessionModelSelection: () => ({ providerId: "fixture", modelId: "model" }),
        setExecutionState: async () => undefined,
        acquireForegroundPromotionLease: () => ({ kind: "acquired" }),
        releaseForegroundPromotionLease: () => undefined,
      },
      readTarget: async () => goal,
      // Wave 1 P1 seam: the durable ledger. The fence derives over-terminal
      // authority from it; the fixture answers whatever the case set up.
      ledgerHumanIngress: latestHumanIngress,
      readLatestHumanIngress: async () => record.app.ledgerHumanIngress,
      setTarget: async (input: any) => {
        counters.setTarget += 1;
        if (
          input.expectedTargetID &&
          (goal.targetID !== input.expectedTargetID ||
            (input.expectedTargetStatus != null && goal.status !== input.expectedTargetStatus) ||
            (input.expectedTargetUpdatedAt != null &&
              goal.time.updated !== input.expectedTargetUpdatedAt))
        ) {
          return goal;
        }
        // The test reads exactly what the production fence stamped at admission.
        record.app.lastOverTerminalAuthorization = input.intent?.provenance?.overTerminalHumanInputID;
        generations += 1;
        const next = {
          ...goal,
          targetID: `t-${generations}`,
          objective: input.objective,
          status: "active",
          time: { created: 1, updated: 1 },
        };
        writes.push(next);
        return next;
      },
      updateTargetStatus: async (status: string) => {
        counters.status += 1;
        goal.status = status;
        return goal;
      },
      continueActiveTarget: async () => {
        counters.router += 1;
        return null;
      },
      reserveQueueItem: async () => {
        counters.reserve += 1;
        return true;
      },
      releaseQueueItemReservation: async () => {
        counters.release += 1;
      },
      markQueueItemPromoting: async () => {
        counters.promoting += 1;
        return true;
      },
      removeQueueItem: async () => {
        counters.remove += 1;
        return true;
      },
    },
    workspace: { workspacePath: "V:/fixture" },
    persistence: "immediate",
    traceContext: { traceId: "trace-1" },
  };
  const host: any = {
    getRecord: (id: string) => (id === SESSION ? record : undefined),
    getQueueItem: (_sessionId: string, queueItemId: string) => queueItems.get(queueItemId) ?? null,
    getQueueLength: () => queueItems.size,
    getInputRoutingMode: () => "startNow",
    ensureModelReady: async () => {
      counters.modelReady += 1;
    },
    afterLegacyStateMutation: async () => {
      counters.mutation += 1;
    },
  };
  return { counters, goal, host, queueItems, record, writes };
}

async function waitForRouter(counters: { router: number }): Promise<void> {
  for (let i = 0; i < 200 && counters.router === 0; i += 1) {
    await new Promise((resolve) => setImmediate(resolve));
  }
}

function goalEnvelope(commandId: string, text: string, declared?: any): any {
  return {
    commandId,
    clientId: "c-1",
    sessionId: SESSION,
    type: "sendGoalCommand",
    payload: {
      text,
      ...(declared ? { inputProvenance: declared } : {}),
    },
    issuedAt: 1,
  };
}

/** admission 时 A 仍是 active 的自动 /goal 排队项（走真实 admission 构造函数）。 */
function queuedAutomaticGoalItem(
  sourceCommandId: string,
  binding?: { id: string; status: string },
  overTerminalHumanInputID?: string,
): any {
  const text = "stale automatic objective";
  const declared = {
    origin: "agent_runtime",
    source: "goal_autocontinuation",
    originalUserIntentId: "p::s-1::ship the widget",
    goalIntentId: "p::s-1::ship the widget",
    producerId: "zaicode-auto-goal-tail",
  };
  const intent = inputIntentMetadata(
    goalEnvelope(sourceCommandId, text, declared) as any,
    {
      text,
      requestedDelivery: "queue",
      inputProvenance: declared,
      ...(binding ? { goalGeneration: binding } : {}),
      ...(overTerminalHumanInputID ? { overTerminalHumanInputID } : {}),
    },
  );
  return {
    queueItemId: intent.queueItemId,
    sourceCommandId: intent.sourceCommandId,
    clientId: intent.clientId,
    kind: intent.kind,
    text: `/goal ${text}`,
    attachments: [],
    delivery: { requested: "queue", admitted: "queue" },
    order: { admissionSeq: intent.admissionSeq, queuePosition: 0 },
    admittedAt: intent.admittedAt,
    provenance: intent.provenance,
  };
}

async function promote(s: any, item: any): Promise<unknown> {
  s.queueItems.set(item.queueItemId, item);
  const envelope = {
    commandId: `promote-${item.sourceCommandId}`,
    clientId: "c-1",
    sessionId: SESSION,
    type: "sendQueuedNow",
    payload: { queueItemId: item.queueItemId },
    issuedAt: 900,
    baseRevision: 7,
    baseLogEpoch: "e",
  };
  return await (NATIVE_HANDLERS as any).sendQueuedNow(s.host, envelope);
}

async function caught(promise: Promise<unknown>): Promise<any> {
  return await promise.then(
    () => null,
    (error: unknown) => error,
  );
}

test("fence.1: a late automatic queued /goal cannot resurrect a complete generation", async () => {
  const s = subject({ goal: goalRow("active") });
  // admission：A 仍是 active，代次绑定由真实 admission 记录。
  const item = queuedAutomaticGoalItem("auto-goal:tail-1:9", { id: "t-A", status: "active" });
  // verifier 把 A 落成 complete，然后命令才被提升。
  s.goal.status = "complete";
  const error = await caught(promote(s, item));
  assert.ok(error instanceof V4GoalCompactRejectedError, `expected refusal, got ${String(error)}`);
  assert.equal(error.reasonCode, "guard.goalGenerationTerminal");
});

test("fence.1c: queued goal promotion supplies its own keep-queue disposition before fencing", async () => {
  const s = subject({ goal: goalRow("active") });
  s.host.getInputRoutingMode = () => "choice";
  const item = queuedAutomaticGoalItem("auto-goal:tail-choice:9", {
    id: "t-A",
    status: "active",
  });
  s.goal.status = "complete";
  const error = await caught(promote(s, item));
  assert.ok(error instanceof V4GoalCompactRejectedError, `expected fence refusal, got ${String(error)}`);
  assert.equal(error.reasonCode, "guard.goalGenerationTerminal");
  assert.equal(s.counters.setTarget, 0);
  assert.equal(s.counters.release, 1);
});

test("fence.1b: a late automatic queued /goal cannot overwrite the generation that replaced A", async () => {
  const s = subject({ goal: goalRow("active") });
  const item = queuedAutomaticGoalItem("auto-goal:tail-6:9", { id: "t-A", status: "active" });
  // 人工写入 B，随后陈旧自动命令才被提升。
  s.goal.targetID = "t-B";
  s.goal.objective = "the operator's own goal";
  const error = await caught(promote(s, item));
  assert.ok(error instanceof V4GoalCompactRejectedError, `expected refusal, got ${String(error)}`);
  assert.equal(error.reasonCode, "guard.goalGenerationTerminal");
  assert.equal(s.counters.setTarget, 0);
  assert.equal(s.goal.objective, "the operator's own goal");
});

test("fence.2: the terminal generation is left untouched and nothing executes", async () => {
  const s = subject({ goal: goalRow("active") });
  s.goal.status = "complete";
  await caught(promote(s, queuedAutomaticGoalItem("auto-goal:tail-2:9", { id: "t-A", status: "active" })));
  assert.equal(s.goal.targetID, "t-A");
  assert.equal(s.goal.objective, OBJECTIVE);
  assert.equal(s.goal.status, "complete");
  assert.equal(s.goal.tokensUsed, 3);
  assert.equal(s.goal.timeUsedSeconds, 7);
  assert.equal(s.goal.time.created, 111);
  assert.equal(s.goal.time.updated, 222);
  assert.equal(s.counters.setTarget, 0);
  assert.equal(s.counters.status, 0);
  assert.equal(s.counters.router, 0);
  assert.equal(s.counters.modelReady, 0);
  // 队列项没有被消费：预留被回滚，项仍在队列里等人来决定。
  assert.equal(s.counters.remove, 0);
  assert.equal(s.counters.release, 1);
});

test("fence.3: a fresh human /goal creates the next generation after a complete goal", async () => {
  const s = subject({ goal: goalRow("complete") });
  await (NATIVE_HANDLERS as any).sendGoalCommand(s.host, goalEnvelope("cmd-human-1", "brand new objective"));
  await waitForRouter(s.counters);
  assert.equal(s.counters.setTarget, 1);
  assert.equal(s.counters.router, 1);
  assert.equal(s.writes.length, 1);
  assert.notEqual(s.writes[0].targetID, "t-A");
  assert.equal(s.writes[0].status, "active");
  assert.equal(s.writes[0].objective, "brand new objective");
});

test("fence.4: normal manual replacement of a live goal still works", async () => {
  const s = subject({ goal: goalRow("active") });
  await (NATIVE_HANDLERS as any).sendGoalCommand(s.host, goalEnvelope("cmd-human-2", "ship the widget v2"));
  await waitForRouter(s.counters);
  assert.equal(s.counters.setTarget, 1);
  assert.equal(s.counters.router, 1);
  assert.equal(s.writes[0].objective, "ship the widget v2");
  assert.notEqual(s.writes[0].targetID, "t-A");
});

test("fence.5: the auto tail armed over an already complete goal still opens the next goal", async () => {
  // 反例护栏：尾部自动化就是要在终态目标之后开启下一个目标，栅栏不能把它一起拦掉。
  // P1：放行必须带宿主持久证明的授权——账本里有一条比终态写入更新的人类输入。
  const s = subject({ goal: goalRow("complete") });
  await (NATIVE_HANDLERS as any).sendGoalCommand(
    s.host,
    goalEnvelope("auto-goal:tail-3:9", "/goal continue the queue drain", {
      origin: "agent_runtime",
      source: "goal_autocontinuation",
      originalUserIntentId: "p::s-1::ship the widget",
      goalIntentId: "p::s-1::ship the widget",
      producerId: "zaicode-auto-goal-tail",
    }),
  );
  await waitForRouter(s.counters);
  assert.equal(s.counters.setTarget, 1);
  assert.equal(s.counters.router, 1);
  // The authorization was derived from the durable ledger at admission, never
  // taken from the wire (the producer declared none).
  assert.equal(s.record.app.lastOverTerminalAuthorization, "input_operator_1");
});

test("fence.5b: the auto tail over a complete goal WITHOUT a newer human ingress is refused", async () => {
  // P1: the renderer-local `armedOverTerminalGoal` used to be the whole
  // authority. With no recorded human ingress the host cannot prove a new
  // decision, so the automatic write over a terminal goal is refused.
  const s = subject({ goal: goalRow("complete") });
  s.record.app.ledgerHumanIngress = null;
  const error = await caught((NATIVE_HANDLERS as any).sendGoalCommand(
    s.host,
    goalEnvelope("auto-goal:tail-3b:9", "/goal continue the queue drain", {
      origin: "agent_runtime",
      source: "goal_autocontinuation",
      originalUserIntentId: "p::s-1::ship the widget",
      goalIntentId: "p::s-1::ship the widget",
      producerId: "zaicode-auto-goal-tail",
    }),
  ));
  assert.ok(error instanceof V4GoalCompactRejectedError, `expected refusal, got ${String(error)}`);
  assert.equal(error.reasonCode, "guard.goalGenerationTerminal");
  assert.equal(s.goal.targetID, "t-A", "the terminal generation is left untouched");
  assert.equal(s.goal.status, "complete");
  assert.equal(s.goal.objective, OBJECTIVE);
  assert.equal(s.counters.setTarget, 0);
  assert.equal(s.counters.router, 0);
});

test("fence.5c: an automatic write claims authority it cannot prove is refused", async () => {
  // A wire claim naming a human input must not be acceptable: the authorization
  // has to be READ from the durable ledger, not declared by the producer.
  const s = subject({ goal: goalRow("complete") });
  s.record.app.ledgerHumanIngress = null;
  const error = await caught((NATIVE_HANDLERS as any).sendGoalCommand(
    s.host,
    goalEnvelope("auto-goal:tail-3c:9", "/goal continue the queue drain", {
      origin: "agent_runtime",
      source: "goal_autocontinuation",
      originalUserIntentId: "p::s-1::ship the widget",
      goalIntentId: "p::s-1::ship the widget",
      producerId: "zaicode-auto-goal-tail",
      overTerminalHumanInputID: "input_forged",
    }),
  ));
  assert.ok(error instanceof V4GoalCompactRejectedError, `expected refusal, got ${String(error)}`);
  assert.equal(error.reasonCode, "guard.goalGenerationTerminal");
  assert.equal(s.goal.status, "complete");
  assert.equal(s.counters.setTarget, 0);
});

test("fence.6: a duplicate promotion command is at-most-once and keeps the same final fact", async () => {
  const inbox = new CommandInbox({ getRevision: () => 7, getLogEpoch: () => "e" });
  const s = subject({ goal: goalRow("complete") });
  const raw = {
    commandId: "promote-auto-goal:tail-4:9",
    clientId: "c-1",
    sessionId: SESSION,
    type: "sendQueuedNow",
    payload: { queueItemId: "queue_auto-goal:tail-4:9" },
    issuedAt: 900,
    baseRevision: 7,
    baseLogEpoch: "e",
  };
  let executions = 0;
  const first = await inbox.handle(raw);
  assert.equal(first.kind, "execute");
  if (first.kind === "execute") {
    executions += 1;
    const error = await caught(promote(s, queuedAutomaticGoalItem("auto-goal:tail-4:9", { id: "t-A", status: "active" })));
    assert.ok(error instanceof V4GoalCompactRejectedError, `expected refusal, got ${String(error)}`);
    first.settle({
      status: "failed",
      reasonCode: (error as any).reasonCode,
      message: (error as Error).message,
    });
  }
  const second = await inbox.handle(raw);
  assert.equal(executions, 1);
  assert.equal(second.kind, "ack");
  if (second.kind === "ack") {
    assert.equal(second.ack.status, "failed");
    assert.equal(second.ack.reasonCode, "guard.goalGenerationTerminal");
  }
  const queried = await inbox.query([{ sessionId: SESSION, commandId: raw.commandId }]);
  assert.equal(queried[0]?.result !== "unknown", true);
});

test("fence.7: queue promotion and restart keep the automatic classification", async () => {
  const item = queuedAutomaticGoalItem("auto-goal:tail-5:9", { id: "t-A", status: "active" });
  const promoted = inputIntentMetadataFromQueueItem(item, "stale automatic objective");
  assert.equal(promoted.sourceCommandId, "auto-goal:tail-5:9");
  assert.equal(promoted.provenance?.origin, "agent_runtime");
  assert.equal(promoted.provenance?.humanAuthored, false);
  assert.equal(promoted.provenance?.source, "queue_promotion");
  assert.equal(promoted.provenance?.goalGenerationId, "t-A");
  assert.equal(promoted.provenance?.goalGenerationStatus, "active");

  const { intentOf } = await import("../../core/src/runtime/methods/pending-input-recovery.js");
  const record: any = {
    id: item.queueItemId,
    sessionID: SESSION,
    kind: "sendGoalCommand",
    delivery: "queue",
    admittedSequence: 3,
    promotedMessageID: null,
    status: "admitted",
    time: { created: 1, updated: 1 },
    payload: {
      text: item.text,
      attachments: [],
      intent: {
        ...promoted,
        requestedDelivery: "queue",
        admittedDelivery: "queue",
      },
      conversationInputIntent: {
        sourceCommandId: promoted.sourceCommandId,
        queueItemId: promoted.queueItemId,
        clientId: promoted.clientId,
        kind: promoted.kind,
        text: item.text,
        attachments: [],
        delivery: { requested: "queue", admitted: "queue" },
        order: { admissionSeq: 3 },
        steer: { state: "notRequested" },
        dispatch: { state: "queued" },
        admittedAt: 50,
        provenance: promoted.provenance,
      },
    },
  };
  const recovered = intentOf(record);
  assert.ok(recovered);
  assert.equal(recovered.provenance?.origin, "agent_runtime");
  assert.equal(recovered.provenance?.humanAuthored, false);
  assert.equal(recovered.sourceCommandId, "auto-goal:tail-5:9");
  assert.equal(recovered.provenance?.goalGenerationId, "t-A");
  assert.equal(recovered.provenance?.goalGenerationStatus, "active");
});

test("fence.9: resumeGoal refuses a terminal generation without new human authorization", async () => {
  const s = subject({ goal: goalRow("complete") });
  s.record.app.ledgerHumanIngress = null;
  const envelope = { commandId: "cmd-resume-1", clientId: "c-1", sessionId: SESSION, type: "resumeGoal", payload: {}, issuedAt: 1 };
  const error = await caught((NATIVE_HANDLERS as any).resumeGoal(s.host, envelope));
  assert.ok(error instanceof V4GoalCompactRejectedError, `expected refusal, got ${String(error)}`);
  assert.equal(error.reasonCode, "guard.goalGenerationTerminal");
  assert.equal(s.goal.status, "complete");
  assert.equal(s.counters.status, 0);
  assert.equal(s.counters.router, 0);
});

test("fence.10: resumeGoal still resumes a paused generation", async () => {
  const s = subject({ goal: goalRow("paused") });
  s.record.app.ledgerHumanIngress = null;
  const envelope = { commandId: "cmd-resume-2", clientId: "c-1", sessionId: SESSION, type: "resumeGoal", payload: {}, issuedAt: 1 };
  await (NATIVE_HANDLERS as any).resumeGoal(s.host, envelope);
  await waitForRouter(s.counters);
  assert.equal(s.goal.status, "active");
  assert.equal(s.counters.status, 1);
  assert.equal(s.counters.router, 1);
});

test("fence.8: a legacy row without classification never grows human authority", async () => {
  const { intentOf } = await import("../../core/src/runtime/methods/pending-input-recovery.js");
  const legacy: any = {
    id: "queue_legacy-1",
    sessionID: SESSION,
    kind: "sendGoalCommand",
    delivery: "queue",
    admittedSequence: 1,
    promotedMessageID: null,
    status: "admitted",
    time: { created: 1, updated: 1 },
    payload: {
      text: "/goal legacy objective",
      attachments: [],
      intent: {
        sourceCommandId: "legacy-1",
        queueItemId: "queue_legacy-1",
        clientId: "cli",
        kind: "sendGoalCommand",
        admissionSeq: 1,
        admittedAt: 1,
        requestedDelivery: "queue",
        admittedDelivery: "queue",
      },
    },
  };
  const recovered = intentOf(legacy);
  assert.ok(recovered);
  assert.equal(recovered.provenance?.origin, "unknown");
  assert.equal(recovered.provenance?.humanAuthored, false);
});

// The decisions the LEGACY `goalSession` op now routes through: it carries no
// admission classification, so it refuses writing over an already-terminal
// generation and keeps manual replacement of a LIVE goal.
test("legacy-1: an unclassified write over a terminal generation is refused, over a live goal it is not", async () => {
  const { unclassifiedGoalWriteReason } = await import(
    "../src/zcode-protocol-v4/commands/goal-generation-fence.js"
  );
  assert.notEqual(unclassifiedGoalWriteReason(goalRow("complete")), null);
  assert.notEqual(unclassifiedGoalWriteReason(goalRow("budget_limited")), null);
  assert.equal(unclassifiedGoalWriteReason(goalRow("paused")), null);
  assert.equal(unclassifiedGoalWriteReason(goalRow("active")), null);
  assert.equal(unclassifiedGoalWriteReason(null), null);
});

// Every status→active path (resumeGoal, the legacy resume action) shares one
// decision: only a durable human ingress newer than the terminal write reopens
// a finished generation; no ledger answer is never authority.
test("legacy-2: terminalReactivationRefusal allows only a newer durable human ingress", async () => {
  const { terminalReactivationRefusal } = await import(
    "../src/zcode-protocol-v4/commands/goal-generation-fence.js"
  );
  const terminal = goalRow("complete");
  assert.equal(terminalReactivationRefusal(goalRow("paused"), null), null);
  assert.equal(terminalReactivationRefusal(null, null), null);
  assert.notEqual(terminalReactivationRefusal(terminal, null), null);
  assert.notEqual(terminalReactivationRefusal(terminal, undefined), null);
  assert.notEqual(terminalReactivationRefusal(terminal, { time: { created: 100 } }), null);
  assert.equal(terminalReactivationRefusal(terminal, { time: { created: 222 } }), null);
  assert.equal(terminalReactivationRefusal(terminal, { time: { created: 900 } }), null);
});

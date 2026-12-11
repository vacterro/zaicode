import assert from "node:assert/strict";
import { test } from "node:test";
import { sessionFlowHandlers } from "../src/zcode-protocol-v4/commands/handlers/session-flow.js";

// SAIHANDOFF MODE-2 §9: cause-aware unattended admission.
//
// A held queue (inputRouting.mode = choice) can be held for two different
// causes, and only one of them may refuse an unattended sender:
//   * OPERATOR hold -- a durable v4/queue_state fact with pauseOrigin=user (or
//     the legacy stopped/manual reasons). An unattended keepQueueAndSend would
//     keep the queued items but still auto-start work the operator parked, so
//     the Host refuses with heldQueueOperatorHoldRefused and the sender parks.
//   * SYSTEM/ERROR hold -- pauseOrigin=system. §8's deliver-and-repair path
//     must keep working: the unattended Director repairs these sessions.
// Attended senders (no provenance, or a declared real_user) are never refused:
// their keepQueueAndSend IS the operator's own confirmed choice.

const SESSION = "s-s9-hold";

interface Subject {
  readonly deliveries: Array<{ text: string; options: any }>;
  readonly host: any;
}

function subject(
  routingMode: "choice" | "startNow",
  fact: { autoDrain: boolean; pauseOrigin?: string; pauseReason?: string } | null,
): Subject {
  const deliveries: Array<{ text: string; options: any }> = [];
  const record: any = {
    app: {
      sessionId: SESSION,
      getMode: () => "build",
      getPlanEnabled: () => false,
      runtime: {
        getSessionModelSelection: () => ({ providerId: "fixture", modelId: "model" }),
        stopActiveForegroundExecution: () => ({ kind: "stopped", foregroundExecutionId: "fg-1" }),
        getActiveForegroundExecutionId: () => undefined,
        hasActiveOrQueuedTurnWork: () => true,
        acquireForegroundPromotionLease: () => ({ kind: "acquired" }),
        releaseForegroundPromotionLease: () => undefined,
      },
      setQueueAutoDrain: async () => undefined,
      readTarget: async () => null,
      clearQueueItems: async () => undefined,
      sendInput: async (input: any, options: any) => {
        deliveries.push({ text: input.text, options });
        return { kind: "queued", pendingInputId: `pending-${deliveries.length}` };
      },
    },
    workspace: { workspacePath: "V:/fixture" },
    persistence: "immediate",
    traceContext: { traceId: "trace-s9" },
  };
  const host: any = {
    getRecord: (sessionId: string) => (sessionId === SESSION ? record : undefined),
    getInputRoutingMode: () => routingMode,
    getQueueLength: () => 1,
    getQueueItem: (_sessionId: string, id: string) => (id === "qi-held" ? { queueItemId: id } : null),
    // §9: the durable fact hook. `fact === null` also covers the hook-missing
    // and store-unreadable shapes, which must fail closed.
    ...(fact === null ? {} : { getQueueAutoDrainFact: async () => fact }),
    ensureModelReady: async () => undefined,
    afterLegacyStateMutation: async () => undefined,
    logger: { info() {}, warn() {}, debug() {} },
  };
  return { deliveries, host };
}

function envelope(
  commandId: string,
  text: string,
  payload: Record<string, unknown> = {},
): any {
  return {
    commandId,
    clientId: "c-s9",
    sessionId: SESSION,
    type: "sendText",
    payload: { text, ...payload },
    issuedAt: 1,
  };
}

const DIRECTOR_PROVENANCE = {
  origin: "agent_runtime",
  source: "background_automation",
  producerId: "ai-director",
};

const HOLD_QUEUE: Record<string, unknown> = {
  heldQueueDisposition: "keepQueueAndSend",
  expectedHeldQueueItemIds: ["qi-held"],
};

test("§9: an unattended keepQueueAndSend on an operator-held queue is refused", async () => {
  const s = subject("choice", { autoDrain: false, pauseOrigin: "user", pauseReason: "manual" });

  await assert.rejects(
    sessionFlowHandlers.sendText(
      s.host,
      envelope("cmd-director", "fix CORE-2", { ...HOLD_QUEUE, inputProvenance: DIRECTOR_PROVENANCE }),
    ),
    /unattended sender refused/i,
    "the masked auto-start must not reach Core admission",
  );
  assert.equal(s.deliveries.length, 0, "nothing is delivered into an operator-parked session");
});

test("§9: the legacy stopped/manual pause reasons are operator holds even without an origin", async () => {
  const stopped = subject("choice", { autoDrain: false, pauseReason: "stopped" });
  await assert.rejects(
    sessionFlowHandlers.sendText(
      stopped.host,
      envelope("cmd-director-stopped", "fix CORE-2", { ...HOLD_QUEUE, inputProvenance: DIRECTOR_PROVENANCE }),
    ),
    /unattended sender refused/i,
  );

  const manual = subject("choice", { autoDrain: false, pauseReason: "manual" });
  await assert.rejects(
    sessionFlowHandlers.sendText(
      manual.host,
      envelope("cmd-director-manual", "fix CORE-2", { ...HOLD_QUEUE, inputProvenance: DIRECTOR_PROVENANCE }),
    ),
    /unattended sender refused/i,
  );
});

test("§9: a system/error hold keeps the §8 deliver-and-repair path for unattended senders", async () => {
  const s = subject("choice", { autoDrain: false, pauseOrigin: "system", pauseReason: "error" });

  await sessionFlowHandlers.sendText(
    s.host,
    envelope("cmd-director-repair", "repair the failed promotion", {
      ...HOLD_QUEUE,
      inputProvenance: DIRECTOR_PROVENANCE,
    }),
  );

  assert.equal(s.deliveries.length, 1, "an error-held queue is exactly the case the Director repairs");
});

test("§9: an unattended send proceeds when the durable fact says autoDrain is authorized", async () => {
  const s = subject("choice", { autoDrain: true });

  await sessionFlowHandlers.sendText(
    s.host,
    envelope("cmd-director-drain", "continue", { ...HOLD_QUEUE, inputProvenance: DIRECTOR_PROVENANCE }),
  );

  assert.equal(s.deliveries.length, 1, "a durable autoDrain=true outranks the stale projection");
});

test("§9: an unreadable or missing fact fails closed for unattended senders", async () => {
  const noFact = subject("choice", null);
  await assert.rejects(
    sessionFlowHandlers.sendText(
      noFact.host,
      envelope("cmd-director-nofact", "fix CORE-2", { ...HOLD_QUEUE, inputProvenance: DIRECTOR_PROVENANCE }),
    ),
    /unattended sender refused/i,
    "an unclear hold is never bulldozed by an unattended sender",
  );

  const emptyFact = subject("choice", { autoDrain: false });
  await assert.rejects(
    sessionFlowHandlers.sendText(
      emptyFact.host,
      envelope("cmd-director-emptyfact", "fix CORE-2", { ...HOLD_QUEUE, inputProvenance: DIRECTOR_PROVENANCE }),
    ),
    /unattended sender refused/i,
    "a pause fact without an origin is treated as an operator hold",
  );
});

test("§9: attended senders are never refused on an operator hold", async () => {
  const hold = { autoDrain: false, pauseOrigin: "user", pauseReason: "manual" };

  // The legacy sender declares no provenance at all.
  const legacy = subject("choice", hold);
  await sessionFlowHandlers.sendText(
    legacy.host,
    envelope("cmd-user-legacy", "keep going", HOLD_QUEUE),
  );
  assert.equal(legacy.deliveries.length, 1, "the operator's own confirmed keep is admitted");

  // The new UI declares its human authority.
  const declared = subject("choice", hold);
  await sessionFlowHandlers.sendText(
    declared.host,
    envelope("cmd-user-declared", "keep going", {
      ...HOLD_QUEUE,
      inputProvenance: { origin: "real_user", source: "operator_ingress", humanAuthored: true },
    }),
  );
  assert.equal(declared.deliveries.length, 1, "a real_user keep is the operator's choice");
});

test("§9: an import-provenance sender is unattended too", async () => {
  const s = subject("choice", { autoDrain: false, pauseOrigin: "user", pauseReason: "manual" });

  await assert.rejects(
    sessionFlowHandlers.sendText(
      s.host,
      envelope("cmd-import", "replayed input", {
        ...HOLD_QUEUE,
        inputProvenance: { origin: "import" },
      }),
    ),
    /unattended sender refused/i,
  );
});

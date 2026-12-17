// Run: node --import tsx --test test/zaicodeT826HeldQueueCause.test.ts
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  CoreErrorType,
  ModelErrorCode,
  ModelProtocolError,
  SessionEventType,
  createCoreError,
} from "@zcode/contracts";
import {
  zaicodeQueueFailureCondition,
  zaicodeQueueFailureRule,
  zaicodeTurnFailurePause,
} from "@zcode/shared/zaicode-queue-failure";
import { ErrorPayloadRole, withErrorPayloadRole } from "../src/errors/error-payload.js";
import {
  describeFailedTurnPause,
  holdQueueAfterFailedTurn,
  releaseQueueAfterAnsweredTurn,
} from "../src/runtime/methods/queue-state-persistence.js";
import { restorePersistedQueueAutoDrain } from "../src/runtime/methods/queue-state-restore.js";
import { setQueueAutoDrain } from "../src/runtime/methods/steering.js";

// T-826: the durable pause used to say only `unknown_error`, the name of the wrapper every failed turn gets.

const trace = { traceId: "trace-t826" } as never;

function runtime(options: { pending: number; entries?: unknown[] }) {
  const writes: any[] = [];
  const events: any[] = [];
  const self: any = {
    sessionId: "sess_t826",
    queueAutoDrain: true,
    queueExternalDrainActive: true,
    logger: { debug() {}, info() {}, warn() {} },
    rebuildProjection: async () => ({
      pendingSteerInputs: Array.from({ length: options.pending }, () => ({})),
    }),
    createEvent: (type: string, payload: unknown) => ({ type, payload }),
    appendEvent: async (event: unknown) => void events.push(event),
    sessionStore: {
      saveSessionEntry: async (entry: unknown) => void writes.push(entry),
      sessionEntries: async () => options.entries ?? [],
    },
  };
  return { self, writes, events };
}

function modelCreationFailed() {
  return createCoreError(CoreErrorType.UnknownError, "Model creation failed", {
    cause: new ModelProtocolError(
      ModelErrorCode.ProviderNotFound,
      'Provider "openai-3" is not in the provider list',
    ),
    context: withErrorPayloadRole(undefined, ErrorPayloadRole.Wrapper),
  });
}

test("the held queue remembers the root cause and its sentence, and a restart gives both back", async () => {
  const failed = runtime({ pending: 2 });
  await holdQueueAfterFailedTurn.call(
    failed.self,
    modelCreationFailed(),
    "Model creation failed",
    trace,
  );
  assert.equal(failed.self.queueAutoDrain, false);
  assert.equal(failed.writes.length, 1);
  assert.equal(failed.writes[0].data.pauseReasonCode, "provider_not_found");
  assert.match(failed.writes[0].data.pauseReasonDetail, /openai-3/);

  const restarted = runtime({ pending: 2, entries: [failed.writes[0]] });
  await restorePersistedQueueAutoDrain.call(restarted.self, trace);
  const restored = restarted.events.find((event) => event.payload?.autoDrain === false);
  assert.equal(restored.payload.pauseReasonCode, "provider_not_found");
  assert.match(restored.payload.pauseReasonDetail, /openai-3/);
});

test("a failed turn with nothing behind it holds nothing", async () => {
  const idle = runtime({ pending: 0 });
  await holdQueueAfterFailedTurn.call(
    idle.self,
    modelCreationFailed(),
    "Model creation failed",
    trace,
  );
  assert.equal(idle.self.queueAutoDrain, true);
  assert.equal(idle.writes.length, 0);
});

// A provider that refuses every request emptied a ten-message queue in under a minute: one message per failed turn.
function providerRefused() {
  return createCoreError(CoreErrorType.UnknownError, "Turn execution failed", {
    cause: new ModelProtocolError(
      ModelErrorCode.ProviderNotConfigured,
      "Provider authentication failed.",
    ),
    context: withErrorPayloadRole(undefined, ErrorPayloadRole.Wrapper),
  });
}

function answeringRuntime(options: { pending: number; entries?: unknown[] }) {
  const built = runtime(options);
  built.self.unansweredTurns = 0;
  built.self.setQueueAutoDrain = (input: any) => setQueueAutoDrain.call(built.self, input);
  return built;
}

const fail = (self: any, events: unknown[] = []) =>
  holdQueueAfterFailedTurn.call(
    self,
    providerRefused(),
    "Turn execution failed",
    trace,
    events as never,
  );

test("two turns in a row without any answer hold the rest of the queue for a condition, not for five seconds", async () => {
  const { self, writes } = answeringRuntime({ pending: 8 });
  await fail(self);
  assert.equal(writes.at(-1).data.pauseReasonCode, "provider_not_configured");
  assert.equal(zaicodeQueueFailureRule("provider_not_configured").class, "transient");
  await fail(self);
  assert.equal(writes.at(-1).data.pauseReasonCode, "turns_unanswered");
  assert.match(writes.at(-1).data.pauseReasonDetail, /authentication failed/);
  assert.equal(zaicodeQueueFailureRule("turns_unanswered").class, "wait_for_condition");
  assert.ok(zaicodeQueueFailureCondition("turns_unanswered")!.cooldownMs >= 10 * 60_000);
});

test("a turn the model answered before it failed is work, not an unanswered message", async () => {
  const { self, writes } = answeringRuntime({ pending: 8 });
  await fail(self);
  await fail(self, [{ type: SessionEventType.ModelComplete, payload: {} }]);
  assert.equal(self.unansweredTurns, 0);
  await fail(self);
  assert.equal(writes.at(-1).data.pauseReasonCode, "provider_not_configured");
});

test("the first answered turn lets the held queue go on, also after a restart", async () => {
  const before = answeringRuntime({ pending: 8 });
  await fail(before.self);
  await fail(before.self);
  const { self, writes, events } = answeringRuntime({
    pending: 8,
    entries: [before.writes.at(-1)],
  });
  await restorePersistedQueueAutoDrain.call(self, trace);
  assert.equal(self.unansweredTurns, 2, "a restart does not give two more messages away");
  await releaseQueueAfterAnsweredTurn.call(self, trace);
  assert.equal(self.queueAutoDrain, true);
  assert.equal(writes.at(-1).data.autoDrain, true);
  assert.equal(events.at(-1).payload.autoDrain, true);
});

test("an answered turn never lifts the operator's own pause", async () => {
  const { self } = answeringRuntime({ pending: 8 });
  await fail(self);
  await fail(self);
  await setQueueAutoDrain.call(self, {
    autoDrain: false,
    pauseOrigin: "user",
    pauseReason: "manual",
    traceContext: trace,
  });
  await releaseQueueAfterAnsweredTurn.call(self, trace);
  assert.equal(self.queueAutoDrain, false);
});

test("a wall that already waits keeps its own reason", () => {
  assert.equal(
    zaicodeTurnFailurePause({ type: "model_rate_limited" }, 5).reasonCode,
    "model_rate_limited",
  );
  assert.equal(
    zaicodeTurnFailurePause({ type: "permission_denied" }, 5).reasonCode,
    "permission_denied",
  );
});

// T-40 (live 2026-12-17, sess_51725644): after each failed delivery the promotion watch wrote its own system
// pause, and that write set the count back to zero. The limit was never reached and 23 messages went out in a row.
test("a system pause written between two failures does not start the count again, the operator's does", async () => {
  const { self, writes } = answeringRuntime({ pending: 8 });
  const pause = (pauseOrigin: "system" | "user") =>
    self.setQueueAutoDrain({
      autoDrain: false,
      pauseReason: "error",
      pauseOrigin,
      pauseReasonCode: "promotion_failed",
      traceContext: trace,
    });
  await fail(self);
  await pause("system");
  assert.equal(self.unansweredTurns, 1);
  await fail(self);
  assert.equal(writes.at(-1).data.pauseReasonCode, "turns_unanswered");
  await pause("user");
  assert.equal(self.unansweredTurns, 0);
});

test("whoever pauses after a failed turn gets the same named cause", () => {
  const cause = describeFailedTurnPause.call(
    { unansweredTurns: 1 },
    modelCreationFailed(),
    "Turn execution failed",
  );
  assert.equal(cause.reasonCode, "provider_not_found");
  assert.match(cause.detail ?? "", /openai-3/);
  assert.equal(
    describeFailedTurnPause.call({ unansweredTurns: 2 }, modelCreationFailed(), "x").reasonCode,
    "turns_unanswered",
  );
});

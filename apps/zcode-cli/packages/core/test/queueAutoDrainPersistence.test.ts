import assert from "node:assert/strict";
import test from "node:test";
import { SessionEventType } from "@zcode/contracts";
import { setQueueAutoDrain } from "../src/runtime/methods/steering.js";
import {
  SESSION_ENTRY_QUEUE_STATE,
  persistImplicitQueuePause,
} from "../src/runtime/methods/queue-state-persistence.js";
import { restorePersistedQueueAutoDrain } from "../src/runtime/methods/queue-state-restore.js";
import {
  FOREGROUND_ABORT_RELEASE_GRACE_MS,
  beginForegroundExecution,
  stopActiveForegroundExecution,
} from "../src/runtime/methods/runtime-command-queue.js";

// T-419 (SAIHANDOFF ZAICODE-cb33fd5e) TEST-13/TEST-14: a paused queue is a user
// decision, not process cache. `QueueAutoDrainChanged` lives only in the
// in-memory event log, so the pause used to evaporate on restart and the queue
// auto-drained against the user's explicit Stop. These cases pin the durable
// fact and its restore path.

const trace = { traceId: "trace-t419" } as any;

interface Harness {
  events: any[];
  writes: any[];
  runtime: any;
}

function harness(
  options: {
    entries?: any[];
    readFailure?: Error;
    writeFailure?: Error;
    runtimeState?: { autoDrain: boolean; externalDrainActive: boolean };
  } = {},
): Harness {
  const events: any[] = [];
  const writes: any[] = [];
  const runtime: any = {
    sessionId: "sess_t419",
    queueAutoDrain: options.runtimeState?.autoDrain ?? true,
    queueExternalDrainActive: options.runtimeState?.externalDrainActive ?? false,
    logger: { debug() {}, info() {}, warn() {} },
    sessionStore: {
      saveSessionEntry: async (entry: any) => {
        if (options.writeFailure) throw options.writeFailure;
        writes.push(entry);
      },
      sessionEntries: async () => {
        if (options.readFailure) throw options.readFailure;
        return options.entries ?? [];
      },
    },
    appendEvent: async (event: any) => {
      events.push(event);
    },
  };
  return { events, writes, runtime };
}

test("an explicit pause is durable before the command returns", async () => {
  const s = harness();

  await setQueueAutoDrain.call(s.runtime, {
    autoDrain: false,
    traceContext: trace,
    pauseReason: "manual",
    pauseOrigin: "user",
  });

  assert.equal(s.writes.length, 1, "pause must reach durable storage, not just memory");
  const entry = s.writes[0];
  assert.equal(entry.type, SESSION_ENTRY_QUEUE_STATE);
  assert.equal(entry.sessionID, "sess_t419", "queue state is per session");
  // session_entry.id 是全局主键；固定 id 会让第二个会话的 pause 把第一行搬走，
  // 全库只剩最后一个会话可枚举。id 必须带 sessionId。
  assert.equal(entry.id, "v4_queue_state:sess_t419", "the entry id is scoped to the session");
  assert.equal(entry.data.autoDrain, false);
  assert.equal(entry.data.pauseReason, "manual");
  assert.equal(entry.data.pauseOrigin, "user");
  assert.equal(s.runtime.queueAutoDrain, false);
  assert.equal(s.runtime.queueExternalDrainActive, false);
  assert.equal(s.events.length, 1);
  assert.equal(s.events[0].type, SessionEventType.QueueAutoDrainChanged);
  assert.equal(s.events[0].payload.autoDrain, false);
});

test("a pause that cannot be persisted is refused, not ACKed", async () => {
  const s = harness({ writeFailure: new Error("db locked") });

  await assert.rejects(
    setQueueAutoDrain.call(s.runtime, {
      autoDrain: false,
      traceContext: trace,
      pauseReason: "manual",
      pauseOrigin: "user",
    }),
    /db locked/,
  );

  assert.equal(s.runtime.queueAutoDrain, true, "runtime must not claim a pause it cannot keep");
  assert.equal(s.events.length, 0, "no event may advertise a state that will vanish on restart");
});

test("resume restores a paused queue as paused, with a visible pause reason", async () => {
  const s = harness({
    entries: [
      {
        id: "v4_queue_state",
        sessionID: "sess_t419",
        type: SESSION_ENTRY_QUEUE_STATE,
        data: { autoDrain: false, pauseReason: "manual", pauseOrigin: "user" },
      },
    ],
  });

  const paused = await restorePersistedQueueAutoDrain.call(s.runtime, trace);

  assert.equal(paused, true);
  assert.equal(s.runtime.queueAutoDrain, false, "a user pause must survive the restart");
  assert.equal(s.runtime.queueExternalDrainActive, false);
  assert.equal(s.events.length, 1);
  assert.equal(s.events[0].type, SessionEventType.QueueAutoDrainChanged);
  assert.equal(s.events[0].payload.autoDrain, false);
  assert.equal(s.events[0].payload.pauseReason, "manual");
  assert.equal(s.events[0].payload.pauseOrigin, "user");
});

test("a session that was never paused keeps the default auto-drain", async () => {
  const s = harness();

  const paused = await restorePersistedQueueAutoDrain.call(s.runtime, trace);

  assert.equal(paused, false);
  assert.equal(s.runtime.queueAutoDrain, true);
  assert.deepEqual(s.events, [], "default state needs no event");
});

test("a stored running queue restores as running without an extra event", async () => {
  const s = harness({ entries: [{ id: "v4_queue_state:sess_t419", data: { autoDrain: true } }] });

  const paused = await restorePersistedQueueAutoDrain.call(s.runtime, trace);

  assert.equal(paused, false);
  assert.equal(s.runtime.queueAutoDrain, true);
  assert.deepEqual(s.events, []);
});

test("an unreadable pause fact degrades to paused, never to auto-execute", async () => {
  const s = harness({ readFailure: new Error("database is locked") });

  const paused = await restorePersistedQueueAutoDrain.call(s.runtime, trace);

  assert.equal(paused, true, "unreadable does not mean 'never paused'");
  assert.equal(s.runtime.queueAutoDrain, false);
  assert.equal(s.events.length, 1);
  assert.equal(s.events[0].payload.autoDrain, false);
  assert.equal(s.events[0].payload.pauseReason, "system_error");
});

test("malformed durable data is not read as a running queue", async () => {
  const s = harness({ entries: [{ id: "v4_queue_state:sess_t419", data: { autoDrain: "no" } }] });

  const paused = await restorePersistedQueueAutoDrain.call(s.runtime, trace);

  assert.equal(paused, false, "no valid fact = never explicitly paused");
  assert.equal(s.runtime.queueAutoDrain, true);
  assert.deepEqual(s.events, []);
});

test("an implicit pause persists best-effort and never fails the Stop", async () => {
  const failing = harness({ writeFailure: new Error("disk full") });
  await persistImplicitQueuePause.call(failing.runtime, trace);
  assert.equal(failing.writes.length, 0);

  const ok = harness();
  await persistImplicitQueuePause.call(ok.runtime, trace);
  assert.equal(ok.writes.length, 1);
  assert.equal(ok.writes[0].data.autoDrain, false);
  assert.equal(ok.writes[0].data.pauseOrigin, "system");
});

test("T-592: a runtime cancellation names its reason in the durable pause", async () => {
  const ok = harness();
  await persistImplicitQueuePause.call(ok.runtime, trace, { reasonCode: "turn_cancelled" });
  assert.equal(ok.writes.length, 1);
  assert.equal(ok.writes[0].data.pauseReasonCode, "turn_cancelled");
});

test("T-592: an operator Stop is never overwritten by the turn catch", async () => {
  const ok = harness();
  await persistImplicitQueuePause.call(ok.runtime, trace, {
    operatorStopped: true,
    reasonCode: "turn_cancelled",
  });
  assert.equal(ok.writes.length, 0, "the stop handler's operator_stopped fact stays authoritative");
});

test("T-592: the operator Stop flag survives on the foreground execution", () => {
  const controller = new AbortController();
  const state = {
    controller,
    disposeParentAbort: () => undefined,
    foregroundExecutionId: "fg-1",
    preserveQueueAutoDrainOnCancel: false,
    operatorStopped: false,
  };
  const runtime: any = { activeForegroundExecution: state };
  const result = stopActiveForegroundExecution.call(runtime, {
    operatorStop: true,
    reason: "v4 session stopped",
  });
  assert.equal(result.kind, "stopped");
  assert.equal(state.operatorStopped, true);
  assert.equal(controller.signal.aborted, true);
});

test("T-776: an operator Stop that only cancels the response preserves the queue gate", () => {
  const controller = new AbortController();
  const state = {
    controller,
    disposeParentAbort: () => undefined,
    foregroundExecutionId: "fg-1",
    preserveQueueAutoDrainOnCancel: false,
    operatorStopped: false,
  };
  const runtime: any = { activeForegroundExecution: state };
  const result = stopActiveForegroundExecution.call(runtime, {
    operatorStop: true,
    preserveQueueAutoDrainOnCancel: true,
    reason: "v4 session stopped",
  });
  assert.equal(result.kind, "stopped");
  assert.equal(state.preserveQueueAutoDrainOnCancel, true, "TurnComplete(cancelled) must keep autoDrain");
  assert.equal(state.operatorStopped, true);
});

// SAIHANDOFF MODE-2-3 D4: the automatic pause after an ordinary failed turn
// must carry the typed failure cause, not only "the response failed".

test("T645: an implicit error pause keeps the typed failure reason", async () => {
  const s = harness();
  await persistImplicitQueuePause.call(s.runtime, trace, { reasonCode: "TurnToolFailed" });
  assert.equal(s.writes.length, 1);
  const entry = s.writes[0];
  assert.equal(entry.data.autoDrain, false);
  assert.equal(entry.data.pauseReason, "system_error");
  assert.equal(entry.data.pauseOrigin, "system");
  assert.equal(entry.data.pauseReasonCode, "TurnToolFailed", "the cause survives for recovery");
});

test("T645: an operator Stop fact is never overwritten by the implicit pause", async () => {
  const s = harness();
  await persistImplicitQueuePause.call(s.runtime, trace, { operatorStopped: true });
  assert.equal(s.writes.length, 0, "the operator's own write is the only authority");
});

test("T-780: an aborted foreground execution releases its authority after the grace period", async () => {
  const runtime: any = {
    activeForegroundExecution: undefined,
    sessionId: "sess-t780",
    logger: undefined,
  };
  const state = beginForegroundExecution.call(runtime, {
    id: "fg-t780",
    mode: "prompt",
    options: {},
  } as any);
  assert.equal(runtime.activeForegroundExecution, state);
  stopActiveForegroundExecution.call(runtime, {
    reason: "v4 sendQueuedNow preempts active turn",
  });
  assert.equal(state.controller.signal.aborted, true);
  await new Promise((resolve) =>
    setTimeout(resolve, FOREGROUND_ABORT_RELEASE_GRACE_MS + 50),
  );
  assert.equal(
    runtime.activeForegroundExecution,
    undefined,
    "a handler that ignores its abort cannot hold foreground authority forever",
  );
});

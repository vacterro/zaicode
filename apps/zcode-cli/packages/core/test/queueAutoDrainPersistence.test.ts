import assert from "node:assert/strict";
import test from "node:test";
import { SessionEventType } from "@zcode/contracts";
import { setQueueAutoDrain } from "../src/runtime/methods/steering.js";
import {
  SESSION_ENTRY_QUEUE_STATE,
  persistImplicitQueuePause,
} from "../src/runtime/methods/queue-state-persistence.js";
import { restorePersistedQueueAutoDrain } from "../src/runtime/methods/queue-state-restore.js";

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
  const s = harness({ entries: [{ id: "v4_queue_state", data: { autoDrain: true } }] });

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
  const s = harness({ entries: [{ id: "v4_queue_state", data: { autoDrain: "no" } }] });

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

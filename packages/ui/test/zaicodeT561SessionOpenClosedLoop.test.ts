// T-561 (SAIHANDOFF 2026-11-18 MODE 2 / NIGHT SHIFT): a session switch that never
// paints is not a rendering defect to be timed — it is a lifecycle hole.
//
// Two holes are pinned here, both with a proven user-visible form:
//
// 1. A subscription can be accepted (ACK) and then stay completely silent: no
//    initial frame, no deltas, no fault. Every existing recovery path is driven
//    by an arriving frame or fault, so a silent channel had no observation point
//    at all: the store stayed status="live" with snapshot=null forever, which is
//    exactly the "switched to an existing session, waited 2-3 minutes, nothing
//    appeared" report. The watchdog must turn that silence into bounded recovery,
//    and the recovery must terminate instead of spinning.
// 2. The click registry dropped every open longer than 120s at read time, so the
//    slowest opens — the ones the complaint is about — disappeared from
//    telemetry precisely when they finally completed.
import assert from "node:assert/strict";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { ConversationTopicPublisher } from "../../../apps/zcode-cli/packages/bootstrap/src/zcode-protocol-v4/conversation-topic-publisher.js";
import {
  ConversationProjectionStore,
  shouldDisarmInitialFrameSilence,
} from "../src/v4/conversationProjectionStore.js";
import {
  resolveConversationOpenStage,
  SessionConversationLoadingPanel,
} from "../src/v4/SessionConversationLoadingPanel.js";
import { SubscriptionDiagnostics } from "../src/v4/subscriptionDiagnostics.js";
import { ZCodeIntlProvider } from "../src/i18n/IntlProvider.js";
import {
  clearSessionClick,
  getSessionClickAttempt,
  getSessionClickStartedAt,
  recordSessionClick,
} from "../src/lib/sessionOpenArmsTelemetry.js";
import type { ConversationTransport } from "@zcode/shared";

const SESSION_ID = "sess_7a41c9f2-1f0a-4a63-9c1e-5a2f0d7e9b31";
const TOPIC = `conversation/${SESSION_ID}`;
const SUBSCRIPTION_ID = "sub-t561-1";

interface ResyncCall {
  subscriptionId: string;
  forceSnapshot: boolean;
  base: unknown;
}

interface SilentTransport extends ConversationTransport {
  readonly resyncCalls: ResyncCall[];
  readonly subscribeCalls: number;
}

/**
 * A host that accepts the subscription and then never delivers anything: no
 * initial frame, no delta, no fault. This is the shape the report describes and
 * the shape none of the frame-driven recovery paths can see.
 */
function createSilentTransport(): SilentTransport {
  const resyncCalls: ResyncCall[] = [];
  let subscribeCalls = 0;
  return {
    subscribe: async () => {
      subscribeCalls += 1;
      return {
        ack: {
          subscriptionId: SUBSCRIPTION_ID,
          mode: "snapshot",
          logEpoch: "epoch-t561",
          openTiming: { version: 1 },
        },
      };
    },
    activate: () => {},
    resync: async (request: { subscriptionId: string; base?: unknown; forceSnapshot?: boolean }) => {
      resyncCalls.push({
        subscriptionId: request.subscriptionId,
        forceSnapshot: request.forceSnapshot === true,
        base: request.base ?? null,
      });
      return {
        ack: {
          subscriptionId: request.subscriptionId,
          mode: "snapshot",
          logEpoch: "epoch-t561",
        },
      };
    },
    unsubscribe: async () => {},
    sendCommand: async (envelope: { commandId: string }) => ({
      status: "accepted",
      commandId: envelope.commandId,
    }),
    onFrame: () => () => {},
    attachmentPut: async () => ({ attachmentId: "att-1" }),
    attachmentRead: async () => new Uint8Array(),
    attachmentReadRange: async () => new Uint8Array(),
    fileChanges: async () => ({ changes: [] }),
    fileRewindPreview: async () => ({ patches: [] }),
    workflowRunEvents: async () => ({ events: [], totalCount: 0 }),
    workflowRuns: async () => ({ runs: [] }),
    workflowRunArtifacts: async () => ({ artifacts: [] }),
    workflowRunArtifactData: async () => ({ entries: [] }),
    workflowRunArtifactRead: async () => ({ chunk: new Uint8Array(), eof: true }),
    workflowRunWorkspace: async () => ({ nodes: [] }),
    workflowRunNodeResult: async () => ({ result: "" }),
    onRuntimeRestart: () => () => {},
    onAssemblyFault: () => () => {},
    get resyncCalls() {
      return resyncCalls;
    },
    get subscribeCalls() {
      return subscribeCalls;
    },
  } as unknown as SilentTransport;
}

/** Flush the async chains of connect()/recovery without letting real time pass. */
async function flushAsyncChain(rounds = 8): Promise<void> {
  for (let i = 0; i < rounds; i += 1) {
    await new Promise((resolve) => setImmediate(resolve));
  }
}

function makeInitialSnapshotFrame(): any {
  const publisher = new ConversationTopicPublisher(SESSION_ID, "epoch-t561", {
    now: () => 1763500000000,
  });
  const frame = publisher.subscribe({ connectionId: "conn-t561" }).frame as any;
  frame.topic = TOPIC;
  frame.subscriptionId = SUBSCRIPTION_ID;
  frame.fromSeq = 0;
  frame.toSeq = 1;
  frame.sentAt = 1763500000100;
  return frame;
}

test("T-561 A: ACK without any frame is not a successful open — the watchdog drives bounded recovery", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const transport = createSilentTransport();
  const store = new ConversationProjectionStore(TOPIC, transport);

  await store.connect();
  await flushAsyncChain();

  const afterAck = store.getState();
  // ACK alone puts the store in "live" with no projection: the pane derives its
  // loading surface from exactly this pair, which used to be a blank pane.
  assert.equal(afterAck.status, "live");
  assert.equal(afterAck.snapshot, null);
  assert.equal(
    resolveConversationOpenStage({
      status: afterAck.status,
      hasSnapshot: afterAck.snapshot !== null,
      recoveryAttempts: 0,
    }),
    "waitingInitialSnapshot",
  );

  // Inside the grace window silence is tolerated: a heavy history assembly is legit.
  t.mock.timers.tick(5_000);
  await flushAsyncChain();
  assert.equal(transport.resyncCalls.length, 0, "no recovery may run inside the grace window");

  // Past it, silence becomes an observed fault and enters the existing recovery chain.
  t.mock.timers.tick(6_000);
  await flushAsyncChain();
  assert.equal(transport.resyncCalls.length, 1, "a silent channel must request exactly one resync");
  assert.equal(transport.resyncCalls[0]!.forceSnapshot, true, "recovery must ask for a full snapshot");

  const diagnostics = store.getSubscriptionDiagnostics();
  assert.equal(diagnostics.reasonCode, "fault.subscription.initialFrameSilence");
  assert.equal(diagnostics.faultCategory, "transport");
  assert.equal(
    resolveConversationOpenStage({
      status: store.getState().status,
      hasSnapshot: store.getState().snapshot !== null,
      recoveryAttempts: diagnostics.recoveryAttempts,
    }),
    "recovering",
  );

  await store.close();
  t.mock.timers.reset();
});

test("T-561 B: permanent silence ends in a visible terminal error, never endless loading", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const transport = createSilentTransport();
  const store = new ConversationProjectionStore(TOPIC, transport);

  await store.connect();
  await flushAsyncChain();
  t.mock.timers.tick(11_000);
  await flushAsyncChain();
  const resyncsAfterFirstWatchdog = transport.resyncCalls.length;
  assert.ok(resyncsAfterFirstWatchdog >= 1);

  // Let every recovery deadline and reconnect backoff expire, many times over.
  for (let round = 0; round < 12; round += 1) {
    t.mock.timers.tick(31_000);
    await flushAsyncChain();
  }

  const state = store.getState();
  assert.equal(
    state.status,
    "error",
    "a permanently silent channel must end in a visible error, not endless loading",
  );
  assert.ok(state.lastError, "the terminal state must carry an actionable reason");
  assert.ok(
    transport.subscribeCalls <= 4,
    `recovery must stay bounded by RECOVERY_RECONNECT_ATTEMPT_LIMIT, observed ${transport.subscribeCalls} subscribes`,
  );
  assert.ok(
    transport.resyncCalls.length - resyncsAfterFirstWatchdog < 12,
    "resync must not become an unbounded retry loop",
  );

  await store.close();
  t.mock.timers.reset();
});

test("T-561 C: one real frame disarms the watchdog — a slow but healthy open is not punished", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const transport = createSilentTransport();
  const store = new ConversationProjectionStore(TOPIC, transport);

  await store.connect();
  await flushAsyncChain();
  store.handleFrame(makeInitialSnapshotFrame(), { deliveryKind: "initial" });
  await flushAsyncChain();

  assert.equal(store.getState().snapshot?.sessionId, SESSION_ID);
  t.mock.timers.tick(60_000);
  await flushAsyncChain();
  assert.equal(
    transport.resyncCalls.length,
    0,
    "a landed initial snapshot must disarm the watchdog",
  );

  await store.close();
  t.mock.timers.reset();
});

test("T-561 D: a 180s open keeps its click timing (the 120s cutoff no longer discards it)", () => {
  const originalNow = performance.now;
  let clock = 1_000;
  performance.now = () => clock;

  try {
    recordSessionClick("sess-t561-long-open");
    clock += 180_000;
    assert.equal(
      getSessionClickStartedAt("sess-t561-long-open"),
      1_000,
      "a 180s open must still resolve its click origin, otherwise the slowest opens vanish from telemetry",
    );
    clearSessionClick("sess-t561-long-open");
    assert.equal(getSessionClickStartedAt("sess-t561-long-open"), undefined);
  } finally {
    performance.now = originalNow;
  }
});

test("T-561 E: the click registry stays bounded and keeps the newest navigation attempt", () => {
  const originalNow = performance.now;
  let clock = 5_000;
  performance.now = () => clock;

  try {
    for (let i = 0; i < 100; i += 1) {
      clock += 1;
      recordSessionClick(`sess-t561-cap-${i}`);
    }
    assert.equal(
      getSessionClickStartedAt("sess-t561-cap-0"),
      undefined,
      "the oldest attempt must be evicted so the registry cannot grow without bound",
    );
    assert.equal(
      getSessionClickStartedAt("sess-t561-cap-99"),
      5_000 + 100,
      "the newest attempt must survive eviction",
    );

    // A repeated click on the same session is a NEW navigation attempt: the later
    // click owns the measurement, the earlier one must not leak into it.
    clock += 500;
    recordSessionClick("sess-t561-cap-99");
    assert.equal(getSessionClickStartedAt("sess-t561-cap-99"), 5_600);

    // Retention bounds memory, it never bounds observation: 29 minutes later the
    // attempt is still measurable.
    clock += 29 * 60_000;
    assert.equal(getSessionClickStartedAt("sess-t561-cap-99"), 5_600);
  } finally {
    performance.now = originalNow;
    for (let i = 0; i < 100; i += 1) clearSessionClick(`sess-t561-cap-${i}`);
  }
});

test("T-561 F: the selected session renders a truthful loading surface instead of a blank pane", () => {
  const diagnostics = new SubscriptionDiagnostics(TOPIC);
  // Pin the catalog so the assertion reads the shipped copy, not the host locale.
  const enProvider = { initialLocale: "en-US" as const };
  const fresh = renderToStaticMarkup(
    createElement(
      ZCodeIntlProvider,
      enProvider,
      createElement(SessionConversationLoadingPanel, {
        stage: "waitingInitialSnapshot",
        startedAt: performance.now(),
        onReconnect: () => {},
        diagnostics,
      }),
    ),
  );
  assert.match(fresh, /v4-session-open-loading/, "a session with no projection must never be blank");
  assert.match(fresh, /data-v4-open-stage="waitingInitialSnapshot"/);
  assert.ok(
    fresh.includes("Waiting for the initial snapshot"),
    "the stage text must name the real stage, not a generic spinner",
  );
  assert.ok(
    !fresh.includes("Copy diagnostics"),
    "a sub-10s open must not offer recovery actions it does not need",
  );

  const slow = renderToStaticMarkup(
    createElement(
      ZCodeIntlProvider,
      enProvider,
      createElement(SessionConversationLoadingPanel, {
        stage: "recovering",
        startedAt: performance.now() - 15_000,
        onReconnect: () => {},
        diagnostics,
      }),
    ),
  );
  assert.match(slow, /data-v4-open-slow="true"/);
  assert.ok(
    slow.includes("History is taking longer than expected."),
    "a slow open must say so instead of looking like a normal load",
  );
  assert.ok(slow.includes("Reconnecting to session"), "the recovering stage must be named");
  assert.match(
    slow,
    /v4-session-open-copy-diagnostics/,
    "slow opens must expose a copyable diagnostic reference",
  );
});

test("T-561 G: open stage resolves from the actual store facts", () => {
  assert.equal(
    resolveConversationOpenStage({ status: "connecting", hasSnapshot: false, recoveryAttempts: 0 }),
    "connecting",
  );
  assert.equal(
    resolveConversationOpenStage({ status: "live", hasSnapshot: false, recoveryAttempts: 0 }),
    "waitingInitialSnapshot",
  );
  assert.equal(
    resolveConversationOpenStage({ status: "live", hasSnapshot: false, recoveryAttempts: 2 }),
    "recovering",
  );
  assert.equal(
    resolveConversationOpenStage({ status: "live", hasSnapshot: true, recoveryAttempts: 0 }),
    "connecting",
  );
});

// T-561 S3 (handoff §4): the silence watchdog used to be disarmed by ANY logical
// frame of the current subscription, including frames that carry no projection
// progress — a delta without an applied base, or an online straggler of the
// previous generation. Those frames are not evidence that the conversation is
// usable, so they must not postpone the one deadline that reports a blank pane.
test("T-561 S3: only a frame that carries projection progress disarms the silence watchdog", () => {
  // 旧实现把任何 current-subscription logical frame 当作「通道活着」并清除看门狗。
  // 没有 applied base 的 delta、以及 recovery reservation 之后的 online straggler 同样
  // 到达，它们不证明会话可用——让它们解除看门狗，等于让一次永久空白被无关事件无限延后。
  assert.equal(
    shouldDisarmInitialFrameSilence("deltas", "online", false),
    false,
    "a delta without an applied base is not projection progress",
  );
  assert.equal(shouldDisarmInitialFrameSilence("snapshot", "online", false), true);
  assert.equal(shouldDisarmInitialFrameSilence("deltas", "recovery", false), true);
  assert.equal(
    shouldDisarmInitialFrameSilence("deltas", "online", true),
    true,
    "a delta that continues an applied base is real progress",
  );
});

// T-561 S1 (handoff §4): rapid A -> B -> A navigation replaced the click
// timestamp, so the attempts were indistinguishable in telemetry.
test("T-561 S1: repeated clicks for one session are counted as separate attempts", () => {
  const sessionId = "sess_t561_attempts";
  recordSessionClick(sessionId);
  assert.equal(getSessionClickAttempt(sessionId), 1);
  recordSessionClick(sessionId);
  recordSessionClick(sessionId);
  assert.equal(getSessionClickAttempt(sessionId), 3, "every navigation attempt is counted");
  clearSessionClick(sessionId);
  assert.equal(getSessionClickAttempt(sessionId), undefined, "a finished open stops counting");
});

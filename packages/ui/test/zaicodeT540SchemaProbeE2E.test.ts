// T-540: proof that the dual-gated test-only producer seam drives the REAL
// barrier/decoder/strict-assembler/store path — not a fabricated renderer event.
// RED = exact sanitized schema path on an incompatible logical frame; GREEN =
// same-wire compatible recovery after a runtime generation change; bounded
// reconnects (exactly one per generation) and no duplicated projection effects.
import assert from "node:assert/strict";
import test from "node:test";
import {
  encodeTopicWireFrames,
  PROTOCOL_V4_LIMITS,
  V4_WIRE_PROTOCOL_VERSION,
} from "@zcode/shared/zcode-protocol-v4";
import { ConversationTopicPublisher } from "../../../apps/zcode-cli/packages/bootstrap/src/zcode-protocol-v4/conversation-topic-publisher.js";
import { ConversationProjectionStore } from "../src/v4/conversationProjectionStore.js";
import { createAgentConversationTransport } from "../src/v4/agentConversationTransport.js";

const SESSION = "sess_t540_e2e";
const TOPIC = `conversation/${SESSION}`;
type Service = Parameters<typeof createAgentConversationTransport>[0];

interface Harness {
  readonly transport: ReturnType<typeof createAgentConversationTransport>;
  readonly store: ConversationProjectionStore;
  subscribeCalls(): number;
  /** Deliver the Host's own initial snapshot frame through the real frame callback. */
  deliverInitial(): void;
  readonly snapshot: () => unknown;
  close(): Promise<void>;
}

function harness(): Harness {
  const publisher = new ConversationTopicPublisher(SESSION, "epoch-t540", {
    now: () => 1731500000000,
  });
  let subscribeCalls = 0;
  let latestWires: any[] = [];
  let frameCallback: ((wire: any) => void) | null = null;
  let subscriptionId = "";

  const service = {
    helloConversationV4: async () => ({
      kind: "hello",
      protocolVersion: V4_WIRE_PROTOCOL_VERSION,
      connectionId: "host-t540",
      clientMode: "desktop-continuous",
      deliveryProfile: "continuous",
      serverTime: 1731500000000,
      capabilities: {
        nativeDialogs: false,
        localTerminal: false,
        binaryFrames: false,
        compression: "none",
      },
      auth: {},
    }),
    initializeConversationV4: async () => {},
    subscribeConversationV4: async () => {
      subscribeCalls += 1;
      const result = publisher.subscribeReserved({ connectionId: `conn-t540-${subscribeCalls}` });
      subscriptionId = result.ack.subscriptionId;
      const reservation = result.reservation!;
      latestWires = encodeTopicWireFrames(reservation.frame, {
        deliveryKind: reservation.deliveryKind,
        topic: reservation.frame.topic,
        subscriptionId: reservation.frame.subscriptionId,
        logicalFrameId: reservation.logicalFrameId,
        logicalFrameOrdinal: reservation.logicalFrameOrdinal,
        maxPhysicalFrameBytes: PROTOCOL_V4_LIMITS.maxFrameBytes,
        maxAssemblyBytes: PROTOCOL_V4_LIMITS.logicalFrameAssemblyMaxBytes,
        measurePhysicalFrameBytes: (wire) => JSON.stringify(wire).length,
      });
      reservation.commit();
      return { ack: result.ack };
    },
    resyncConversationV4: async () => ({ ack: { subscriptionId, mode: "snapshot" } }),
    unsubscribeConversationV4: async () => {},
    onAgentRuntimeLifecycle: () => ({ dispose() {} }),
    onAgentRuntimeRestarted: () => ({ dispose() {} }),
    onDynamicConversationFrame: () => (callback: (frame: any) => void) => {
      frameCallback = callback;
      return { dispose() {} };
    },
    onDynamicLocalTtftFacts: () => () => ({ dispose() {} }),
  } as unknown as Service;

  const transport = createAgentConversationTransport(service, {
    workspacePath: "/t540",
    workspaceIdentity: "host/t540",
  });
  const store = new ConversationProjectionStore(TOPIC, transport);
  const offFrame = transport.onFrame((frame, context) => store.handleFrame(frame, context));

  return {
    transport,
    store,
    subscribeCalls: () => subscribeCalls,
    deliverInitial() {
      assert.ok(frameCallback, "real onDynamicConversationFrame callback must be installed");
      assert.ok(latestWires.length, "subscribe must have produced Host initial wire frames");
      for (const wire of latestWires) frameCallback!(wire);
    },
    snapshot: () => store.getState().snapshot,
    async close() {
      offFrame();
      await store.close();
    },
  };
}

async function settle(): Promise<void> {
  for (let index = 0; index < 6; index += 1) await Promise.resolve();
  await new Promise((resolve) => setTimeout(resolve, 0));
}

test("T-540: incompatible probe fails through the real assembler with the exact sanitized schema path", async () => {
  const h = harness();
  try {
    await h.store.connect();
    h.deliverInitial();
    assert.equal(h.store.getState().status, "live");
    const snapshot = h.snapshot() as any;
    assert.ok(snapshot, "the real Host snapshot must be applied before probing");
    const subscriptionId = h.store.getState().subscriptionId!;

    h.transport.emitSchemaProbe!({
      topic: TOPIC,
      subscriptionId,
      mode: "incompatible",
      snapshot,
    });

    assert.equal(h.store.getState().status, "error");
    assert.equal(
      h.store.getRecoveryTerminalReason(),
      "proto.frameAssemblyInvalidPayload",
    );
    const issue = h.store.getSubscriptionDiagnostics().firstFailure?.schemaIssue ?? "";
    assert.match(
      String(issue),
      /code=unrecognized_keys path=payload\.snapshot\.control\.lastError\.attribution keys=leakedProducerField/u,
    );
  } finally {
    await h.close();
  }
});

test("T-540: a faulted generation never self-retries; generation change gives exactly one bounded reconnect", async () => {
  const h = harness();
  try {
    await h.store.connect();
    h.deliverInitial();
    const snapshot = h.snapshot() as any;
    const subscriptionId = h.store.getState().subscriptionId!;

    h.transport.emitSchemaProbe!({ topic: TOPIC, subscriptionId, mode: "incompatible", snapshot });
    assert.equal(h.subscribeCalls(), 1);
    // Repeated forced reconnects inside the same generation are suppressed.
    await h.store.connect({ forceSnapshot: true });
    await h.store.connect({ forceSnapshot: true });
    assert.equal(h.subscribeCalls(), 1, "no reconnect storm inside a faulted generation");

    // Same physical wire, new runtime generation: exactly one bounded attempt.
    h.transport.emitSchemaProbe!({ topic: TOPIC, subscriptionId, mode: "restart", snapshot });
    await settle();
    assert.equal(h.subscribeCalls(), 2, "one reconnect per new generation");
    assert.equal(h.store.getState().status, "live");
    assert.equal(h.store.getRecoveryTerminalReason(), null);

    // Compatible probe on the new generation is accepted as authoritative recovery.
    const newSub = h.store.getState().subscriptionId!;
    const newSnapshot = h.snapshot() as any;
    h.deliverInitial();
    h.transport.emitSchemaProbe!({ topic: TOPIC, subscriptionId: newSub, mode: "compatible", snapshot: newSnapshot });
    assert.equal(h.store.getState().status, "live", "compatible same-wire frame heals the route");
    assert.equal(h.store.getRecoveryTerminalReason(), null);
    assert.equal(h.subscribeCalls(), 2, "a healed route must not trigger further reconnects");
  } finally {
    await h.close();
  }
});

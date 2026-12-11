// T-535 P0: deterministic logical-schema terminal state must not be a permanent stop.
//
// Reported incident: `proto.frameAssemblyInvalidPayload / Logical frame failed strict
// schema validation / Connection to agent lost` left the session terminal forever, even
// after the runtime was replaced. Root cause: `runtimeFingerprint` was the literal
// `v4:wire=3`, which is equal across every build that shares the physical wire version, so
// every reconnect (runtime restart, compatible deployment, manual Reconnect) was suppressed
// with no subscription attempted and no observable outcome.
//
// These cases are the acceptance contract: fail-closed stays, storm control stays, and a
// genuinely new runtime generation gets exactly one bounded, observable attempt.
import assert from "node:assert/strict";
import test from "node:test";
import {
  conversationTopicFrameSchema,
  formatV4RuntimeFingerprint,
  subscribeAckSchema,
  TopicWireFrameAssembler,
  V4_LOGICAL_SCHEMA_COMPATIBILITY,
  V4_WIRE_PROTOCOL_VERSION,
} from "@zcode/shared/zcode-protocol-v4";
import { ConversationTopicPublisher } from "../../../apps/zcode-cli/packages/bootstrap/src/zcode-protocol-v4/conversation-topic-publisher.js";
import { ConversationProjectionStore } from "../src/v4/conversationProjectionStore.js";
import { createAgentConversationTransport } from "../src/v4/agentConversationTransport.js";

const SESSION = "sess_t535_4f1c9a2b";

function crc32WireBytes(bytes: Uint8Array): string {
  let crc = 0xffffffff;
  for (const byte of bytes) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit += 1) {
      crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
    }
  }
  return ((crc ^ 0xffffffff) >>> 0).toString(16).padStart(8, "0");
}

function snapshotFrame(topic: string, subscriptionId: string) {
  const publisher = new ConversationTopicPublisher(SESSION, "epoch-t535", {
    now: () => 1731500000000,
  });
  const frame = publisher.subscribe({ connectionId: "conn-t535" }).frame as any;
  frame.topic = topic;
  frame.subscriptionId = subscriptionId;
  frame.fromSeq = 0;
  frame.toSeq = 1;
  frame.sentAt = 1731500000123;
  return frame;
}

function fragmentWires(frame: unknown) {
  const bytes = new TextEncoder().encode(JSON.stringify(frame));
  const checksum = crc32WireBytes(bytes);
  const splitAt = Math.max(1, Math.floor(bytes.length / 2));
  const parts = [bytes.slice(0, splitAt), bytes.slice(splitAt)];
  return {
    bytes,
    wires: parts.map((part, fragmentIndex) => ({
      wireVersion: V4_WIRE_PROTOCOL_VERSION,
      kind: "fragment" as const,
      deliveryKind: "initial" as const,
      logicalFrameId: "lf-t535-1",
      logicalFrameOrdinal: 1,
      topic: (frame as any).topic,
      subscriptionId: (frame as any).subscriptionId,
      fragmentIndex,
      fragmentCount: parts.length,
      logicalBytes: bytes.byteLength,
      checksum: { algorithm: "crc32" as const, value: checksum },
      dataBase64: Buffer.from(part).toString("base64"),
    })),
  };
}

test("T-535 / 1: an incompatible fragmented frame names the exact field path", () => {
  const topic = `conversation/${SESSION}`;
  const frame = snapshotFrame(topic, "sub-t535-red");
  // A producer that added a field the consumer's strict nested schema does not know.
  // errorAttributionSchema is (correctly) strict: this is the producer/consumer drift
  // shape, not a malformed envelope.
  frame.payload.snapshot.control.lastError = {
    code: "stream_error",
    message: "Model stream terminated unexpectedly",
    recoverable: true,
    at: 1731500000123,
    source: "provider",
    attribution: { leakedProducerField: "red" },
  };

  const assembler = new TopicWireFrameAssembler(conversationTopicFrameSchema);
  const { wires } = fragmentWires(frame);
  const events = [...assembler.accept(wires[0]!), ...assembler.accept(wires[1]!)];

  assert.equal(events.length, 1);
  assert.equal(events[0]?.kind, "fault");
  if (events[0]?.kind !== "fault") return;
  assert.equal(events[0].fault.reasonCode, "proto.frameAssemblyInvalidPayload");
  assert.match(
    String(events[0].fault.schemaIssue),
    /code=unrecognized_keys path=payload\.snapshot\.control\.lastError\.attribution keys=leakedProducerField/u,
  );
  assert.equal(events[0].fault.logicalFrameOrdinal, 1);
  assert.equal(events[0].fault.topic, topic);
});

test("T-535 / 2: the corrected producer output passes the same strict fragment path", () => {
  const topic = `conversation/${SESSION}`;
  const frame = snapshotFrame(topic, "sub-t535-green");

  const assembler = new TopicWireFrameAssembler(conversationTopicFrameSchema);
  const { wires } = fragmentWires(frame);
  const events = [...assembler.accept(wires[0]!), ...assembler.accept(wires[1]!)];

  assert.equal(events.length, 1);
  assert.equal(events[0]?.kind, "complete");
  if (events[0]?.kind !== "complete") return;
  assert.equal(events[0].frame.subscriptionId, "sub-t535-green");
  assert.equal(events[0].deliveryKind, "initial");
});

interface StoreHarness {
  readonly store: ConversationProjectionStore;
  subscribeCalls(): number;
  restart(): void;
  readonly topic: string;
  lastSubscriptionId(): string | null;
}

function storeHarness(options: { failSubscribe?: boolean } = {}): StoreHarness {
  const topic = `conversation/${SESSION}`;
  let subscribeCalls = 0;
  let subscriptionId: string | null = null;
  let faultHandler: ((fault: any) => void) | null = null;
  let restartHandler: (() => void) | null = null;
  let generation = 0;
  const identity = { value: "logical-1" as string | undefined };

  const transport: any = {
    get runtimeGeneration() {
      return generation;
    },
    get runtimeFingerprint() {
      return formatV4RuntimeFingerprint(identity.value);
    },
    activate: () => {},
    subscribe: async () => {
      subscribeCalls += 1;
      if (options.failSubscribe) throw new Error("fault.subscription.permissionDenied");
      subscriptionId = `sub-t535-${subscribeCalls}`;
      return {
        ack: {
          subscriptionId,
          mode: "snapshot",
          logEpoch: "epoch-t535",
          ...(identity.value ? { schemaCompatibility: identity.value } : {}),
        },
      };
    },
    resync: async () => ({ ack: { subscriptionId, mode: "snapshot" } }),
    unsubscribe: async () => {},
    onFrame: () => () => {},
    onAssemblyFault: (handler: (fault: any) => void) => {
      faultHandler = handler;
      return () => {
        faultHandler = null;
      };
    },
    onRuntimeRestart: (handler: () => void) => {
      restartHandler = handler;
      return () => {
        restartHandler = null;
      };
    },
  };

  const store = new ConversationProjectionStore(topic, transport);
  return {
    store,
    topic,
    subscribeCalls: () => subscribeCalls,
    lastSubscriptionId: () => subscriptionId,
    restart: () => {
      generation += 1;
      restartHandler?.();
    },
    // exported for the fault injection below
    ...({
      injectFault: (fault: any) => faultHandler?.(fault),
    } as any),
  };
}

async function drain(): Promise<void> {
  for (let index = 0; index < 4; index += 1) await Promise.resolve();
  await new Promise((resolve) => setTimeout(resolve, 0));
}

function injectDeterministicSchemaFault(harness: StoreHarness): void {
  (harness as any).injectFault({
    topic: harness.topic,
    subscriptionId: harness.lastSubscriptionId(),
    reasonCode: "proto.frameAssemblyInvalidPayload",
    logicalFrameOrdinal: 2,
    schemaIssue: "code=unrecognized_keys path=payload.snapshot.queue.items.0 keys=leakedField",
  });
}

test("T-535 / 3: control — the same runtime generation never reconnects on its own", async () => {
  const harness = storeHarness();
  await harness.store.connect();
  assert.equal(harness.store.getState().status, "live");
  assert.equal(harness.subscribeCalls(), 1);

  injectDeterministicSchemaFault(harness);
  assert.equal(harness.store.getState().status, "error");
  assert.equal(harness.store.getRecoveryTerminalReason(), "proto.frameAssemblyInvalidPayload");

  await harness.store.connect({ forceSnapshot: true });
  await harness.store.connect({ forceSnapshot: true });
  assert.equal(harness.subscribeCalls(), 1, "an unchanged runtime must not be retried");
  assert.equal(harness.store.getState().status, "error");
  await harness.store.close();
});

test("T-535 / 4: GREEN — a compatible runtime at the same wire version recovers", async () => {
  const harness = storeHarness();
  await harness.store.connect();
  injectDeterministicSchemaFault(harness);
  assert.equal(harness.store.getState().status, "error");

  // The operator deploys a corrected runtime: new generation, same wire version.
  harness.restart();
  await drain();

  assert.equal(harness.subscribeCalls(), 2, "a new runtime generation must be attempted");
  assert.equal(harness.store.getState().status, "live");
  assert.equal(harness.store.getRecoveryTerminalReason(), null);

  // The authoritative replacement replaces the projection atomically.
  const frame = snapshotFrame(harness.topic, harness.lastSubscriptionId()!);
  harness.store.handleFrame(frame, { deliveryKind: "initial" });
  const snapshot = harness.store.getState().snapshot;
  assert.ok(snapshot, "the reconnected subscription must apply the authoritative snapshot");
  assert.equal(snapshot?.logEpoch, "epoch-t535");
  assert.equal(snapshot?.seq, frame.payload.snapshot.seq);
  assert.equal(harness.store.getState().status, "live");
  await harness.store.close();
});

test("T-535 / 5: control — an unchanged incompatible runtime gets at most one attempt per generation", async () => {
  const harness = storeHarness();
  await harness.store.connect();
  injectDeterministicSchemaFault(harness);

  harness.restart();
  await drain();
  assert.equal(harness.subscribeCalls(), 2, "one bounded attempt per new generation");

  // The runtime is still incompatible: frames fail again and re-terminal the store.
  injectDeterministicSchemaFault(harness);
  assert.equal(harness.store.getState().status, "error");

  await harness.store.connect({ forceSnapshot: true });
  await drain();
  assert.equal(
    harness.subscribeCalls(),
    2,
    "no self-driven retry loop inside the same generation",
  );
  await harness.store.close();
});

test("T-535 / 6: manual Reconnect always performs a real subscription attempt", async () => {
  const harness = storeHarness();
  await harness.store.connect();
  injectDeterministicSchemaFault(harness);

  await harness.store.retry();
  assert.equal(harness.subscribeCalls(), 2, "the button must not be a silent no-op");
  assert.equal(harness.store.getState().status, "live");

  await harness.store.close();
});

test("T-535 / 7: a failed manual Reconnect reports the actual failure, not success", async () => {
  const harness = storeHarness({ failSubscribe: true });
  await harness.store.connect();
  assert.equal(harness.store.getState().status, "error");

  await harness.store.retry();
  assert.equal(harness.subscribeCalls(), 2);
  assert.equal(harness.store.getState().status, "error");
  assert.equal(harness.store.getState().lastError, "fault.subscription.permissionDenied");
  await harness.store.close();
});

test("T-535 / 8: transport reports the producer's schema identity and forgets it on restart", async () => {
  const callbacks: { restart?: (event: { workspaceKey: string }) => void } = {};
  let activeIdentity = "logical-1";
  const service = {
    helloConversationV4: async () => ({
      kind: "hello",
      protocolVersion: V4_WIRE_PROTOCOL_VERSION,
      connectionId: "host-t535",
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
    subscribeConversationV4: async () => ({
      ack: {
        subscriptionId: "sub-transport-1",
        mode: "snapshot",
        logEpoch: "epoch-t535",
        schemaCompatibility: activeIdentity,
      },
    }),
    unsubscribeConversationV4: async () => {},
    onAgentRuntimeRestarted: (callback: (event: { workspaceKey: string }) => void) => {
      callbacks.restart = callback;
      return { dispose() {} };
    },
    onAgentRuntimeLifecycle: () => ({ dispose() {} }),
    onDynamicConversationFrame: () => () => ({ dispose() {} }),
    onDynamicLocalTtftFacts: () => () => ({ dispose() {} }),
  } as unknown as Parameters<typeof createAgentConversationTransport>[0];

  const transport = createAgentConversationTransport(service, {
    workspacePath: "/t535",
    workspaceIdentity: "host/t535",
  });

  assert.equal(
    transport.runtimeFingerprint,
    formatV4RuntimeFingerprint(undefined),
    "nothing reported yet must not be mistaken for a compatible identity",
  );

  // The transport only attaches the host restart feed once something listens for it.
  transport.onRuntimeRestart?.(() => {});

  await transport.subscribe({ topic: `conversation/${SESSION}` });
  assert.equal(transport.runtimeFingerprint, formatV4RuntimeFingerprint("logical-1"));

  activeIdentity = "logical-2";
  callbacks.restart?.({ workspaceKey: "host/t535" });
  assert.equal(
    transport.runtimeFingerprint,
    formatV4RuntimeFingerprint(undefined),
    "the new generation must re-report instead of inheriting the previous identity",
  );

  await transport.subscribe({ topic: `conversation/${SESSION}` });
  assert.equal(
    transport.runtimeFingerprint,
    formatV4RuntimeFingerprint("logical-2"),
    "the fingerprint changes while the physical wire version stays the same",
  );
});

test("T-535 / 11: the ACK stays parseable in both directions and the wire version does not move", () => {
  // New producer -> old consumer: the extra key must strip, not reject (the ACK is not
  // strict). This is why the identity lives on the ACK and not on `hello`, which IS strict.
  const newAck = subscribeAckSchema.parse({
    subscriptionId: "sub-ack",
    mode: "snapshot",
    logEpoch: "epoch-t535",
    schemaCompatibility: V4_LOGICAL_SCHEMA_COMPATIBILITY,
  });
  assert.equal(newAck.schemaCompatibility, V4_LOGICAL_SCHEMA_COMPATIBILITY);

  // Old producer -> new consumer: a missing identity is legal and reads as legacy.
  const oldAck = subscribeAckSchema.parse({
    subscriptionId: "sub-ack",
    mode: "snapshot",
    logEpoch: "epoch-t535",
  });
  assert.equal(oldAck.schemaCompatibility, undefined);
  assert.equal(
    formatV4RuntimeFingerprint(oldAck.schemaCompatibility),
    `v4:wire=${V4_WIRE_PROTOCOL_VERSION}:schema=legacy`,
  );

  // The physical wire version is untouched by this change.
  assert.equal(V4_WIRE_PROTOCOL_VERSION, 3);
});

test("T-535 / 9: a legacy producer reports no identity, and a generation change is still the only proof", async () => {
  const topic = `conversation/${SESSION}`;
  let subscribeCalls = 0;
  let faultHandler: ((fault: any) => void) | null = null;
  let restartHandler: (() => void) | null = null;
  let generation = 0;
  let subscriptionId: string | null = null;

  const transport: any = {
    get runtimeGeneration() {
      return generation;
    },
    get runtimeFingerprint() {
      // An older CLI never advertises schemaCompatibility.
      return formatV4RuntimeFingerprint(undefined);
    },
    activate: () => {},
    subscribe: async () => {
      subscribeCalls += 1;
      subscriptionId = `sub-legacy-${subscribeCalls}`;
      return { ack: { subscriptionId, mode: "snapshot", logEpoch: "epoch-t535" } };
    },
    resync: async () => ({ ack: { subscriptionId, mode: "snapshot" } }),
    unsubscribe: async () => {},
    onFrame: () => () => {},
    onAssemblyFault: (handler: (fault: any) => void) => {
      faultHandler = handler;
      return () => {};
    },
    onRuntimeRestart: (handler: () => void) => {
      restartHandler = handler;
      return () => {};
    },
  };

  const store = new ConversationProjectionStore(topic, transport);
  await store.connect();
  faultHandler?.({
    topic,
    subscriptionId,
    reasonCode: "proto.frameAssemblyInvalidPayload",
    schemaIssue: "code=unrecognized_keys path=payload.snapshot.control.lastError.attribution",
  });
  assert.equal(store.getState().status, "error");

  // No identity to compare: the generation change is the only admissible proof.
  await store.connect({ forceSnapshot: true });
  assert.equal(subscribeCalls, 1, "legacy + same generation stays fail-closed");

  generation += 1;
  restartHandler?.();
  await drain();
  assert.equal(subscribeCalls, 2, "a new legacy generation still gets one bounded attempt");
  await store.close();
});

test("T-535 / 10: a stale ACK from the previous generation cannot rewrite the fingerprint", async () => {
  const callbacks: { restart?: (event: { workspaceKey: string }) => void } = {};
  let releaseAck: (() => void) | null = null;
  const service = {
    helloConversationV4: async () => ({
      kind: "hello",
      protocolVersion: V4_WIRE_PROTOCOL_VERSION,
      connectionId: "host-t535-stale",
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
      await new Promise<void>((resolve) => {
        releaseAck = resolve;
      });
      return {
        ack: {
          subscriptionId: "sub-stale",
          mode: "snapshot",
          logEpoch: "epoch-t535",
          schemaCompatibility: "logical-9",
        },
      };
    },
    unsubscribeConversationV4: async () => {},
    onAgentRuntimeRestarted: (callback: (event: { workspaceKey: string }) => void) => {
      callbacks.restart = callback;
      return { dispose() {} };
    },
    onAgentRuntimeLifecycle: () => ({ dispose() {} }),
    onDynamicConversationFrame: () => () => ({ dispose() {} }),
    onDynamicLocalTtftFacts: () => () => ({ dispose() {} }),
  } as unknown as Parameters<typeof createAgentConversationTransport>[0];

  const transport = createAgentConversationTransport(service, {
    workspacePath: "/t535-stale",
    workspaceIdentity: "host/t535-stale",
  });
  transport.onRuntimeRestart?.(() => {});

  const pending = transport.subscribe({ topic: `conversation/${SESSION}` });
  await new Promise((resolve) => setTimeout(resolve, 0));
  callbacks.restart?.({ workspaceKey: "host/t535-stale" });
  releaseAck?.();

  await assert.rejects(pending, /fault\.subscription\.runtimeRestarted/u);
  assert.equal(
    transport.runtimeFingerprint,
    formatV4RuntimeFingerprint(undefined),
    "the dead generation's advertisement must not become the live identity",
  );
});

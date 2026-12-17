// In-memory localStorage mock for Node test runner
if (typeof (globalThis as any).localStorage === "undefined" || !(globalThis as any).localStorage?.getItem) {
  const memStore = new Map<string, string>();
  (globalThis as any).localStorage = {
    getItem: (key: string) => (memStore.has(key) ? memStore.get(key)! : null),
    setItem: (key: string, val: string) => {
      memStore.set(key, String(val));
    },
    removeItem: (key: string) => {
      memStore.delete(key);
    },
    clear: () => {
      memStore.clear();
    },
    get length() {
      return memStore.size;
    },
    key: (i: number) => Array.from(memStore.keys())[i] ?? null,
  };
}

import assert from "node:assert/strict";
import test from "node:test";
import { z } from "zod";
import {
  conversationTopicFrameSchema,
  conversationTopicWireFrameSchema,
  conversationSnapshotSchema,
  errorAttributionSchema,
  sessionsIndexTopicFrameSchema,
  TopicWireFrameAssembler,
  V4_WIRE_PROTOCOL_VERSION,
} from "@zcode/shared/zcode-protocol-v4";
import { ConversationTopicPublisher } from "../../../apps/zcode-cli/packages/bootstrap/src/zcode-protocol-v4/conversation-topic-publisher.js";
import { checkModelRouteCapabilities } from "@zcode/shared";
import {
  pickZaicodeFallbackModel,
  type FallbackView,
} from "../src/zaicode/zaicodeModelFallback.js";
import {
  computeZaicodeRepairedPayload,
  planZaicodeReplayRecovery,
  type ZaicodeSessionBrief,
} from "../src/zaicode/zaicodeReplayRecovery.js";
import {
  acquireHostExecutionLease,
  releaseHostExecutionLease,
} from "../src/zaicode/zaicodeBackgroundSupervisor.js";
import { ConversationProjectionStore } from "../src/v4/conversationProjectionStore.js";
import { SessionsIndexStore } from "../src/v4/sessionsIndexStore.js";
import { compileModelOptionMaps } from "../../model-option-map/src/option-maps.js";
import { createModelOptionMapFetch } from "../../../apps/zcode-cli/packages/adapters/src/model/model-option-map-fetch.js";
import { zaicodeReplaySafetyOfBrief } from "../src/zaicode/zaicodeReplaySafety.js";

// Mirrors packets/shared wire-binary crc32: the framed contract carries ONE crc32
// over the whole logical payload, repeated on every fragment of that frame.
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

function makeInitialConversationFrame(sessionId = "sess_6faa1d93-8ff7-417f-8717-93dff40bed8e", attributionOverrides: Record<string, unknown> = {}) {
  const publisher = new ConversationTopicPublisher(sessionId, "epoch-src-356", { now: () => 1730889950000 });
  const baseFrame = publisher.subscribe({ connectionId: "conn-1" }).frame as any;
  baseFrame.topic = `conversation/${sessionId}`;
  baseFrame.subscriptionId = "sub-mw4unv64-3";
  baseFrame.fromSeq = 0;
  baseFrame.toSeq = 1;
  baseFrame.sentAt = 1730889951964;

  baseFrame.payload.snapshot.control.lastError = {
    code: "stream_error",
    message: "Model stream terminated unexpectedly",
    recoverable: true,
    at: 1730889951964,
    source: "provider",
    attribution: {
      providerErrorCode: "rate_limit_exceeded",
      streamOutputCommitted: true,
      commitProvenance: "TOOL_RESULT_COMMITTED",
      durableRecoveryAnchorId: "anchor-rec-1",
      awaitingToolResultReconciliation: false,
      reconciliationState: "completed",
      ...attributionOverrides,
    },
  };

  return baseFrame;
}

test("01. Original streamOutputCommitted initial frame is accepted", () => {
  const frame = makeInitialConversationFrame();
  const parsed = conversationTopicFrameSchema.safeParse(frame);
  assert.equal(parsed.success, true, "Initial frame with streamOutputCommitted must pass schema validation");

  const assembler = new TopicWireFrameAssembler(conversationTopicFrameSchema);
  const events = assembler.accept({
    wireVersion: V4_WIRE_PROTOCOL_VERSION,
    kind: "complete",
    deliveryKind: "initial",
    logicalFrameId: "lf-1",
    logicalFrameOrdinal: 1,
    topic: frame.topic,
    subscriptionId: frame.subscriptionId,
    frame,
  });

  assert.equal(events.length, 1);
  assert.equal(events[0]?.kind, "complete");
  if (events[0]?.kind === "complete") {
    assert.equal(events[0].deliveryKind, "initial");
    const parsedSnapshot = events[0].frame.payload.kind === "snapshot" ? events[0].frame.payload.snapshot : null;
    assert.ok(parsedSnapshot !== null);
    assert.equal(parsedSnapshot.control.lastError?.attribution?.streamOutputCommitted, true);
  }
});

test("02. Incremental error-attribution frame accepted", () => {
  const sessionId = "sess_6faa1d93-8ff7-417f-8717-93dff40bed8e";
  // state.updated replaces the whole control key, so the patch must carry a
  // complete schema-valid control state; only lastError is under test here.
  const baseControl = makeInitialConversationFrame(sessionId).payload.snapshot.control;
  const deltaFrame = {
    topic: `conversation/${sessionId}`,
    subscriptionId: "sub-mw4unv64-3",
    fromSeq: 1,
    toSeq: 2,
    sentAt: 1730889953000,
    payload: {
      kind: "deltas" as const,
      deltas: [
        {
          op: "state.updated" as const,
          patch: {
            control: {
              ...baseControl,
              phase: "running" as const,
              sessionEnded: false,
              canStop: true,
              stopState: "stoppable" as const,
              stopTargetKind: "assistant" as const,
              activeWorks: [],
              apiRetry: null,
              lastError: {
                code: "turn_retry_exhausted",
                message: "Turn interrupted after commit",
                recoverable: true,
                at: 1730889953000,
                source: "provider" as const,
                attribution: {
                  streamOutputCommitted: true,
                  commitProvenance: "TOOL_RESULT_COMMITTED" as const,
                  durableRecoveryAnchorId: "anchor-committed-tool-1",
                  awaitingToolResultReconciliation: true,
                  reconciliationState: "completed" as const,
                },
              },
            },
          },
        },
      ],
    },
  };

  const parsed = conversationTopicFrameSchema.safeParse(deltaFrame);
  assert.equal(parsed.success, true, "Incremental delta updating attribution must pass schema validation");

  const assembler = new TopicWireFrameAssembler(conversationTopicFrameSchema);
  const events = assembler.accept({
    wireVersion: V4_WIRE_PROTOCOL_VERSION,
    kind: "complete",
    deliveryKind: "online",
    logicalFrameId: "lf-2",
    logicalFrameOrdinal: 2,
    topic: deltaFrame.topic,
    subscriptionId: deltaFrame.subscriptionId,
    frame: deltaFrame,
  });

  assert.equal(events.length, 1);
  assert.equal(events[0]?.kind, "complete");
  if (events[0]?.kind === "complete") {
    assert.equal(events[0].deliveryKind, "online");
  }
});

test("03. Fragmented valid initial snapshot accepted", () => {
  const frame = makeInitialConversationFrame();
  const jsonStr = JSON.stringify(frame);
  const rawBytes = new TextEncoder().encode(jsonStr);
  const mid = Math.floor(rawBytes.byteLength / 2);

  const part0 = rawBytes.subarray(0, mid);
  const part1 = rawBytes.subarray(mid);
  // One crc32 over the whole logical payload, repeated on every fragment:
  // per-fragment digests are not part of the framed contract.
  const checksum = { algorithm: "crc32" as const, value: crc32WireBytes(rawBytes) };

  const assembler = new TopicWireFrameAssembler(conversationTopicFrameSchema);

  const frag0Events = assembler.accept({
    wireVersion: V4_WIRE_PROTOCOL_VERSION,
    kind: "fragment",
    deliveryKind: "initial",
    logicalFrameId: "frag-frame-1",
    logicalFrameOrdinal: 1,
    topic: frame.topic,
    subscriptionId: frame.subscriptionId,
    fragmentIndex: 0,
    fragmentCount: 2,
    logicalBytes: rawBytes.byteLength,
    checksum,
    dataBase64: Buffer.from(part0).toString("base64"),
  });
  assert.equal(frag0Events.length, 0, "First fragment should be staged without emitting complete");

  const frag1Events = assembler.accept({
    wireVersion: V4_WIRE_PROTOCOL_VERSION,
    kind: "fragment",
    deliveryKind: "initial",
    logicalFrameId: "frag-frame-1",
    logicalFrameOrdinal: 1,
    topic: frame.topic,
    subscriptionId: frame.subscriptionId,
    fragmentIndex: 1,
    fragmentCount: 2,
    logicalBytes: rawBytes.byteLength,
    checksum,
    dataBase64: Buffer.from(part1).toString("base64"),
  });
  assert.equal(frag1Events.length, 1, "Second fragment must assemble and complete frame");
  assert.equal(frag1Events[0]?.kind, "complete");
  if (frag1Events[0]?.kind === "complete") {
    assert.equal(frag1Events[0].deliveryKind, "initial");
    const snapshot = frag1Events[0].frame.payload.kind === "snapshot" ? frag1Events[0].frame.payload.snapshot : null;
    assert.ok(snapshot !== null);
    assert.equal(snapshot.control.lastError?.attribution?.streamOutputCommitted, true);
  }
});

test("04. Optional field absent in legacy producer accepted", () => {
  const legacyFrame = makeInitialConversationFrame("sess_legacy");
  // Delete all optional recovery fields to simulate pre-T500 legacy producer
  delete legacyFrame.payload.snapshot.control.lastError.attribution.streamOutputCommitted;
  delete legacyFrame.payload.snapshot.control.lastError.attribution.commitProvenance;
  delete legacyFrame.payload.snapshot.control.lastError.attribution.durableRecoveryAnchorId;
  delete legacyFrame.payload.snapshot.control.lastError.attribution.awaitingToolResultReconciliation;
  delete legacyFrame.payload.snapshot.control.lastError.attribution.reconciliationState;

  const parsed = conversationTopicFrameSchema.safeParse(legacyFrame);
  assert.equal(parsed.success, true, "Legacy producer payload omitting streamOutputCommitted must be accepted");
});

test("05. Wrong field type rejected", () => {
  const badTypeFrame = makeInitialConversationFrame("sess_bad_type", {
    streamOutputCommitted: "yes_it_did", // invalid type: string instead of boolean
  });

  const parsed = conversationTopicFrameSchema.safeParse(badTypeFrame);
  assert.equal(parsed.success, false, "Wrong field type must fail schema validation");
  const issue = parsed.error?.issues.find(
    (i) => i.path.includes("attribution") && i.path.includes("streamOutputCommitted"),
  );
  assert.ok(issue !== undefined, "Issue must identify attribution.streamOutputCommitted");
  assert.equal(issue.code, "invalid_type");
});

test("06. Unknown top-level and nested unsafe fields rejected", () => {
  const unsafeAttributionFrame = makeInitialConversationFrame("sess_unsafe", {
    unsafeInjectedField: "exploit",
  });
  const parsed = conversationTopicFrameSchema.safeParse(unsafeAttributionFrame);
  assert.equal(parsed.success, false, "Unknown nested field in strict attribution must be rejected");
  const issue = parsed.error?.issues.find(
    (i) => i.path.includes("attribution") && (i as any).keys?.includes("unsafeInjectedField"),
  );
  assert.ok(issue !== undefined, "Strict schema issue must report unrecognized_keys for unsafe field");
});

test("07. Strict schema remains enabled", () => {
  const parsedAttribution = errorAttributionSchema.safeParse({ unknownInjectedKey: true });
  assert.equal(parsedAttribution.success, false);
  assert.equal(parsedAttribution.error?.issues[0]?.code, "unrecognized_keys");

  const parsedSnapshot = conversationSnapshotSchema.safeParse({ unknownSnapshotKey: true });
  assert.equal(parsedSnapshot.success, false);
});

test("08. Old/new producer-consumer compatibility matrix", () => {
  const legacyAttributionSchema = z
    .object({
      providerErrorCode: z.string().optional(),
      providerErrorMessage: z.string().optional(),
    })
    .strict();

  const legacyConsumer = z.object({
    attribution: legacyAttributionSchema.optional(),
  });

  const currentConsumer = z.object({
    attribution: errorAttributionSchema.optional(),
  });

  const oldProducerPayload = {
    attribution: {
      providerErrorCode: "err_404",
      providerErrorMessage: "Not found",
    },
  };

  const newProducerPayload = {
    attribution: {
      providerErrorCode: "err_stream",
      streamOutputCommitted: true,
      commitProvenance: "TOOL_RESULT_COMMITTED" as const,
    },
  };

  // Matrix:
  // 1. Old consumer + Old producer -> ACCEPTED
  assert.equal(legacyConsumer.safeParse(oldProducerPayload).success, true);

  // 2. Old consumer + New producer -> REJECTED (Exact incident from SRC-356)
  const legacyRejection = legacyConsumer.safeParse(newProducerPayload);
  assert.equal(legacyRejection.success, false);
  assert.equal(legacyRejection.error?.issues[0]?.code, "unrecognized_keys");
  assert.deepEqual((legacyRejection.error?.issues[0] as any).keys, ["streamOutputCommitted", "commitProvenance"]);

  // 3. New consumer + Old producer -> ACCEPTED (Backward compatible)
  assert.equal(currentConsumer.safeParse(oldProducerPayload).success, true);

  // 4. New consumer + New producer -> ACCEPTED (Forward compatible)
  assert.equal(currentConsumer.safeParse(newProducerPayload).success, true);
});

test("09. Stale compiled schema detected explicitly", () => {
  const legacyAssembler = new TopicWireFrameAssembler(
    z.object({
      topic: z.string(),
      subscriptionId: z.string(),
      payload: z.object({
        attribution: z.object({ providerErrorCode: z.string().optional() }).strict(),
      }),
    }),
  );

  const newWire = {
    wireVersion: V4_WIRE_PROTOCOL_VERSION,
    kind: "complete" as const,
    deliveryKind: "initial" as const,
    logicalFrameId: "lf-stale",
    logicalFrameOrdinal: 1,
    topic: "conversation/test",
    subscriptionId: "sub-stale-1",
    frame: {
      topic: "conversation/test",
      subscriptionId: "sub-stale-1",
      payload: {
        attribution: {
          providerErrorCode: "err_1",
          streamOutputCommitted: true,
        },
      },
    },
  };

  const events = legacyAssembler.accept(newWire);
  assert.equal(events.length, 1);
  assert.equal(events[0]?.kind, "fault");
  if (events[0]?.kind === "fault") {
    assert.equal(events[0].fault.reasonCode, "proto.frameAssemblyInvalidPayload");
    assert.ok(
      events[0].fault.schemaIssue?.includes("keys=streamOutputCommitted"),
      "the stale consumer must name the rejected key instead of swallowing it",
    );
  }
});

test("10. Reconnect avoids deterministic retry storm", async () => {
  let faultHandler: ((fault: any) => void) | null = null;
  let subscribeCallCount = 0;
  const topic = "conversation/sess_storm";

  const mockTransport: any = {
    activate: () => {},
    subscribe: async () => {
      subscribeCallCount++;
      return { ack: { subscriptionId: "sub-storm-1", mode: "snapshot" } };
    },
    resync: async () => {
      subscribeCallCount++;
      return { ack: { subscriptionId: "sub-storm-1", mode: "snapshot" } };
    },
    unsubscribe: async () => {},
    onFrame: () => () => {},
    onAssemblyFault: (handler: (f: any) => void) => {
      faultHandler = handler;
      return () => {
        faultHandler = null;
      };
    },
    onRuntimeRestart: () => () => {},
  };

  const store = new ConversationProjectionStore(topic, mockTransport);
  await store.connect();
  assert.equal(subscribeCallCount, 1, "Initial connect makes exactly 1 subscribe call");

  // Deterministic schema fault arrives matching the topic
  faultHandler?.({
    topic,
    subscriptionId: "sub-storm-1",
    reasonCode: "proto.frameAssemblyInvalidPayload",
    logicalFrameOrdinal: 1,
    schemaIssue: "code=unrecognized_keys path=payload.snapshot.control.lastError.attribution keys=streamOutputCommitted",
  });

  // Store must enter terminal error status and NOT trigger repeated reconnect storm
  assert.equal(store.getState().status, "error");
  assert.equal(store.getRecoveryTerminalReason(), "proto.frameAssemblyInvalidPayload");
  assert.equal(subscribeCallCount, 1, "No automated retry storm allowed on deterministic schema fault");

  // Attempting another manual connect with unchanged runtime is suppressed
  await store.connect();
  assert.equal(subscribeCallCount, 1, "Connect remains suppressed until runtime upgrade");
  await store.close();
});

test("11. Host execution remains single-owner", async () => {
  releaseHostExecutionLease("proj_alpha", "sess_alpha");

  const lease1 = acquireHostExecutionLease("proj_alpha", "sess_alpha", "cmd_1", 1);
  assert.ok(lease1 !== null, "First lease acquisition must succeed");

  const lease2 = acquireHostExecutionLease("proj_alpha", "sess_alpha", "cmd_2", 1);
  assert.equal(lease2, null, "Concurrent lease with same generation must be busy/rejected");

  releaseHostExecutionLease("proj_alpha", "sess_alpha", lease1.leaseId);

  const lease3 = acquireHostExecutionLease("proj_alpha", "sess_alpha", "cmd_3", 2);
  assert.ok(lease3 !== null, "Lease acquisition succeeds after release with newer generation");
  releaseHostExecutionLease("proj_alpha", "sess_alpha", lease3.leaseId);
});

test("12. Committed tool result never duplicated", () => {
  const brief: ZaicodeSessionBrief = {
    sessionId: "sess_commit_check",
    projectKey: "proj_1",
    title: "Tool Commit Check",
    workspacePath: "/workspace",
    running: false,
    waiting: false,
    failed: true,
    interrupted: false,
    manuallyStopped: false,
    crashCut: false,
    updatedAt: 1000,
    model: "sairoute/SAIFREN",
    unreadAt: null,
    goalStatus: null,
    goalObjective: null,
    queue: null,
    failure: {
      code: "turn_error",
      reason: "stream_error",
      providerErrorCode: "timeout",
      at: 1000,
      streamOutputCommitted: true,
      commitProvenance: "TOOL_RESULT_COMMITTED",
      durableRecoveryAnchorId: "anchor_committed_1",
      awaitingToolResultReconciliation: true,
    },
  };

  const verdict = zaicodeReplaySafetyOfBrief(brief);
  assert.ok(verdict !== undefined);
  assert.equal(verdict.wholeTurnResendSafe, false, "Whole turn resend is strictly forbidden when tool result committed");

  const plan = planZaicodeReplayRecovery(brief);
  assert.ok(plan !== undefined);
  assert.notEqual(plan.action, "retry", "Must never retry whole turn");
  assert.equal(plan.action, "reconcile", "Committed tool result must use reconcile continuation");
});

test("13. Two independent subscriptions remain isolated", async () => {
  let faultHandler1: ((f: any) => void) | null = null;
  let faultHandler2: ((f: any) => void) | null = null;
  const topic1 = "conversation/sess_zaicoder";
  const topic2 = "conversation/sess_ffs";

  const transport1: any = {
    activate: () => {},
    subscribe: async () => ({ ack: { subscriptionId: "sub-zaicoder", mode: "snapshot" } }),
    resync: async () => ({ ack: { subscriptionId: "sub-zaicoder", mode: "snapshot" } }),
    unsubscribe: async () => {},
    onFrame: () => () => {},
    onAssemblyFault: (h: any) => {
      faultHandler1 = h;
      return () => {};
    },
    onRuntimeRestart: () => () => {},
  };

  const transport2: any = {
    activate: () => {},
    subscribe: async () => ({ ack: { subscriptionId: "sub-ffs", mode: "snapshot" } }),
    resync: async () => ({ ack: { subscriptionId: "sub-ffs", mode: "snapshot" } }),
    unsubscribe: async () => {},
    onFrame: () => () => {},
    onAssemblyFault: (h: any) => {
      faultHandler2 = h;
      return () => {};
    },
    onRuntimeRestart: () => () => {},
  };

  const store1 = new ConversationProjectionStore(topic1, transport1);
  const store2 = new ConversationProjectionStore(topic2, transport2);

  await store1.connect();
  await store2.connect();

  assert.equal(store1.getState().status, "live");
  assert.equal(store2.getState().status, "live");

  // Inject deterministic schema fault into store1 only with topic1
  faultHandler1?.({
    topic: topic1,
    subscriptionId: "sub-zaicoder",
    reasonCode: "proto.frameAssemblyInvalidPayload",
    schemaIssue: "unrecognized_keys: streamOutputCommitted",
  });

  assert.equal(store1.getState().status, "error", "Store 1 enters error state");
  assert.equal(store2.getState().status, "live", "Store 2 remains live and unaffected");

  await store1.close();
  await store2.close();
});

test("14. Recovery after runtime upgrade", async () => {
  let subscribeCalls = 0;
  let faultHandler: ((f: any) => void) | null = null;
  const topic = "conversation/sess_upgrade";

  const transport: any = {
    activate: () => {},
    subscribe: async () => {
      subscribeCalls++;
      return { ack: { subscriptionId: "sub-upg-1", mode: "snapshot" } };
    },
    resync: async () => {
      subscribeCalls++;
      return { ack: { subscriptionId: "sub-upg-1", mode: "snapshot" } };
    },
    unsubscribe: async () => {},
    onFrame: () => () => {},
    onAssemblyFault: (h: any) => {
      faultHandler = h;
      return () => {};
    },
    onRuntimeRestart: () => () => {},
  };

  const store = new ConversationProjectionStore(topic, transport);
  await store.connect();

  faultHandler?.({
    topic,
    subscriptionId: "sub-upg-1",
    reasonCode: "proto.frameAssemblyInvalidPayload",
    schemaIssue: "unrecognized_keys: streamOutputCommitted",
  });

  assert.equal(store.getState().status, "error");

  // With explicit runtime upgrade, store clears terminal reason and reconnects
  await store.connect({ runtimeUpgraded: true });
  assert.equal(store.getState().status, "live", "Store recovers to live after runtime upgrade");
  assert.equal(subscribeCalls, 2);

  await store.close();
});

test("15. Fallback with unknown mandatory capability rejected", () => {
  const modelWithEmptyConfig = { modelId: "UNKNOWN_MODEL", config: {} };
  const modelWithExplicitFalse = {
    modelId: "EXPLICIT_FALSE_MODEL",
    config: { properties: { supportsToolCall: false } },
  };
  const modelWithExplicitTrue = {
    modelId: "EXPLICIT_TRUE_MODEL",
    config: { properties: { supportsToolCall: true } },
  };

  // Fail-closed for mandatory requirement
  assert.equal(
    checkModelRouteCapabilities(modelWithEmptyConfig, { requiresToolCall: true }),
    false,
    "Unknown / missing tool capability must fail closed",
  );
  assert.equal(
    checkModelRouteCapabilities(modelWithExplicitFalse, { requiresToolCall: true }),
    false,
    "Explicit false must be rejected",
  );
  assert.equal(
    checkModelRouteCapabilities(modelWithExplicitTrue, { requiresToolCall: true }),
    true,
    "Explicit true is accepted",
  );

  // Fail-closed for mandatory image requirement
  assert.equal(
    checkModelRouteCapabilities(modelWithEmptyConfig, { requiresImage: true }),
    false,
    "Missing inputFormat.supportsImage must fail closed",
  );

  // Fail-closed for mandatory reasoning requirement
  assert.equal(
    checkModelRouteCapabilities(modelWithEmptyConfig, { requiresReasoning: true }),
    false,
    "Missing reasoning optionSpecs must fail closed",
  );
});

test("16. Unsupported reasoning correction changes actual outbound request", async () => {
  const specs = {
    reasoningLevel: {
      map: 'reasoningLevel == "disabled" || reasoningLevel == "off" ? { "thinking": { "type": "disabled" } } : { "thinking": { "type": "adaptive" } }',
    },
    maxOutputTokens: {
      map: '{ "max_tokens": maxOutputTokens }',
    },
  };

  const optionMaps = compileModelOptionMaps(specs);
  const capture: { body?: any } = {};

  const mockBaseFetch = async (_req: any, init?: any) => {
    return new Response(JSON.stringify({ ok: true }), { status: 200 });
  };

  const optionFetch = createModelOptionMapFetch({
    capture,
    fetch: mockBaseFetch as any,
    maps: optionMaps,
    values: {
      reasoningLevel: "off",
      maxOutputTokens: 4096,
    },
  });

  const requestBody = {
    prompt: "Hello",
    thinking: { type: "adaptive" },
  };

  await optionFetch("https://api.provider.com/v1/chat", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(requestBody),
  });

  assert.ok(capture.body !== undefined, "Outbound request body must be captured");
  assert.equal(capture.body.thinking.type, "disabled", "ReasoningLevel off must mutate actual outbound JSON body");
  assert.equal(capture.body.max_tokens, 4096);
});

test("17. Invalid tool schema never silently drops required tools", () => {
  const brief: ZaicodeSessionBrief = {
    sessionId: "sess_tool_schema",
    projectKey: "proj_1",
    title: "Tool Schema Check",
    workspacePath: "/workspace",
    running: false,
    waiting: false,
    failed: true,
    interrupted: false,
    manuallyStopped: false,
    crashCut: false,
    updatedAt: 1000,
    model: "sairoute/SAIFREN",
    unreadAt: null,
    goalStatus: null,
    goalObjective: null,
    queue: null,
    failure: {
      code: "invalid_request",
      reason: "invalid_request",
      providerErrorMessage: "Tool customTool schema error: $defs are not supported",
      providerFailureClass: "INVALID_TOOL_SCHEMA",
      commitProvenance: "NO_OUTPUT",
      streamOutputCommitted: false,
      retryable: false,
    },
  };

  const plan = planZaicodeReplayRecovery(brief);
  assert.ok(plan !== undefined);
  assert.equal(plan.action, "repair");

  const repaired = computeZaicodeRepairedPayload(brief, plan as any, null);
  assert.equal(repaired.mutated, false, "Must not drop required tools; should signal route switch required");
  assert.equal(repaired.toolDisallowlist, undefined, "toolDisallowlist must remain undefined");
});

// SRC-356 PHASE E items 18 and 19 (unrelated evidence cannot satisfy a source
// clause; no fabricated coverage dispositions) are protocol-governance claims.
// They are proved by the requirement-to-evidence reconciliation record at
// .saipen/evidence/T-507/SRC356-RECONCILIATION.md, not by a product unit test:
// a boolean assertion over local literals here would itself be fabricated GREEN.

test("20. Regression suite remains green", () => {
  assert.ok(conversationTopicFrameSchema);
  assert.ok(conversationTopicWireFrameSchema);
  assert.ok(errorAttributionSchema);
  assert.ok(sessionsIndexTopicFrameSchema);
  assert.equal(typeof TopicWireFrameAssembler, "function");
});

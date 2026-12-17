import assert from "node:assert/strict";
import { test } from "node:test";
import { NATIVE_HANDLERS } from "../src/zcode-protocol-v4/commands/handlers/index.js";
import { inputIntentMetadata } from "../src/zcode-protocol-v4/commands/input-intent.js";

// Live 2026-12-17, sess_51725644: messages queued for provider "openai-5", the provider then removed, the chat
// switched to "openai-3". Every message still went to "openai-5", died before its turn began and came back, under
// "the promoted turn ended before the message was delivered". The operator deleted 23 of them by hand.

const SESSION = "sess_t40";
const PINNED = { providerId: "openai-5", modelId: "old" };

async function promote(options: {
  providers: string[];
  chat: { providerId: string; modelId: string };
  turn?: "fails";
}) {
  const sent: any[] = [];
  const pauses: any[] = [];
  const items = new Map<string, any>();
  const record: any = {
    app: {
      sessionId: SESSION,
      runtime: {
        getPlanEnabled: () => false,
        getSessionModelSelection: () => options.chat,
        getActiveForegroundExecutionId: () => undefined,
        getActiveTurnInfo: () => undefined,
        acquireForegroundPromotionLease: () => ({ kind: "acquired", leaseId: "l" }),
        releaseForegroundPromotionLease: () => undefined,
        recoverAdmittedPendingInput: async () => true,
        describeFailedTurnPause: (error: any) => ({
          reasonCode: "provider_not_found",
          detail: error.message,
        }),
      },
      getMode: () => "build",
      readTarget: async () => null,
      sendInput: async (_input: unknown, sendOptions: any) => {
        sent.push(sendOptions);
        items.clear();
        return {
          kind: "started",
          completion:
            options.turn === "fails"
              ? Promise.reject(new Error('Provider "openai-5" is not in the provider list'))
              : Promise.resolve(),
        };
      },
      reserveQueueItem: async () => true,
      releaseQueueItemReservation: async () => undefined,
      markQueueItemPromoting: async () => true,
      removeQueueItem: async () => true,
      setQueueAutoDrain: async (autoDrain: boolean, pause: any) =>
        void pauses.push({ autoDrain, ...pause }),
    },
    persistence: "immediate",
    traceContext: { traceId: "trace-t40" },
  };
  const host: any = {
    getRecord: () => record,
    getQueueItem: (_sessionId: string, id: string) => items.get(id) ?? null,
    getQueueLength: () => items.size,
    ensureModelReady: async () => undefined,
    ensureProviderAvailable: async (_sessionId: string, providerId: string) => ({
      available: options.providers.includes(providerId),
    }),
    afterLegacyStateMutation: async () => undefined,
    getSessionInputDisposition: async () => (options.turn === "fails" ? "admitted" : "promoted"),
    logger: { info() {}, warn() {} },
  };
  const intent = inputIntentMetadata(
    {
      commandId: "cmd-t40",
      clientId: "c",
      sessionId: SESSION,
      type: "sendText",
      payload: { text: "night hunt" },
      issuedAt: 1,
    } as any,
    { text: "night hunt", requestedDelivery: "queue" },
  );
  const queueItemId = intent.queueItemId!;
  items.set(queueItemId, {
    queueItemId,
    sourceCommandId: intent.sourceCommandId,
    clientId: intent.clientId,
    kind: intent.kind,
    text: "night hunt",
    attachments: [],
    modelSelection: PINNED,
    delivery: { requested: "queue", admitted: "queue" },
    order: { admissionSeq: intent.admissionSeq, queuePosition: 0 },
    admittedAt: intent.admittedAt,
    provenance: intent.provenance,
  });
  await (NATIVE_HANDLERS as any).sendQueuedNow(
    host,
    {
      commandId: "auto-1",
      clientId: "v4-auto-drain",
      sessionId: SESSION,
      type: "sendQueuedNow",
      payload: { queueItemId },
      issuedAt: 2,
      baseRevision: 0,
    },
    undefined,
    { autoDrainPromotion: true },
  );
  await new Promise((resolve) => setTimeout(resolve, 10));
  return { pauses, model: sent[0].intent.modelSelection };
}

test("T-40: a message pinned to a removed provider goes out on the chat's own model", async () => {
  const chat = { providerId: "openai-3", modelId: "new" };
  const { model, pauses } = await promote({ providers: ["openai-3"], chat });
  assert.deepEqual(model, chat);
  assert.deepEqual(pauses, []);
});

test("T-40: a pin whose provider is there is kept, whatever the chat uses now", async () => {
  const { model } = await promote({
    providers: ["openai-3", "openai-5"],
    chat: { providerId: "openai-3", modelId: "new" },
  });
  assert.deepEqual(model, PINNED);
});

test("T-40: with no working model in the chat either, the pin stays and the pause names the cause", async () => {
  const { model, pauses } = await promote({
    providers: ["other"],
    chat: { providerId: "openai-4", modelId: "gone" },
    turn: "fails",
  });
  assert.deepEqual(model, PINNED);
  assert.equal(pauses.length, 1);
  assert.equal(pauses[0].autoDrain, false);
  assert.equal(pauses[0].pauseReasonCode, "provider_not_found");
  assert.match(pauses[0].pauseReasonDetail, /"openai-5" is not in the provider list/);
});

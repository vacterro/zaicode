import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import test from "node:test";
import { createSessionEvent, SessionEventType } from "@zcode/contracts";
import { SqliteSessionStore } from "@zcode/adapters/storage";
import { projectIdFromDirectory } from "../src/app/paths.js";
import { createDefaultAppRuntimePreferences } from "../src/zcode-protocol/server-types.js";
import { createConversationV4Gateway } from "../src/zcode-protocol/v4-bridge.js";
import { NATIVE_HANDLERS } from "../src/zcode-protocol-v4/commands/handlers/index.js";
import type { QueueItemLedgerDisposition } from "../src/zcode-protocol-v4/commands/types.js";

/**
 * T-826, live 2026-12-13 01:16: a `cc` had already run, but the queue was seeded from a
 * ledger read that was older than its promotion. The message could neither be sent (the
 * runtime had nothing left to reserve: 28 pauses in 12 minutes, one for each "resume")
 * nor cancelled, and everything queued behind it waited.
 */

const SESSION = "sess_t826_ghost";

async function bridge(t: { after(fn: () => void | Promise<void>): void }) {
  const root = mkdtempSync(join(tmpdir(), "zcode-t826-ghost-"));
  const ws = join(root, "project");
  mkdirSync(ws);
  const store = new SqliteSessionStore({ dbPath: join(root, "db.sqlite") });
  await store.createSession({
    id: SESSION as never,
    projectID: projectIdFromDirectory(ws),
    directory: ws,
    slug: "s",
    title: "Ghost",
    version: "test",
  });
  const state = { busy: false, pauses: 0, reserveAsked: [] as string[] };
  const context: any = {
    deps: { cwd: ws, env: {}, sessionStore: store },
    sessions: new Map(),
    v4Interactions: { hasPendingForSession: () => false },
    appRuntimePreferences: createDefaultAppRuntimePreferences(),
    notify: () => {},
  };
  const gateway = createConversationV4Gateway(context);
  context.v4Gateway = gateway;
  t.after(async () => {
    context.sessions.clear();
    gateway.dispose();
    await sleep(150);
    await store.close?.();
    rmSync(root, { recursive: true, force: true, maxRetries: 5 });
  });
  const record: any = {
    activeAbortController: undefined,
    traceContext: { traceId: "t826" },
    workspace: { workspacePath: ws },
    app: {
      sessionId: SESSION,
      getMode: () => "yolo",
      getModel: () => "p/m",
      getThoughtLevel: () => "medium",
      getDefaultThoughtLevel: () => "medium",
      listThoughtLevels: () => ["medium"],
      listModels: () => [],
      readTarget: async () => null,
      completeExternalQueueDrain: () => {},
      // The runtime never knew this item as a pending one: its turn took it.
      reserveQueueItem: async (id: string) => {
        state.reserveAsked.push(id);
        return false;
      },
      setQueueAutoDrain: async () => {
        state.pauses += 1;
      },
      runtime: {
        getActiveForegroundExecutionId: () => (state.busy ? "turn" : undefined),
        getActiveTurnInfo: () => null,
        acquireForegroundPromotionLease: () => ({ kind: "acquired" }),
        releaseForegroundPromotionLease: () => {},
        getProjection: async () => ({ contextWindow: 200_000 }),
        getSessionModelSelection: () => ({ providerId: "p", modelId: "m" }),
        getPlanEnabled: () => false,
        getSaipenEnabled: () => true,
      },
    },
  };
  context.sessions.set(SESSION, record);
  const admit = async (commandId: string, delivery: "queue" | "startNow") => {
    const id = `queue_${commandId}`;
    await store.saveSessionInput({
      id,
      sessionID: SESSION as never,
      kind: "sendText",
      delivery,
      payload: {
        text: commandId,
        intent: {
          sourceCommandId: commandId,
          queueItemId: id,
          clientId: "ui",
          kind: "sendText",
          admissionSeq: 1,
          admittedAt: 1,
          requestedDelivery: delivery,
          admittedDelivery: delivery,
        },
      },
    });
    return id;
  };
  const rows = () => store.listSessionInputs({ sessionID: SESSION as never, status: "admitted" });
  let seq = 0;
  /** A goal that completed is what makes the bridge look at the queue again. */
  const drain = async () => {
    gateway.ingest(SESSION, {
      ...createSessionEvent(
        SessionEventType.TargetChanged,
        SESSION as never,
        {
          action: "status_updated",
          source: "runtime",
          target: {
            id: "t",
            sessionID: SESSION,
            objective: "x",
            status: seq % 2 ? "active" : "complete",
          },
        } as never,
      ),
      seq: (seq += 1),
    } as never);
    await sleep(40);
  };
  const ran = (id: string) =>
    store.markSessionInputPromoted({
      id,
      sessionID: SESSION as never,
      promotedMessageID: "msg_1" as never,
    });
  return { admit, drain, gateway, ran, rows, state };
}

test("T-826 ghost: a message that already ran leaves the queue instead of pausing it", async (t) => {
  const { admit, drain, gateway, ran, state } = await bridge(t);
  const id = await admit("cmd-ran", "queue");
  state.busy = true;
  await drain();
  assert.equal(gateway.getQueueItem(SESSION, id)?.dispatch.state, "queued", "seeded and waiting");
  await ran(id);
  state.busy = false;
  await sleep(300);
  assert.deepEqual(state.reserveAsked, [id], "one refusal is enough to ask the ledger");
  assert.equal(gateway.getQueueItem(SESSION, id), null);
  assert.equal(state.pauses, 0);
});

test("T-826 ghost: a head another dispatch really owns is still waited for", async (t) => {
  const { admit, drain, gateway, state } = await bridge(t);
  const id = await admit("cmd-owned", "queue");
  await drain();
  await sleep(250);
  assert.ok(state.reserveAsked.length >= 2, "asked again");
  assert.equal(gateway.getQueueItem(SESSION, id)?.queueItemId, id);
  assert.equal(state.pauses, 0);
});

test("T-826 ghost: a direct message of the running turn is not put into the queue", async (t) => {
  const { admit, drain, gateway, state } = await bridge(t);
  const now = await admit("cmd-now", "startNow");
  const later = await admit("cmd-later", "queue");
  state.busy = true;
  await drain();
  assert.equal(gateway.getQueueItem(SESSION, now), null, "the turn may be this very message");
  assert.equal(gateway.getQueueItem(SESSION, later)?.queueItemId, later);
});

test("T-826 ghost: a message left over by a Host that died is still recovered", async (t) => {
  const { admit, drain, gateway } = await bridge(t);
  const id = await admit("cmd-cold", "startNow");
  await drain();
  assert.equal(gateway.getQueueItem(SESSION, id)?.queueItemId, id);
});

test("T-826 ghost: a message whose command is still being admitted is not seeded", async (t) => {
  const { admit, drain, gateway, rows } = await bridge(t);
  await admit("cmd-slow", "startNow");
  const inbox = (gateway as any).inbox;
  const admitting = await inbox.handle({
    commandId: "cmd-slow",
    clientId: "ui",
    sessionId: SESSION,
    type: "sendText",
    payload: { text: "cc" },
    issuedAt: 1,
    baseRevision: 0,
  });
  assert.equal(admitting.kind, "execute");
  await drain();
  assert.equal(gateway.getQueueItem(SESSION, "queue_cmd-slow"), null);
  admitting.settle({ status: "accepted" });
  assert.equal(gateway.seedPersistedQueue(SESSION, await rows()).seeded, 1, "cold again");
});

async function cancel(disposition: QueueItemLedgerDisposition) {
  const dropped: unknown[] = [];
  const ws = mkdtempSync(join(tmpdir(), "zcode-t826-cancel-"));
  const host = {
    getRecord: () => ({
      app: { sessionId: SESSION, removeQueueItem: async () => false },
      workspace: { workspacePath: ws },
    }),
    getQueueItem: () => ({ queueItemId: "queue_x", dispatch: { state: "queued" } }),
    getSessionInputDisposition: async () => disposition,
    dropSettledQueueItem: (...args: unknown[]) => dropped.push(args),
  };
  const error: any = await NATIVE_HANDLERS.deleteQueueItem(
    host as never,
    {
      sessionId: SESSION,
      commandId: "c",
      type: "deleteQueueItem",
      payload: { queueItemId: "queue_x" },
    } as never,
  ).then(
    () => null,
    (cause: unknown) => cause,
  );
  rmSync(ws, { recursive: true, force: true });
  return { code: error?.reasonCode, dropped };
}

test("T-826 ghost: cancelling such a message takes it away and says what became of it", async () => {
  assert.deepEqual(await cancel("promoted"), {
    code: "queue.alreadyConsumed",
    dropped: [[SESSION, "queue_x", true]],
  });
  assert.deepEqual((await cancel("cancelled")).dropped, [[SESSION, "queue_x", false]]);
  assert.deepEqual((await cancel("admitted")).dropped, [], "still pending: nothing is dropped");
  assert.deepEqual((await cancel("missing")).dropped, [], "no proof: nothing is dropped");
});

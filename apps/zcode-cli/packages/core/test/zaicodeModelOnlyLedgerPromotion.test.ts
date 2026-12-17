import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { SessionEventType } from "@zcode/contracts";
import { promoteLedgerInputToSyntheticNotice } from "../src/runtime/methods/pending-input-ledger.js";
import { discardHeldPendingInputById } from "../src/runtime/methods/steering.js";

/**
 * Live 2026-12-17 (sess_228b5bff): the background supervisor's automatic `cc`
 * (`auto-recover-…`, startNow) was admitted to the session_input ledger, routed
 * to the goal continuation and ran a full turn. That turn is model-only: its
 * input is a synthetic notice, never a user prompt, so nothing promoted the
 * ledger row. It stayed admitted, the Host re-seeded it as the queue head every
 * five seconds for hours, and the auto-drain refused it as reserved.
 */

const SESSION = "sess_model_only";
const trace = { traceId: "trace-model-only" } as any;

function ledgerRow(id: string, status = "admitted", sessionID = SESSION) {
  const sourceCommandId = id.replace(/^queue_/, "");
  const intent = {
    sourceCommandId,
    queueItemId: id,
    clientId: "client-1",
    kind: "sendText",
    admissionSeq: 1,
    admittedAt: 1_700_000_000_000,
    requestedDelivery: "startNow",
    admittedDelivery: "startNow",
  };
  return {
    id,
    sessionID,
    kind: "sendText",
    delivery: "startNow",
    admittedSequence: 1,
    status,
    payload: { text: "cc", intent, conversationInputIntent: intent },
  } as any;
}

function harness(options: { row?: any; failMark?: boolean; activeInputId?: string; reserved?: [string, string] } = {}) {
  const events: any[] = [];
  const marked: any[] = [];
  const infos: Array<{ message: string; context: Record<string, unknown> }> = [];
  const warns: Array<{ message: string; context: Record<string, unknown> }> = [];
  const runtime: any = {
    sessionId: SESSION,
    activeTurn: options.activeInputId
      ? { turnId: "turn_active", inputId: options.activeInputId, pendingInputs: [] }
      : undefined,
    pendingInputReservations: new Map(options.reserved ? [options.reserved] : []),
    pendingInputEdits: new Set<string>(),
    pendingInputDrains: 0,
    logger: {
      debug() {},
      info: (message: string, context: Record<string, unknown>) => infos.push({ message, context }),
      warn: (message: string, context: Record<string, unknown>) => warns.push({ message, context }),
    },
    sessionStore: {
      getSessionInputById: async (id: string) =>
        options.row && options.row.id === id ? options.row : null,
      messages: async () => [],
      markSessionInputPromoted: async (input: any) => {
        if (options.failMark) throw new Error("ledger write failed");
        marked.push(input);
        if (options.row && options.row.id === input.id) options.row.status = "promoted";
      },
      settleSessionInput: async (input: any) => {
        if (options.row && options.row.id === input.id) options.row.status = input.status;
      },
    },
    rebuildProjection: async () => ({ pendingSteerInputs: [] }),
    createEvent: (type: string, payload: unknown) => ({ type, payload }),
    appendEvent: async (event: any) => {
      events.push(event);
    },
  };
  return { runtime, events, marked, infos, warns };
}

test("model-only turn: an admitted ledger row is promoted to the synthetic notice", async () => {
  const id = "queue_auto-recover-sess_model_only-1";
  const h = harness({ row: ledgerRow(id) });

  const promoted = await promoteLedgerInputToSyntheticNotice.call(h.runtime, {
    sessionInputId: id,
    messageID: "msg_notice" as any,
    sourceCommandId: "auto-recover-sess_model_only-1",
    traceContext: trace,
  });

  assert.equal(promoted, true);
  assert.deepEqual(h.marked, [{ id, sessionID: SESSION, promotedMessageID: "msg_notice" }]);
  assert.equal(h.events.length, 1);
  assert.equal(h.events[0].type, SessionEventType.SessionInputPromoted);
  assert.deepEqual(h.events[0].payload, {
    pendingInputId: id,
    sourceCommandId: "auto-recover-sess_model_only-1",
    messageId: "msg_notice",
  });
});

test("model-only turn: a settled, foreign or missing row is left as it is", async () => {
  for (const row of [
    ledgerRow("queue_done", "promoted"),
    ledgerRow("queue_done", "cancelled"),
    ledgerRow("queue_done", "admitted", "sess_other"),
    undefined,
  ]) {
    const h = harness({ row });
    const promoted = await promoteLedgerInputToSyntheticNotice.call(h.runtime, {
      sessionInputId: "queue_done",
      messageID: "msg_notice" as any,
      traceContext: trace,
    });
    assert.equal(promoted, false);
    assert.deepEqual(h.marked, []);
    assert.deepEqual(h.events, [], "no promotion is announced for a row this turn did not settle");
  }
});

test("model-only turn: a failed ledger write is logged and announces nothing", async () => {
  const id = "queue_write_fails";
  const h = harness({ row: ledgerRow(id), failMark: true });
  const promoted = await promoteLedgerInputToSyntheticNotice.call(h.runtime, {
    sessionInputId: id,
    messageID: "msg_notice" as any,
    traceContext: trace,
  });
  assert.equal(promoted, false);
  assert.deepEqual(h.events, []);
  assert.equal(h.warns[0]?.context.event, "session_input.promote_mark_failed");
});

test("model-only turn: the turn's model-only branch settles its ledger input", () => {
  // The wiring is one call inside executeTurn's model-only branch; pin that it
  // stays there, after the synthetic notice is persisted and only for an
  // intent that names a ledger row.
  const source = readFileSync(new URL("../src/runtime/methods/turn.ts", import.meta.url), "utf8");
  const branch = source.slice(
    source.indexOf('options?.inputVisibility === "model-only"'),
    source.indexOf("} else if (options?.skipInputRecord !== true) {"),
  );
  assert.ok(branch.length > 0, "model-only branch found");
  const notice = branch.indexOf("persistSyntheticUserNoticeForSession");
  const promote = branch.indexOf("promoteLedgerInputToSyntheticNotice.call(this");
  assert.ok(notice >= 0 && promote > notice, "the ledger row is settled after the notice exists");
  assert.match(branch, /if \(options\.intent\?\.queueItemId\)/);
});

test("queue removal refusal names the branch that refused", async () => {
  const refusalOf = (h: ReturnType<typeof harness>) =>
    h.infos.find((entry) => entry.context.event === "turn.steer.remove_refused")?.context.refusal;

  const missing = harness();
  assert.equal(await discardHeldPendingInputById.call(missing.runtime, "queue_gone", trace), false);
  assert.equal(refusalOf(missing), "ledger_row_missing");

  const settled = harness({ row: ledgerRow("queue_settled", "cancelled") });
  assert.equal(await discardHeldPendingInputById.call(settled.runtime, "queue_settled", trace), false);
  assert.equal(refusalOf(settled), "ledger_row_settled");

  const owned = harness({ row: ledgerRow("queue_cmd-live"), activeInputId: "cmd-live" });
  assert.equal(await discardHeldPendingInputById.call(owned.runtime, "queue_cmd-live", trace), false);
  assert.equal(refusalOf(owned), "owned_by_active_turn");

  const reserved = harness({ row: ledgerRow("queue_res"), reserved: ["queue_res", "res-other"] });
  assert.equal(await discardHeldPendingInputById.call(reserved.runtime, "queue_res", trace), false);
  assert.equal(refusalOf(reserved), "reserved_by_other_dispatch");

  const ghost = harness({ row: ledgerRow("queue_ghost") });
  assert.equal(await discardHeldPendingInputById.call(ghost.runtime, "queue_ghost", trace), true);
  assert.equal(refusalOf(ghost), undefined, "a removal that succeeds logs no refusal");
});

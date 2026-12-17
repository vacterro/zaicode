import assert from "node:assert/strict";
import test from "node:test";
import { SessionEventType } from "@zcode/contracts";
import { executeManualCompact } from "../src/runtime/methods/compact.js";
import { adoptAdmittedPendingInput } from "../src/runtime/methods/pending-input-recovery.js";

/**
 * Live 2026-12-17 (isolated acceptance profile, idle session): a direct
 * `/compact` was admitted to the session_input ledger and compacted the
 * conversation. A manual compact writes no user message, so nothing promoted
 * its ledger row. It stayed admitted, the Host re-seeded it from the ledger as
 * soon as the session was idle ("v4 auto-drain seeded the queue from the
 * durable ledger") and ran the same compact again: 1,717 times in two and a
 * half minutes, the model asked once more each time it had anything to compact.
 *
 * These tests run the real `executeManualCompact` and pin that every ending
 * settles the compact's own ledger row and nothing else.
 */

const SESSION = "sess_manual_compact";
const COMMAND = "cmd-compact-1";
const trace = { traceId: "trace-manual-compact" } as never;

type Row = {
  id: string;
  sessionID: string;
  kind: string;
  delivery: string;
  admittedSequence: number;
  status: string;
  statusReason?: string;
  promotedMessageID?: string;
  payload: Record<string, unknown>;
};

function ledgerRow(commandId: string, kind = "compact", sequence = 1): Row {
  const intent = {
    sourceCommandId: commandId,
    queueItemId: `queue_${commandId}`,
    clientId: "client-1",
    kind,
    admissionSeq: sequence,
    admittedAt: 1_700_000_000_000 + sequence,
    requestedDelivery: "startNow",
    admittedDelivery: "startNow",
  };
  return {
    id: `queue_${commandId}`,
    sessionID: SESSION,
    kind,
    delivery: "startNow",
    admittedSequence: sequence,
    status: "admitted",
    payload: {
      text: kind === "compact" ? "/compact" : "hello",
      intent,
      conversationInputIntent: intent,
    },
  };
}

type Ending = "compacted" | "skipped" | "fails" | "stopped" | "no-summary";

function harness(
  rows: Row[],
  ending: Ending,
  options: { persistFails?: boolean; appendFails?: string } = {},
) {
  const events: Array<{ type: string; payload: Record<string, unknown> }> = [];
  const warns: string[] = [];
  const abort = new AbortController();
  const runtime: any = {
    sessionId: SESSION,
    turnNumber: 1,
    queueAutoDrain: true,
    queueExternalDrainActive: false,
    activeForegroundExecution: undefined,
    logger: {
      debug() {},
      info() {},
      warn: (_message: string, context: { event?: string }) => warns.push(String(context?.event)),
      error() {},
    },
    beginActiveTurn: () => ({}),
    finishActiveTurn: () => {},
    ensureSessionPersisted: async () => {
      if (options.persistFails) throw new Error("session store unavailable");
    },
    createEvent: (type: string, payload: Record<string, unknown>) => ({
      type,
      payload,
      sessionId: SESSION,
      timestamp: new Date(),
    }),
    appendEvent: async (event: { type: string; payload: Record<string, unknown> }) => {
      if (event.type === options.appendFails) throw new Error(`append ${event.type} failed`);
      events.push(event);
    },
    messageHistory: { getCacheStats: () => ({}) },
    rebuildProjection: async () => ({ pendingSteerInputs: [] }),
    compactActiveConversation: async (
      _instructions: unknown,
      _trace: unknown,
      turnEvents: Array<{ type: string; payload: Record<string, unknown> }>,
    ) => {
      if (ending === "fails") throw new Error("provider refused the summary");
      if (ending === "stopped") {
        abort.abort();
        throw new Error("aborted");
      }
      if (ending === "skipped") {
        return { displayText: "up to date", entries: [], outcome: "skipped", tokenCount: 1 };
      }
      if (ending === "no-summary") {
        return { displayText: "Compacted", entries: [], outcome: "compacted", tokenCount: 1 };
      }
      turnEvents.push({
        type: SessionEventType.CompactBoundary,
        payload: { summaryMessageId: "msg_summary" },
      });
      return { displayText: "Compacted", entries: [], outcome: "compacted", tokenCount: 1 };
    },
    sessionStore: {
      messages: async () => [],
      listSessionInputs: async (input: { sessionID: string; status?: string }) =>
        rows.filter(
          (row) => row.sessionID === input.sessionID && (!input.status || row.status === input.status),
        ),
      getSessionInputById: async (id: string) => rows.find((row) => row.id === id) ?? null,
      markSessionInputPromoted: async (input: { id: string; promotedMessageID: string }) => {
        const row = rows.find((candidate) => candidate.id === input.id);
        if (row?.status === "admitted") {
          row.status = "promoted";
          row.promotedMessageID = input.promotedMessageID;
        }
      },
      settleSessionInput: async (input: { id: string; status: string; reason?: string }) => {
        const row = rows.find((candidate) => candidate.id === input.id);
        if (row?.status === "admitted") {
          row.status = input.status;
          row.statusReason = input.reason;
        }
      },
    },
  };
  const run = () =>
    executeManualCompact.call(
      runtime,
      "/compact",
      undefined,
      "turn_compact" as never,
      trace,
      abort.signal,
      COMMAND,
    );
  return { runtime, events, warns, run };
}

test("a manual compact that compacts promotes its ledger input to the summary message", async () => {
  const rows = [ledgerRow(COMMAND)];
  const h = harness(rows, "compacted");
  await h.run();
  assert.equal(rows[0]!.status, "promoted", "the Host has nothing left to re-seed");
  assert.equal(rows[0]!.promotedMessageID, "msg_summary");
  const promoted = h.events.find((event) => event.type === SessionEventType.SessionInputPromoted);
  assert.deepEqual(promoted?.payload, {
    pendingInputId: `queue_${COMMAND}`,
    sourceCommandId: COMMAND,
    messageId: "msg_summary",
  });
});

test("a manual compact with nothing to compact discards its ledger input as not needed", async () => {
  const rows = [ledgerRow(COMMAND)];
  await harness(rows, "skipped").run();
  assert.equal(rows[0]!.status, "discarded");
  assert.equal(rows[0]!.statusReason, "compact_skipped");
});

test("a failed manual compact fails its ledger input instead of running again", async () => {
  const rows = [ledgerRow(COMMAND)];
  await assert.rejects(harness(rows, "fails").run());
  assert.equal(rows[0]!.status, "failed");
  assert.equal(rows[0]!.statusReason, "compact_failed");
});

test("a stopped manual compact cancels its ledger input", async () => {
  const rows = [ledgerRow(COMMAND)];
  await assert.rejects(harness(rows, "stopped").run());
  assert.equal(rows[0]!.status, "cancelled");
  assert.equal(rows[0]!.statusReason, "compact_cancelled");
});

test("only the compact's own row is settled: queued messages and other compacts stay admitted", async () => {
  const rows = [
    ledgerRow("cmd-text", "sendText", 1),
    ledgerRow("cmd-compact-other", "compact", 2),
    ledgerRow(COMMAND, "compact", 3),
  ];
  await harness(rows, "compacted").run();
  assert.deepEqual(
    rows.map((row) => [row.id, row.status]),
    [
      ["queue_cmd-text", "admitted"],
      ["queue_cmd-compact-other", "admitted"],
      [`queue_${COMMAND}`, "promoted"],
    ],
  );
});

test("a compact with no admitted input (CLI, or a row already settled) changes nothing", async () => {
  const rows = [ledgerRow(COMMAND)];
  rows[0]!.status = "cancelled";
  const h = harness(rows, "compacted");
  await h.run();
  assert.equal(rows[0]!.status, "cancelled");
  assert.equal(
    h.events.some((event) => event.type === SessionEventType.SessionInputPromoted),
    false,
  );
});

test("a compact that fails before it starts still settles its input (independent review)", async () => {
  const rows = [ledgerRow(COMMAND)];
  await assert.rejects(harness(rows, "compacted", { persistFails: true }).run(), /session store unavailable/);
  assert.equal(rows[0]!.status, "failed", "pre-fix: the row stayed admitted and was re-seeded");
});

test("a compaction whose turn end could not be written is still the compaction it was", async () => {
  const rows = [ledgerRow(COMMAND)];
  const h = harness(rows, "compacted", { appendFails: SessionEventType.TurnComplete });
  await assert.rejects(h.run());
  assert.equal(rows[0]!.status, "promoted");
  assert.equal(rows[0]!.promotedMessageID, "msg_summary");
});

test("a promotion that cannot be announced never turns a compaction into a failed turn", async () => {
  const rows = [ledgerRow(COMMAND)];
  const h = harness(rows, "compacted", { appendFails: SessionEventType.SessionInputPromoted });
  const result = await h.run();
  assert.equal(result.response, "Compacted");
  assert.equal(rows[0]!.status, "promoted", "the durable row moved; only the announcement failed");
  assert.ok(h.warns.includes("session_input.compact_settle_failed"));
});

test("a compaction with no summary to point at is settled, not run again", async () => {
  const rows = [ledgerRow(COMMAND)];
  await harness(rows, "no-summary").run();
  assert.equal(rows[0]!.status, "discarded");
  assert.equal(rows[0]!.statusReason, "compact_without_summary");
});

/**
 * Rows the earlier build left admitted: the compaction ran, the row did not move.
 * The Host re-seeds such a row and promotion first adopts it; the finished
 * compaction's timeline part is the proof that its input already ran.
 */
function adoptHarness(row: Row, part: Record<string, unknown> | undefined) {
  const events: Array<{ type: string; payload: Record<string, unknown> }> = [];
  const marked: Array<{ id: string; promotedMessageID: string }> = [];
  const runtime: any = {
    sessionId: SESSION,
    activeTurn: undefined,
    logger: { debug() {}, info() {}, warn() {} },
    rebuildProjection: async () => ({ pendingSteerInputs: [] }),
    appendEvent: async (event: { type: string; payload: Record<string, unknown> }) => {
      events.push(event);
    },
    sessionStore: {
      getSessionInputById: async (id: string) => (id === row.id ? row : null),
      messages: async () =>
        part
          ? [
              {
                info: { id: "msg_timeline", role: "assistant" },
                parts: [{ type: "timeline", ...part }],
              },
            ]
          : [],
      markSessionInputPromoted: async (input: { id: string; promotedMessageID: string }) => {
        marked.push(input);
        if (row.status === "admitted") row.status = "promoted";
      },
    },
  };
  return { runtime, events, marked };
}

const finishedCompaction = {
  timelineType: "context_compaction",
  sourceCommandId: COMMAND,
  status: "completed",
};

test("a compact row whose compaction already finished is settled, never run again", async () => {
  for (const status of ["completed", "skipped", "failed"]) {
    const row = ledgerRow(COMMAND);
    const h = adoptHarness(row, { ...finishedCompaction, status });
    assert.equal(await adoptAdmittedPendingInput(h.runtime, row.id, trace), false, status);
    assert.equal(row.status, "promoted", status);
    assert.deepEqual(h.marked[0]?.promotedMessageID, "msg_timeline");
    assert.equal(
      h.events.some((event) => event.type === SessionEventType.TurnSteerQueued),
      false,
      `${status}: nothing is queued to run again`,
    );
  }
});

test("a compaction a crash or a Stop cut runs once more: an unfinished or unknown status is no proof", async () => {
  for (const status of ["started", "retrying", "interrupted", "cancelled", undefined]) {
    const row = ledgerRow(COMMAND);
    const h = adoptHarness(row, { ...finishedCompaction, status });
    assert.equal(await adoptAdmittedPendingInput(h.runtime, row.id, trace), true, String(status));
    assert.equal(row.status, "admitted", String(status));
    assert.equal(h.events[0]?.type, SessionEventType.TurnSteerQueued);
  }
});

test("a compaction proves only a compact row: a message with the same command id still runs", async () => {
  const row = ledgerRow(COMMAND, "sendText");
  const h = adoptHarness(row, finishedCompaction);
  assert.equal(await adoptAdmittedPendingInput(h.runtime, row.id, trace), true);
  assert.equal(row.status, "admitted");
  assert.deepEqual(h.marked, []);
});

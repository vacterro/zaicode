import assert from "node:assert/strict";
import test from "node:test";
import {
  formatToolLatencyBreakdown,
  rankToolLatencyEvents,
  toolLatencySessionBreakdown,
  toolLatencyTurnsFromSession,
  type ToolLatencySessionMessage,
} from "../src/zaicodeToolLatencySession.js";

/** One recorded turn: user ingress, model request, two tools, turn close. */
const recordedTurn: ToolLatencySessionMessage[] = [
  {
    info: { role: "user", messageId: "msg-user-1", time: { created: 1_000_000 } },
    parts: [{ type: "text" }],
  },
  {
    info: { role: "assistant", messageId: "msg-assistant-1", time: { created: 1_020_000, completed: 1_900_000 } },
    parts: [
      { type: "step-start" },
      {
        type: "tool",
        callId: "call-1",
        tool: "bash",
        state: { status: "completed", startedAt: 1_140_000, completedAt: 1_148_000 },
      },
      {
        type: "tool",
        callId: "call-2",
        tool: "read",
        state: { status: "completed", startedAt: 1_160_000, completedAt: 1_169_994 },
      },
      { type: "step-finish" },
    ],
  },
];

test("T-729/01: a recorded turn yields a breakdown whose parts sum to the turn wall clock", () => {
  const turns = toolLatencyTurnsFromSession(recordedTurn);
  assert.equal(turns.length, 1);
  const ledger = turns[0]?.ledger;
  assert.ok(ledger);
  assert.equal(ledger.start, 1_000_000);
  assert.equal(ledger.end, 1_900_000);
  assert.equal(ledger.closed, true);
  assert.equal(ledger.end - ledger.start, 900_000);
  assert.equal(ledger.toolExecutionMs, 17_994);
  assert.equal(ledger.unattributedMs, 882_006);
  assert.equal(ledger.attributedMs + ledger.unattributedMs, 900_000);
  assert.ok(Math.abs(ledger.coverage - 17_994 / 900_000) < 1e-12);

  const byStage = Object.fromEntries(ledger.stageTotals.map((total) => [total.stage, total.ms]));
  assert.equal(byStage.ingress_to_admission, undefined);
  assert.equal(byStage.dispatch_to_first_output, undefined);
  assert.equal(byStage.tool_execution, 17_994);
  assert.equal(byStage.unattributed, 882_006);
});

test("T-729/02: missing provider measurements do not inflate coverage", () => {
  const { summary } = toolLatencySessionBreakdown(recordedTurn);
  assert.equal(summary.turns, 1);
  assert.equal(summary.elapsedMs, 900_000);
  assert.equal(summary.toolExecutionMs, 17_994);
  const stages = summary.stageTotals.map((total) => total.stage);
  assert.ok(!stages.includes("dispatch_to_first_output"));
  assert.ok(stages.includes("tool_execution"));
  assert.equal(summary.interToolMs.count, 1);
  assert.equal(summary.interToolMs.p50, 12_000);
  // A transcript records no result delivery, so the finding is structural and
  // reported once instead of once per tool.
  assert.deepEqual(
    summary.violations.map((violation) => violation.code),
    ["DELIVERY_NOT_RECORDED"],
  );
  assert.match(summary.violations[0]?.detail ?? "", /2 tool result/);
});

test("T-729/03: the same marks produce the same numbers on replay", () => {
  const first = toolLatencySessionBreakdown(recordedTurn);
  const second = toolLatencySessionBreakdown(recordedTurn);
  assert.deepEqual(second, first);
  const text = formatToolLatencyBreakdown(first);
  assert.equal(formatToolLatencyBreakdown(second), text);
  assert.match(text, /# Turn latency breakdown — 1 turn\(s\), wall 15\.00 min/);
  assert.match(text, /tool wall time 17\.99 s, cumulative tool duration 17\.99 s, unattributed 14\.70 min, coverage 2\.00%/);
  assert.match(text, /- msg-user-1: 15\.00 min, coverage 2\.00%/);
  assert.match(text, /lifecycle: DELIVERY_NOT_RECORDED/);
});

test("T-729/04: a turn with no recorded timing is skipped, not reported as fast", () => {
  const turns = toolLatencyTurnsFromSession([
    { info: { role: "user", messageId: "u", time: { created: 5 } }, parts: [] },
    { info: { role: "assistant", messageId: "unfinished", time: { created: Number.NaN } }, parts: [] },
  ]);
  assert.deepEqual(turns, []);
  const { summary } = toolLatencySessionBreakdown([]);
  assert.equal(summary.turns, 0);
  assert.equal(summary.coverage, 0);
  assert.equal(summary.stageTotals.length, 0);
});

function user(messageId: string, created: number, extra: Partial<ToolLatencySessionMessage["info"]> = {}): ToolLatencySessionMessage {
  return { info: { role: "user", messageId, time: { created }, ...extra }, parts: [] };
}

function response(
  messageId: string,
  parentMessageId: string | undefined,
  created: number,
  completed?: number,
  parts: ToolLatencySessionMessage["parts"] = [],
): ToolLatencySessionMessage {
  return { info: { role: "assistant", messageId, parentMessageId, time: { created, completed } }, parts };
}

test("L01/L02: three assistant responses cover one 60-second turn and idle gaps are excluded", () => {
  const { summary, turns } = toolLatencySessionBreakdown([
    user("u1", 0),
    response("a1", "u1", 1_000, 20_000),
    response("a2", "u1", 21_000, 40_000),
    response("a3", "u1", 41_000, 60_000),
    user("u2", 70_000),
    response("a4", "u2", 71_000, 80_000),
  ]);
  assert.equal(summary.elapsedMs, 70_000);
  assert.equal(summary.turns, 2);
  assert.deepEqual(turns.map((turn) => turn.turnId), ["u1", "u2"]);
  assert.equal(turns[0]?.ledger.end, 60_000);
  assert.equal(summary.coverage, 0);
});

test("L03/L08: guide and synthetic rows preserve the turn, and missing parents stay unresolved", () => {
  const messages = [
    user("u1", 0),
    response("a1", "u1", 5, 15),
    user("guide", 16, { metadata: { steerDelivery: "guide" } }),
    user("notice", 17, { synthetic: true }),
    response("a2", "guide", 20, 25),
    response("a3", undefined, 26, 30),
    response("a4", "future", 35, 40),
    user("future", 50),
  ];
  const result = toolLatencySessionBreakdown(messages);
  assert.deepEqual(toolLatencySessionBreakdown(messages), result);
  assert.deepEqual(result.turns.map(({ turnId, ledger }) => [turnId, ledger.start, ledger.end]), [
    ["u1", 0, 30],
    ["a4", 35, 40],
  ]);
});

test("L04/L05/L06/L07/L10: parallel and nested intervals cover wall once, retries retain their durations", () => {
  const tool = (callId: string, startedAt: number, completedAt: number) => ({
    type: "tool", callId, state: { startedAt, completedAt },
  });
  const { summary, turns } = toolLatencySessionBreakdown([
    user("outer", 0),
    response("a1", "outer", 2, 55, [tool("call-1", 10, 50), tool("call-2", 15, 25)]),
    user("nested", 20),
    response("child", "nested", 21, 40, [tool("child-tool", 22, 38)]),
    response("retry", "outer", 56, 70, [tool("call-1", 57, 68)]),
    response("active", "outer", 75),
  ]);
  assert.equal(summary.elapsedMs, 75);
  assert.equal(summary.toolExecutionMs, 51);
  assert.equal(summary.cumulativeToolExecutionMs, 77);
  assert.equal(summary.unattributedMs, 24);
  assert.equal(turns[0]?.ledger.closed, false);
  assert.equal(turns[0]?.ledger.end, 75);
  assert.ok(!summary.violations.some((violation) => violation.code === "DUPLICATE_DISPATCH"));
});

test("L09: a long transcript resolves prior turn owners without rescanning message prefixes", () => {
  const input = user("long", 0);
  let classifications = 0;
  const messages = Array.from({ length: 10_000 }, (_, index) => {
    const message = response(`a${index}`, undefined, index * 10 + 1, (index + 1) * 10);
    Object.defineProperty(message.info, "role", { get: () => { classifications++; return "assistant"; } });
    return message;
  });
  const result = toolLatencySessionBreakdown([input, ...messages]);
  assert.equal(result.summary.turns, 1);
  assert.equal(result.summary.elapsedMs, 100_000);
  assert.ok(classifications <= messages.length * 3);
});

test("persisted SDK and tool checkpoints attribute their real spans without borrowing unknown gaps", () => {
  const message = response("model", "u1", 5, 85, [{
    type: "tool", tool: "read", callId: "read-1", state: { startedAt: 35, completedAt: 50, status: "completed" },
  }]);
  message.info.timing = {
    provider: [{ invokedAt: 10, firstContentAt: 20, endedAt: 30 }],
    tools: [{ callId: "read-1", initializedAt: 32, serializedAt: 53, persistedAt: 58, availableToHistoryAt: 61 }],
  };
  const breakdown = toolLatencySessionBreakdown([user("u1", 0), message]);
  const stages = Object.fromEntries(breakdown.summary.stageTotals.map(({ stage, ms }) => [stage, ms]));
  assert.deepEqual(stages, {
    unattributed: 36,
    tool_execution: 15,
    dispatch_to_first_output: 10,
    provider_streaming: 10,
    tool_result_persistence: 5,
    output_to_tool_admission: 3,
    tool_result_serialization: 3,
    result_delivery_wait: 3,
  });
  assert.deepEqual(breakdown.summary.violations, []);
  assert.match(formatToolLatencyBreakdown(breakdown, { includeToolEvents: true }),
    /read \(model\/read-1\) completed · initialized 1970-01-01T00:00:00\.032Z.*execution 15 ms/);
});

test("a persisted compaction contributes measured time without creating another operator turn", () => {
  const { summary, turns } = toolLatencySessionBreakdown([
    user("u1", 0),
    {
      info: {
        role: "assistant", messageId: "compact", parentMessageId: "u1",
        time: { created: 4, completed: 14 },
        semantics: { origin: "system", kind: "timeline_event" },
      },
      parts: [{ type: "timeline", timelineType: "context_compaction", phase: "pre_request", time: { start: 4, end: 14 } }],
    },
    response("a1", "u1", 20, 40),
  ]);
  assert.equal(summary.turns, 1);
  assert.equal(turns[0]?.responseCount, 1);
  assert.equal(summary.elapsedMs, 40);
  assert.equal(summary.unattributedMs, 30);
  assert.ok(summary.stageTotals.some(({ stage, ms }) => stage === "context_compaction" && ms === 10));
});

test("T-734: slowest recorded events rank by measured span and keep open calls explicit", () => {
  const tool = (callId: string, startedAt: number, completedAt?: number) => ({
    type: "tool", callId, tool: callId, state: { startedAt, completedAt, status: completedAt ? "completed" : "running" },
  });
  const { turns } = toolLatencySessionBreakdown([
    user("u1", 0),
    response("a1", "u1", 5, 200, [
      tool("fast", 10, 20),
      tool("slow", 30, 190),
      tool("open", 195),
    ]),
  ]);
  const ranked = rankToolLatencyEvents(turns, 5);
  assert.deepEqual(ranked.map((event) => event.name), ["slow", "fast", "open"]);
  assert.equal(ranked[0]?.durationMs, 160);
  assert.equal(ranked[1]?.durationMs, 10);
  assert.equal(ranked[2]?.durationMs, null);
  assert.deepEqual(rankToolLatencyEvents(turns, 2).map((event) => event.name), ["slow", "fast"]);
});

test("T823: latest response separates a queue wait from execution without extending replay", async () => {
  const { latestToolLatencySnapshot } = await import("../src/zaicodeToolLatencySession.js");
  const messages = [user("u", 1), response("a", "u", 10, undefined, [
    { type: "tool", tool: "Bash", callId: "q", metadata: { toolInitializedAt: 12 }, state: { status: "pending" } },
    { type: "tool", tool: "Read", callId: "r", state: { status: "running", startedAt: 27 } },
    { type: "tool", tool: "Legacy", callId: "l", state: { status: "pending" } },
    { type: "tool", tool: "Future", callId: "f", state: { status: "running", startedAt: 120 } },
  ])];
  const replay = toolLatencySessionBreakdown(messages);
  assert.deepEqual(latestToolLatencySnapshot(messages, 100), [
    { id: "a/q", name: "Bash", status: "pending", elapsedMs: 88, waitingFor: { kind: "running_tools", tools: ["Read", "Future"] } },
    { id: "a/r", name: "Read", status: "running", elapsedMs: 73 },
    { id: "a/l", name: "Legacy", status: "pending", elapsedMs: null, waitingFor: { kind: "running_tools", tools: ["Read", "Future"] } },
    { id: "a/f", name: "Future", status: "running", elapsedMs: null },
  ]);
  assert.deepEqual(replay.summary.violations, []);
  assert.deepEqual(toolLatencySessionBreakdown(messages), replay);
  assert.deepEqual(latestToolLatencySnapshot([...messages, user("next", 125)], 140), []);
  assert.deepEqual(latestToolLatencySnapshot([...messages, response("b", "u", 125, 130)], 140), []);
  assert.equal(latestToolLatencySnapshot([...messages, user("guide", 121, { synthetic: true })], 140).length, 4);
});

test("T823: timing export scrubs untrusted IDs and names without modifying local events", () => {
  const secret = "sk-abcdefghijklmnopqrst";
  const messages = [user("token=privateValue", 1), response("a", "token=privateValue", 10, 90, [
    { type: "tool", tool: "Bearer rawValue", callId: secret, state: { status: "completed", startedAt: 27, completedAt: 50 } },
  ])];
  const breakdown = toolLatencySessionBreakdown(messages);
  const text = formatToolLatencyBreakdown(breakdown, { includeToolEvents: true });
  assert.doesNotMatch(text, /privateValue|rawValue|abcdefghijklmnopqrst/);
  assert.match(text, /execution 23 ms/);
  assert.equal(breakdown.turns[0]?.toolEvents[0]?.id, "a/" + secret);
});

import assert from "node:assert/strict";
import test from "node:test";
import {
  buildToolLatencyLedger,
  latencyQuantiles,
  summarizeToolLatencySession,
  toolLatencyStageTotals,
  type ToolLatencyMark,
} from "../src/zaicodeToolLatencyLedger.js";
import { evaluateToolProgress, mutationRetryDecision } from "../src/zaicodeToolLatencyWatchdog.js";

test("T-727/01: a fully observed turn is 100% attributed with no invented time", () => {
  const marks: ToolLatencyMark[] = [
    { kind: "ingress", at: 1_000 },
    { kind: "admission", at: 1_100 },
    { kind: "provider_dispatch", at: 1_200 },
    { kind: "first_output", at: 3_000 },
    { kind: "tool_queued", at: 3_050, toolId: "t1" },
    { kind: "tool_started", at: 3_100, toolId: "t1" },
    { kind: "tool_ended", at: 3_600, toolId: "t1" },
    { kind: "tool_result_serialized", at: 3_650, toolId: "t1" },
    { kind: "tool_result_delivered", at: 3_700, toolId: "t1" },
    { kind: "turn_end", at: 4_000 },
  ];
  const ledger = buildToolLatencyLedger(marks);
  assert.equal(ledger.start, 1_000);
  assert.equal(ledger.end, 4_000);
  assert.equal(ledger.closed, true);
  assert.equal(ledger.unattributedMs, 0);
  assert.equal(ledger.coverage, 1);
  assert.equal(ledger.toolExecutionMs, 500);
  assert.deepEqual(ledger.tools, ["t1"]);
  assert.deepEqual(ledger.violations, []);
  const byStage = Object.fromEntries(ledger.stageTotals.map((total) => [total.stage, total.ms]));
  assert.equal(byStage.ingress_to_admission, 100);
  assert.equal(byStage.admission_to_dispatch, 100);
  assert.equal(byStage.dispatch_to_first_output, 1_800);
  assert.equal(byStage.output_to_tool_admission, 100);
  assert.equal(byStage.tool_execution, 500);
  assert.equal(byStage.tool_result_serialization, 50);
  assert.equal(byStage.result_delivery_wait, 50);
  assert.equal(byStage.awaiting_next_request, 300);
  assert.equal(Object.values(byStage).reduce<number>((sum, value) => sum + (value ?? 0), 0), 3_000);
});

test("T-727/02: the incident shape (2h34m wall, 17.894 s of tools) names where the time went", () => {
  const marks: ToolLatencyMark[] = [
    { kind: "ingress", at: 0 },
    { kind: "admission", at: 200 },
    { kind: "provider_dispatch", at: 300 },
    { kind: "first_output", at: 120_000 },
    { kind: "tool_queued", at: 120_050, toolId: "t1" },
    { kind: "tool_started", at: 120_100, toolId: "t1" },
    { kind: "tool_ended", at: 128_000, toolId: "t1" },
    { kind: "tool_result_serialized", at: 128_050, toolId: "t1" },
    { kind: "tool_result_delivered", at: 128_100, toolId: "t1" },
    { kind: "provider_dispatch", at: 128_200 },
    { kind: "first_output", at: 9_200_000 },
    { kind: "tool_queued", at: 9_200_050, toolId: "t2" },
    { kind: "tool_started", at: 9_200_100, toolId: "t2" },
    { kind: "tool_ended", at: 9_210_094, toolId: "t2" },
    { kind: "tool_result_serialized", at: 9_210_144, toolId: "t2" },
    { kind: "tool_result_delivered", at: 9_210_194, toolId: "t2" },
    { kind: "turn_end", at: 9_240_000 },
  ];
  const ledger = buildToolLatencyLedger(marks);
  assert.equal(ledger.end - ledger.start, 9_240_000);
  assert.equal(ledger.toolExecutionMs, 17_894);
  assert.equal(ledger.coverage, 1);
  assert.equal(ledger.unattributedMs, 0);
  const dominant = ledger.stageTotals[0];
  assert.equal(dominant?.stage, "dispatch_to_first_output");
  assert.equal(dominant?.ms, 9_191_500);
  assert.ok((dominant?.share ?? 0) > 0.99);

  const summary = summarizeToolLatencySession([ledger]);
  assert.equal(summary.turns, 1);
  assert.equal(summary.elapsedMs, 9_240_000);
  assert.equal(summary.toolExecutionMs, 17_894);
  assert.equal(summary.interToolMs.count, 1);
  assert.equal(summary.interToolMs.p50, 9_072_100);
  assert.equal(summary.toolExecution.p95, 9_994);
  assert.equal(summary.stageTotals[0]?.stage, "dispatch_to_first_output");
});

test("T-727/03: unobserved time is reported as unattributed instead of being folded into a stage", () => {
  const ledger = buildToolLatencyLedger([
    { kind: "tool_queued", at: 0, toolId: "t1" },
    { kind: "tool_started", at: 100, toolId: "t1" },
    { kind: "tool_ended", at: 200, toolId: "t1" },
    { kind: "turn_end", at: 1_200 },
  ]);
  assert.equal(ledger.unattributedMs, 1_000);
  assert.equal(ledger.attributedMs, 200);
  assert.equal(ledger.coverage, 200 / 1_200);
  assert.ok(ledger.stageTotals.some((total) => total.stage === "unattributed" && total.ms === 1_000));
  assert.deepEqual(
    ledger.violations.map((violation) => violation.code),
    ["TOOL_RESULT_UNDELIVERED"],
  );
});

test("T-727/04: lifecycle violations are reported, not swallowed", () => {
  const nonMonotonic = buildToolLatencyLedger([
    { kind: "ingress", at: 1_000 },
    { kind: "admission", at: 500 },
  ]);
  assert.ok(nonMonotonic.violations.some((violation) => violation.code === "NON_MONOTONIC"));

  const duplicate = buildToolLatencyLedger([
    { kind: "tool_queued", at: 0, toolId: "t1" },
    { kind: "tool_started", at: 10, toolId: "t1" },
    { kind: "tool_started", at: 20, toolId: "t1" },
    { kind: "tool_ended", at: 30, toolId: "t1" },
  ]);
  assert.ok(duplicate.violations.some((violation) => violation.code === "DUPLICATE_DISPATCH" && violation.at === 20));

  const earlyDelivery = buildToolLatencyLedger([
    { kind: "tool_started", at: 0, toolId: "t1" },
    { kind: "tool_ended", at: 10, toolId: "t1" },
    { kind: "tool_result_delivered", at: 20, toolId: "t1" },
  ]);
  assert.ok(earlyDelivery.violations.some((violation) => violation.code === "DELIVERY_BEFORE_SERIALIZATION"));

  const ghostCancel = buildToolLatencyLedger([{ kind: "cancel_acknowledged", at: 0 }]);
  assert.ok(ghostCancel.violations.some((violation) => violation.code === "CANCEL_ACK_WITHOUT_REQUEST"));

  const openTool = buildToolLatencyLedger([
    { kind: "tool_started", at: 0, toolId: "t1" },
    { kind: "turn_end", at: 50 },
  ]);
  assert.ok(openTool.violations.some((violation) => violation.code === "TURN_ENDED_WITH_OPEN_TOOL"));
  assert.equal(openTool.toolExecutionMs, 50);
});

test("T-727/05: a long valid operation is observed, never killed", () => {
  const longTool = evaluateToolProgress({ marks: [{ kind: "tool_started", at: 0, toolId: "t1" }], now: 5_000_000 });
  assert.equal(longTool.progressClass, "TOOL_EXECUTION");
  assert.equal(longTool.overdue, true);
  assert.equal(longTool.recovery, "OBSERVE");

  const canceled = evaluateToolProgress({
    marks: [{ kind: "cancel_requested", at: 0, initiator: "operator" }],
    now: 60_000,
  });
  assert.equal(canceled.progressClass, "CANCELLATION_PENDING");
  assert.equal(canceled.recovery, "RECONCILE_CANCELLATION");

  const providerWait = evaluateToolProgress({ marks: [{ kind: "provider_dispatch", at: 0 }], now: 200_000 });
  assert.equal(providerWait.progressClass, "PROVIDER_WAITING");
  assert.equal(providerWait.overdue, true);
  assert.equal(providerWait.recovery, "REQUEST_CHECKPOINT");
  assert.match(providerWait.evidence, /no host heartbeat/);

  const alive = evaluateToolProgress({
    marks: [{ kind: "provider_dispatch", at: 0 }],
    heartbeatAt: 90_000,
    now: 100_000,
  });
  assert.equal(alive.overdue, false);
  assert.equal(alive.recovery, "OBSERVE");

  const silent = evaluateToolProgress({ marks: [], now: 1_000 });
  assert.equal(silent.progressClass, "NO_PROGRESS");
  assert.equal(silent.recovery, "RECONCILE_SILENCE");
  assert.equal(silent.evidence, "no marks observed");
});

test("T-727/06: a mutation is not retried until its previous outcome is reconciled", () => {
  const unknown = mutationRetryDecision([{ toolId: "m1", mutation: true, status: "unknown" }]);
  assert.equal(unknown.allowed, false);
  assert.equal(unknown.reason, "RECONCILE_FIRST");
  assert.deepEqual(unknown.blockingToolIds, ["m1"]);

  const running = mutationRetryDecision([
    { toolId: "read1", mutation: false, status: "started" },
    { toolId: "m2", mutation: true, status: "started" },
  ]);
  assert.equal(running.allowed, false);

  const reconciled = mutationRetryDecision([
    { toolId: "m1", mutation: true, status: "succeeded" },
    { toolId: "m2", mutation: true, status: "failed" },
  ]);
  assert.equal(reconciled.allowed, true);
  assert.equal(reconciled.reason, "TERMINAL_REACHED");

  const readOnly = mutationRetryDecision([{ toolId: "read1", mutation: false, status: "unknown" }]);
  assert.equal(readOnly.allowed, true);
  assert.equal(readOnly.reason, "NO_PENDING_MUTATION");
});

test("T-727/08: background and cancellation spans never double-count real elapsed time", () => {
  const ledger = buildToolLatencyLedger([
    { kind: "tool_started", at: 0, toolId: "t1" },
    { kind: "tool_ended", at: 100, toolId: "t1" },
    { kind: "background_entered", at: 100, toolId: "t1" },
    { kind: "background_returned", at: 400, toolId: "t1" },
    { kind: "cancel_requested", at: 400, initiator: "operator" },
    { kind: "cancel_acknowledged", at: 450 },
    { kind: "turn_end", at: 500 },
  ]);
  const byStage = Object.fromEntries(ledger.stageTotals.map((total) => [total.stage, total.ms]));
  assert.equal(byStage.tool_execution, 100);
  assert.equal(byStage.background_execution, 300);
  assert.equal(byStage.cancellation_pending, 50);
  assert.equal(byStage.awaiting_next_request, 50);
  assert.equal(ledger.unattributedMs, 0);
  assert.equal(ledger.attributedMs + ledger.unattributedMs, 500);
  assert.equal(ledger.violations.length, 0);
});

test("T-727/07: quantiles are nearest-rank and an empty sample is zero, not NaN", () => {
  assert.deepEqual(latencyQuantiles([]), { count: 0, p50: 0, p95: 0, max: 0 });
  assert.deepEqual(latencyQuantiles([4, 1, 3, 2]), { count: 4, p50: 2, p95: 4, max: 4 });
  assert.deepEqual(toolLatencyStageTotals([], 0), []);
  const totals = toolLatencyStageTotals(
    [
      { stage: "tool_execution", start: 0, end: 30 },
      { stage: "unattributed", start: 30, end: 100 },
    ],
    100,
  );
  assert.deepEqual(totals.map((total) => total.stage), ["unattributed", "tool_execution"]);
  assert.equal(totals[0]?.share, 0.7);
});

test("T823: an open snapshot distinguishes active execution from a missing terminal result", () => {
  const marks = [
    { kind: "tool_started", at: 5, toolId: "t1" },
    { kind: "transcript_boundary", at: 25 },
  ] as const;
  const active = buildToolLatencyLedger(marks);
  assert.deepEqual(active.violations, []);
  assert.equal(active.toolExecutionMs, 20);
  assert.equal(active.toolExecutions.length, 0);
  const closed = buildToolLatencyLedger([...marks, { kind: "turn_end", at: 30 }]);
  assert.deepEqual(closed.violations.map(v => v.code), ["TURN_ENDED_WITH_OPEN_TOOL"]);
});

test("T823: result delivery can still arrive after an incomplete observation", () => {
  const marks = [
    { kind: "tool_started", at: 5, toolId: "t1" },
    { kind: "tool_ended", at: 20, toolId: "t1" },
    { kind: "tool_result_serialized", at: 25, toolId: "t1" },
  ] as const;
  for (const resultDeliveryObservable of [true, false]) {
    const active = buildToolLatencyLedger(marks, { resultDeliveryObservable });
    assert.deepEqual(active.violations, []);
    const closed = buildToolLatencyLedger([...marks, { kind: "turn_end", at: 30 }], { resultDeliveryObservable });
    assert.deepEqual(closed.violations.map(v => v.code), [
      resultDeliveryObservable ? "TOOL_RESULT_UNDELIVERED" : "DELIVERY_NOT_RECORDED",
    ]);
  }
  assert.deepEqual(buildToolLatencyLedger([
    ...marks,
    { kind: "tool_result_delivered", at: 28, toolId: "t1" },
    { kind: "turn_end", at: 30 },
  ]).violations, []);
});

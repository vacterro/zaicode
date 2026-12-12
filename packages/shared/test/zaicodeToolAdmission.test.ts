import assert from "node:assert/strict";
import test from "node:test";
import { summarizeToolAdmission, toolAdmissionSpans } from "../src/zaicodeToolAdmission.js";
import {
  formatToolLatencyBreakdown,
  latestToolLatencySnapshot,
  toolLatencySessionBreakdown,
  type ToolLatencySessionMessage,
} from "../src/zaicodeToolLatencySession.js";

const TIMING = {
  pendingPersisted: 4, queued: 10, batchSelected: 30, sourceChecked: 630_030, workerRequested: 630_035,
  workerAcquired: 630_036, permissionWaitMs: 12, serializationStarted: 640_000, serialized: 640_003,
};

test("T823: each recorded wait is named, and a missing milestone invents none", () => {
  assert.deepEqual(toolAdmissionSpans({ toolTiming: TIMING }), [
    { stage: "pending_record", ms: 4 },
    { stage: "schedule", ms: 6 },
    { stage: "earlier_batch", ms: 20 },
    { stage: "source_check", ms: 630_000 },
    { stage: "start_record", ms: 5 },
    { stage: "worker_slot", ms: 1 },
    { stage: "permission", ms: 12 },
    { stage: "encode_result", ms: 3 },
  ]);
  // A streamed call has no source check; a cancelled one stops where it stopped.
  assert.deepEqual(toolAdmissionSpans({ toolTiming: { pendingPersisted: 2, queued: 3, batchSelected: 5, workerRequested: 9 } }), [
    { stage: "pending_record", ms: 2 },
    { stage: "schedule", ms: 1 },
    { stage: "earlier_batch", ms: 2 },
    { stage: "start_record", ms: 4 },
  ]);
  for (const toolTiming of [undefined, null, [], "x", { queued: -1 }, { pendingPersisted: Number.NaN }, { pendingPersisted: 5, queued: 1 }]) {
    assert.ok(toolAdmissionSpans({ toolTiming }).every(({ ms }) => ms >= 0));
  }
  assert.deepEqual(toolAdmissionSpans(undefined), []);
});

test("T823: waits are ranked by their total over all calls", () => {
  const ranked = summarizeToolAdmission([
    [{ stage: "schedule", ms: 5 }, { stage: "permission", ms: 1 }],
    [{ stage: "schedule", ms: 1 }, { stage: "source_check", ms: 900 }],
    [],
  ]);
  assert.deepEqual(ranked, [
    { stage: "source_check", totalMs: 900, count: 1, p95: 900, max: 900 },
    { stage: "schedule", totalMs: 6, count: 2, p95: 5, max: 5 },
    { stage: "permission", totalMs: 1, count: 1, p95: 1, max: 1 },
  ]);
});

const session = (): ToolLatencySessionMessage[] => [
  { info: { messageId: "u", role: "user", time: { created: 0 } }, parts: [] },
  {
    info: {
      messageId: "a", role: "assistant", parentMessageId: "u", time: { created: 10, completed: 640_100 },
      timing: { tools: [{ callId: "b", initializedAt: 20, serializedAt: 640_023, persistedAt: 640_030, availableToHistoryAt: 640_040 }] },
    },
    parts: [{
      type: "tool", tool: "Bash", callId: "b", metadata: { toolTiming: TIMING },
      state: { status: "completed", startedAt: 630_050, completedAt: 635_000 },
    }],
  },
] as unknown as ToolLatencySessionMessage[];

test("T823: waiting for the rest of the batch is not reported as result encoding", () => {
  const { summary, admission, turns } = toolLatencySessionBreakdown(session());
  const stage = (name: string) => summary.stageTotals.find((total) => total.stage === name)?.ms;
  assert.equal(stage("tool_execution"), 4_950);
  assert.equal(stage("tool_batch_wait"), 5_020);
  assert.equal(stage("tool_result_serialization"), 3);
  assert.equal(stage("tool_result_persistence"), 7);
  assert.equal(stage("result_delivery_wait"), 10);
  assert.equal(admission[0]?.stage, "source_check");
  assert.equal(turns[0]?.toolEvents[0]?.admission.length, 8);
  const text = formatToolLatencyBreakdown({ summary, admission, turns }, { includeToolEvents: true });
  assert.match(text, /tool waits \(summed over calls\): source_check 10\.50 min/);
  assert.match(text, /- Bash .* · pending_record 4 ms, .*source_check 10\.50 min/);
});

test("T823: a waiting call names what it waits for", () => {
  const open = (parts: unknown[]) => latestToolLatencySnapshot([
    { info: { messageId: "a", role: "assistant", time: { created: 1 } }, parts },
  ] as unknown as ToolLatencySessionMessage[], 100).map(({ waitingFor }) => waitingFor);
  const pending = (metadata: object) => ({ type: "tool", tool: "Bash", callId: "p", metadata, state: { status: "pending" } });
  const running = { type: "tool", tool: "Read", callId: "r", state: { status: "running", startedAt: 5 } };
  assert.deepEqual(open([pending({})]), [undefined]);
  assert.deepEqual(open([pending({ toolWait: "source_check" })]), [{ kind: "source_check" }]);
  assert.deepEqual(open([pending({}), running]), [{ kind: "running_tools", tools: ["Read"] }, undefined]);
});

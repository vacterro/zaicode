import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import type { QueueItem, QueueState } from "@zcode/shared/zcode-protocol-v4";
import { projectPendingGuideQueue } from "../src/v4/pendingGuideProjection.js";
import { classifyQueueActionAck, queueActionNeedsReport } from "../src/v4/queueActionOutcome.js";

function makeItem(id: string, overrides: Partial<QueueItem> = {}): QueueItem {
  return {
    queueItemId: id,
    kind: "sendText",
    text: `msg-${id}`,
    sourceCommandId: `cmd-${id}`,
    clientId: "client-1",
    attachments: [],
    delivery: { requested: "queue", admitted: "queue" },
    order: { admissionSeq: 1, queuePosition: 0 },
    steer: { state: "notRequested" },
    dispatch: { state: "queued" },
    admittedAt: 1_700_000_000_000,
    ...overrides,
  };
}

test("T-753: projectPendingGuideQueue separates promoted guide from fallback queue item", () => {
  const queue: QueueState = {
    autoDrain: true,
    items: [
      makeItem("q1", {
        delivery: { requested: "queue", admitted: "guide" },
        steer: { state: "steering" },
      }),
      makeItem("q2", {
        delivery: {
          requested: "guide",
          admitted: "queue",
          fallbackReasonCode: "guide.noActiveTurn",
        },
        steer: { state: "fellBack", reasonCode: "guide.noActiveTurn" },
      }),
    ],
  };

  const projected = projectPendingGuideQueue(queue);
  assert.equal(projected.pendingGuides.length, 1);
  assert.equal(projected.pendingGuides[0].queueItemId, "q1");
  assert.equal(projected.visibleQueue.items.length, 1);
  assert.equal(projected.visibleQueue.items[0].queueItemId, "q2");
  assert.equal(projected.visibleQueue.items[0].steer?.state, "fellBack");
});

test("T-753: SessionPane Suuna handler uses bounded CAS retry and surfaces exhausted stale acks", () => {
  const pane = readFileSync(join(import.meta.dirname, "../src/v4/SessionPane.tsx"), "utf8");
  const start = pane.indexOf("const handlePromoteQueueItemToGuide = useCallback(");
  const end = pane.indexOf("const handleReturnQueueItemToQueue = useCallback(", start);
  assert.ok(start > 0 && end > start, "handlePromoteQueueItemToGuide must exist");
  const handler = pane.slice(start, end);

  assert.ok(
    handler.includes("attempt < 3") && handler.includes("ack.status === \"stale\""),
    "Suuna uses bounded 3-retry CAS loop on stale revision",
  );
  assert.ok(
    handler.includes("ack.reasonCode === \"queue.turnChanged\""),
    "Suuna retries once when a turn boundary rotates mid-click",
  );
  assert.ok(
    handler.includes("const reportableAck =") && handler.includes("proto.staleRevision"),
    "exhausted stale ack is normalized to a reportable refusal instead of silently swallowed",
  );

  // Confirm normalized exhausted-stale refusal is actually reported by queueActionNeedsReport.
  const normalized = classifyQueueActionAck({
    status: "rejected",
    reasonCode: "proto.staleRevision",
    message: "Queue state updated while promoting; try again",
  });
  assert.equal(queueActionNeedsReport(normalized), true);
});

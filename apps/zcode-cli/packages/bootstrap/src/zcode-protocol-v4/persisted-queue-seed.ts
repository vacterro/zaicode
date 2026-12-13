// T-649 §7: the pure durable-queue seed planner, extracted from the gateway so
// the gateway stays inside its frozen inherited line ceiling while the plan
// remains directly testable.
import type { SessionEvent, SessionInputRecord, TurnId } from "@zcode/contracts";
import { SessionEventType, createSessionEvent } from "@zcode/contracts";

/** T-649 §7: the recovery projection has no live turn; core uses the same sentinel. */
const DEFERRED_RECOVERY_TURN_ID = "deferred" as TurnId;

const PERSISTED_QUEUE_PREVIEW_CHARS = 200;

function recordOf(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

/**
 * T-649 §7: durable FIFO order. An operator reorder writes `queuePosition` on
 * every projected item; a later admission has none and belongs at the tail, so
 * a missing position sorts after every numbered one and admitted_sequence
 * breaks the tie.
 */
function persistedQueuePositionOf(input: SessionInputRecord): number | null {
  const payload = input.payload as Record<string, unknown>;
  const intent = recordOf(payload.conversationInputIntent) ?? recordOf(payload.intent);
  if (!intent) return null;
  const position = recordOf(intent.order)?.queuePosition ?? intent.queuePosition;
  return typeof position === "number" && Number.isInteger(position) && position >= 0
    ? position
    : null;
}

function comparePersistedQueueOrder(left: SessionInputRecord, right: SessionInputRecord): number {
  const leftPosition = persistedQueuePositionOf(left);
  const rightPosition = persistedQueuePositionOf(right);
  const normalizedLeft = leftPosition ?? Number.POSITIVE_INFINITY;
  const normalizedRight = rightPosition ?? Number.POSITIVE_INFINITY;
  if (normalizedLeft !== normalizedRight) return normalizedLeft < normalizedRight ? -1 : 1;
  return left.admittedSequence - right.admittedSequence;
}

function persistedQueuePreview(value: string): string {
  const normalized = value.replace(/\s+/g, " ").trim();
  return normalized.length <= PERSISTED_QUEUE_PREVIEW_CHARS
    ? normalized
    : `${normalized.slice(0, PERSISTED_QUEUE_PREVIEW_CHARS)}...`;
}

function persistedQueueByteLength(value: string): number {
  return new TextEncoder().encode(value).byteLength;
}

/** The projection's way to let go of an item whose ledger row is already settled. */
export function settledQueueItemEvent(
  sessionId: string,
  queueItemId: string,
  promoted: boolean,
): SessionEvent {
  return createSessionEvent(
    SessionEventType.TurnSteerDiscarded,
    sessionId as never,
    {
      pendingInputIds: [queueItemId],
      reason: promoted ? "promoted" : "user_removed",
      targetTurnId: DEFERRED_RECOVERY_TURN_ID,
    },
    { turnId: DEFERRED_RECOVERY_TURN_ID },
  );
}

/**
 * T-649 §7: the pure part of the durable queue seed. It answers two questions
 * a test must be able to pin: what execution intent is reconstructed from each
 * ledger row, and in which order the missing rows enter the projection.
 */
export function planPersistedQueueSeed(input: {
  sessionId: string;
  inputs: readonly SessionInputRecord[];
  /** Queue item ids already present in the live projection. */
  projectedItemIds: readonly string[];
  projectedQueueLength?: number;
}): { events: SessionEvent[]; seeded: number; unresolved: string[] } {
  const admitted = input.inputs
    .filter((candidate) => candidate.status === "admitted")
    .sort(comparePersistedQueueOrder);
  const events: SessionEvent[] = [];
  const unresolved: string[] = [];
  if (admitted.length === 0) return { events, seeded: 0, unresolved };
  const known = new Set(input.projectedItemIds);
  const orderedIds: string[] = [];
  const sequence = { value: 0 };
  let seeded = 0;
  for (const record of admitted) {
    const payload = record.payload as Record<string, unknown>;
    const rawIntent = payload.conversationInputIntent ?? payload.intent;
    if (!rawIntent || typeof rawIntent !== "object" || Array.isArray(rawIntent)) {
      // An unreadable row has no reconstructable execution intent. It is left
      // out of the projection AND out of the order hint, and its id is returned
      // so the caller can name the unresolved condition instead of losing it.
      unresolved.push(record.id);
      continue;
    }
    orderedIds.push(record.id);
    if (known.has(record.id)) continue;
    const intent = rawIntent as Record<string, unknown>;
    const order = recordOf(intent.order);
    const delivery = recordOf(intent.delivery);
    const text = typeof payload.text === "string" ? payload.text : "";
    const attachments = intent.attachmentRefs ?? intent.attachments ?? payload.attachments;
    events.push(
      createSessionEvent(
        SessionEventType.TurnSteerQueued,
        input.sessionId as never,
        {
          pendingInputId: record.id,
          ...(typeof intent.sourceCommandId === "string" && intent.sourceCommandId
            ? { inputId: intent.sourceCommandId }
            : {}),
          input: text,
          inputPreview: persistedQueuePreview(text),
          inputSize: persistedQueueByteLength(text),
          ...(typeof intent.kind === "string" ? { commandKind: intent.kind } : {}),
          ...(Array.isArray(intent.toolDisallowlist)
            ? { toolDisallowlist: intent.toolDisallowlist as string[] }
            : {}),
          intent: {
            ...intent,
            admissionSeq: order?.admissionSeq ?? intent.admissionSeq,
            queuePosition: order?.queuePosition ?? intent.queuePosition,
            ...(attachments !== undefined ? { attachmentRefs: attachments } : {}),
            // The native replay contract (`replayAdmittedInput`, core) rebuilds
            // EVERY admitted row as an ordinary next turn: a guide guided a
            // turn that no longer exists, and a startNow row is only replayed
            // after the promotion proof says it never ran. The durable
            // `requestedDelivery` still records what the operator asked for.
            admittedDelivery: "queue",
            requestedDelivery: delivery?.requested ?? intent.requestedDelivery ?? "queue",
          },
          delivery: "queue",
          targetTurnId: DEFERRED_RECOVERY_TURN_ID,
          queueLength: Math.max((input.projectedQueueLength ?? 0) + 1, orderedIds.length),
        },
        { sequenceNumber: sequence.value++, turnId: DEFERRED_RECOVERY_TURN_ID },
      ),
    );
    seeded += 1;
  }
  if (seeded === 0) return { events, seeded, unresolved };
  // A partial projection (an older durable row missing while newer ones are
  // already projected) appends the recovered head at the tail. The durable
  // order is authority, so re-emit it through the existing reorder event.
  const projectedOrder = input.projectedItemIds.filter((id) => orderedIds.includes(id));
  // Nothing projected yet means the append order already IS the durable order.
  if (projectedOrder.length > 0 && projectedOrder.join("\u0000") !== orderedIds.join("\u0000")) {
    events.push(
      createSessionEvent(
        SessionEventType.TurnSteerReordered,
        input.sessionId as never,
        { orderedPendingInputIds: orderedIds, targetTurnId: DEFERRED_RECOVERY_TURN_ID },
        { sequenceNumber: sequence.value, turnId: DEFERRED_RECOVERY_TURN_ID },
      ),
    );
  }
  return { events, seeded, unresolved };
}

import { SessionEventType } from "../deps.js";
import type {
  PendingSteerInputInfo,
  PendingTurnInput,
  QueryId,
  TraceContext,
  TurnAttachment,
  TurnId,
} from "../deps.js";
import type { AgentRuntimeInternal } from "../internal.js";
import type { ActiveTurnSteeringState } from "../types.js";

/**
 * T-738 / T-753: move ONE pending input between the two delivery lanes without
 * touching the active turn.
 *
 * - queue -> guide is the operator's "Suuna" gesture: the item keeps its id,
 *   text, attachments and position and becomes eligible for the existing
 *   `drainInlineGuideForNextRequest` boundary. No preemption, no new turn.
 *   If the item was queued during an earlier turn or deferred admission while
 *   a newer regular `activeTurn` is now running, it is adopted into the live
 *   turn's guide lane rather than silently returning unchanged.
 * - guide -> queue is the pending bubble's "return to queue" action.
 *
 * The authoritative fact is the same `TurnSteerDeliveryChanged` event the
 * existing guide fallback already emits, so the projection, cold merge and
 * durable queue all agree. Typed maintenance inputs (compact / goal command)
 * are not convertible: their specialized contracts own their delivery.
 */
export type PendingInputDeliveryChange =
  | "changed"
  | "unchanged"
  | "missing"
  | "reserved"
  | "turn_mismatch"
  | "not_steerable"
  | "not_guideable";

/** T-738: hold the item out of the drain lane while its edit is in flight. */
export function beginPendingInputEdit(
  this: AgentRuntimeInternal,
  pendingInputId: string,
): void {
  this.pendingInputEdits.add(pendingInputId);
}

export function endPendingInputEdit(
  this: AgentRuntimeInternal,
  pendingInputId: string,
): void {
  this.pendingInputEdits.delete(pendingInputId);
}

function deliveryOf(pendingInput: Pick<PendingTurnInput, "delivery" | "intent">): "guide" | "queue" {
  const delivery = pendingInput.delivery ?? pendingInput.intent?.admittedDelivery;
  return delivery === "guide" ? "guide" : "queue";
}

function buildAdoptedPendingInput(
  held: PendingSteerInputInfo,
  turnId: TurnId,
  attachments?: TurnAttachment[],
): PendingTurnInput {
  const queryId = (held.intent?.sourceCommandId as QueryId | undefined) ?? undefined;
  const queuedAt = held.queuedAt instanceof Date ? held.queuedAt : new Date(held.queuedAt ?? Date.now());
  return {
    id: held.pendingInputId,
    input: held.input ?? held.intent?.text ?? "",
    queuedAt,
    traceId: held.traceId,
    ...(queryId ? { queryId } : {}),
    ...(held.commandKind ? { commandKind: held.commandKind } : {}),
    ...(held.source ? { source: held.source } : {}),
    ...(held.inputPresentation ? { inputPresentation: held.inputPresentation } : {}),
    ...(held.toolDisallowlist ? { toolDisallowlist: held.toolDisallowlist } : {}),
    ...(attachments?.length ? { attachments } : {}),
    ...(held.intent ? { intent: held.intent } : {}),
    delivery: held.intent?.admittedDelivery === "guide" ? "guide" : "queue",
    turnId,
  };
}

async function applyActiveTurnDeliveryChange(
  runtime: AgentRuntimeInternal,
  activeTurn: ActiveTurnSteeringState,
  pendingInput: PendingTurnInput,
  options: {
    delivery: "guide" | "queue";
    expectedTurnId?: TurnId;
    attachments?: TurnAttachment[];
    traceContext: TraceContext;
    adoptIntoActiveTurn: boolean;
    queuePosition: number;
  },
): Promise<PendingInputDeliveryChange> {
  if (options.expectedTurnId && activeTurn.turnId !== options.expectedTurnId) {
    return "turn_mismatch";
  }
  if (pendingInput.commandKind === "sendGoalCommand" || pendingInput.commandKind === "compact") {
    return "not_guideable";
  }
  const previous = deliveryOf(pendingInput);
  if (!options.adoptIntoActiveTurn && previous === options.delivery) {
    if (options.delivery === "guide") {
      (activeTurn.explicitGuideIds ??= new Set()).add(pendingInput.id);
      if (!pendingInput.attachments?.length && options.attachments?.length) {
        pendingInput.attachments = options.attachments;
      }
    }
    return "unchanged";
  }
  // T-748 / MODE2-37 §9: acceptance of the operator's guide intent and actual
  // delivery eligibility are separate decisions. A temporarily non-steerable
  // turn (tool execution, full-access prompt pending, turn winding down) must
  // not reject the request: the item keeps its durable id, text and position
  // and moves to the guide lane, while consumption stays gated by the existing
  // safe-boundary drain (`hasInlineGuidePendingInput`) and the natural-turn-end
  // fallback converts it to ordinary next-input delivery.
  const deferReasonCode =
    options.delivery === "guide"
      ? !activeTurn.steerable
        ? "guide.turnNotSteerable"
        : runtime.permissionFullAccessPending
          ? "guide.permissionPending"
          : undefined
      : undefined;
  const intent = pendingInput.intent
    ? (() => {
        const { fallbackReasonCode: _clearedFallback, ...rest } = pendingInput.intent;
        return {
          ...rest,
          admittedDelivery: options.delivery,
          queuePosition: options.queuePosition,
        };
      })()
    : undefined;
  const event = runtime.createEvent(
    SessionEventType.TurnSteerDeliveryChanged,
    {
      admittedDelivery: options.delivery,
      ...(deferReasonCode ? { deferReasonCode } : {}),
      ...(intent ? { intent } : {}),
      pendingInputId: pendingInput.id,
      requestedDelivery: previous,
      targetTurnId: activeTurn.turnId,
    },
    options.traceContext,
  );
  // 路由落盘期间锁定该项，避免模型边界消费仍显示为 guide 的旧版本。
  runtime.pendingInputEdits.add(pendingInput.id);
  try {
    await runtime.appendEvent(event, options.traceContext);
    pendingInput.delivery = options.delivery;
    if (intent) pendingInput.intent = intent;
    if (options.delivery === "guide") {
      (activeTurn.explicitGuideIds ??= new Set()).add(pendingInput.id);
      if (!pendingInput.attachments?.length && options.attachments?.length) {
        pendingInput.attachments = options.attachments;
      }
    } else {
      activeTurn.explicitGuideIds?.delete(pendingInput.id);
    }
    if (
      options.adoptIntoActiveTurn &&
      runtime.activeTurn === activeTurn &&
      !activeTurn.pendingInputs.some((item) => item.id === pendingInput.id)
    ) {
      activeTurn.pendingInputs.push(pendingInput);
    }
  } finally {
    runtime.pendingInputEdits.delete(pendingInput.id);
  }
  runtime.logger?.debug("Pending input delivery changed", {
    event: "turn.steer.delivery_changed",
    module: "core.runtime",
    pendingInputId: pendingInput.id,
    previous,
    next: options.delivery,
    adoptedFromProjection: options.adoptIntoActiveTurn,
    targetTurnId: activeTurn.turnId,
  });
  return "changed";
}

export async function setPendingInputDelivery(
  this: AgentRuntimeInternal,
  options: {
    pendingInputId: string;
    delivery: "guide" | "queue";
    expectedTurnId?: TurnId;
    attachments?: TurnAttachment[];
    traceContext: TraceContext;
  },
): Promise<PendingInputDeliveryChange> {
  if (
    this.pendingInputReservations.has(options.pendingInputId) ||
    this.pendingInputEdits.has(options.pendingInputId)
  ) return "reserved";

  const activeTurn = this.activeTurn;
  const pendingInput = activeTurn?.pendingInputs.find((item) => item.id === options.pendingInputId);
  if (activeTurn && pendingInput) {
    return applyActiveTurnDeliveryChange(this, activeTurn, pendingInput, {
      delivery: options.delivery,
      expectedTurnId: options.expectedTurnId,
      attachments: options.attachments,
      traceContext: options.traceContext,
      adoptIntoActiveTurn: false,
      queuePosition: activeTurn.pendingInputs.indexOf(pendingInput),
    });
  }

  // Projection lookup: either the item was queued during an earlier turn /
  // deferred admission while a newer regular turn is running (adopt into the
  // live guide lane), or no regular active turn exists (truthful fallback).
  if ((this.pendingInputDrains ?? 0) > 0) return "reserved";
  const projection = await this.rebuildProjection();
  if (
    (this.pendingInputDrains ?? 0) > 0 ||
    this.pendingInputReservations.has(options.pendingInputId) ||
    this.pendingInputEdits.has(options.pendingInputId)
  ) return "reserved";
  const heldIndex = projection.pendingSteerInputs.findIndex(
    (item) => item.pendingInputId === options.pendingInputId,
  );
  const held = heldIndex >= 0 ? projection.pendingSteerInputs[heldIndex] : undefined;
  if (!held) return "missing";

  const liveTurn = this.activeTurn;
  if (options.delivery === "guide" && liveTurn && liveTurn.kind === "regular") {
    const existingInTurn = liveTurn.pendingInputs.find(
      (item) => item.id === options.pendingInputId,
    );
    if (existingInTurn) {
      return applyActiveTurnDeliveryChange(this, liveTurn, existingInTurn, {
        delivery: "guide",
        expectedTurnId: options.expectedTurnId,
        attachments: options.attachments,
        traceContext: options.traceContext,
        adoptIntoActiveTurn: false,
        queuePosition: liveTurn.pendingInputs.indexOf(existingInTurn),
      });
    }
    const adopted = buildAdoptedPendingInput(held, liveTurn.turnId, options.attachments);
    return applyActiveTurnDeliveryChange(this, liveTurn, adopted, {
      delivery: "guide",
      expectedTurnId: options.expectedTurnId,
      attachments: options.attachments,
      traceContext: options.traceContext,
      adoptIntoActiveTurn: true,
      queuePosition: held.intent?.queuePosition ?? heldIndex,
    });
  }

  if (options.delivery === "guide") {
    if (held.commandKind === "sendGoalCommand" || held.commandKind === "compact") {
      return "not_guideable";
    }
    // T-748 / MODE2-37 §10 + T-753: no regular active turn exists, so there is
    // no guide lane to promote into. The message stays queued for the next turn;
    // record the truthful fallback disposition once so the UI surfaces
    // "Queued for next turn" instead of a silent no-op.
    if (
      held.intent?.fallbackReasonCode !== "guide.noActiveTurn" ||
      held.intent?.admittedDelivery === "guide"
    ) {
      const intent = held.intent
        ? {
            ...held.intent,
            admittedDelivery: "queue" as const,
            fallbackReasonCode: "guide.noActiveTurn",
          }
        : undefined;
      const event = this.createEvent(
        SessionEventType.TurnSteerDeliveryChanged,
        {
          admittedDelivery: "queue",
          fallbackReasonCode: "guide.noActiveTurn",
          ...(intent ? { intent } : {}),
          pendingInputId: held.pendingInputId,
          requestedDelivery: "guide",
          targetTurnId: held.targetTurnId,
        },
        options.traceContext,
      );
      await this.appendEvent(event, options.traceContext);
    }
    return "unchanged";
  }

  const previous = held.intent?.admittedDelivery ?? "queue";
  if (previous === "queue") return "unchanged";
  const intent = held.intent ? { ...held.intent, admittedDelivery: "queue" as const } : undefined;
  const event = this.createEvent(
    SessionEventType.TurnSteerDeliveryChanged,
    {
      admittedDelivery: "queue",
      ...(intent ? { intent } : {}),
      pendingInputId: held.pendingInputId,
      requestedDelivery: "guide",
      targetTurnId: held.targetTurnId,
    },
    options.traceContext,
  );
  await this.appendEvent(event, options.traceContext);
  return "changed";
}

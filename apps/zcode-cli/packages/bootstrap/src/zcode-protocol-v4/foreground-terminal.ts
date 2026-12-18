import { turnCompleteOutcome, type SessionEvent, type TurnCompletePayload } from "@zcode/contracts";
import type {
  ConversationSnapshot,
  ForegroundTurn,
  SessionControl,
} from "@zcode/shared/zcode-protocol-v4";

export function isStaleForegroundTerminal(control: SessionControl, event: SessionEvent): boolean {
  const current = control.foregroundTurn;
  return Boolean(current && event.turnId &&
    (current.turnId !== String(event.turnId) ||
      (control.phase !== "running" && control.phase !== "prewarming")));
}

export function foregroundTerminal(
  control: SessionControl,
  event: SessionEvent,
  outcome: ForegroundTurn["outcome"],
  inputId?: string,
  unfinished = false,
): ForegroundTurn | undefined {
  const current = control.foregroundTurn;
  const turnId = event.turnId ? String(event.turnId) : current?.turnId;
  if (!turnId) return undefined;
  const matched = current?.turnId === turnId ? current : undefined;
  const owner = matched?.inputId ?? inputId;
  return {
    turnId,
    ...(owner ? { inputId: owner } : {}),
    ...(matched?.executionId ? { executionId: matched.executionId } : {}),
    ...(outcome ? { outcome } : {}),
    ...(unfinished ? { unfinished: true } : {}),
  };
}

export function projectTurnCompletion(
  snapshot: Pick<ConversationSnapshot, "control" | "goal" | "queue">,
  event: SessionEvent,
  payload: TurnCompletePayload,
) {
  const outcome = turnCompleteOutcome(payload);
  const recordedOutcome = outcome === "interrupted" && !payload.cancellation
    ? undefined
    : outcome;

  // 旧 queue pause 归因可能来自另一轮。只有此轮 abort 的来源才能声明操作者 Stop。
  const operatorStop = outcome === "stopped";
  const { goal, queue } = snapshot;
  const pausedGoal = operatorStop && (goal?.status === "active" || goal?.status === "verifying")
    ? { ...goal, status: "paused" as const, pauseOrigin: "operator" as const }
    : undefined;
  const heldQueue =
    payload.resultType === "cancelled" && payload.preserveQueueAutoDrainOnCancel !== true &&
    queue.items.length > 0 && (queue.autoDrain || queue.pauseReason !== "stopped")
      ? {
          ...queue,
          autoDrain: false,
          pauseOrigin: operatorStop ? "user" as const : "system" as const,
          pauseReason: operatorStop ? "stopped" as const : "error" as const,
          pauseReasonCode: operatorStop ? "operator_stopped" : (payload.pauseReasonCode ?? "turn_cancelled"),
        }
      : undefined;

  return {
    foregroundTurn: foregroundTerminal(snapshot.control, event, recordedOutcome, payload.inputId,
      payload.foregroundUnfinished === true),
    pausedGoal,
    heldQueue,
  };
}

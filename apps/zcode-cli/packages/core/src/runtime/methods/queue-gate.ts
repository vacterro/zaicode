import type { TraceContext } from "../deps.js";
import { recoverAdmittedPendingInput } from "./pending-input-recovery.js";
import { describeFailedTurnPause } from "./queue-state-persistence.js";
import { restorePersistedQueueAutoDrain } from "./queue-state-restore.js";
import {
  clearAllPendingInputs,
  completeExternalQueueDrain,
  discardHeldPendingInputById,
  setQueueAutoDrain,
} from "./steering.js";

/** Whether the waiting queue may move, and what holds it. Merged into `AgentRuntime`. */
export interface AgentRuntimeQueueGate {
  /**
   * Re-adopt one admitted ledger row into this runtime's pending inputs when a
   * seeded queue row is no longer present in the projection. Returns whether the
   * input is live in the runtime after the call.
   */
  recoverAdmittedPendingInput(options: {
    pendingInputId: string;
    traceContext?: TraceContext;
  }): Promise<boolean>;
  /** The pause a failed turn leaves on the queue: its named cause, never the wrapper's. */
  describeFailedTurnPause(
    error: unknown,
    fallbackMessage: string,
  ): { reasonCode: string; detail?: string };
  /**
   * v4 heldQueueDisposition=clearQueueAndSend 执行件：
   * 清空全部排队输入（active turn 内存项 + held 投影残留），返回丢弃条数。
   */
  clearAllPendingInputs(traceContext: TraceContext): Promise<number>;
  setQueueAutoDrain(options: {
    autoDrain: boolean;
    traceContext?: TraceContext;
    pauseReason?: "stopped" | "manual" | "error" | "system_error";
    pauseOrigin?: "user" | "system";
    pauseReasonCode?: string;
    pauseReasonDetail?: string;
    /** T-649 §8: durable pause episode the recovery decision was made from. */
    expected?: {
      pauseOrigin?: string;
      pauseReason?: string;
      pauseReasonCode?: string | null;
      headItemId?: string;
      pausedAt?: number;
    };
  }): Promise<void>;
  /** 暂停队列外层 FIFO 已消费到空，恢复后续 running queue 的行内 drain。 */
  completeExternalQueueDrain(): void;
}

export function installQueueGateMethods(proto: Record<string, unknown>): void {
  proto.recoverAdmittedPendingInput = recoverAdmittedPendingInput;
  proto.describeFailedTurnPause = describeFailedTurnPause;
  proto.clearAllPendingInputs = clearAllPendingInputs;
  proto.setQueueAutoDrain = setQueueAutoDrain;
  proto.completeExternalQueueDrain = completeExternalQueueDrain;
  proto.restorePersistedQueueAutoDrain = restorePersistedQueueAutoDrain;
  proto.discardHeldPendingInputById = discardHeldPendingInputById;
}

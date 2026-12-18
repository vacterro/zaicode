import { createTurnStopError } from "@zcode/core";
import type { CommandEnvelope, CommandResult } from "@zcode/shared/zcode-protocol-v4";
import { requireRecord } from "../record-access.js";
import type { V4CommandCoreHost } from "../types.js";

/**
 * pauseGoal：独立 target 控制，不复用通用 stop 的 queue hold/disposition。
 * 旧 V4 只有 stop，导致没有 active controller 时无法暂停目标，也让 UI 无法
 * 准确表达“暂停目标”与“终止本轮”的差别。先结算 target active run，再终止当前 goal work。
 */
export async function pauseGoal(
  host: V4CommandCoreHost,
  envelope: CommandEnvelope,
): Promise<CommandResult | undefined> {
  const record = requireRecord(host, envelope.sessionId);
  const activeController = record.activeAbortController;
  const executionId = record.app.runtime?.getActiveForegroundExecutionId?.();
  const target = await record.app.readTarget();
  if (!target || target.status !== "active") {
    return undefined;
  }

  // T-478: /goal pause is the operator's explicit gesture.
  const paused = await record.app.updateTargetStatus("paused", "operator");
  if (!paused) return undefined;

  const reason = "v4 goal paused";
  const stopped = executionId ? record.app.runtime?.stopActiveForegroundExecution?.({
    expectedForegroundExecutionId: executionId, operatorStop: true, reason,
  }) : undefined;
  if (stopped?.kind === "stopped") {
    activeController?.abort(createTurnStopError("operator", reason));
    await host.recordAppliedForegroundStop?.(record.app.sessionId, stopped.foregroundExecutionId);
  } else if (!executionId && record.activeAbortController === activeController) {
    activeController?.abort(createTurnStopError("operator", reason));
  }
  await host.afterLegacyStateMutation?.(record, "goal_paused");
  return undefined;
}

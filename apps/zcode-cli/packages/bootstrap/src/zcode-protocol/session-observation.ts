import type { ZCodeSessionContextUsage } from "@zcode/shared";
import type { SessionId, StoredForegroundTurn } from "@zcode/contracts";
import { createTurnStopError } from "@zcode/core";
import type { ForegroundTurn, SessionSummary } from "@zcode/shared/zcode-protocol-v4";
import type { SessionUsageSeed } from "../zcode-protocol-v4/product-projection.js";
import type { ZCodeProtocolAgentServerContext, ZCodeProtocolSessionRecord } from "./server-types.js";

/** Existing-only observation: querying liveness never activates a cold runtime. */
export async function readSessionExecutionLiveness(
  context: ZCodeProtocolAgentServerContext,
  sessionId: string,
  workIds: readonly string[],
) {
  const record = context.sessions.get(sessionId);
  if (!record || typeof record.app.runtime.getExecutionLiveness !== "function") return null;
  const proof = await record.app.runtime.getExecutionLiveness(workIds);
  if (context.sessions.get(sessionId) !== record) return null;
  const preparing = record.activeAbortController;
  // 正在准备的真实命令也持有 owner；历史 running 字段和挂载视图不能充当此证据。
  if (!proof.released && !proof.foregroundExecutionId && preparing && !preparing.signal.aborted) {
    return { ...proof, foregroundExecutionId: `preparing:${sessionId}` };
  }
  return proof;
}

export function projectStoredForegroundTurn(
  turn: StoredForegroundTurn,
  activeExecutionId?: string,
): ForegroundTurn {
  const active = Boolean(activeExecutionId && turn.executionId === activeExecutionId);
  const outcome = turn.outcome ??
    (active ? undefined : turn.operatorStopApplied ? "stopped" : "interrupted");
  const unfinished = !turn.outcome && !active && !turn.operatorStopApplied;
  return {
    turnId: turn.turnId,
    ...(turn.inputId ? { inputId: turn.inputId } : {}),
    ...(turn.executionId ? { executionId: turn.executionId } : {}),
    ...(outcome ? { outcome } : {}),
    ...(unfinished ? { unfinished: true } : {}),
  };
}

export function captureLegacyOperatorStop(
  context: ZCodeProtocolAgentServerContext,
  record: ZCodeProtocolSessionRecord,
): (reason: string) => Promise<void> {
  const activeController = record.activeAbortController;
  const runtime = record.app.runtime;
  const executionId = runtime?.getActiveForegroundExecutionId?.();
  return async (reason) => {
    if (executionId) {
      const stopped = runtime?.stopActiveForegroundExecution?.({
        expectedForegroundExecutionId: executionId, operatorStop: true, reason,
      });
      if (stopped?.kind !== "stopped") return;
      activeController?.abort(createTurnStopError("operator", reason));
      await context.deps.sessionStore?.recordAppliedForegroundStop?.(
        record.app.sessionId as SessionId, executionId,
      );
    } else if (activeController === record.activeAbortController) {
      activeController?.abort(createTurnStopError("operator", reason));
    }
  };
}

export function normalizeStoredTitleSource(
  source: string | undefined,
): NonNullable<SessionSummary["titleSource"]> {
  if (source === "custom") return "custom";
  if (source === "default") return "default";
  return "generated";
}

export function sessionUsageSeedFromRuntimeContextUsage(
  contextUsage: ZCodeSessionContextUsage | undefined,
  contextWindowOverride?: number,
): SessionUsageSeed | null {
  if (!contextUsage || contextUsage.used <= 0) {
    return null;
  }
  return {
    contextWindow: {
      usedTokens: contextUsage.used,
      maxTokens: contextWindowOverride ?? null,
      autoCompactThresholdTokens: null,
      ...(contextUsage.cache ? { cache: contextUsage.cache } : {}),
      ...(contextUsage.breakdown ? { breakdown: contextUsage.breakdown } : {}),
    },
  };
}


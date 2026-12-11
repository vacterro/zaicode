import type { AssistantTiming, ModelNetworkStatusEvent } from "@zcode/contracts";

export type ModelStepRequestSettlement = {
  requestId: string;
  attemptId: string;
  settledToolCallIds?: string[];
};

export type ModelStepSettlementReceipt = {
  toolCallIds: string[];
  requestId: string;
  attemptId: string;
  sessionID: string;
  completedAt: number;
};

/**
 * 读取本轮已经落库的 tool 结果 id。只有存在已结算 tool 调用时，
 * ModelRequest / ModelComplete 才携带重建结算事实所需的字段。
 */
export function readModelStepSettledToolCallIds(recordedMessages: unknown): string[] {
  const messages = Array.isArray(recordedMessages) ? recordedMessages : [];
  return messages.flatMap((m) =>
    m &&
    typeof m === "object" &&
    (m as { role?: string }).role === "tool" &&
    (m as { toolCallId?: string }).toolCallId
      ? [String((m as { toolCallId?: string }).toolCallId)]
      : [],
  );
}

export function buildModelRequestSettlement(
  requestId: string,
  attemptId: string,
  settledToolCallIds: string[],
): ModelStepRequestSettlement {
  return {
    requestId,
    attemptId,
    ...(settledToolCallIds.length > 0 ? { settledToolCallIds } : {}),
  };
}

export function buildModelCompleteSettlement(
  requestId: string,
  attemptId: string,
  settledToolCallIds: string[],
  sessionId: string,
): { settlementReceipt: ModelStepSettlementReceipt } | Record<string, never> {
  if (settledToolCallIds.length === 0) {
    return {};
  }
  return {
    settlementReceipt: {
      toolCallIds: settledToolCallIds,
      requestId,
      attemptId,
      sessionID: sessionId,
      completedAt: Date.now(),
    },
  };
}
type ProviderTiming = NonNullable<AssistantTiming["provider"]>[number];

export function recordProviderTiming(attempts: ProviderTiming[], event: ModelNetworkStatusEvent): void {
  if (event.type !== "model_request_completed" || event.sdkInvokedAt === undefined || event.sdkEndedAt === undefined) {
    return;
  }
  if (attempts.length === 32) attempts.shift();
  attempts.push({
    invokedAt: event.sdkInvokedAt,
    firstContentAt: event.sdkFirstContentAt,
    firstTextAt: event.sdkFirstTextAt,
    endedAt: event.sdkEndedAt,
  });
}



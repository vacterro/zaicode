import type { GoalStatus } from "@zcode/contracts";

/**
 * ZAICODE (SRC-044 "sent to queue, nothing happens")：goal 未完成时，目标续跑循环
 * 发现队列里有待处理项就让路（runtimeCommandQueue.hasPending → 返回），而这里又要求
 * goal 为 null/complete 才自动提升队首——两边互等，排队的输入永远不发。ZAICODE 里
 * 操作员排进队列的输入就是下一步：会话空闲时直接提升，不论 goal 状态；
 * 发出的 `/goal …` 本身会替换目标，普通输入跑完后 goal 续跑照常接上。
 */
export function zaicodeQueueDrainsPastGoal(env: NodeJS.ProcessEnv = process.env): boolean {
  return ["1", "true", "on", "yes"].includes((env.ZCODE_ZAICODE_MODE ?? "").trim().toLowerCase());
}

/**
 * 普通 queue 的唯一自动提升闸门。fail-open 不在这里开旁路：verifier 仍先把
 * target 持久化为 complete，再与显式 pass 共用这一条判断。
 */
export function shouldAutoDrainV4QueueHead(input: {
  autoDrain: boolean;
  dispatchState: "queued" | "reserved" | "promoting";
  sessionBusy: boolean;
  targetStatus: GoalStatus | null;
  /** ZAICODE：空闲时不再等待未完成的 goal。 */
  drainPastGoal?: boolean;
}): boolean {
  return (
    input.autoDrain &&
    input.dispatchState === "queued" &&
    !input.sessionBusy &&
    (input.drainPastGoal === true || input.targetStatus === null || input.targetStatus === "complete")
  );
}

/**
 * T-804 (SRC-611): how many times in a row the auto-drain may find the same head
 * owned by another dispatch before it reports it. At the 100 ms re-evaluation
 * cadence that is about ten seconds of not-busy passes; a busy session does not
 * count, it waits through the existing busy re-evaluation instead.
 */
export const AUTO_DRAIN_RESERVED_RETRY_LIMIT = 100;

/** T-804: consecutive "head owned by another dispatch" passes, per session. */
export type AutoDrainReservedConflicts = Map<string, { queueItemId: string; count: number }>;

/**
 * T-804 (SRC-611): an auto-drain promotion that finds the head reserved has not
 * failed a response. Another owner holds that item: the Ctrl+Enter / startNow
 * admission still in flight (seeded from the ledger before its own turn started),
 * a Suuna click, or an edit. Its settlement removes or releases the item, so the
 * drain re-evaluates ("retry") instead of pausing the whole queue with "the
 * response failed". Every other failure, and a reservation that stays stuck past
 * AUTO_DRAIN_RESERVED_RETRY_LIMIT passes on the same head, still pauses.
 */
export function decideAutoDrainFailure(
  conflicts: AutoDrainReservedConflicts,
  input: { sessionId: string; queueItemId: string; reasonCode: string },
): { action: "retry" | "pause"; consecutiveReservedConflicts: number } {
  if (input.reasonCode !== "guard.queueItemReserved") {
    conflicts.delete(input.sessionId);
    return { action: "pause", consecutiveReservedConflicts: 0 };
  }
  const prior = conflicts.get(input.sessionId);
  const count = (prior?.queueItemId === input.queueItemId ? prior.count : 0) + 1;
  if (count > AUTO_DRAIN_RESERVED_RETRY_LIMIT) {
    conflicts.delete(input.sessionId);
    return { action: "pause", consecutiveReservedConflicts: count };
  }
  conflicts.set(input.sessionId, { queueItemId: input.queueItemId, count });
  return { action: "retry", consecutiveReservedConflicts: count };
}

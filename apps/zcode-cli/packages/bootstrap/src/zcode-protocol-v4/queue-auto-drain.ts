import type { GoalStatus } from "@zcode/contracts";
import { zaicodeQueuePauseDetailLine } from "@zcode/shared/zaicode-queue-failure";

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
    (input.drainPastGoal === true ||
      input.targetStatus === null ||
      input.targetStatus === "complete")
  );
}

/**
 * T-804 (SRC-611): how many times in a row the auto-drain may find the same head
 * owned by another dispatch before it reports it. At the 100 ms re-evaluation
 * cadence that is about ten seconds of not-busy passes; a busy session does not
 * count, it waits through the existing busy re-evaluation instead.
 */
export const AUTO_DRAIN_RESERVED_RETRY_LIMIT = 100;

/**
 * Refusals raised only after the admission proved an `agent_runtime` carrier
 * (continue-command.ts): the goal behind it is paused, or is another goal now.
 */
const SPENT_AUTOMATIC_CAUSES = new Set(["goal_paused", "stale_objective"]);

/**
 * T-826: the sentence the operator reads beside a paused queue. A SAIPEN refusal
 * names its own words (`operatorDetail`); any other error contributes its message.
 * One line, bounded: this is a label, the log keeps the full diagnostics.
 */
export function queuePauseDetail(error: unknown): string | undefined {
  const diagnostics = (error as { diagnostics?: { operatorDetail?: unknown } | null } | null)
    ?.diagnostics;
  const raw =
    typeof diagnostics?.operatorDetail === "string"
      ? diagnostics.operatorDetail
      : error instanceof Error
        ? error.message
        : "";
  return zaicodeQueuePauseDetailLine(raw);
}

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
 *
 * T-826: an automatic `cc` is worth exactly the goal it was minted for. When that
 * goal has since been paused or replaced, the item is spent: nobody typed it, no
 * retry can revive it, and pausing the queue over it held back the operator's own
 * messages behind it. It is withdrawn. Only a refusal that PROVES the item was an
 * automatic one (`SPENT_AUTOMATIC_CAUSES`) does this; anything else still pauses.
 */
export function decideAutoDrainFailure(
  conflicts: AutoDrainReservedConflicts,
  input: { sessionId: string; queueItemId: string; reasonCode: string; cause?: unknown },
): { action: "retry" | "pause" | "withdraw"; consecutiveReservedConflicts: number } {
  if (input.reasonCode !== "guard.queueItemReserved") {
    conflicts.delete(input.sessionId);
    const spent =
      input.reasonCode === "guard.recognizedContinueAuthorizationExpired" &&
      typeof input.cause === "string" &&
      SPENT_AUTOMATIC_CAUSES.has(input.cause);
    return { action: spent ? "withdraw" : "pause", consecutiveReservedConflicts: 0 };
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

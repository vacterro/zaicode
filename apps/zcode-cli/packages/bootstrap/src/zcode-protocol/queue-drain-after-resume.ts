// 冷恢复后的队列重评闸门。
//
// 恢复把 durable admitted 输入重放回队列，但重放本身不产生 mutation，因此没有任何
// 既有触发点会再调用 auto-drain：恢复项会永远停在 queued，直到用户手动输入。
//
// 投影由订阅惰性 hydrate，resume 返回的瞬间 queue head 可能还不可见。旧实现把
// 「head 为 null」当成「恢复 FIFO 已消费到空」而直接放弃，恰好跳过了唯一需要等待的
// 状态——恢复后永不 drain。这里的判定把它反过来：
//   head 不存在 → 继续等（有上限），不是结束条件；
//   head 存在   → 交给既有闸门求值一次。
//
// 纯函数，便于固定边界；真正的重评仍由 autoDrainV4QueueIfReady 走 canonical admission，
// 这里不授予任何权限。

export type QueueDrainResumeDecision = "wait" | "evaluate" | "giveUp";

export interface QueueDrainResumeFacts {
  /** resume 建立的 session record 仍是当前注册对象；被替换后旧票据必须失效。 */
  recordStillCurrent: boolean;
  /** 投影里是否已经有 queue head。 */
  headVisible: boolean;
  /** 剩余轮询次数（调用方每次递减）。 */
  remainingChecks: number;
}

export function decideQueueDrainAfterResume(
  facts: QueueDrainResumeFacts,
): QueueDrainResumeDecision {
  if (!facts.recordStillCurrent) return "giveUp";
  if (facts.headVisible) return "evaluate";
  return facts.remainingChecks > 0 ? "wait" : "giveUp";
}

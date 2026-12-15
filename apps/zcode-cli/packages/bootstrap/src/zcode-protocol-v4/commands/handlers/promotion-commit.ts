/**
 * T-850 (X-2 13): sendQueuedNow commits a started promotion by removing the item with its own reservation.
 * Core refuses that removal while an inline drain or an edit of the item is in flight. The refusal is
 * momentary, but a fault kept the row "promoting" for good, ahead of every later message. The removal is
 * tried again with the same reservation (the turn is never started twice) before it is a fault.
 */
export const PROMOTION_COMMIT_TRIES = 6;
export const PROMOTION_COMMIT_RETRY_MS = 150;

/** True once the item is off the queue: removed here, or already taken by its own started turn. */
export async function commitPromotionRemoval(
  removeOnce: () => Promise<boolean>,
  alreadyLeftQueue: () => boolean,
): Promise<boolean> {
  for (let attempt = 0; attempt < PROMOTION_COMMIT_TRIES; attempt += 1) {
    if (attempt > 0) await new Promise((resolve) => setTimeout(resolve, PROMOTION_COMMIT_RETRY_MS));
    if (await removeOnce()) return true;
    if (alreadyLeftQueue()) return false;
  }
  return false;
}

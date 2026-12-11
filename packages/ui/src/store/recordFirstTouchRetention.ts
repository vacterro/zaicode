/**
 * First-touch retention for the renderer's append-only `Record` caches.
 *
 * Every one of these maps is a mirror of something the host can re-read, not a source of
 * truth, and a missing key is the "I don't know, go fetch it" signal their readers
 * already handle. Left unbounded they each grew for the whole session -- one runtime plus
 * one UI state per task ever opened, one result set per query shape ever typed -- which is
 * a straight line on the performance timeline of a long autonomous run.
 */
export const ZAICODE_TASK_STATE_RETENTION = 40;

/** Distinct query shapes (search text, workspace set, limit) kept resident at once. */
export const ZAICODE_QUERY_CACHE_RETENTION = 32;

/**
 * Drops the oldest first-touched unpinned keys past the cap; pinned keys are always kept.
 *
 * Object key order is first-write order: spreading `{ ...current, [key]: next }` over an
 * existing key keeps its slot, so the head of the map is exactly the entries touched
 * longest ago and the tail the newest. That makes this a FIFO retention over first touch,
 * which is what a plain record can honestly answer without a per-entry timestamp.
 *
 * `pinnedBudget` decides whether pinned keys count against `limit`:
 *  - "included" (default): pinned keys occupy slots inside the cap, the way the per-task
 *    state mirror pins the selected task without growing the map.
 *  - "additional": pinned keys are kept on top of the newest `limit` unpinned keys. The
 *    sidebar's mounted workspace queries use this: 33 projects plus a search box must not
 *    evict each other. Evicting a mounted workspace made it look like "never fetched",
 *    which re-entered blocking loading on every background refresh (the "Loading tasks…"
 *    flicker).
 *
 * Returns the same reference when nothing was dropped, so a no-op write still preserves
 * referential equality for the selectors that read these maps.
 */
export type PinnedRetentionBudget = "included" | "additional";

export function boundRecordByFirstTouch<T>(
  record: Record<string, T>,
  limit: number = ZAICODE_TASK_STATE_RETENTION,
  pinnedKeys: readonly (string | null | undefined)[] = [],
  pinnedBudget: PinnedRetentionBudget = "included",
): Record<string, T> {
  const keys = Object.keys(record);
  if (keys.length <= limit) return record;

  const pinned = new Set<string>();
  for (const key of pinnedKeys) if (typeof key === "string" && key.length > 0) pinned.add(key);
  const unpinnedKeys = keys.filter((key) => !pinned.has(key));
  const unpinnedKept =
    pinnedBudget === "additional"
      ? limit
      : Math.max(0, limit - (keys.length - unpinnedKeys.length));
  if (unpinnedKeys.length <= unpinnedKept) return record;

  const dropped = new Set(unpinnedKeys.slice(0, unpinnedKeys.length - unpinnedKept));
  const next: Record<string, T> = {};
  for (const [key, value] of Object.entries(record)) {
    if (!dropped.has(key)) next[key] = value;
  }
  return next;
}

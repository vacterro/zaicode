/**
 * SRC-457 §10: collapse concurrent calls for one key onto a single in-flight
 * promise. A caller that arrives while a creation is running joins its result
 * instead of repeating the non-atomic check-then-create pair. Nothing is cached
 * once the promise settles, so a later call re-reads live state.
 */
export interface SingleFlight<K, V> {
  run(key: K, start: () => Promise<V>): Promise<V>;
  /** Number of keys currently in flight (diagnostics, never routing). */
  size(): number;
}

export function createSingleFlight<K, V>(): SingleFlight<K, V> {
  const inFlight = new Map<K, Promise<V>>();
  return {
    run(key, start) {
      const joined = inFlight.get(key);
      if (joined) return joined;
      let task: Promise<V>;
      task = start().finally(() => {
        // Only the promise that owns the slot may free it, or a later caller's
        // entry would be dropped and two operations would run at once.
        if (inFlight.get(key) === task) inFlight.delete(key);
      });
      inFlight.set(key, task);
      return task;
    },
    size() {
      return inFlight.size;
    },
  };
}

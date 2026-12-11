import type { ResourceUsageSnapshot } from "@zcode/shared";

const SAMPLE_INTERVAL_MS = 10_000;

interface SamplingSession {
  controller: AbortController;
  cached?: ResourceUsageSnapshot;
  pending?: Promise<ResourceUsageSnapshot>;
  startedAt?: number;
}

export function createResourceManagerSamplingSession(options: {
  sample: (signal: AbortSignal) => Promise<ResourceUsageSnapshot>;
  onStop: () => void;
  now?: () => number;
}) {
  let session: SamplingSession | undefined;
  const consumers = new Set<number>();
  const now = options.now ?? (() => performance.now());

  function release(senderId: number): void {
    if (!consumers.delete(senderId) || consumers.size > 0) return;
    session?.controller.abort();
    session = undefined;
    options.onStop();
  }

  return {
    activate(senderId: number): void {
      consumers.add(senderId);
      session ??= { controller: new AbortController() };
    },
    release,
    async read(senderId: number): Promise<ResourceUsageSnapshot> {
      const current = session;
      if (!current || !consumers.has(senderId)) {
        throw new Error("Resource sampling is inactive");
      }
      const { signal } = current.controller;
      const at = now();
      if (!current.pending && current.cached && current.startedAt !== undefined &&
          at - current.startedAt < SAMPLE_INTERVAL_MS) {
        return current.cached;
      }
      if (!current.pending) {
        current.startedAt = at;
        current.pending = options.sample(signal)
          .then((snapshot) => {
            signal.throwIfAborted();
            current.cached = snapshot;
            return snapshot;
          })
          .catch((error: unknown) => {
            current.startedAt = undefined;
            throw error;
          })
          .finally(() => {
            current.pending = undefined;
          });
      }
      const result = await current.pending;
      signal.throwIfAborted();
      if (!consumers.has(senderId)) throw new Error("Resource sampling is inactive");
      return result;
    },
  };
}

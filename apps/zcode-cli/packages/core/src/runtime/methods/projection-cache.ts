import type {
  SessionEvent,
  SessionEventStorePort,
  SessionId,
  SessionProjection,
} from "../deps.js";
import type { AgentRuntimeInternal } from "../internal.js";

interface ProjectionCacheEntry {
  eventStore: SessionEventStorePort;
  sessionId: SessionId;
  lastSequenceNumber: number;
  evictedEvents: number | undefined;
  projection: SessionProjection;
}

const projectionCache = new WeakMap<AgentRuntimeInternal, ProjectionCacheEntry>();

function readEvictedEvents(store: SessionEventStorePort): number | undefined {
  const candidate = store as SessionEventStorePort & {
    getStats?: () => { evictedEvents?: number };
  };
  return typeof candidate.getStats === "function" ? candidate.getStats().evictedEvents : undefined;
}

function reduceDelta(
  runtime: AgentRuntimeInternal,
  base: SessionProjection,
  delta: readonly SessionEvent[],
): SessionProjection {
  if (typeof runtime.eventReducer.reduceFrom === "function") {
    return runtime.eventReducer.reduceFrom(base, delta);
  }
  let current = base;
  for (const event of delta) {
    current = runtime.eventReducer.apply(current, event);
  }
  return current;
}

/**
 * T-599: Incremental projection cache for `AgentRuntime.rebuildProjection`.
 * Avoids re-fetching and re-reducing up to 200k in-memory streaming events on
 * every snapshot/turn/steering query while invalidating automatically on store
 * reset, sequence regression, or transient-event eviction.
 */
export async function rebuildProjectionCached(
  runtime: AgentRuntimeInternal,
): Promise<SessionProjection> {
  const store = runtime.eventStore;
  const sessionId = runtime.sessionId;
  const supportsIncremental =
    typeof store.getLatestSequenceNumber === "function" &&
    typeof store.getEventsAfter === "function";

  const latestSeq = supportsIncremental ? await store.getLatestSequenceNumber(sessionId) : 0;
  const evictedEvents = supportsIncremental ? readEvictedEvents(store) : undefined;
  const cached = projectionCache.get(runtime);

  if (
    supportsIncremental &&
    cached &&
    cached.eventStore === store &&
    cached.sessionId === sessionId &&
    cached.lastSequenceNumber > 0 &&
    cached.evictedEvents === evictedEvents
  ) {
    if (latestSeq === cached.lastSequenceNumber) {
      return { ...cached.projection };
    }
    if (latestSeq > cached.lastSequenceNumber) {
      const delta = await store.getEventsAfter(sessionId, cached.lastSequenceNumber);
      if (
        delta.length > 0 &&
        delta[0]!.sequenceNumber > cached.lastSequenceNumber &&
        delta[delta.length - 1]!.sequenceNumber === latestSeq
      ) {
        const next = reduceDelta(runtime, cached.projection, delta);
        projectionCache.set(runtime, {
          eventStore: store,
          sessionId,
          lastSequenceNumber: latestSeq,
          evictedEvents: readEvictedEvents(store),
          projection: next,
        });
        return { ...next };
      }
    }
  }

  const events = await store.getEvents(sessionId);
  const projection = runtime.eventReducer.reduce(events);
  const lastEventSeq = events.at(-1)?.sequenceNumber ?? 0;
  if (supportsIncremental && latestSeq > 0 && lastEventSeq === latestSeq) {
    projectionCache.set(runtime, {
      eventStore: store,
      sessionId,
      lastSequenceNumber: latestSeq,
      evictedEvents: readEvictedEvents(store),
      projection,
    });
  } else {
    projectionCache.delete(runtime);
  }
  return { ...projection };
}

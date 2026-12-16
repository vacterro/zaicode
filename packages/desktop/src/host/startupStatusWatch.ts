/**
 * First-status watch for one storage-preparation worker.
 *
 * A worker that has not reported yet is either slow or dead. Dead is what the
 * worker itself says: its 'error' or 'exit' event, handled by the caller. Slow
 * is everything else, and a cold first start after an install is slow, not dead:
 * every module the worker loads is read from freshly written files first. So
 * the soft deadline only makes the wait visible (onSlow) and keeps waiting; the
 * hard limit (onLimit) ends a wait no first start should ever need, and the
 * caller turns it into a retryable startup_status_timeout.
 */
export const FIRST_STATUS_SLOW_MS = 30_000;
export const FIRST_STATUS_LIMIT_MS = 180_000;

export interface StartupStatusWatchScheduler {
  schedule: (callback: () => void, delayMs: number) => unknown;
  cancel: (handle: unknown) => void;
}

const realScheduler: StartupStatusWatchScheduler = {
  schedule: (callback, delayMs) => setTimeout(callback, delayMs),
  cancel: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
};

export function watchFirstStatus(options: {
  onSlow: (waitedMs: number) => void;
  onLimit: (waitedMs: number) => void;
  slowMs?: number;
  limitMs?: number;
  now?: () => number;
  scheduler?: StartupStatusWatchScheduler;
}): { received: () => void; stop: () => void } {
  const slowMs = options.slowMs ?? FIRST_STATUS_SLOW_MS;
  const limitMs = options.limitMs ?? FIRST_STATUS_LIMIT_MS;
  const now = options.now ?? Date.now;
  const scheduler = options.scheduler ?? realScheduler;
  const startedAt = now();
  let open = true;
  const handles: unknown[] = [];
  const stop = () => {
    open = false;
    for (const handle of handles.splice(0)) scheduler.cancel(handle);
  };
  handles.push(
    scheduler.schedule(() => {
      if (open) options.onSlow(now() - startedAt);
    }, slowMs),
    scheduler.schedule(() => {
      if (!open) return;
      stop();
      options.onLimit(now() - startedAt);
    }, limitMs),
  );
  return { received: stop, stop };
}

/** One line per preparation event, for the host log ("startup-timing ..."). */
export type StartupTimingSink = (event: string, fields?: Record<string, number | string>) => void;

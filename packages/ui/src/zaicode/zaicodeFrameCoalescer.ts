/**
 * SRC-610:R015 (performance audit H9): the turn and queue retry watchers ran a
 * full sweep over every session brief synchronously on each write to any of
 * the four stores they watch (briefs, UI prefs, auto-continue, live runs). A
 * burst of writes in one task -- a streaming delta touches several of them --
 * swept once per write. Requests made before the next frame now share ONE
 * sweep, which reads the stores as they are by then.
 */

type Schedule = (run: () => void) => unknown;
type Cancel = (handle: unknown) => void;

function defaultSchedule(run: () => void): unknown {
  if (typeof requestAnimationFrame === "function") {
    // A hidden window throttles frames to nothing; the timeout keeps a sweep
    // from waiting until the window is shown again (the watchers' own 15 s
    // interval also still runs).
    let done = false;
    const once = () => {
      if (done) return;
      done = true;
      run();
    };
    const frame = requestAnimationFrame(once);
    const timer = setTimeout(once, 100);
    return { frame, timer };
  }
  return { timer: setTimeout(run, 16) };
}

function defaultCancel(handle: unknown): void {
  const { frame, timer } = handle as { frame?: number; timer?: ReturnType<typeof setTimeout> };
  if (frame !== undefined && typeof cancelAnimationFrame === "function") cancelAnimationFrame(frame);
  if (timer !== undefined) clearTimeout(timer);
}

export interface ZaicodeFrameCoalescer {
  /** Ask for one run; every request until it runs joins it. */
  request(): void;
  /** Stop: a pending run is dropped. */
  dispose(): void;
}

export function createZaicodeFrameCoalescer(
  run: () => void,
  schedule: Schedule = defaultSchedule,
  cancel: Cancel = defaultCancel,
): ZaicodeFrameCoalescer {
  let pending: unknown = null;
  let disposed = false;
  return {
    request() {
      if (disposed || pending !== null) return;
      pending = schedule(() => {
        pending = null;
        if (!disposed) run();
      });
    },
    dispose() {
      disposed = true;
      if (pending !== null) cancel(pending);
      pending = null;
    },
  };
}

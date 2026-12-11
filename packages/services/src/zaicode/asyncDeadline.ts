/**
 * T-637: a bounded wait for an external answer.
 *
 * The packaged Director froze with a project in WAITING_EXECUTOR and a sibling
 * BLOCKED: the heartbeat's single-flight flag stayed set on a step that never
 * settled, so no further observation ran and the wait counters never moved.
 * A callback that can be awaited forever must not own a clock. This helper
 * turns "still pending" into a typed refusal the caller can report and move on.
 */
export class DeadlineExceededError extends Error {
  constructor(readonly label: string, readonly timeoutMs: number) {
    super(`${label} exceeded ${timeoutMs}ms`);
    this.name = "DeadlineExceededError";
  }
}

export function withDeadline<T>(
  work: Promise<T>,
  timeoutMs: number,
  label: string,
  onTimeout?: (error: DeadlineExceededError) => void,
): Promise<T> {
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) return work;
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      const error = new DeadlineExceededError(label, timeoutMs);
      onTimeout?.(error);
      reject(error);
    }, timeoutMs);
    timer.unref?.();
    work.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}


/**
 * SAIHANDOFF-6 §7 (T-686): the isolated Director inference worker's cleanup
 * is BOUNDED. An unconfirmed process tree must never loop forever, must never
 * be silently forgotten, and local process termination is never proof that a
 * remote provider did not charge for the request, so an unconfirmed cleanup
 * keeps the worker accounted (quarantined) instead of releasing capacity.
 */

export interface DirectorWorkerCleanupOutcome {
  confirmed: boolean;
  failedAttempts: number[];
}

export function disposeDirectorInferenceWorkerBounded(input: {
  dispose: () => Promise<void>;
  attempts?: number;
  attemptDeadlineMs?: number;
  retryDelayMs?: number;
  sleep?: (ms: number) => Promise<void>;
  onAttemptFailed?: (attempt: number, error: unknown) => void;
}): Promise<DirectorWorkerCleanupOutcome> {
  const maxAttempts = input.attempts ?? 3;
  const deadlineMs = input.attemptDeadlineMs ?? 10_000;
  const retryDelayMs = input.retryDelayMs ?? 5_000;
  const sleep = input.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const failedAttempts: number[] = [];
  // The bounded loop is synchronous-shaped: it returns the outcome promise
  // without ever rejecting, so the caller's own capacity accounting always
  // receives a truthful terminal answer.
  return (async (): Promise<DirectorWorkerCleanupOutcome> => {
    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      let timer: ReturnType<typeof setTimeout> | null = null;
      try {
        await Promise.race([
          input.dispose(),
          new Promise<never>((_, reject) => {
            timer = setTimeout(
              () => reject(new Error(`worker cleanup attempt ${attempt} did not settle within ${deadlineMs}ms`)),
              deadlineMs,
            );
          }),
        ]);
        return { confirmed: true, failedAttempts };
      } catch (error) {
        if (timer) clearTimeout(timer);
        failedAttempts.push(attempt);
        input.onAttemptFailed?.(attempt, error);
        if (attempt < maxAttempts) await sleep(retryDelayMs);
      } finally {
        if (timer) clearTimeout(timer);
      }
    }
    return { confirmed: false, failedAttempts };
  })();
}

interface IsolatedWorker {
  disposeAllAndWait(): Promise<void>;
}

interface OwnedWorker {
  operationId: string;
  dispose: Promise<void> | null;
  cleanup: Promise<DirectorWorkerCleanupOutcome> | null;
  retryAt: number | null;
}

/** Each entry owns one isolated manager from admission through confirmed termination. */
export class DirectorInferenceWorkers<W extends IsolatedWorker> {
  private readonly owned = new Map<W, OwnedWorker>();
  private closed = false;

  constructor(
    private readonly reportFailure: (id: string, attempt: number, error: unknown) => void,
    private readonly policy: Pick<Parameters<typeof disposeDirectorInferenceWorkerBounded>[0],
      "attempts" | "attemptDeadlineMs" | "retryDelayMs"> = {},
  ) {}

  managers(): IterableIterator<W> {
    return this.owned.keys();
  }

  admit(operationId: string, create: () => W): W {
    if (this.closed) throw new Error("Director inference service is shutting down");
    for (const [worker, entry] of this.owned) {
      if (entry.retryAt !== null && entry.retryAt <= Date.now()) void this.cleanup(worker);
    }
    // SAIHANDOFF XXVI: a physical worker exists for exactly one admitted
    // operation, so there is no separate worker ceiling to enforce here; the
    // admission lease (UNLIMITED or CUSTOM) already decided how many may run.
    if ([...this.owned.values()].some((entry) => entry.operationId === operationId)) {
      throw new Error("Director inference operation already owns a worker");
    }
    const worker = create();
    this.owned.set(worker, { operationId, dispose: null, cleanup: null, retryAt: null });
    return worker;
  }

  async cleanup(worker: W): Promise<DirectorWorkerCleanupOutcome> {
    const entry = this.owned.get(worker);
    if (!entry) return { confirmed: true, failedAttempts: [] };
    entry.cleanup ??= disposeDirectorInferenceWorkerBounded({
      ...this.policy,
      dispose: () => {
        entry.dispose ??= Promise.resolve().then(() => worker.disposeAllAndWait()).then(() => {
          if (this.owned.get(worker) === entry) this.owned.delete(worker);
        }, (error: unknown) => {
          entry.dispose = null;
          throw error;
        });
        return entry.dispose;
      },
      onAttemptFailed: (attempt, error) => this.reportFailure(entry.operationId, attempt, error),
    }).then((outcome) => {
      entry.cleanup = null;
      entry.retryAt = outcome.confirmed ? null : Date.now() + (this.policy.retryDelayMs ?? 5_000);
      return outcome;
    });
    return entry.cleanup;
  }

  async shutdown(): Promise<void> {
    this.closed = true;
    const entries = [...this.owned];
    const outcomes = await Promise.all(entries.map(([worker]) => this.cleanup(worker)));
    const unconfirmed = entries.filter((_, index) => !outcomes[index]!.confirmed);
    if (unconfirmed.length) throw new Error("Unconfirmed Director workers: " +
      unconfirmed.map(([, entry]) => entry.operationId).join(", "));
  }
}

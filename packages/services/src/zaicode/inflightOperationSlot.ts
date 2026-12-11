/**
 * T-671 (D03/D04): one slot for a mutating operation that can hang.
 *
 * `audit.settle()` reconciles durable state and may never settle. The Director
 * only ever wants ONE in flight -- a second concurrent settlement would apply
 * the same mutation twice -- but a promise that never resolves must not own the
 * slot forever either: that is the freeze the packaged run showed.
 *
 * The shape here: single-flight while healthy; an abandoned promise is fenced by
 * BOTH a generation counter and the ownership identity, so a late completion can
 * never clear (or be adopted by) its successor; and a cooldown after abandonment
 * makes recovery deliberate rather than a blind retry of an uncertain mutation.
 */
export interface InFlightOperationContext {
  readonly generation: number;
  readonly signal: AbortSignal;
}

export class InFlightOperationSlot {
  #current: Promise<void> | null = null;
  #controller: AbortController | null = null;
  #generation = 0;
  #cooldownUntil = 0;

  constructor(
    private readonly cooldownMs: number,
    private readonly now: () => number = Date.now,
  ) {}

  /** The promise currently holding the slot, or null. */
  get current(): Promise<void> | null {
    return this.#current;
  }

  get generation(): number {
    return this.#generation;
  }

  /** True iff `generation` is still the active fenced owner of this slot. */
  isCurrent(generation: number): boolean {
    return this.#current !== null && this.#generation === generation;
  }

  get coolingDown(): boolean {
    return this.#current === null && this.now() < this.#cooldownUntil;
  }

  /**
   * Join the in-flight operation, or start one. `null` means "not now": either
   * it was abandoned moments ago and the cooldown has not elapsed, or a start
   * was refused by the caller.
   */
  acquire(start: (ctx: InFlightOperationContext) => Promise<void>): Promise<void> | null {
    if (this.#current) return this.#current;
    if (this.coolingDown) return null;
    const generation = ++this.#generation;
    const controller = new AbortController();
    this.#controller = controller;
    const started = start({ generation, signal: controller.signal });
    this.#current = started;
    const clear = () => {
      if (this.#generation !== generation) return;
      if (this.#current !== started) return;
      this.#current = null;
      this.#controller = null;
    };
    void started.then(clear, clear);
    return started;
  }

  /**
   * Stop waiting on a promise that did not answer. Signals abort to cooperative
   * callees, increments the fencing generation so any late write sees
   * `isCurrent(gen) === false`, and starts the cooldown window.
   */
  abandon(promise: Promise<void>): boolean {
    if (this.#current !== promise) return false;
    const controller = this.#controller;
    this.#generation++;
    this.#current = null;
    this.#controller = null;
    this.#cooldownUntil = this.now() + this.cooldownMs;
    try {
      controller?.abort(new Error("InFlightOperationSlot abandoned"));
    } catch {
      // Never let an abort listener throw during slot release.
    }
    return true;
  }

  /** Fence and abort any active operation on explicit Stop/shutdown without waiting. */
  cancel(): void {
    const controller = this.#controller;
    this.#generation++;
    this.#current = null;
    this.#controller = null;
    try {
      controller?.abort(new Error("InFlightOperationSlot cancelled"));
    } catch {
      // Best-effort abort.
    }
  }
}

/** Monotonic offsets are local to one call and travel with its persisted part. */
type Milestone =
  | "pendingPersisted"
  | "queued"
  | "batchSelected"
  | "sourceChecked"
  | "workerRequested"
  | "workerAcquired"
  | "serializationStarted"
  | "serialized";

export class ToolAdmissionClock {
  private readonly origin: number;
  private readonly offsets: Partial<Record<Milestone, number>> = {};

  constructor(private readonly now = () => performance.now()) {
    this.origin = now();
  }

  mark(stage: Milestone): void {
    this.offsets[stage] ??= this.now() - this.origin;
  }

  snapshot(permissionWaitMs?: number): Record<string, number> {
    return {
      ...this.offsets,
      ...(permissionWaitMs !== undefined && Number.isFinite(permissionWaitMs) && permissionWaitMs >= 0
        ? { permissionWaitMs } : {}),
    };
  }
}

// T-558 (SAIHANDOFF MODE 2): ONE pending automatic goal operation per logical intent.
//
// The product had several automatic goal producers -- the Auto Goal tail, the
// background supervisor, the scheduler/autostart continuation and replay
// recovery -- and each one built its OWN commandId. `CommandInbox` idempotency
// is keyed on commandId, so it could not see them as one thing: while a session
// was busy, every producer's `sendGoalCommand` was appended to the authoritative
// queue, and the operator read three identical "goal cc all" rows for ONE
// pending goal decision.
//
// The duplicate is LOGICAL, so the identity has to be logical too. This module
// owns that identity and the admission decision that follows from it. It is
// deliberately host-side: the renderer tail and its localStorage projection stay
// control intent, the Host stays the single authority over the queue and over
// goal generations.
//
// Fail-closed rules, in order:
//   * no provenance at all (a pre-T-283 row) -> not provably automatic, and not
//     provably human: it is never merged, never deleted, and never counted as
//     this operation's own row (the caller preserves it byte-identical);
//   * `humanAuthored` / `real_user` -> a human decision, never coalesced;
//   * any origin other than `agent_runtime` / a machine producer route -> not
//     provably automatic, so nothing is merged on its behalf;
//   * equal objective text alone is NOT an identity: the operation must also
//     name the goal generation or a goal/intent lineage it was decided against.
import type { SessionGoal, TurnInputIntentMetadata, TurnInputProvenance } from "@zcode/contracts";
import type { QueueItem } from "@zcode/shared/zcode-protocol-v4";
import type { SteerTurnOptions } from "../../app/types.js";
import { V4CommandNoopError } from "../v4-gateway.js";
import { parseGoalObjectiveFromCommandText } from "./goal-command-text.js";
import { enqueueDeferredInputForBusyWork, V4InputAdmissionRejectedError } from "./handlers/session-flow.js";
import type { V4CommandCoreHost, V4SessionRecordView } from "./types.js";

/** Producer routes that are machine-originated by construction. */
const AUTOMATIC_SOURCES: ReadonlySet<string> = new Set([
  "goal_autocontinuation",
  "background_automation",
]);

/** A goal queue item that carries files is never merged with anything. */
function hasAttachments(item: QueueItem): boolean {
  return Array.isArray(item.attachments) && item.attachments.length > 0;
}

export interface AutomaticGoalOperation {
  /** Logical operation identity. Equal keys are the SAME pending decision. */
  key: string;
  /** The canonical objective, for reason strings and equality re-checks. */
  objective: string;
  /** The durable generation this decision was made against, or null. */
  generation: string | null;
  /** The goal/intent lineage, or null when the producer proved none. */
  lineage: string | null;
}

/**
 * The logical identity of an automatic goal command, or null when the command
 * is not provably automatic. Null means "admit it exactly as before": a
 * producer that cannot prove what it is never gets another producer's work
 * merged into it.
 */
export function automaticGoalOperationOf(input: {
  objective: string;
  provenance?: TurnInputProvenance | undefined;
}): AutomaticGoalOperation | null {
  const provenance = input.provenance;
  const objective = input.objective.trim();
  if (!provenance || !objective) return null;
  if (provenance.humanAuthored === true || provenance.origin === "real_user") return null;
  const automatic =
    provenance.origin === "agent_runtime" ||
    (provenance.source !== undefined && AUTOMATIC_SOURCES.has(provenance.source));
  if (!automatic) return null;
  const lineage = provenance.goalIntentId ?? provenance.originalUserIntentId;
  const generation = provenance.goalGenerationId;
  // Same text is not the same decision: with neither a lineage nor a generation
  // there is nothing to prove the two commands are one operation.
  if (!lineage && !generation) return null;
  return {
    key: `${lineage ?? "-"}|${generation ?? "no-generation"}|${objective}`,
    objective,
    generation: generation ?? null,
    lineage: lineage ?? null,
  };
}

/**
 * How a queued item relates to the operation being admitted.
 *
 *  - `same`: the identical automatic operation is already pending/owned.
 *  - `legacy`: an item whose provenance cannot prove who wrote it. It must keep
 *    running exactly as stored; the only thing admission may do is refuse to
 *    add a second identical pending decision next to it.
 *  - `null`: unrelated work (different objective, different automatic
 *    operation, or different files) -- never touched, never merged.
 */
export type QueuedGoalRelation = "same" | "legacy";

export function queuedGoalRelation(
  item: QueueItem,
  operation: AutomaticGoalOperation,
): QueuedGoalRelation | null {
  if (item.kind !== "sendGoalCommand") return null;
  if (hasAttachments(item)) return null;
  const objective = parseGoalObjectiveFromCommandText(item.text).trim();
  if (objective !== operation.objective) return null;
  const provenance = item.provenance;
  if (!provenance) return "legacy";
  // A human's own queued goal is authoritative and will run: an automatic
  // command with the same objective adds nothing but a duplicate row. It is
  // only the SAME decision while it targets the same generation -- a human row
  // queued against a superseded generation is different work, and coalescing a
  // live automatic goal onto it would let a goal die with that stale row.
  if (provenance.humanAuthored === true || provenance.origin === "real_user") {
    const bound = provenance.goalGenerationId;
    if (bound === undefined) return "same";
    return bound === operation.generation ? "same" : null;
  }
  const itemOperation = automaticGoalOperationOf({ objective, provenance });
  if (!itemOperation) return "legacy";
  return itemOperation.key === operation.key ? "same" : null;
}

/** The queued row that already owns this operation, or null. */
export function findOwnedAutomaticGoal(
  items: readonly QueueItem[],
  operation: AutomaticGoalOperation,
): { item: QueueItem; relation: QueuedGoalRelation } | null {
  for (const item of items) {
    const relation = queuedGoalRelation(item, operation);
    // `promoting`/`reserved` are still this operation: it is already dispatched,
    // and a second send would be a second execution of one decision.
    if (relation) return { item, relation };
  }
  return null;
}

// ── in-flight admission ledger ───────────────────────────────────────────────
//
// The queue scan above is synchronous, but the write it authorises is not: two
// renderer windows (or a window and the scheduler) can both pass the scan
// before either enqueue resolves. The queue itself is process-local (the CLI
// owns it and dies with it), so a bounded, process-local claim is the correct
// scope -- a second source of truth for queue state is exactly what this change
// must not add.
//
// The claim is therefore a LEASE, not a durable record: it covers the admission
// window plus the projection lag that follows it, and it expires on its own.

export const AUTOMATIC_GOAL_ADMISSION_LEASE_MS = 30_000;

export type AutomaticGoalAdmissionClaim =
  | { kind: "claimed" }
  | { kind: "coalesced"; queueItemId: string };

interface AdmissionLease {
  queueItemId: string;
  expiresAt: number;
}

export class AutomaticGoalAdmissionLedger {
  private readonly leases = new Map<string, AdmissionLease>();

  constructor(
    private readonly leaseMs: number = AUTOMATIC_GOAL_ADMISSION_LEASE_MS,
    private readonly now: () => number = () => Date.now(),
  ) {}

  private prune(): void {
    const at = this.now();
    for (const [key, lease] of this.leases) {
      if (lease.expiresAt <= at) this.leases.delete(key);
    }
  }

  private static keyOf(sessionId: string, operation: AutomaticGoalOperation): string {
    return `${sessionId}\u0000${operation.key}`;
  }

  /** Claim the admission window, or learn which row already owns it. */
  claim(
    sessionId: string,
    operation: AutomaticGoalOperation,
    queueItemId: string,
  ): AutomaticGoalAdmissionClaim {
    this.prune();
    const key = AutomaticGoalAdmissionLedger.keyOf(sessionId, operation);
    const held = this.leases.get(key);
    if (held) return { kind: "coalesced", queueItemId: held.queueItemId };
    this.leases.set(key, { queueItemId, expiresAt: this.now() + this.leaseMs });
    return { kind: "claimed" };
  }

  /**
   * The queue write failed: nothing owns the operation, so the next producer
   * gets a real attempt instead of a claim on work that does not exist.
   */
  release(sessionId: string, operation: AutomaticGoalOperation): void {
    this.leases.delete(AutomaticGoalAdmissionLedger.keyOf(sessionId, operation));
  }

  /** Test/diagnostic seam: the number of live claims. */
  size(): number {
    this.prune();
    return this.leases.size;
  }
}

/**
 * Admit a /goal that has to wait for the running turn.
 *
 * This is the ONE path through which every busy goal producer -- the operator's
 * composer, the Auto Goal tail, the background supervisor, the scheduler and
 * replay recovery -- reaches the queue, so it is also the only place the
 * duplicate decision has to be made. A provably automatic command whose logical
 * operation is already pending or already owned is refused with a reason-coded
 * no-op instead of being appended as a second identical row; everything else is
 * admitted exactly as before.
 */
export async function admitBusyGoalCommand(input: {
  host: V4CommandCoreHost;
  record: V4SessionRecordView;
  commandId: string;
  objective: string;
  queuedText: string;
  intent: TurnInputIntentMetadata;
}): Promise<void> {
  const { host, record, intent } = input;
  const enqueue = async (): Promise<void> => {
    if (
      await enqueueDeferredInputForBusyWork(record, input.queuedText, {
        commandKind: "sendGoalCommand",
        inputId: input.commandId,
        queryId: input.commandId as SteerTurnOptions["queryId"],
        intent,
      })
    ) {
      return;
    }
    const queued = await record.app.steerTurn(input.queuedText, {
      commandKind: "sendGoalCommand",
      inputId: input.commandId,
      queryId: input.commandId as SteerTurnOptions["queryId"],
      intent,
    });
    if (queued.kind === "rejected") {
      throw new V4InputAdmissionRejectedError(
        queued.reason === "input_too_large"
          ? "proto.payloadTooLarge"
          : queued.reason === "empty_input"
            ? "proto.invalidPayload"
            : "fault.command.inputRejected",
        `goal input queue rejected: ${queued.reason}`,
      );
    }
  };

  const operation = automaticGoalOperationOf({
    objective: input.objective,
    provenance: intent.provenance,
  });
  if (!operation) {
    await enqueue();
    return;
  }
  const owned = findOwnedAutomaticGoal(host.listQueueItems?.(record.app.sessionId) ?? [], operation);
  if (owned) {
    host.logger?.info?.("v4 automatic goal coalesced onto a pending operation", {
      commandId: input.commandId,
      existingQueueItemId: owned.item.queueItemId,
      relation: owned.relation,
      sessionId: record.app.sessionId,
    });
    throw new V4CommandNoopError(
      "goal.automaticCoalesced",
      `this goal is already pending in the queue (${owned.item.queueItemId}): nothing was added`,
    );
  }
  // The scan and the write are separated by awaits: two windows can both pass
  // the scan. The claim mutexes only the admission window itself -- it is not a
  // second owner of queue state, and it expires on its own.
  const ledger = goalAdmissionLedgerFor(host);
  const claim = ledger.claim(record.app.sessionId, operation, intent.queueItemId);
  if (claim.kind === "coalesced") {
    host.logger?.info?.("v4 automatic goal coalesced onto an in-flight admission", {
      commandId: input.commandId,
      existingQueueItemId: claim.queueItemId,
      sessionId: record.app.sessionId,
    });
    throw new V4CommandNoopError(
      "goal.automaticCoalesced",
      `this goal is already being admitted (${claim.queueItemId}): nothing was added`,
    );
  }
  try {
    await enqueue();
  } catch (error) {
    // Nothing was enqueued, so nothing owns the operation: release the claim
    // rather than leaving the next producer to hit a row that does not exist.
    ledger.release(record.app.sessionId, operation);
    throw error;
  }
}

/**
 * The refusal message for an automatic command that asks for the goal that is
 * ALREADY open on the same generation with the same objective, or null.
 *
 * Writing it would replace the running generation and start a fresh
 * continuation turn -- the idle re-dispatch this change exists to stop. The
 * status must be `active`: a terminal generation is the terminal fence's
 * business, never this check's.
 */
export function alreadyOwnedAutomaticGoalRefusal(
  target: { targetID: string; objective: string; status: string } | null,
  provenance: TurnInputProvenance | undefined,
  objective: string,
): string | null {
  if (!target || target.status !== "active") return null;
  const operation = automaticGoalOperationOf({ objective, provenance });
  if (!operation) return null;
  if (target.objective.trim() !== operation.objective) return null;
  const boundGeneration = provenance?.goalGenerationId;
  if (boundGeneration !== undefined && boundGeneration !== target.targetID) return null;
  return `this goal is already open and running (${target.targetID}): nothing was restarted`;
}

/**
 * T49: what an automatic /goal for the goal this session already holds does to it.
 * It is the same goal going on, never a new generation: the target id, the budget
 * and the accounting stay.
 *
 * - `resume`: the runtime parked the goal (a crash cut its run), or a recovery found
 *   it active with nothing running, the crash having come between two turns;
 * - `operatorPaused`: the operator paused it, or the row does not say who did. Only
 *   the operator's own command takes it up;
 * - null: not this goal (another objective, another generation, a terminal one), or
 *   not an automatic command. The ordinary rules decide.
 */
export function automaticGoalTakeUp(
  target: Pick<SessionGoal, "targetID" | "objective" | "status" | "pauseOrigin"> | null,
  provenance: TurnInputProvenance | undefined,
  objective: string,
  provenIdle: boolean,
): "resume" | "operatorPaused" | null {
  if (!target) return null;
  const operation = automaticGoalOperationOf({ objective, provenance });
  if (!operation || target.objective.trim() !== operation.objective) return null;
  if (operation.generation !== null && operation.generation !== target.targetID) return null;
  if (target.status === "paused") return target.pauseOrigin === "system" ? "resume" : "operatorPaused";
  // Only a recovery of a cut-off session: an idle re-dispatch of an open goal stays a no-op (T-558).
  return target.status === "active" && provenIdle && provenance?.source === "background_automation"
    ? "resume"
    : null;
}

const LEDGERS = new WeakMap<object, AutomaticGoalAdmissionLedger>();

/**
 * One ledger per host (i.e. per CLI gateway). Keyed on the host object rather
 * than the module so two gateways in one process -- and two test fixtures in one
 * test file -- never share an admission window.
 */
export function goalAdmissionLedgerFor(host: object): AutomaticGoalAdmissionLedger {
  let ledger = LEDGERS.get(host);
  if (!ledger) {
    ledger = new AutomaticGoalAdmissionLedger();
    LEDGERS.set(host, ledger);
  }
  return ledger;
}

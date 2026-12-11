/**
 * ZAICODE CLEAR in place, as one SESSION-SCOPED operation instead of one global
 * request slot (T-562).
 *
 * The old shape was a single `request` in the shared UI store: a second click
 * replaced the first, a click for a session no pane showed sat there forever,
 * and the operator never learned whether the click did anything. The command
 * channel still belongs to the pane (that is the only place that holds the
 * session lease), so this module only owns the OPERATION: one operationId per
 * click, one owner at a time, and a phase the UI can show without guessing.
 *
 *   requested -> admitted -> clearing -> verified
 *                     \-> failed (rejected / transport / unclaimed /
 *                                unacknowledged / verifyTimeout)
 *
 * Invariants:
 * - `clear()` never creates a second operation for a session that already has
 *   one in flight; it returns the live operationId (a repeated click is
 *   visibly accepted, not silently queued twice).
 * - `claim()` is atomic, so two panes showing the same session cannot dispatch
 *   the same operation twice.
 * - A held operation survives an unmounted pane: it stays `requested`, and the
 *   next pane that shows the session claims and finishes it.
 * - No deadline is a fake delay: each one only decides when the operator stops
 *   waiting and gets told the truth. They are phase-specific on purpose -- an
 *   admission that took 28s must not leave 2s of confirmation window, and an
 *   admitted command that never answers must not disable CLEAR forever.
 */
import { create } from "zustand";

export type ZaicodeClearPhase = "requested" | "admitted" | "clearing" | "verified" | "failed";

/** Why a CLEAR did not end as a verified empty conversation. */
export type ZaicodeClearFailureReason =
  | "unclaimed"
  | "rejected"
  | "transport"
  /** Diispatched, but the Host never answered: outcome unknown, never proof of failure. */
  | "unacknowledged"
  | "verifyTimeout";

export interface ZaicodeClearOperation {
  operationId: string;
  sessionId: string;
  phase: ZaicodeClearPhase;
  requestedAt: number;
  /** Projection revision seen when the pane dispatched; verification needs a newer one. */
  projectionRevisionAtDispatch?: number;
  /**
   * `CommandAck.revisionAtDecision`: the session revision the Host decided the
   * clear against. It is the baseline when the pane had no projection yet --
   * without a baseline an empty projection cannot be told apart from the
   * pre-clear state, so verification must fail closed.
   */
  baselineRevisionAtAdmission?: number;
  /** When the Host accepted the command; the confirmation window starts here. */
  admittedAt?: number;
  /** Shift+START: sent by the composer only after this operation is verified. */
  after?: string;
  reason?: ZaicodeClearFailureReason;
  /** Host refusal code or transport error text, shown verbatim next to the copy. */
  detail?: string;
}

/** A visible pane claims a click well inside this window. */
export const CLEAR_CLAIM_DEADLINE_MS = 4_000;
/**
 * A pane claimed the click but no ACK came back. The command may be stuck in
 * front of a preempted turn, or the channel died; either way the operator gets
 * an answer instead of a permanently disabled CLEAR. It is NOT a verdict on the
 * Host: the copy says the outcome is unknown, and a late ACK may still correct it.
 */
export const CLEAR_ADMIT_DEADLINE_MS = 30_000;
/** Host accepted the command; the authoritative projection never confirmed the wipe. */
export const CLEAR_VERIFY_DEADLINE_MS = 30_000;

const IN_FLIGHT: ReadonlySet<ZaicodeClearPhase> = new Set<ZaicodeClearPhase>([
  "requested",
  "admitted",
  "clearing",
]);
/** Settled operations are kept for their copy; sessions are few, so this is the whole bound. */
const SETTLED_RETENTION = 32;

export function isZaicodeClearInFlight(operation?: ZaicodeClearOperation | null): boolean {
  return Boolean(operation && IN_FLIGHT.has(operation.phase));
}

let clearOperationSequence = 0;
let deadlineTimer: ReturnType<typeof setTimeout> | null = null;

/** One shared timer; it only wakes the deadline check, never the operation itself. */
function armClearDeadlineTimer(): void {
  if (typeof setTimeout !== "function" || deadlineTimer !== null) return;
  deadlineTimer = setTimeout(() => {
    deadlineTimer = null;
    expireClearOperations(Date.now());
    if (Object.values(useZaicodeClearSession.getState().operations).some(isZaicodeClearInFlight)) {
      armClearDeadlineTimer();
    }
  }, CLEAR_CLAIM_DEADLINE_MS);
  // A pending UI deadline must never keep a test or a closing process alive.
  (deadlineTimer as { unref?: () => void }).unref?.();
}

export interface ZaicodeClearSessionState {
  operations: Record<string, ZaicodeClearOperation>;
  /** Asks for one wipe of `sessionId`; idempotent while that session is in flight. */
  clear: (sessionId: string, after?: string) => string;
  /** Pane side: takes ownership of a pending operation, or null if there is none to take. */
  claim: (sessionId: string) => ZaicodeClearOperation | null;
  settle: (
    sessionId: string,
    operationId: string,
    phase: ZaicodeClearPhase,
    patch?: Pick<
      ZaicodeClearOperation,
      | "after"
      | "detail"
      | "projectionRevisionAtDispatch"
      | "baselineRevisionAtAdmission"
      | "admittedAt"
      | "reason"
    >,
  ) => void;
  reset: () => void;
}

function nextOperationId(sessionId: string): string {
  clearOperationSequence += 1;
  return `clear-${clearOperationSequence}-${sessionId}`;
}

/** Keeps the registry bounded: only settled records may be dropped. */
function trimSettled(operations: Record<string, ZaicodeClearOperation>): Record<string, ZaicodeClearOperation> {
  const settled = Object.values(operations).filter((item) => !IN_FLIGHT.has(item.phase));
  if (settled.length <= SETTLED_RETENTION) return operations;
  const drop = new Set(
    settled
      .sort((a, b) => a.requestedAt - b.requestedAt)
      .slice(0, settled.length - SETTLED_RETENTION)
      .map((item) => item.sessionId),
  );
  const next: Record<string, ZaicodeClearOperation> = {};
  for (const [key, value] of Object.entries(operations)) if (!drop.has(key)) next[key] = value;
  return next;
}

export const useZaicodeClearSession = create<ZaicodeClearSessionState>((set, get) => ({
  operations: {},
  clear: (sessionId, after) => {
    const live = get().operations[sessionId];
    if (live && IN_FLIGHT.has(live.phase)) {
      // Same operation, one more click: never a second wipe, but a Shift+START
      // follow-up asked for now must still ride along to the same operation.
      if (after && live.after !== after) {
        set({ operations: { ...get().operations, [sessionId]: { ...live, after } } });
      }
      return live.operationId;
    }
    const operation: ZaicodeClearOperation = {
      operationId: nextOperationId(sessionId),
      sessionId,
      phase: "requested",
      requestedAt: Date.now(),
      ...(after ? { after } : {}),
    };
    set({ operations: trimSettled({ ...get().operations, [sessionId]: operation }) });
    armClearDeadlineTimer();
    return operation.operationId;
  },
  claim: (sessionId) => {
    const current = get().operations[sessionId];
    if (!current || current.phase !== "requested") return null;
    const claimed: ZaicodeClearOperation = { ...current, phase: "admitted" };
    set({ operations: { ...get().operations, [sessionId]: claimed } });
    return claimed;
  },
  settle: (sessionId, operationId, phase, patch) => {
    const current = get().operations[sessionId];
    // A stale settle (an older operation for the same session) must not
    // overwrite the operation the operator is actually watching.
    if (!current || current.operationId !== operationId) return;
    // 迟到的真实 ACK：超时只说明「UI 不知情」，不是「Host 取消」。允许它把
    // unacknowledged 的结论纠正回来，避免把不确定写成确定失败。
    const lateAcceptanceCorrectsTimeout =
      current.phase === "failed" &&
      current.reason === "unacknowledged" &&
      (phase === "clearing" || phase === "verified");
    if (!IN_FLIGHT.has(current.phase) && !lateAcceptanceCorrectsTimeout) return;
    const next: ZaicodeClearOperation = { ...current, ...patch, phase };
    if (IN_FLIGHT.has(phase)) armClearDeadlineTimer();
    if (phase !== "failed") {
      delete next.reason;
      delete next.detail;
    }
    set({ operations: trimSettled({ ...get().operations, [sessionId]: next }) });
  },
  reset: () => set({ operations: {} }),
}));

/**
 * One actionable sentence for the operator; the Host's own words stay quoted
 * in `detail` instead of being replaced by a friendlier guess.
 */
export function zaicodeClearFailureCopy(operation: ZaicodeClearOperation): string {
  const reason = operation.reason ?? "transport";
  const base =
    reason === "unclaimed"
      ? "no open pane is showing this session"
      : reason === "rejected"
        ? "the session refused the command"
        : reason === "verifyTimeout"
          ? "the Host never confirmed the empty conversation"
          : reason === "unacknowledged"
            ? "the Host never acknowledged the command"
            : "the command did not reach the Host";
  const next =
    reason === "verifyTimeout" || reason === "unacknowledged"
      ? " - refresh before trusting the old rows"
      : " - press CLEAR again";
  return operation.detail ? `${base} (${operation.detail})${next}` : `${base}${next}`;
}

/**
 * Bounded honesty for the two ways a CLEAR can stall without a Host event:
 * nobody claimed the click (no pane shows the session) and the Host accepted it
 * but the authoritative projection never confirmed the wipe.
 */
export function expireClearOperations(now: number): void {
  const state = useZaicodeClearSession.getState();
  for (const operation of Object.values(state.operations)) {
    if (operation.phase === "requested") {
      if (now - operation.requestedAt < CLEAR_CLAIM_DEADLINE_MS) continue;
      state.settle(operation.sessionId, operation.operationId, "failed", { reason: "unclaimed" });
      continue;
    }
    if (operation.phase === "admitted") {
      // 命令还在途：既不能永远等，也不能断言它失败。
      if (now - operation.requestedAt < CLEAR_ADMIT_DEADLINE_MS) continue;
      state.settle(operation.sessionId, operation.operationId, "failed", { reason: "unacknowledged" });
      continue;
    }
    if (operation.phase === "clearing") {
      // 确认窗口从**受理**起算：受理前的前台抢占时间不能占用它。
      const admittedAt = operation.admittedAt ?? operation.requestedAt;
      if (now - admittedAt < CLEAR_VERIFY_DEADLINE_MS) continue;
      state.settle(operation.sessionId, operation.operationId, "failed", { reason: "verifyTimeout" });
    }
  }
}

/**
 * Authoritative confirmation: the projection must be NEWER than the state the
 * pane dispatched against and must hold no conversation rows. An older or
 * unchanged revision is the pre-clear history, never proof of a wipe.
 */
export function isZaicodeClearProjectionVerified(
  operation: ZaicodeClearOperation,
  projection: { revision: number; totalCount: number } | null,
): boolean {
  if (!projection) return false;
  // 没有可信基线就不能确认：空投影同样可能是 CLEAR 之前的状态。
  const baseline =
    operation.projectionRevisionAtDispatch ?? operation.baselineRevisionAtAdmission;
  if (baseline === undefined) return false;
  if (projection.revision <= baseline) return false;
  return projection.totalCount === 0;
}

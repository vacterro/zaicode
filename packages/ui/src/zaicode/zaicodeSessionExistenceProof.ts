/**
 * T-564 P0-A: proof-bound session existence classification (SRC-402/T-563).
 *
 * `fault.subscribe.sessionNotFound` is only THIS Host's answer under the identity it
 * was asked about. A replaced runtime, the wrong Host, another profile's store, a
 * remote workspace mismatch or a not-yet-persisted draft all produce the same code.
 * Treating that answer as proof of deletion is what made T-563's first fix retire a
 * live session from localStorage and then refuse to acquire it again — a durable,
 * silent loss of access to real history.
 *
 * The only fact the subscribe fault carries is "the Host I asked says no". That is
 * UNKNOWN, never PROVEN_GONE. The three values exist so a caller can make an
 * explicit, auditable decision instead of collapsing every case into one guess:
 *
 *   UNKNOWN      - no authoritative fact proved the session is gone. Keep the
 *                  session, show the truthful error, allow a later subscribe.
 *   RECOVERABLE  - the fault itself names a transient condition (transport/recovery).
 *                  Retrying the SAME identity is legitimate.
 *   PROVEN_GONE  - reserved for an explicit authoritative deletion proof. A bare
 *                  subscribe "not found" answer can never reach this value here.
 */
export type SessionExistenceProof = "UNKNOWN" | "RECOVERABLE" | "PROVEN_GONE";

const RECOVERABLE_MARKERS = [
  "transport closed",
  "client disposed",
  "client is disposed",
  "runtimeRestarted",
  "resumeFailed",
  "recoveryFailed",
  "recoveryFrameTimedOut",
  "sessionStorageUnavailable",
  "coordinator_lease_held",
  "coordinator_lease_unknown",
  "session_activity_unknown",
] as const;

const SESSION_NOT_FOUND_MARKER = "fault.subscribe.sessionNotFound";

/**
 * Classify a subscription fault into an existence-proof verdict. Fail closed to
 * UNKNOWN: no string in this function can produce PROVEN_GONE, because only an
 * authoritative Host deletion record may do that and this transport has no such
 * signal.
 */
export function sessionExistenceProofFromFault(fault: string | null | undefined): SessionExistenceProof {
  if (typeof fault !== "string" || fault.length === 0) return "UNKNOWN";
  if (fault.includes(SESSION_NOT_FOUND_MARKER)) return "UNKNOWN";
  if (RECOVERABLE_MARKERS.some((marker) => fault.includes(marker))) return "RECOVERABLE";
  return "UNKNOWN";
}

/** Only an explicit caller-supplied authoritative deletion proof may retire a session. */
export function mayRetireSession(proof: SessionExistenceProof): boolean {
  return proof === "PROVEN_GONE";
}

import type { SaipenContinueAnswer } from "./continue-owner.js";
import type { V4SessionRecordView } from "./types.js";

/** Refusal receipts for recognized commands (the gateway maps reasonCode into the ACK). */
export class V4RecognizedContinueRejectedError extends Error {
  constructor(
    readonly reasonCode:
      | "guard.recognizedContinueAuthorizationExpired"
      | "guard.recognizedContinueSessionBusy"
      | "guard.recognizedContinuePlanMode"
      | "guard.recognizedContinueWithoutGoal"
      | "guard.recognizedContinueGoalComplete"
      | "guard.recognizedContinueBudgetExhausted"
      | "guard.recognizedContinueResumeFailed"
      | "guard.recognizedContinueRouterUnavailable"
      | "guard.recognizedContinueNoOwner"
      | "guard.recognizedContinueSaipenRefused"
      | "guard.recognizedContinueSaipenValve"
      | "guard.recognizedContinueSaipenOperator"
      | "guard.recognizedContinueSaipenUnavailable"
      // Differentiated launcher failure modes:
      | "guard.recognizedContinueSaipenFailed"
      | "guard.recognizedContinueSaipenTimeout"
      | "guard.recognizedContinueSaipenUnreadableAnswer"
      | "guard.recognizedContinueSaipenNoAdmissibleWork"
      // T-415: the operator-ingress boundary states. Each one is a DISTINCT
      // failure of TRUST, not a different wording of "refused".
      | "guard.recognizedContinueOperatorAuthorizationRequired"
      | "guard.recognizedContinueTrustedIngressUnavailable"
      | "guard.recognizedContinueBrokerUnhealthy"
      | "guard.recognizedContinueRuntimeStale",
    message: string,
    readonly diagnostics?: Record<string, unknown> | null,
  ) {
    super(message);
    this.name = "V4RecognizedContinueRejectedError";
  }
}

/**
 * T-315: the guard code for a SAIPEN refusal, chosen from the launcher's OWN
 * structured fields instead of from the rendered sentence.
 *
 * T-295 classified the refusal in the UI by matching the human message, so the
 * classification lived one parsing bug away from the truth: any rewording of
 * `describeSaipenRefusal` silently changed what the operator was told. The
 * launcher already answered with `safety_valve_tripped` / `operator_action_due`
 * / `remediation` (continue-owner.ts), so the discriminator travels as the guard
 * code itself and the message is decoration again.
 */
export function saipenRefusalCode(
  answer: SaipenContinueAnswer,
):
  | "guard.recognizedContinueSaipenValve"
  | "guard.recognizedContinueSaipenOperator"
  | "guard.recognizedContinueSaipenNoAdmissibleWork"
  | "guard.recognizedContinueSaipenRefused"
  | "guard.recognizedContinueOperatorAuthorizationRequired"
  | "guard.recognizedContinueTrustedIngressUnavailable"
  | "guard.recognizedContinueBrokerUnhealthy"
  | "guard.recognizedContinueRuntimeStale" {
  if (answer.safetyValveTripped || answer.remediation === "SAFETY_VALVE_TRIPPED") {
    return "guard.recognizedContinueSaipenValve";
  }
  if (answer.operatorActionDue || answer.remediation === "OPERATOR_DECISION") {
    return "guard.recognizedContinueSaipenOperator";
  }
  if (answer.code === "NO_ADMISSIBLE_WORK") {
    return "guard.recognizedContinueSaipenNoAdmissibleWork";
  }
  // T-415: a REFUSED continuation whose trusted ingress never delivered tells
  // the operator WHICH precondition is missing. The launcher's own verdict
  // still travels inside the message, so the trust-side fact never replaces
  // the launcher's reason -- it names it.
  //
  // A delivered envelope WITHOUT a broker seal is the same kind of fact: the
  // hook ran and bytes reached SAIPEN, but no operator authority crossed, so
  // this submission cannot have authorized the command. Counting only delivery
  // would hide the boundary that actually failed.
  const ingressUnproven =
    !answer.ingressDelivered || (answer.ingressState !== null && !answer.ingressSealed);
  if (ingressUnproven && answer.ingressState) {
    if (answer.ingressState === "runtime-stale") {
      return "guard.recognizedContinueRuntimeStale";
    }
    if (answer.ingressState === "broker-unhealthy") {
      return "guard.recognizedContinueBrokerUnhealthy";
    }
    if (answer.ingressState === "trusted-ingress-unavailable") {
      return "guard.recognizedContinueTrustedIngressUnavailable";
    }
    if (answer.ingressState === "operator-authorization-required") {
      return "guard.recognizedContinueOperatorAuthorizationRequired";
    }
  }
  return "guard.recognizedContinueSaipenRefused";
}

/**
 * The launcher's refusal rendered as the operator's real next step.
 *
 * T-295 (SRC-208): the incident was a continuation answered with
 * `guard.recognizedContinueSaipenUnavailable` while SAIPEN had actually REFUSED
 * (`RECONCILE_REAUTH_REQUIRED`, the goal safety valve). One refusal receipt can be
 * a goal that cannot be continued at all, or only one where SAIPEN itself asks for
 * the operator. Keeping the launcher's own message principal is what lets the
 * side panel say "safety valve reached (0 waves / 20 tickets) -- run cc to
 * continue" instead of "launcher unavailable", and the canonical command is kept
 * only when SAIPEN named one.
 */
export function describeSaipenRefusal(answer: SaipenContinueAnswer): string {
  const detail = answer.detail || answer.action || "the SAIPEN launcher refused without a reason";
  // The launcher's own diagnostic code travels verbatim beside the reason; the
  // code alone never replaces it, and the reason never hides the code either.
  const codeHint = answer.code ? ` (${answer.code})` : "";
  // T-415: when the trusted ingress never delivered, the boundary's own words
  // travel with the refusal. The operator is told BOTH what SAIPEN refused and
  // which trust precondition was missing. An envelope written WITHOUT a broker
  // seal carries the same warning: SAIPEN saw bytes, not operator authority.
  const ingressHint =
    (!answer.ingressDelivered || !answer.ingressSealed) && answer.ingressDetail
      ? ` (trusted ingress: ${answer.ingressDetail})`
      : "";
  if (answer.safetyValveTripped) {
    return `the SAIPEN safety valve is reached: ${detail}${codeHint}${ingressHint}`;
  }
  if (answer.operatorActionDue) {
    const command = answer.canonicalNextCommand;
    return (
      `SAIPEN refuses this continuation and only the operator can clear it: ${detail}${codeHint}${ingressHint}` +
      (command ? ` (canonical next command: ${command})` : "")
    );
  }
  if (answer.code === "NO_ADMISSIBLE_WORK") {
    return `the SAIPEN launcher reported no admissible work: ${detail}${ingressHint}`;
  }
  return `the SAIPEN launcher refused this continuation: ${detail}${codeHint}${ingressHint}`;
}

/**
 * T-826: SAIPEN's own sentence for the operator, without the machine code and the
 * ingress boundary's notes that `describeSaipenRefusal` adds for the log. The code
 * stays in the guard code and in the log; the person reads what SAIPEN asks for.
 */
export function saipenRefusalOperatorDetail(answer: SaipenContinueAnswer): string {
  const detail = answer.detail || answer.action || "";
  const prefix = answer.code ? `${answer.code} — ` : "";
  if (prefix && detail.startsWith(prefix)) return detail.slice(prefix.length).trim();
  return detail === answer.code ? "" : detail.trim();
}

/** A turn already holds the session: a continuation admitted now would overlap it. */
export function isSessionBusyForContinue(record: V4SessionRecordView): boolean {
  return (
    record.activeAbortController !== undefined ||
    record.app.runtime?.getActiveForegroundExecutionId?.() !== undefined
  );
}

/**
 * Classifies whether a continuation failure or refusal reason is eligible
 * for automatic retry/recovery by the queue auto-drain worker.
 */
export function isContinueReasonRecoveryEligible(reasonCode: string): boolean {
  switch (reasonCode) {
    case "guard.recognizedContinueSaipenTimeout":
    case "guard.recognizedContinueSaipenFailed":
    case "guard.recognizedContinueSaipenUnreadableAnswer":
    case "guard.recognizedContinueSessionBusy":
    case "guard.recognizedContinueResumeFailed":
    case "guard.recognizedContinueRouterUnavailable":
      return true;
    default:
      return false;
  }
}

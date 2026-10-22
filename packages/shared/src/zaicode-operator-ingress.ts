/**
 * T-415: the operator-ingress state vocabulary the UI shows.
 *
 * One `cc` from the operator travels three boundaries: ZAICODE's own admission
 * (did a person submit it?), SAIPEN's authority broker (is this event
 * authenticated?), and SAIPEN's engine (what may the request do?). Each has
 * its own failure and each one used to read as "the command failed".
 *
 * The seven states below are those boundaries, named separately so the operator
 * can tell "you did not authorize this" from "the broker is down" from "the
 * runtime is stale" from "the command ran". The vocabulary is closed: a state
 * outside it is a bug, not a new label.
 */

/** Every operator-ingress state, in the order the boundaries are crossed. */
export const ZAICODE_OPERATOR_INGRESS_STATES = [
  "operator-authorization-required",
  "trusted-ingress-unavailable",
  "broker-unhealthy",
  "runtime-stale",
  "command-accepted",
  "command-admitted",
  "command-executed",
] as const;

export type ZaicodeOperatorIngressState = (typeof ZAICODE_OPERATOR_INGRESS_STATES)[number];

/** Is this one of the closed state names? */
export function isZaicodeOperatorIngressState(value: unknown): value is ZaicodeOperatorIngressState {
  return (
    typeof value === "string" &&
    (ZAICODE_OPERATOR_INGRESS_STATES as readonly string[]).includes(value)
  );
}

/**
 * The operator's sentence for one state.
 *
 * The detail is SAIPEN's own wording and is appended verbatim: the state says
 * WHICH boundary failed, the detail says what that boundary said. A state
 * without a detail is still a complete sentence -- the operator must never be
 * left with a bare code.
 */
export function describeZaicodeOperatorIngressState(
  state: ZaicodeOperatorIngressState,
  detail?: string | null,
): string {
  const suffix = detail && detail.trim() ? ` ${detail.trim()}` : "";
  switch (state) {
    case "operator-authorization-required":
      return `Operator authorization is required for this command.${suffix}`;
    case "trusted-ingress-unavailable":
      return `Trusted operator ingress is unavailable on this host, so the command runs without operator authority.${suffix}`;
    case "broker-unhealthy":
      return `The SAIPEN authority broker is unhealthy, so the command was not admitted with operator authority.${suffix}`;
    case "runtime-stale":
      return `The SAIPEN runtime is stale; the command was not admitted with operator authority.${suffix}`;
    case "command-accepted":
      return `Command accepted.${suffix}`;
    case "command-admitted":
      return `Command admitted.${suffix}`;
    case "command-executed":
      return `Command executed.${suffix}`;
    default:
      return `Command state unknown.${suffix}`;
  }
}

/**
 * The host's reason codes, mapped to the state they mean.
 *
 * The codes are the host's own (the CLI refuses a command with one of them);
 * the UI reads the code, not a sentence, so a rewording of the message can
 * never change which state the operator is shown.
 */
export const ZAICODE_OPERATOR_INGRESS_REASON_CODES: Readonly<
  Record<string, ZaicodeOperatorIngressState>
> = {
  "guard.recognizedContinueOperatorAuthorizationRequired": "operator-authorization-required",
  "guard.recognizedContinueSaipenOperator": "operator-authorization-required",
  "guard.recognizedContinueTrustedIngressUnavailable": "trusted-ingress-unavailable",
  "guard.recognizedContinueBrokerUnhealthy": "broker-unhealthy",
  "guard.recognizedContinueRuntimeStale": "runtime-stale",
};

/** The state a host reason code means, or null when the code is not one. */
export function zaicodeOperatorIngressStateForReasonCode(
  code: string | null | undefined,
): ZaicodeOperatorIngressState | null {
  if (!code) return null;
  return ZAICODE_OPERATOR_INGRESS_REASON_CODES[code] ?? null;
}

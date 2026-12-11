/**
 * T-493 (SAIHANDOFF 2026-11-04, handoff 2): a non-retryable `invalid_request` must
 * not strand autonomous work.
 *
 * `retryable=false` on a request-shaped failure says one thing only: resending the
 * IDENTICAL request will not help. It says nothing about whether the request can be
 * repaired, whether an eligible route can take it, or whether the failure is really
 * a context overflow wearing an invalid-request coat. The old UI read it as "stop",
 * printed "Auto-retry is off." and left the work parked.
 *
 * This module is the pure decision layer: evidence in, root cause + one recovery
 * decision out. It never invents specificity from the model name, never calls a
 * classification certain without the evidence field that proves it, and never lets
 * a policy refusal or an authorization failure become a repair.
 */

/** Root causes of a request-shaped failure. Unknown evidence stays UNKNOWN. */
export type InvalidRequestRootCause =
  | "INVALID_MODEL_SELECTION"
  | "INVALID_PROVIDER_CONFIGURATION"
  | "UNSUPPORTED_REQUEST_PARAMETER"
  | "UNSUPPORTED_REASONING_MODE"
  | "UNSUPPORTED_TOOL_CHOICE"
  | "INVALID_TOOL_SCHEMA"
  | "INVALID_STRUCTURED_OUTPUT_SCHEMA"
  | "INVALID_MESSAGE_FORMAT"
  | "INVALID_ROLE_SEQUENCE"
  | "CONTEXT_WINDOW_EXCEEDED"
  | "OUTPUT_TOKEN_BUDGET_EXCEEDED"
  | "MEDIA_CAPABILITY_MISMATCH"
  | "ATTACHMENT_FORMAT_REJECTED"
  | "REQUEST_TOO_LARGE"
  | "UPSTREAM_ROUTER_INCOMPATIBILITY"
  | "TRANSIENT_PROVIDER_VALIDATION_BUG"
  | "PROVIDER_POLICY_REFUSAL"
  | "AUTHENTICATION_FAILURE"
  | "UNKNOWN_INVALID_REQUEST";

/** What may be attempted. Never "resend the identical request". */
export type InvalidRequestRecoveryDecision =
  | "RETRY_IDENTICAL_TRANSIENT"
  | "REPAIR_DETERMINISTIC_REQUEST"
  | "SWITCH_COMPATIBLE_ROUTE"
  | "REBUILD_CONTEXT_PROJECTION"
  | "REFRESH_PROVIDER_CONFIGURATION"
  | "WAIT_FOR_EXTERNAL_CONDITION"
  | "BLOCK_AUTHORIZATION"
  | "BLOCK_POLICY_REFUSAL"
  | "BLOCK_UNSAFE_REPLAY"
  | "BLOCK_UNKNOWN"
  | "TERMINAL_UNRECOVERABLE";

/** How sure the classifier is allowed to be about its own verdict. */
export type InvalidRequestConfidence = "confirmed" | "probable" | "unknown";

/**
 * Why the root cause could not be named. The second value is an APPLICATION
 * defect -- the provider did say something and the adapter dropped it -- and is
 * therefore actionable, unlike the first.
 */
export type UnknownInvalidRequestReason =
  | "UNKNOWN_BECAUSE_PROVIDER_GAVE_NO_DETAIL"
  | "UNKNOWN_BECAUSE_ADAPTER_DROPPED_DETAIL";

/**
 * The safe subset of provider evidence this decision layer may read. Field names
 * match the wire `ErrorAttribution`; everything is optional because a real failure
 * rarely carries all of it.
 */
export interface InvalidRequestEvidence {
  /** ModelFailureReason value, e.g. "invalid_request". */
  reason?: string;
  /** ModelErrorCode value, e.g. "InvalidModelRequest". */
  code?: string;
  /** Provider business code from the response body. */
  providerErrorCode?: string;
  /** Provider's own message, when the adapter kept it. */
  providerErrorMessage?: string;
  /** The projected (possibly rewritten) message the UI shows. */
  message?: string;
  /** The deepest non-wrapper frame's original message, if the adapter kept one. */
  underlyingErrorMessage?: string;
  statusCode?: number;
  /** "request" | "response" | "stream" | "parse" | "validation" | "unhandled". */
  errorPhase?: string;
  /** "api_call" | "provider_business" | "validation" | ... */
  exceptionKind?: string;
  providerId?: string;
  modelId?: string;
  /** The adapter reached the provider's response body before failing. */
  streamedContent?: boolean;
  requestId?: string;
  routerRequestId?: string;
  timeoutStage?: string;
  /** The failure class the provider classifier resolved, when one ran. */
  providerFailureClass?: string;
}

export interface InvalidRequestClassification {
  rootCause: InvalidRequestRootCause;
  confidence: InvalidRequestConfidence;
  decision: InvalidRequestRecoveryDecision;
  /** Present only when rootCause is UNKNOWN_INVALID_REQUEST. */
  unknownReason?: UnknownInvalidRequestReason;
  /** Evidence field names that would have raised confidence; empty when confirmed. */
  missingEvidence: string[];
  /** True when the operator must act; no automatic path exists. */
  operatorRequired: boolean;
}

/** Provider business codes that mean "a later identical request may work". */
const TRANSIENT_VALIDATION_PROVIDER_CODES: ReadonlySet<string> = new Set([
  "1312",
  "1120",
  "1230",
  "server_error",
  "overloaded",
  "no_capacity",
]);

const AUTH_PROVIDER_CODES: ReadonlySet<string> = new Set(["1006", "3007", "401", "403"]);

/** Refusals are answers, not defects: routing around one is forbidden. */
const POLICY_REFUSAL_PATTERNS: readonly RegExp[] = [
  /content[_ -]?policy/i,
  /policy[_ -]?violation/i,
  /safety/i,
  /moderation/i,
  /refus(e|ed|al)/i,
  /not allowed to (?:assist|answer|respond)/i,
  /blocked by (?:the )?(?:provider|upstream)/i,
];

const CONTEXT_PATTERNS: readonly RegExp[] = [
  /context[_ ](?:length|window)/i,
  /maximum context length/i,
  /prompt is too long/i,
  /input token count.*exceed/i,
  /too many tokens/i,
  /exceeds? the (?:model'?s )?(?:maximum )?context/i,
];

const OUTPUT_BUDGET_PATTERNS: readonly RegExp[] = [
  /max(?:imum)?[_ ]?(?:completion|output)[_ ]?tokens/i,
  /max_tokens/i,
  /output token budget/i,
];

const TOOL_SCHEMA_PATTERNS: readonly RegExp[] = [
  /tool[_ ]?schema/i,
  /(?:invalid|malformed|unsupported)[_ ]?(?:json )?schema/i,
  /function(?:s)?\.[a-z_]+:.*(?:invalid|unsupported)/i,
];

const TOOL_CHOICE_PATTERNS: readonly RegExp[] = [
  /tool_choice/i,
  /tool choice/i,
  /(?:functions|tools).*(?:not supported|unsupported)/i,
];

const REASONING_PATTERNS: readonly RegExp[] = [
  /reasoning[_ ]?(?:effort|mode|budget)/i,
  /thinking[_ ]?(?:budget|mode)/i,
  /unsupported (?:parameter|value).*(?:reasoning|thinking)/i,
];

const UNSUPPORTED_PARAMETER_PATTERNS: readonly RegExp[] = [
  /unsupported (?:request )?(?:parameter|field|option|value)/i,
  /(?:unknown|unrecognized|invalid|unexpected) (?:parameter|field|argument)/i,
  /parameter [\w.]+ is not supported/i,
  /(?:is|are) not supported (?:for|by) (?:this|the) model/i,
  /extra fields? (?:are )?not permitted/i,
];

const ROLE_SEQUENCE_PATTERNS: readonly RegExp[] = [
  /roles? must alternate/i,
  /invalid role/i,
  /messages?\[?\d*\]?\.role/i,
  /(?:first|last) message must (?:be|have)/i,
  /system message (?:must|not)/i,
];

const MESSAGE_FORMAT_PATTERNS: readonly RegExp[] = [
  /invalid (?:message|content) (?:format|type)/i,
  /content must be/i,
  /malformed (?:message|request body|json)/i,
  /invalid[_ ]json/i,
  /expected .* but got/i,
];

const MEDIA_PATTERNS: readonly RegExp[] = [
  /unsupported (?:image|media|file|audio|video)/i,
  /image (?:format|type|size)/i,
  /attachment/i,
  /(?:image|file) too large/i,
];

const MODEL_SELECTION_PATTERNS: readonly RegExp[] = [
  /model .*not found/i,
  /unknown model/i,
  /no such model/i,
  /invalid model/i,
  /model does not exist/i,
  // 真实文案常把型号名插在中间（"model saifren-x does not exist"）。
  /model .*does ?n[o']t exist/i,
  /deployment .* not found/i,
  /(?:unsupported|unknown) model (?:id|name)/i,
];

function matches(patterns: readonly RegExp[], value: string | undefined): boolean {
  return value !== undefined && value.length > 0 && patterns.some((p) => p.test(value));
}

/**
 * Classify a request-shaped failure. Order matters: the operator's own boundaries
 * (authorization, policy) come first, then the request defects that have a
 * deterministic repair, then context/budget (which reuse compaction), then the
 * transient provider quirk, then finally UNKNOWN -- never manufactured.
 */
export function classifyInvalidRequestFailure(
  evidence: InvalidRequestEvidence,
): InvalidRequestClassification {
  const text = [evidence.providerErrorMessage, evidence.underlyingErrorMessage, evidence.message]
    .filter((value): value is string => typeof value === "string" && value.length > 0)
    .join(" \u0001 ");
  const providerCode = evidence.providerErrorCode?.trim() ?? "";
  const statusCode = evidence.statusCode;

  // ── 1. operator boundaries: never a repair, never a route switch ──
  if (statusCode === 401 || statusCode === 403 || AUTH_PROVIDER_CODES.has(providerCode) || /auth/i.test(providerCode)) {
    return resolve("AUTHENTICATION_FAILURE", "confirmed", "BLOCK_AUTHORIZATION");
  }
  if (matches(POLICY_REFUSAL_PATTERNS, text) && !matches(CONTEXT_PATTERNS, text)) {
    return resolve("PROVIDER_POLICY_REFUSAL", "probable", "BLOCK_POLICY_REFUSAL");
  }

  // ── 2. request-shaped defects with a deterministic correction ──
  if (evidence.code === "InvalidModelSelection" || evidence.code === "ModelConfigMissing" || evidence.code === "ProviderNotFound" || evidence.code === "ProviderNotConfigured" || evidence.code === "ModelRequestAuthMissing") {
    return resolve("INVALID_PROVIDER_CONFIGURATION", "confirmed", "REFRESH_PROVIDER_CONFIGURATION");
  }
  if (evidence.code === "ModelNotFound" || statusCode === 404 || matches(MODEL_SELECTION_PATTERNS, text)) {
    return resolve("INVALID_MODEL_SELECTION", "confirmed", "SWITCH_COMPATIBLE_ROUTE");
  }
  if (matches(TOOL_SCHEMA_PATTERNS, text)) {
    return resolve("INVALID_TOOL_SCHEMA", "probable", "REPAIR_DETERMINISTIC_REQUEST");
  }
  if (matches(TOOL_CHOICE_PATTERNS, text)) {
    return resolve("UNSUPPORTED_TOOL_CHOICE", "probable", "SWITCH_COMPATIBLE_ROUTE");
  }
  if (matches(REASONING_PATTERNS, text)) {
    return resolve("UNSUPPORTED_REASONING_MODE", "probable", "REPAIR_DETERMINISTIC_REQUEST");
  }
  // After tool choice and reasoning on purpose: "tool_choice is not supported by
  // this model" names the tool surface, not a loose parameter, and the specific
  // verdict is the actionable one.
  if (matches(UNSUPPORTED_PARAMETER_PATTERNS, text)) {
    return resolve("UNSUPPORTED_REQUEST_PARAMETER", "probable", "REPAIR_DETERMINISTIC_REQUEST");
  }
  if (matches(ROLE_SEQUENCE_PATTERNS, text)) {
    return resolve("INVALID_ROLE_SEQUENCE", "probable", "REPAIR_DETERMINISTIC_REQUEST");
  }
  if (matches(OUTPUT_BUDGET_PATTERNS, text) && !matches(CONTEXT_PATTERNS, text)) {
    return resolve("OUTPUT_TOKEN_BUDGET_EXCEEDED", "probable", "REPAIR_DETERMINISTIC_REQUEST");
  }
  if (matches(MEDIA_PATTERNS, text)) {
    return resolve("MEDIA_CAPABILITY_MISMATCH", "probable", "REPAIR_DETERMINISTIC_REQUEST");
  }
  if (matches(TOOL_SCHEMA_PATTERNS, evidence.message)) {
    return resolve("INVALID_TOOL_SCHEMA", "probable", "REPAIR_DETERMINISTIC_REQUEST");
  }

  // ── 3. context / budget failures dressed as invalid_request ──
  // Only reached when the text actually names context: a generic 400 must not
  // launch compaction (handoff 2, TEST-07).
  if (matches(CONTEXT_PATTERNS, text)) {
    return resolve("CONTEXT_WINDOW_EXCEEDED", "probable", "REBUILD_CONTEXT_PROJECTION");
  }
  if (/request (?:body )?too large|payload too large|413/i.test(text) || statusCode === 413) {
    return resolve("REQUEST_TOO_LARGE", "probable", "REBUILD_CONTEXT_PROJECTION");
  }

  // ── 4. transient provider validation bug ──
  if (TRANSIENT_VALIDATION_PROVIDER_CODES.has(providerCode)) {
    return resolve("TRANSIENT_PROVIDER_VALIDATION_BUG", "probable", "RETRY_IDENTICAL_TRANSIENT");
  }
  if (evidence.providerFailureClass === "PROVIDER_OVERLOADED" || evidence.providerFailureClass === "TEMPORARY_RATE_LIMIT") {
    return resolve("TRANSIENT_PROVIDER_VALIDATION_BUG", "probable", "RETRY_IDENTICAL_TRANSIENT");
  }
  if (evidence.providerFailureClass === "PROVIDER_UNAVAILABLE" || evidence.providerFailureClass === "NETWORK_FAILURE") {
    return resolve("TRANSIENT_PROVIDER_VALIDATION_BUG", "probable", "WAIT_FOR_EXTERNAL_CONDITION");
  }

  // ── 5. message-format defects: repairable only with a canonical rebuild ──
  if (matches(MESSAGE_FORMAT_PATTERNS, text)) {
    return resolve("INVALID_MESSAGE_FORMAT", "probable", "REPAIR_DETERMINISTIC_REQUEST");
  }

  // ── 6. upstream router incompatibility ──
  if (evidence.routerRequestId !== undefined || evidence.providerFailureClass === "UPSTREAM_ROUTER_INCOMPATIBILITY") {
    // A router request id proves the request reached an upstream router, but not
    // which incompatibility it hit: only a detail-bearing message raises that.
    const confirmed = text.length > 0 && !/^invalid[_ ]?request\.?$/i.test(text.trim());
    return resolve(
      "UPSTREAM_ROUTER_INCOMPATIBILITY",
      confirmed ? "probable" : "unknown",
      "SWITCH_COMPATIBLE_ROUTE",
      { missingEvidence: confirmed ? [] : ["providerErrorMessage", "providerErrorCode"] },
    );
  }

  // ── 7. UNKNOWN: name WHY, because the two reasons differ in who must act ──
  // The fields still absent from the evidence decide which reason applies, so the
  // operator sees whether to chase the provider or the adapter.
  if (providerCode.length > 0) {
    return resolve("UNKNOWN_INVALID_REQUEST", "unknown", "BLOCK_UNKNOWN", {
      unknownReason: "UNKNOWN_BECAUSE_PROVIDER_GAVE_NO_DETAIL",
      missingEvidence: text.length > 0 ? [] : ["providerErrorMessage"],
    });
  }
  if (text.length > 0 || statusCode !== undefined) {
    // The provider said something (a message, a status, or both) and nothing above
    // matched it. A machine-readable provider code is the field that would name it.
    return resolve("UNKNOWN_INVALID_REQUEST", "unknown", "BLOCK_UNKNOWN", {
      unknownReason: "UNKNOWN_BECAUSE_PROVIDER_GAVE_NO_DETAIL",
      missingEvidence: ["providerErrorCode"],
    });
  }
  // Nothing at all reached us -- no message, no code, no status. Either the
  // provider sent an empty body or the adapter dropped the detail on the way in.
  // The second is an APPLICATION defect, so the distinction is recorded, not hidden.
  return resolve("UNKNOWN_INVALID_REQUEST", "unknown", "BLOCK_UNKNOWN", {
    unknownReason:
      evidence.errorPhase === "request" || evidence.exceptionKind === "validation"
        ? "UNKNOWN_BECAUSE_ADAPTER_DROPPED_DETAIL"
        : "UNKNOWN_BECAUSE_PROVIDER_GAVE_NO_DETAIL",
    missingEvidence: ["providerErrorCode", "providerErrorMessage", "statusCode"],
  });
}

function resolve(
  rootCause: InvalidRequestRootCause,
  confidence: InvalidRequestConfidence,
  decision: InvalidRequestRecoveryDecision,
  extra: { unknownReason?: UnknownInvalidRequestReason; missingEvidence?: string[] } = {},
): InvalidRequestClassification {
  const operatorRequired =
    decision === "BLOCK_AUTHORIZATION" ||
    decision === "BLOCK_POLICY_REFUSAL" ||
    decision === "BLOCK_UNSAFE_REPLAY" ||
    decision === "BLOCK_UNKNOWN" ||
    decision === "TERMINAL_UNRECOVERABLE";
  return {
    rootCause,
    confidence,
    decision,
    ...(extra.unknownReason ? { unknownReason: extra.unknownReason } : {}),
    missingEvidence: extra.missingEvidence ?? [],
    operatorRequired,
  };
}

/**
 * A repair may only run when the classifier named the defect AND the caller can
 * point at the invariant that will be restored. This is the gate every repair
 * executor must ask before touching the outbound request.
 */
export function invalidRequestRepairIsSafe(classification: InvalidRequestClassification): boolean {
  if (classification.confidence === "unknown") return false;
  return (
    classification.decision === "REPAIR_DETERMINISTIC_REQUEST" ||
    classification.decision === "REBUILD_CONTEXT_PROJECTION" ||
    classification.decision === "REFRESH_PROVIDER_CONFIGURATION" ||
    classification.decision === "SWITCH_COMPATIBLE_ROUTE"
  );
}

/** True when only an operator can move this failure. */
export function invalidRequestNeedsOperator(classification: InvalidRequestClassification): boolean {
  return classification.operatorRequired;
}

/**
 * The operator-visible status line. `provider`/`model` name the route the failure
 * came from; both are optional because a pre-request failure may not know them.
 */
export function describeInvalidRequestRecovery(
  classification: InvalidRequestClassification,
  route: { provider?: string; model?: string } = {},
): string {
  const where = [route.provider, route.model].filter(Boolean).join("/");
  const at = where.length > 0 ? `${where}: ` : "";
  switch (classification.decision) {
    case "BLOCK_AUTHORIZATION":
      return `${at}SAIPEN authorization required: the provider rejected this credential. Nothing was resent.`;
    case "BLOCK_POLICY_REFUSAL":
      return `${at}The provider refused this request on policy grounds. It will not be routed around.`;
    case "BLOCK_UNKNOWN":
      return classification.unknownReason === "UNKNOWN_BECAUSE_ADAPTER_DROPPED_DETAIL"
        ? `${at}Automatic recovery blocked: the failure carried no actionable detail (the adapter dropped it), so nothing may be repaired or resent.`
        : `${at}Automatic recovery blocked: the provider rejected the request without actionable detail. Nothing was resent.`;
    case "BLOCK_UNSAFE_REPLAY":
      return `${at}The original request cannot be safely replayed. Current work is preserved.`;
    case "TERMINAL_UNRECOVERABLE":
      return `${at}This failure is terminal; no automatic route can recover it.`;
    case "REPAIR_DETERMINISTIC_REQUEST":
      return `${at}Unsupported request parameter detected. Preparing a compatible request (the task is unchanged).`;
    case "REBUILD_CONTEXT_PROJECTION":
      return `${at}The request exceeded the model's context budget. Rebuilding the context projection.`;
    case "REFRESH_PROVIDER_CONFIGURATION":
      return `${at}The provider configuration is not usable as-is. Refreshing it; the task is unchanged.`;
    case "SWITCH_COMPATIBLE_ROUTE":
      return `${at}The original request cannot be safely resent here. Checking other configured models.`;
    case "WAIT_FOR_EXTERNAL_CONDITION":
      return `${at}The provider is not accepting requests right now. Waiting, then retrying once.`;
    case "RETRY_IDENTICAL_TRANSIENT":
      return `${at}A transient provider validation failure. Retrying once.`;
  }
}

import type { InvalidRequestEvidence } from "@zcode/shared";
import {
  classifyInvalidRequestFailure,
  describeInvalidRequestRecovery,
  invalidRequestNeedsOperator,
  invalidRequestRepairIsSafe,
  type InvalidRequestClassification,
} from "@zcode/shared";
import type { SessionErrorInfo } from "@zcode/shared/zcode-protocol-v4";
import type { ZaicodeSessionBrief } from "./zaicodeSessionBrief.js";

/**
 * T-493 (SAIHANDOFF 2026-11-04, handoff 2): the request-shaped failure a hidden
 * session ended on has to reach the ONE background recovery owner that already
 * exists. This module is the pure reading of that fact -- evidence in, verdict
 * and the decision whether the owner may act out; it mounts nothing and
 * schedules nothing, because a second scheduler is the defect the handoff names.
 *
 * The surface's old answer was "Invalid request." plus "Auto-retry is off.",
 * which conflates three different situations into one dead end: a request the
 * app itself can rebuild, a request only an eligible route can take, and a
 * failure nobody may touch (a policy refusal, a rejected credential, an
 * unnameable rejection). Only the first two are work; the third must stay parked
 * and say why.
 */

/** The subset of a pane's live error that the decision layer reads. */
export function zaicodeInvalidRequestEvidenceOfError(
  error: Pick<SessionErrorInfo, "code" | "message" | "attribution">,
): InvalidRequestEvidence | undefined {
  const evidence = invalidRequestEvidenceFrom({
    code: error.code,
    message: error.message,
    reason: error.attribution?.reason,
    providerErrorCode: error.attribution?.providerErrorCode,
    providerErrorMessage: error.attribution?.providerErrorMessage,
    errorPhase: error.attribution?.errorPhase,
    exceptionKind: error.attribution?.exceptionKind,
    statusCode: error.attribution?.statusCode,
    providerId: error.attribution?.providerId,
    modelId: error.attribution?.modelId,
  });
  return evidence;
}

/** The subset of a brief's failure that the decision layer reads. */
export function zaicodeInvalidRequestEvidenceOf(
  brief: ZaicodeSessionBrief,
): InvalidRequestEvidence | undefined {
  const failure = brief.failure;
  if (!failure) return undefined;
  return invalidRequestEvidenceFrom(failure);
}

function invalidRequestEvidenceFrom(failure: {
  code?: string;
  message?: string;
  reason?: string;
  providerErrorCode?: string;
  providerErrorMessage?: string;
  providerFailureClass?: string;
  providerId?: string;
  modelId?: string;
  statusCode?: number;
  errorPhase?: string;
  exceptionKind?: string;
}): InvalidRequestEvidence | undefined {
  // Only a request-shaped rejection is this module's business. A transport drop,
  // a quota wall or an overloaded provider has its own existing owner.
  const reason = failure.reason ?? "";
  const code = failure.code ?? "";
  const providerCode = failure.providerErrorCode ?? "";
  const requestShaped =
    reason === "invalid_request" ||
    /invalid[_ ]?(model[_ ]?)?request/i.test(code) ||
    /invalid_request/i.test(providerCode);
  if (!requestShaped) return undefined;
  return {
    ...(reason ? { reason } : {}),
    ...(code ? { code } : {}),
    ...(failure.message ? { message: failure.message } : {}),
    ...(providerCode ? { providerErrorCode: providerCode } : {}),
    ...(failure.providerErrorMessage ? { providerErrorMessage: failure.providerErrorMessage } : {}),
    ...(failure.providerFailureClass ? { providerFailureClass: failure.providerFailureClass } : {}),
    ...(failure.providerId ? { providerId: failure.providerId } : {}),
    ...(failure.modelId ? { modelId: failure.modelId } : {}),
    ...(failure.statusCode !== undefined ? { statusCode: failure.statusCode } : {}),
    ...(failure.errorPhase ? { errorPhase: failure.errorPhase } : {}),
    ...(failure.exceptionKind ? { exceptionKind: failure.exceptionKind } : {}),
  };
}

/**
 * A request-shape fingerprint: route plus the failure's own shape facts. It is
 * what the persistent failure memory keys on, so the SAME rejected request is
 * never rebuilt for ever -- while a genuinely different request (another route,
 * another class of defect) still gets its own budget. Never request content.
 */
export function zaicodeInvalidRequestFingerprint(
  brief: ZaicodeSessionBrief,
  classification: InvalidRequestClassification,
): string {
  const failure = brief.failure;
  return [
    brief.projectKey,
    failure?.providerId ?? "",
    failure?.modelId ?? "",
    failure?.statusCode ?? "",
    failure?.providerErrorCode ?? "",
    classification.rootCause,
  ].join("\u0001");
}

export interface ZaicodeInvalidRequestVerdict {
  classification: InvalidRequestClassification;
  fingerprint: string;
  /** The operator-visible line; already localized to the route it came from. */
  status: string;
  /** False for a BLOCK_* verdict: it must be reported, never dispatched. */
  mayAct: boolean;
  /**
   * T-494: may the episode be answered with the IDENTICAL request again? True
   * only for the one decision that says so. A repairable defect, a route switch
   * and every BLOCK_* are all `false`: the pane's plain resend is not the repair.
   */
  mayResendIdentical: boolean;
}

/** The full reading of one brief's request-shaped failure, or undefined. */
export function zaicodeInvalidRequestVerdictFor(
  brief: ZaicodeSessionBrief,
): ZaicodeInvalidRequestVerdict | undefined {
  const evidence = zaicodeInvalidRequestEvidenceOf(brief);
  if (!evidence) return undefined;
  const classification = classifyInvalidRequestFailure(evidence);
  return zaicodeInvalidRequestVerdictOf(
    evidence,
    classification,
    zaicodeInvalidRequestFingerprint(brief, classification),
  );
}

/**
 * T-494: the same reading for the LIVE error an open pane holds. It reports the
 * same verdict the background owner reports, so an opened session and a hidden
 * one cannot disagree about whether the request may be resent unchanged.
 */
export function zaicodeInvalidRequestVerdictOfError(
  error: Pick<SessionErrorInfo, "code" | "message" | "attribution">,
): ZaicodeInvalidRequestVerdict | undefined {
  const evidence = zaicodeInvalidRequestEvidenceOfError(error);
  if (!evidence) return undefined;
  const classification = classifyInvalidRequestFailure(evidence);
  const route = [
    error.code,
    error.attribution?.providerId ?? "",
    error.attribution?.modelId ?? "",
    error.attribution?.providerErrorCode ?? "",
  ].join("\u0001");
  return zaicodeInvalidRequestVerdictOf(evidence, classification, `${route}\u0001${classification.rootCause}`);
}

function zaicodeInvalidRequestVerdictOf(
  evidence: InvalidRequestEvidence,
  classification: InvalidRequestClassification,
  fingerprint: string,
): ZaicodeInvalidRequestVerdict {
  return {
    classification,
    fingerprint,
    status: describeInvalidRequestRecovery(classification, {
      ...(evidence.providerId ? { provider: evidence.providerId } : {}),
      ...(evidence.modelId ? { model: evidence.modelId } : {}),
    }),
    mayAct: invalidRequestRepairIsSafe(classification),
    mayResendIdentical: classification.decision === "RETRY_IDENTICAL_TRANSIENT",
  };
}

/** True when the background retry owner may send for this brief's failure. */
export function zaicodeBackgroundInvalidRequestMayAct(brief: ZaicodeSessionBrief): boolean {
  const verdict = zaicodeInvalidRequestVerdictFor(brief);
  if (!verdict || !verdict.mayAct) return false;
  return !brief.running && !brief.waiting && !brief.manuallyStopped && !brief.interrupted;
}

/**
 * Request-shaped failures the background retry owner may pick up. A BLOCK_*
 * verdict is deliberately never returned: authorization, policy and unknown
 * rejections are reported to the operator instead (the same banner that used to
 * say "Auto-retry is off." now says which of the three it is).
 */
export function pickZaicodeBackgroundInvalidRequestSessions(
  briefs: readonly ZaicodeSessionBrief[],
  options: {
    isLocal: (sessionId: string) => boolean;
    isProjectDisabled: (projectKey: string) => boolean;
    isStopped: (sessionId: string) => boolean;
    isQuotaWall: (sessionId: string) => boolean;
    attemptsOf: (sessionId: string, fingerprint: string) => number;
    maxAttempts: number;
    mayAutoSend: (projectKey: string, sessionId: string) => boolean;
  },
): { brief: ZaicodeSessionBrief; verdict: ZaicodeInvalidRequestVerdict }[] {
  const picked: { brief: ZaicodeSessionBrief; verdict: ZaicodeInvalidRequestVerdict }[] = [];
  for (const brief of briefs) {
    const verdict = zaicodeInvalidRequestVerdictFor(brief);
    if (!verdict) continue;
    if (!zaicodeBackgroundInvalidRequestMayAct(brief)) continue;
    if (!brief.projectKey || !brief.workspacePath?.trim()) continue;
    if (options.isLocal(brief.sessionId)) continue;
    if (options.isStopped(brief.sessionId)) continue;
    if (options.isQuotaWall(brief.sessionId)) continue;
    if (options.isProjectDisabled(brief.projectKey)) continue;
    if (!options.mayAutoSend(brief.projectKey, brief.sessionId)) continue;
    if (options.attemptsOf(brief.sessionId, verdict.fingerprint) >= options.maxAttempts) continue;
    picked.push({ brief, verdict });
  }
  return picked.sort((left, right) => left.brief.updatedAt - right.brief.updatedAt);
}

/** True when only the operator can move this failure (drives the parked banner). */
export function zaicodeInvalidRequestNeedsOperator(brief: ZaicodeSessionBrief): boolean {
  const verdict = zaicodeInvalidRequestVerdictFor(brief);
  return verdict !== undefined && invalidRequestNeedsOperator(verdict.classification);
}

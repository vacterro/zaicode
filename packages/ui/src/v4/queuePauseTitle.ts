/** What a held queue is called. `specific` = the title already says the reason, not only that there is one. */
export interface ZaicodeQueuePauseTitle {
  titleId: string;
  specific: boolean;
}

/**
 * T-826: the reason classes an operator can act on differently. The codes are the
 * continuation's own (bootstrap continue-diagnostics.ts); everything else keeps the
 * three titles the pause reason already had (T-559: a system pause never speaks as if
 * the operator had stopped it).
 */
const CONTINUE_TITLES: Readonly<Record<string, string>> = {
  SaipenOperator: "chat.queue.paused.saipenOperator",
  OperatorAuthorizationRequired: "chat.queue.paused.saipenOperator",
  SaipenValve: "chat.queue.paused.saipenValve",
  SaipenNoAdmissibleWork: "chat.queue.paused.saipenNoWork",
  SaipenRefused: "chat.queue.paused.saipenRefused",
  SaipenUnavailable: "chat.queue.paused.saipenUnreachable",
  SaipenFailed: "chat.queue.paused.saipenUnreachable",
  SaipenTimeout: "chat.queue.paused.saipenUnreachable",
  SaipenUnreadableAnswer: "chat.queue.paused.saipenUnreachable",
  TrustedIngressUnavailable: "chat.queue.paused.saipenUnreachable",
  BrokerUnhealthy: "chat.queue.paused.saipenUnreachable",
  RuntimeStale: "chat.queue.paused.saipenUnreachable",
  AuthorizationExpired: "chat.queue.paused.continueStale",
  PlanMode: "chat.queue.paused.planMode",
};

/**
 * A turn that could not even start: its provider or model is not in the list any more
 * (removed, renamed, signed out). No response failed here either, and what helps is
 * another model, not another try.
 */
const MODEL_TITLES: Readonly<Record<string, string>> = {
  provider_not_found: "chat.queue.paused.modelUnavailable",
  provider_not_configured: "chat.queue.paused.modelUnavailable",
  model_not_found: "chat.queue.paused.modelUnavailable",
  model_request_auth_missing: "chat.queue.paused.modelUnavailable",
};

const CONTINUE_PREFIX = "guard.recognizedContinue";

export function zaicodeQueuePauseTitleId(queue: {
  pauseReason?: string;
  pauseOrigin?: string;
  pauseReasonCode?: string;
}): ZaicodeQueuePauseTitle {
  const code = queue.pauseReasonCode;
  if (code?.startsWith(CONTINUE_PREFIX)) {
    const known = CONTINUE_TITLES[code.slice(CONTINUE_PREFIX.length)];
    // Any other refused continuation: still no response that failed.
    return known
      ? { titleId: known, specific: true }
      : { titleId: "chat.queue.paused.continueRefused", specific: false };
  }
  if (code === "turns_unanswered")
    return { titleId: "chat.queue.paused.turnsUnanswered", specific: true };
  const model = code ? MODEL_TITLES[code] : undefined;
  if (model) return { titleId: model, specific: true };
  if (
    queue.pauseOrigin === "system" ||
    queue.pauseReason === "error" ||
    queue.pauseReason === "system_error"
  ) {
    return { titleId: "chat.queue.paused.error", specific: false };
  }
  return queue.pauseReason === "stopped"
    ? { titleId: "chat.queue.paused.stopped", specific: true }
    : { titleId: "chat.queue.paused.generic", specific: true };
}

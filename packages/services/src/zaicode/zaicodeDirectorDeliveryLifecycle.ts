/**
 * T-611: durable state for one logical Director delivery.
 *
 * A delivery key is only an identity. It is not proof of admission, model input
 * or an executor reply. The state is recovered from the Director event journal,
 * whose evidence strings are the durable record written by the admission path.
 */

import type { ZaicodeDirectorHandoffLifecycleStage } from "@zcode/shared";

export const DIRECTOR_DELIVERY_STATES = [
  "PREPARED",
  "ADMISSION_PENDING",
  "ADMITTED",
  "DUPLICATE_RECONCILED",
  "REJECTED_RETRYABLE",
  "REJECTED_TERMINAL",
  "MODEL_INPUT_COMMITTED",
  "EXECUTOR_REPLIED",
] as const;

export const DIRECTOR_HANDOFF_LIFECYCLE_STAGES: readonly ZaicodeDirectorHandoffLifecycleStage[] = [
  "HANDOFF_CREATED",
  "HANDOFF_VERIFIED",
  "HANDOFF_PERSISTED",
  "FEEDBACK_PREPARED",
  "HOST_ADMISSION_PENDING",
  "HOST_ADMITTED",
  "FEEDBACK_QUEUED",
  "MODEL_INPUT_COMMITTED",
  "EXECUTOR_TURN_STARTED",
  "EXECUTOR_REPLIED",
  "REVIEW_PENDING",
  "REAUDIT_STARTED",
  "REAUDIT_COMPLETED",
];

export type DirectorDeliveryLifecycleState = (typeof DIRECTOR_DELIVERY_STATES)[number];

export interface DirectorDeliveryRecordLike {
  key?: string;
  evidence?: readonly string[];
  state?: string;
  at?: string;
}

export interface DirectorDeliveryLifecycle {
  state: DirectorDeliveryLifecycleState;
  commandId: string | null;
  reason: string;
  retryable: boolean;
}

/**
 * Recover lifecycle from journal records for the same logical delivery.
 * Latest authoritative fact wins; a terminal Stop is never reversed by an
 * earlier admission. A missing record means nothing was durably admitted.
 */
export function recoverDirectorDeliveryLifecycle(
  records: readonly DirectorDeliveryRecordLike[],
  key: string,
  options: { stopped?: boolean } = {},
): DirectorDeliveryLifecycle {
  // Retryable rejections use a suffixed key so each attempt is a durable fact;
  // the base key remains the identity of the admitted logical delivery.
  const matching = records.filter(
    (record) => record.key === key || record.key?.startsWith(`${key}|`),
  );
  if (options.stopped) {
    return { state: "REJECTED_TERMINAL", commandId: null, reason: "campaign stopped", retryable: false };
  }
  let commandId: string | null = null;
  let state: DirectorDeliveryLifecycleState = "PREPARED";
  let reason = "no durable delivery fact";
  let settled = false;
  for (const record of matching) {
    const evidence = record.evidence ?? [];
    const command = evidence.find((line) => line.startsWith("commandId "))?.slice("commandId ".length);
    if (command) commandId = command;
    const durableState = evidence.find((line) => line.startsWith("deliveryState "))?.slice("deliveryState ".length);
    const detail = evidence.find((line) => line.startsWith("delivery "))?.slice("delivery ".length);
    // A rejection is retryable, so a later admission may supersede it. Once an
    // admission (or a terminal noop) landed, later rejected records must not
    // reopen the delivery -- that would mint a second command.
    if (settled && durableState === "REJECTED") continue;
    if (durableState === "ADMITTED") {
      settled = true;
      state = "ADMITTED";
      reason = detail ?? "host admitted command";
    } else if (durableState === "DUPLICATE") {
      state = "DUPLICATE_RECONCILED";
      reason = detail ?? "host reconciled a duplicate command";
    } else if (durableState === "NOOP") {
      state = "REJECTED_TERMINAL";
      reason = detail ?? "host reported noop";
    } else if (durableState === "REJECTED") {
      state = "REJECTED_RETRYABLE";
      reason = detail ?? "host refused command";
    }
    const modelCommit = evidence.some((line) => line.startsWith("modelInput "));
    if (modelCommit && (state === "ADMITTED" || state === "DUPLICATE_RECONCILED")) {
      state = "MODEL_INPUT_COMMITTED";
      reason = "host committed queued input to model";
    }
    // Only an actual correlated executor message/reply (never a layer closure)
    // advances the delivery lifecycle to EXECUTOR_REPLIED.
    if (
      evidence.some(
        (line) =>
          (line.startsWith("executorReply ") && !line.startsWith("executorReply closed on ")) ||
          line.startsWith("executorMessage "),
      )
    ) {
      state = "EXECUTOR_REPLIED";
      reason = "executor reply correlated with this delivery";
    }
  }
  return { state, commandId, reason, retryable: state === "REJECTED_RETRYABLE" };
}

/**
 * Derive the full 13-stage causal lifecycle for one SAIHANDOFF round strictly
 * from durable evidence records. Each stage requires its own authoritative fact.
 */
export function recoverDirectorHandoffLifecycleStage(
  records: readonly DirectorDeliveryRecordLike[],
  key: string,
): ZaicodeDirectorHandoffLifecycleStage {
  const matching = records.filter(
    (record) => record.key === key || record.key?.startsWith(`${key}|`),
  );
  let stage: ZaicodeDirectorHandoffLifecycleStage = "HANDOFF_CREATED";
  for (const record of matching) {
    const evidence = record.evidence ?? [];
    if (evidence.some((l) => l.startsWith("handoffVerified "))) stage = "HANDOFF_VERIFIED";
    if (evidence.some((l) => l.startsWith("handoffPersisted ") || l.startsWith("handoffPath "))) stage = "HANDOFF_PERSISTED";
    if (evidence.some((l) => l.startsWith("feedbackPrepared "))) stage = "FEEDBACK_PREPARED";
    if (evidence.some((l) => l.startsWith("hostAdmissionPending "))) stage = "HOST_ADMISSION_PENDING";
    if (evidence.some((l) => l.startsWith("deliveryState ADMITTED") || l.startsWith("deliveryState DUPLICATE"))) {
      stage = "FEEDBACK_QUEUED";
    }
    if (evidence.some((l) => l.startsWith("modelInput "))) stage = "MODEL_INPUT_COMMITTED";
    if (evidence.some((l) => l.startsWith("executorTurnStarted "))) stage = "EXECUTOR_TURN_STARTED";
    if (evidence.some((l) => l.startsWith("executorMessage ") || (l.startsWith("executorReply ") && !l.startsWith("executorReply closed on ")))) {
      stage = "EXECUTOR_REPLIED";
    }
    if (evidence.some((l) => l.startsWith("reviewPending "))) stage = "REVIEW_PENDING";
    if (evidence.some((l) => l.startsWith("reaudit "))) stage = "REAUDIT_STARTED";
    if (evidence.some((l) => l.startsWith("reauditCompleted "))) stage = "REAUDIT_COMPLETED";
  }
  return stage;
}

export function canSendDirectorDelivery(lifecycle: DirectorDeliveryLifecycle): boolean {
  return (
    lifecycle.state === "PREPARED" ||
    lifecycle.state === "ADMISSION_PENDING" ||
    lifecycle.retryable
  );
}

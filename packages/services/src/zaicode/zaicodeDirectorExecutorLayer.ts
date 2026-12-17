import { existsSync } from "node:fs";
import { join } from "node:path";
import type {
  ZaicodeAuditAutopilotExecutorObservation,
  ZaicodeAuditAutopilotExecutorPhase,
  ZaicodeAuditAutopilotProject,
  ZaicodeDirectorCorrectiveTurn,
  ZaicodeDirectorHandoffArtifact,
} from "@zcode/shared";
import { SAIPEN0_ARCHIVE, SAIPEN0_INGEST } from "./zaicodeSaipen0Inbox.js";

/**
 * What the executor that owns a published audit reports about it.
 *
 * Two owners exist: SAIPEN, when the audit went into the project's handoff
 * inbox, and the Director's own executor session, when the project has no
 * SAIPEN store and the corrective handoff went straight into that session.
 * Both are read from durable facts; neither reader writes anything.
 */

/**
 * SAIPEN 0.x moves one handoff file through its inbox: `<stem>.md` waits,
 * `<stem>.taken.md` is being worked, and `saipen handoff done` files it under
 * `audit/archive` (through `.<stem>.closing`). The moves are read in that
 * order, so a file that moves on during the read is found at its next place.
 */
export async function readSaipen0InboxLayer(
  workspacePath: string,
  layerRel: string,
  sourceIdentity: string,
  at: string,
): Promise<ZaicodeAuditAutopilotExecutorObservation> {
  const answer = (phase: ZaicodeAuditAutopilotExecutorPhase, detail: string) => ({
    phase,
    sourceIdentity,
    detail,
    at,
  });
  const rel = layerRel.replace(/\\/gu, "/");
  const name = rel.startsWith(`${SAIPEN0_INGEST}/`) ? rel.slice(SAIPEN0_INGEST.length + 1) : "";
  const stem = /^([^/]+?)(?:\.taken)?\.md$/u.exec(name)?.[1];
  if (!stem) {
    return answer("unknown", `${layerRel} is not a SAIPEN 0.x inbox file, so its owner cannot be read`);
  }
  const present = (dir: string, file: string) => existsSync(join(workspacePath, ...dir.split("/"), file));
  if (present(SAIPEN0_INGEST, `${stem}.md`)) return answer("pending", `${stem} waits in the SAIPEN inbox`);
  if (present(SAIPEN0_INGEST, `${stem}.taken.md`)) return answer("working", `${stem} is taken by a SAIPEN goal`);
  if (present(SAIPEN0_ARCHIVE, `.${stem}.closing`)) return answer("working", `${stem} is being archived`);
  if (present(SAIPEN0_ARCHIVE, `${stem}.md`)) return answer("closed", `${stem} is handled and archived`);
  return answer("unknown", `${stem} is neither in ${SAIPEN0_INGEST} nor in ${SAIPEN0_ARCHIVE}`);
}

const SESSION_LAYER_PREFIX = "session-handoff:";
/** A corrective handoff refused this often is reported as an unreachable owner. */
const SESSION_LAYER_MAX_RETRIES = 10;
const DELIVERED_STATES: ReadonlySet<string> = new Set([
  "ADMITTED",
  "QUEUED",
  "MODEL_INPUT_COMMITTED",
  "EXECUTOR_TURN_STARTED",
]);

/** The wait record's name for a corrective handoff the executor session owns. */
export function directorSessionLayerRel(handoffId: string): string {
  return `${SESSION_LAYER_PREFIX}${handoffId}`;
}

/** The handoff id a wait names, or null when SAIPEN's inbox owns the audit. */
export function directorSessionLayerHandoffId(layerRel: string): string | null {
  return layerRel.startsWith(SESSION_LAYER_PREFIX) ? layerRel.slice(SESSION_LAYER_PREFIX.length) : null;
}

/** Whether the handoff is in the executor session and its turn has not ended. */
export function directorHandoffAwaitsExecutor(handoff: ZaicodeDirectorHandoffArtifact | null): boolean {
  return Boolean(handoff?.targetSessionId && DELIVERED_STATES.has(handoff.deliveryState));
}

/** How long an idle executor session may hold a handoff without ending its turn. */
const EXECUTOR_SILENCE_MS = 30 * 60_000;
/** How long the Director waits on a turn while the Host never says whether its session works. */
const EXECUTOR_UNANSWERED_MS = 6 * 60 * 60_000;

/** When the Host last reported this session working, as the project recorded it. */
export function directorExecutorSeenActiveAt(
  project: Pick<ZaicodeAuditAutopilotProject, "executorSeenActive">,
  sessionId: string | null | undefined,
): string | null {
  const seen = project.executorSeenActive;
  return seen && sessionId && seen.sessionId === sessionId ? seen.at : null;
}

/**
 * Whether the session that holds the handoff stopped working on it. A queued
 * handoff on a session that is briefly idle (a turn boundary, a cooling
 * provider) is not silence yet, and neither is the first idle moment of a
 * session that worked long past the handoff: silence counts from the later of
 * the handoff's last change and the last time the session was seen working.
 */
export function directorExecutorWentSilent(
  handoff: ZaicodeDirectorHandoffArtifact | null,
  executorActive: boolean | null,
  at: string,
  seenActiveAt: string | null = null,
): boolean {
  return (
    directorHandoffAwaitsExecutor(handoff) &&
    silentSince(latest(handoff!.updatedAt, seenActiveAt), executorActive, at)
  );
}

function latest(since: string, seenActiveAt: string | null): string {
  return seenActiveAt && Date.parse(seenActiveAt) > Date.parse(since) ? seenActiveAt : since;
}

function silentSince(since: string, executorActive: boolean | null, at: string): boolean {
  return executorActive === false && Date.parse(at) - Date.parse(since) >= EXECUTOR_SILENCE_MS;
}

/**
 * The same question for work the Director dispatched on its own decision. This
 * wait has no executor-wait bound of its own, so a Host that never answers
 * about the session (no reader, or every read failed) ends it after a bound
 * instead of holding the Director forever.
 */
export function directorCorrectiveTurnWentSilent(
  turn: ZaicodeDirectorCorrectiveTurn,
  executorActive: boolean | null,
  at: string,
  seenActiveAt: string | null = null,
): boolean {
  const since = latest(turn.at, seenActiveAt);
  if (executorActive === null) return Date.parse(at) - Date.parse(since) >= EXECUTOR_UNANSWERED_MS;
  return silentSince(since, executorActive, at);
}

/** Whether this completion ends the turn the Director's own decision started. */
export function directorCorrectiveTurnEnded(
  turn: ZaicodeDirectorCorrectiveTurn | null | undefined,
  event: { kind: string; executorSessionId?: string | null; evidence: readonly string[] },
): boolean {
  if (!turn || event.kind !== "EXECUTOR_HAND_BACK") return false;
  if (turn.sessionId !== event.executorSessionId) return false;
  return turn.inputIds.some((id) => event.evidence.includes(`executorInput ${id}`));
}

/** Corrective handoffs one unmoved source gets before its project is parked. */
export const DIRECTOR_SAME_SOURCE_LIMIT = 3;

/** Corrective handoffs this source already got without changing. */
export function directorSourceStrikes(
  project: ZaicodeAuditAutopilotProject,
  sourceIdentity: string,
): number {
  return project.directReviewDeliveryFailureSource === sourceIdentity
    ? (project.directReviewDeliveryFailures ?? 0)
    : 0;
}

export function countDirectorSourceStrike(
  project: ZaicodeAuditAutopilotProject,
  sourceIdentity: string,
): number {
  project.directReviewDeliveryFailures = directorSourceStrikes(project, sourceIdentity) + 1;
  project.directReviewDeliveryFailureSource = sourceIdentity;
  return project.directReviewDeliveryFailures;
}

/**
 * Read the executor session's answer from the durable handoff record.
 *
 * Only a turn that ended closes the wait; whether it changed the source is
 * decided by the caller. An idle session that never answered is an unanswered
 * check, so the ordinary bound parks the wait instead of keeping it forever.
 */
export function observeDirectorSessionLayer(input: {
  project: Pick<ZaicodeAuditAutopilotProject, "pendingFeedbackRetry" | "executorSeenActive">;
  handoffId: string;
  handoff: ZaicodeDirectorHandoffArtifact | null;
  /** False when the Host reports the session idle; null when it did not answer. */
  executorActive: boolean | null;
  sourceIdentity: string;
  at: string;
}): ZaicodeAuditAutopilotExecutorObservation {
  const { handoff, handoffId, sourceIdentity, at } = input;
  const answer = (phase: ZaicodeAuditAutopilotExecutorPhase, detail: string) => ({
    phase,
    sourceIdentity,
    detail,
    at,
  });
  const retry = input.project.pendingFeedbackRetry;
  if (retry && !retry.disabled && retry.handoffId === handoffId) {
    const detail = `delivery ${retry.attempts} was refused (${retry.lastError}); next try at ${retry.nextRetryAt ?? "the next tick"}`;
    return answer(retry.attempts < SESSION_LAYER_MAX_RETRIES ? "pending" : "unknown", detail);
  }
  if (!handoff) return answer("unknown", `the handoff ${handoffId} is not on disk`);
  if (directorHandoffAwaitsExecutor(handoff)) {
    const seenActiveAt = directorExecutorSeenActiveAt(input.project, handoff.targetSessionId);
    return directorExecutorWentSilent(handoff, input.executorActive, at, seenActiveAt)
      ? answer("unknown", `the executor session ${handoff.targetSessionId} is idle and has not answered ${handoffId}`)
      : answer("working", `the executor session ${handoff.targetSessionId} has ${handoffId}`);
  }
  if (handoff.deliveryState === "EXECUTOR_REPLIED") {
    return answer("closed", `the executor session ${handoff.targetSessionId} answered ${handoffId}`);
  }
  // Once the session took the handoff, any other end of its turn (failed,
  // cancelled, dropped from the command inbox) is still an end.
  if (handoff.deliveryState === "REFUSED_TERMINAL" && handoff.lifecycleStage === "FEEDBACK_QUEUED") {
    return answer("closed", `the executor turn for ${handoffId} ended: ${handoff.deliveryReason ?? "no reason"}`);
  }
  if (handoff.deliveryState === "SOURCE_DRIFT") {
    return answer("closed", `the source moved before ${handoffId} was delivered`);
  }
  return answer("unknown", `${handoffId} was not delivered (${handoff.deliveryState}: ${handoff.deliveryReason ?? "no reason"})`);
}

/** Record the executor turn a delivered decision of the Director started. */
export function noteDirectorCorrectiveTurn(
  project: ZaicodeAuditAutopilotProject,
  decision: { decisionId: string; sourceIdentity: string },
  delivered: { sessionId: string | null; commandId: string | null; pendingInputId: string | null },
  at: string,
): void {
  countDirectorSourceStrike(project, decision.sourceIdentity);
  const inputIds = [delivered.commandId, delivered.pendingInputId].filter((id): id is string => Boolean(id));
  if (!delivered.sessionId || inputIds.length === 0) return;
  project.directorCorrectiveTurn = {
    decisionId: decision.decisionId,
    sessionId: delivered.sessionId,
    inputIds,
    at,
  };
}

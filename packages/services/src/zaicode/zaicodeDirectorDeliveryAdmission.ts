/**
 * T-610 (SRC-450): one immutable Director delivery must have one authoritative
 * V4 command identity, and a Host ACK is not a delivery receipt.
 *
 * The Host `CommandAck` has six statuses. Only `accepted` (and a reconciled
 * `duplicate`) admits a command into the queue; every other status is a truthful
 * refusal or no-op. Queued is still not delivered to the model.
 */

import { createHash } from "node:crypto";
import type { CommandAck, CommandEnvelope } from "@zcode/shared/zcode-protocol-v4";
import type { DirectorSessionMessage } from "./zaicodeDirectorSessionMessage.js";

export interface DirectorHostPostMessage {
  workspaceKey: string;
  workspacePath: string;
  sessionId: string;
  inputId: string;
  deliveryId?: string;
  text: string;
  provenance: { origin: string; source: string; producerId: string };
}

export type DirectorHostPostResult = {
  queued: boolean;
  pendingInputId?: string;
  reason?: string;
  admissionState?: DirectorDeliveryState;
  authoritativeCommandId?: string;
  /**
   * §9 (SAIHANDOFF MODE-2): the Host refused this delivery because the target
   * queue is held by a deliberate operator pause (`heldQueueOperatorHoldRefused`).
   * This is not a transport failure and not retryable by resending — the
   * campaign must park truthfully until the operator resumes the queue.
   */
  operatorHold?: boolean;
};

export type DirectorDeliveryState =
  | "ADMITTED"
  | "DUPLICATE"
  | "REJECTED"
  | "NOOP";

export interface DirectorAckVerdict {
  admitted: boolean;
  state: DirectorDeliveryState;
  authoritativeCommandId: string;
  reasonCode: string | null;
  deliveredToModel: false;
}

/** A stable UUID-shaped id derived from the logical delivery, not from a random clock. */
export function directorDeliveryCommandId(message: DirectorSessionMessage): string {
  const digest = createHash("sha256")
    .update(`director-command-v1\0${message.deliveryId}\0${message.workspaceKey}\0${message.sessionId}`, "utf8")
    .digest();
  const bytes = Buffer.from(digest.subarray(0, 16));
  bytes[6] = (bytes[6]! & 0x0f) | 0x50;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = bytes.toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/** Same identity from the Host port's fields (the wire message has no deliveryId). */
export function directorDeliveryCommandIdForInput(input: {
  inputId: string;
  deliveryId?: string;
  workspaceKey: string;
  sessionId: string;
}): string {
  return directorDeliveryCommandId({
    deliveryId: input.deliveryId ?? input.inputId,
    workspaceKey: input.workspaceKey,
    sessionId: input.sessionId,
  } as DirectorSessionMessage);
}

/**
 * Classify a real V4 ACK. `duplicate` carries the authoritative command id of
 * the earlier admission; `rejected`/`failed`/`stale`/`noop` never become queued.
 */
export function classifyDirectorCommandAck(
  ack: Pick<CommandAck, "status" | "commandId"> & Partial<CommandAck>,
): DirectorAckVerdict {
  const reasonCode = ack.reasonCode ?? null;
  // The V4 ACK's own commandId is authoritative on replay: a duplicate ACK
  // carries the original admission's id. CommandResult has no separate
  // sourceCommandId field, so no other identity may be invented here.
  const authoritativeCommandId = ack.commandId;
  if (ack.status === "accepted") {
    return { admitted: true, state: "ADMITTED", authoritativeCommandId, reasonCode, deliveredToModel: false };
  }
  if (ack.status === "duplicate") {
    return { admitted: true, state: "DUPLICATE", authoritativeCommandId, reasonCode, deliveredToModel: false };
  }
  if (ack.status === "noop") {
    return { admitted: false, state: "NOOP", authoritativeCommandId, reasonCode, deliveredToModel: false };
  }
  return { admitted: false, state: "REJECTED", authoritativeCommandId, reasonCode, deliveredToModel: false };
}

/**
 * The single Director -> Host send path. Callers provide only the V4 command
 * transport; identity, provenance payload and ACK classification stay here so
 * no bridge can report RPC success as model delivery.
 */
export function createDirectorHostPost(
  send: (input: { workspacePath: string; envelope: CommandEnvelope }) => Promise<CommandAck>,
) {
  return async (message: DirectorHostPostMessage): Promise<DirectorHostPostResult> => {
    const commandId = directorDeliveryCommandIdForInput(message);
    const ack = await send({
      workspacePath: message.workspacePath,
      envelope: {
        commandId,
        clientId: `director-${message.workspaceKey}`,
        sessionId: message.sessionId,
        type: "sendText",
        payload: {
          text: message.text,
          requestedDelivery: "queue",
          // Unattended provenance must never require a human queue ruling:
          // an error-held queue (autoDrain=false, e.g. a promotion race at
          // session birth) would otherwise refuse every Director handoff
          // with heldQueueDispositionRequired and park the campaign forever.
          // "keepQueueAndSend" is the same convention the legacy session/send
          // bridge uses for replayable unattended paths: deliver, and leave
          // any queued operator inputs exactly as they are -- the Host's own
          // queue-recovery sweep then drains on its regular gate.
          // §9 refines this cause-aware: when the durable pause fact names an
          // OPERATOR hold (pauseOrigin=user / stopped / manual) the Host
          // refuses with heldQueueOperatorHoldRefused instead of letting the
          // send auto-start work the operator parked; system/error holds keep
          // this deliver-and-repair behavior untouched.
          heldQueueDisposition: "keepQueueAndSend",
          inputProvenance: message.provenance,
        },
        issuedAt: Date.now(),
      },
    });
    const verdict = classifyDirectorCommandAck(ack);
    return {
      queued: verdict.admitted,
      pendingInputId: verdict.authoritativeCommandId,
      admissionState: verdict.state,
      authoritativeCommandId: verdict.authoritativeCommandId,
      ...(verdict.reasonCode === "heldQueueOperatorHoldRefused"
        ? { operatorHold: true }
        : {}),
      reason: verdict.admitted
        ? undefined
        : `host ${ack.status}${verdict.reasonCode ? ` (${verdict.reasonCode})` : ""}`,
    };
  };
}

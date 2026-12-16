import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { operatorTaskCarrierRelativePath } from "@zcode/shared";
import { isLegacySaipenProject } from "@zcode/shared/node";
import type { RuntimeMessageMetadata } from "../../agent/message-history.js";

/**
 * T-749: where the Host wrote this message's exact bytes, or the fact that a
 * SAIPEN project has no carrier for it. Deterministic from the queue item id so
 * the Host and this projection agree without a protocol field.
 */
function readOperatorTaskDelivery(
  carrierPath: string,
): RuntimeMessageMetadata["operatorTaskDelivery"] {
  const deliveryPath = join(dirname(carrierPath), "delivery.json");
  try {
    if (!existsSync(deliveryPath)) return undefined;
    const raw = JSON.parse(readFileSync(deliveryPath, "utf8")) as Record<string, unknown>;
    const state = raw.state;
    if (
      state !== "pending_registration" &&
      state !== "registered" &&
      state !== "intake_committed" &&
      state !== "registration_failed"
    ) {
      return undefined;
    }
    return {
      state,
      messageId: typeof raw.message_id === "string" ? raw.message_id : null,
      ingressId: typeof raw.ingress_id === "string" ? raw.ingress_id : null,
      sealed: raw.sealed === true,
      disposition: typeof raw.disposition === "string" ? raw.disposition : null,
      receipt: typeof raw.receipt === "string" ? raw.receipt : null,
      source: typeof raw.source === "string" ? raw.source : null,
      ticket: typeof raw.ticket === "string" ? raw.ticket : null,
      amended: raw.amended === true,
      nextAction: typeof raw.next_action === "string" ? raw.next_action : null,
      ingressDetail: typeof raw.ingress_detail === "string" ? raw.ingress_detail : null,
    };
  } catch {
    return undefined;
  }
}

export function resolveOperatorTaskTransportMetadata(
  workingDirectory: string | undefined,
  messageId: string,
): {
  operatorTaskFile?: string;
  operatorTaskCarrierMissing?: boolean;
  operatorTaskDelivery?: RuntimeMessageMetadata["operatorTaskDelivery"];
} {
  const projectRoot = workingDirectory?.trim();
  if (!projectRoot) return {};
  // Operator task carriers live in SAIPEN 8.x memory only: never in a 0.x store.
  if (!isLegacySaipenProject(projectRoot)) return {};
  const carrier = join(projectRoot, ...operatorTaskCarrierRelativePath(messageId).split("/"));
  try {
    if (!existsSync(carrier)) {
      return { operatorTaskCarrierMissing: true };
    }
    const delivery = readOperatorTaskDelivery(carrier);
    return {
      operatorTaskFile: carrier,
      ...(delivery ? { operatorTaskDelivery: delivery } : {}),
    };
  } catch {
    return { operatorTaskCarrierMissing: true };
  }
}

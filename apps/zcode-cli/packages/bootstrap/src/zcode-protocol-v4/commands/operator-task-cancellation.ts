// T-757 / MODE2-42 §3: cancellation is two facts, not one. The operator's
// intent is durable BEFORE the local queue mutation, and the authority fence is
// durable before the operator is told the message is inert. A crash between the
// two leaves an intent that the next trusted boundary settles.
import type { OperatorIngressRevocationResult } from "./operator-ingress-revocation.js";
import {
  OperatorIngressRevocationUnrecordedError,
  clearUnresolvedObligation,
  recordCancellationIntent,
} from "./operator-ingress-revocation-obligation.js";
import { removeOperatorTaskCarrier } from "./operator-task-carrier.js";

export interface OperatorTaskCancellation {
  /** The local queue item was actually removed. */
  removed: boolean;
  revokedIngressIds: string[];
  revocation: OperatorIngressRevocationResult | null;
  carrierRemoved: boolean;
}

export async function cancelOperatorTask(
  projectPath: string,
  messageId: string,
  removeLocally: () => Promise<boolean>,
): Promise<OperatorTaskCancellation> {
  await recordCancellationIntent(projectPath, messageId).catch(() => null);
  const removed = await removeLocally();
  if (!removed) {
    // The cancel did not settle as a removal (already consumed, reserved, or
    // absent). Nothing was cancelled here, so no cancellation intent may stay.
    await clearUnresolvedObligation(projectPath, messageId).catch(() => undefined);
    return { removed: false, revokedIngressIds: [], revocation: null, carrierRemoved: false };
  }
  const removal = await removeOperatorTaskCarrier(projectPath, messageId);
  if (!removal.revocation?.admissionAuthoritative && !removal.revocation?.obligationPath) {
    // Neither the fence nor a durable obligation exists: no truthful success.
    throw new OperatorIngressRevocationUnrecordedError(messageId);
  }
  return { removed: true, ...removal };
}

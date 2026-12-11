import type { ZaicodeSharedLimitsAccount, ZaicodeSharedLimitsRead } from "@zcode/shared";
import { readSharedLimitsSnapshot, type SharedLimitsAccount } from "@zcode/provider-node";

/**
 * T-371: the desktop's half of the shared quota view.
 *
 * LIMISAW is the only producer that polls a vendor. This module reads its
 * published document once per request and hands the renderer a serializable
 * shape. It never opens a socket, never reads a credential and never starts a
 * process; when the document is absent the answer is `{ state: "absent" }`,
 * which the renderer treats as "nothing to show", not as an error.
 */

function serializableAccount(account: SharedLimitsAccount): ZaicodeSharedLimitsAccount {
  return {
    providerId: account.providerId,
    providerLabel: account.providerLabel,
    name: account.name,
    plan: account.plan,
    stableId: account.stableId,
    status: account.status,
    ok: account.ok,
    carried: account.carried,
    error: account.error,
    carriedNote: account.carriedNote,
    verifiedIdentity: account.verifiedIdentity,
    windows: account.windows.map((window) => ({
      key: window.key,
      label: window.label,
      group: window.group,
      remainingPercent: window.remainingPercent,
      available: window.available,
      resetEpoch: window.resetEpoch,
      gatedBy: window.gatedBy,
    })),
  };
}

export interface ReadZaicodeSharedLimitsOptions {
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly path?: string;
}

export function readZaicodeSharedLimits(
  options: ReadZaicodeSharedLimitsOptions = {},
): ZaicodeSharedLimitsRead {
  const result = readSharedLimitsSnapshot({
    env: options.env ?? process.env,
    ...(options.path ? { path: options.path } : {}),
  });
  if (result.state !== "ok") return result;
  return {
    state: "ok",
    checkedAtEpoch: result.checkedAtEpoch,
    producerVersion: result.producerVersion,
    accounts: result.accounts.map(serializableAccount),
  };
}

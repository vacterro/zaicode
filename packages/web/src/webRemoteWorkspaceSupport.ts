/**
 * T-554: the plain Web client is permanently server-local.
 *
 * Decision (STD ENGINEERING CHOICE, E-8692): remote workspace is a Desktop-only
 * capability. The Web transport (`connectViaWebSocket`) exposes only a partial
 * service set; it cannot satisfy the full accessor surface Root needs for
 * `RemoteServiceAccess`. Enabling `?remote=<id>` here would hang the project
 * wizard or the first screen. The graceful refusal is therefore intentional and
 * fail-closed, not an unfinished feature.
 *
 * Keeping the refusal explicit and testable prevents the former TODO from being
 * read as a promise that Web mode will gain remote workspace. The Desktop client
 * remains the supported path for remote workspaces.
 */
import type { RemoteTarget } from "@zcode/shared";

export interface WebRemoteConnectRefusal {
  readonly success: false;
  readonly error: string;
}

/** One authoritative message for every Web-mode remote connect attempt. */
export function refuseWebRemoteConnect(options: RemoteTarget): WebRemoteConnectRefusal {
  return {
    success: false,
    error: `Remote connect is not supported in Web mode; use the Desktop client: ${options.kind}`,
  };
}

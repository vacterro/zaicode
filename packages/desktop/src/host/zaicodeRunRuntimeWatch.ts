import type { IDisposable } from "@zcode/rpc";
import type { IZCodeAgentService, ZCodeAgentRuntimeUnavailableCause } from "@zcode/services";
import { resolveWorkspaceKey, type ZaicodeJob } from "@zcode/shared";

interface ZaicodeRunRuntimeWatch extends IDisposable {
  getLoss(): string | undefined;
}

const STOP_TEXT: Record<Exclude<ZCodeAgentRuntimeUnavailableCause, "manager-dispose">, string> = {
  "protocol-close": "worker_crashed: the agent runtime closed while the run was in flight",
  "request-timeout": "worker_crashed: the agent runtime stopped answering and the host recycled it",
  "idle-timeout": "worker_exited: the host reclaimed the agent runtime while the run was in flight",
  "workspace-dispose": "worker_exited: the agent runtime was restarted while the run was in flight",
};

/** How long a runtime death waits for the run's own terminal, which may still be on its way. */
export const ZAICODE_RUNTIME_DEATH_GRACE_MS = 5_000;

/**
 * T52: a runtime that dies mid-run sends no terminal for the turns it carried, so the queue row
 * would stay running under a live host lease, or a later replay would read as success. The death
 * of the workspace's runtime is this run's outcome, after a short grace: a turn that finished
 * just before the runtime closed may still deliver its terminal, and that terminal wins (the
 * caller disposes this watch when it arrives). The app's own shutdown is not a death: the queue
 * records that itself as interrupted_by_shutdown.
 */
export function watchZaicodeRunRuntime(
  agentService: Pick<IZCodeAgentService, "onAgentRuntimeLifecycle">,
  job: Pick<ZaicodeJob, "workspacePath" | "workspaceIdentity">,
  onStopped: (error: string) => void,
  runtimeIdentity?: string,
): ZaicodeRunRuntimeWatch | null {
  if (!agentService.onAgentRuntimeLifecycle) return null;
  const workspaceKey = resolveWorkspaceKey({
    workspacePath: job.workspacePath,
    ...(job.workspaceIdentity ? { workspaceIdentity: job.workspaceIdentity } : {}),
  });
  let grace: ReturnType<typeof setTimeout> | undefined;
  let loss: string | undefined;
  const subscription = agentService.onAgentRuntimeLifecycle((event) => {
    if (event.workspaceKey !== workspaceKey || grace) return;
    if (event.state === "available") {
      runtimeIdentity ??= event.runtimeIdentity.identity;
      return;
    }
    if (runtimeIdentity && event.runtimeIdentity.identity !== runtimeIdentity) return;
    if (!event.cause || event.cause === "manager-dispose") return;
    const error = STOP_TEXT[event.cause];
    loss = error;
    grace = setTimeout(() => onStopped(error), ZAICODE_RUNTIME_DEATH_GRACE_MS);
  });
  return {
    getLoss: () => loss,
    dispose: () => {
      subscription.dispose();
      if (grace) clearTimeout(grace);
    },
  };
}

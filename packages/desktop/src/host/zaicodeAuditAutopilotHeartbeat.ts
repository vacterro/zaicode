import { IZaicodeAuditAutopilotService, type ServiceCollection } from "@zcode/services";

/**
 * The one clock a running A3 autopilot needs, and the reason it needs one.
 *
 * Every other autopilot step is caused by an authoritative event inside this
 * application: a job really ended, so the audit wave it ran can be judged. A
 * campaign that published its findings into the project's SAIPEN inbox has no
 * such event. The layer is closed by another harness, in another process, and
 * nothing here reports it. Without a clock that campaign would sit in
 * WAITING_EXECUTOR until somebody opened the window, which is exactly the
 * supervision this feature exists to remove.
 *
 * This is a clock, not a second controller. It calls the same `step()` the
 * terminal-outcome path calls, and `step()` runs inside the store's
 * per-campaign lock, so a heartbeat pass and a terminal event can never
 * interleave into two dispatches. Nothing here reads campaign state to decide
 * an outcome -- deciding is the transition's job.
 *
 * The interval is deliberately slow. A wait is measured in a repair, not in
 * milliseconds, and every pass that finds a campaign still waiting costs one
 * read of SAIPEN's audit status.
 */

export const ZAICODE_AUDIT_AUTOPILOT_HEARTBEAT_MS = 60_000;

export interface ZaicodeAuditAutopilotHeartbeatDeps {
  /** The local service collection, or null before the host is initialized. */
  services: () => ServiceCollection | null;
  logWarn: (message: string, error?: unknown) => void;
  intervalMs?: number;
}

export interface ZaicodeAuditAutopilotHeartbeat {
  start(): void;
  stop(): void;
  /**
   * One pass now.
   *
   * `waitingOnly` is the heartbeat's normal mode. The startup pass clears it,
   * because a shutdown can lose a terminal event too: an iteration left open
   * across a restart has to be resumed, and it is resumed by this same
   * `step()` rather than by a separate recovery routine.
   */
  tick(options?: { waitingOnly?: boolean }): Promise<void>;
}

function hasWaitingProject(campaign: {
  projects: readonly { state: string; executorWait: unknown }[];
}): boolean {
  return campaign.projects.some(
    (project) =>
      (project.state === "WAITING_EXECUTOR" && project.executorWait !== null) ||
      project.state === "PUBLISHING" ||
      project.state === "RE_AUDITING",
  );
}

export function createZaicodeAuditAutopilotHeartbeat(
  deps: ZaicodeAuditAutopilotHeartbeatDeps,
): ZaicodeAuditAutopilotHeartbeat {
  let timer: ReturnType<typeof setInterval> | null = null;
  let busy = false;

  const tick = async (options?: { waitingOnly?: boolean }): Promise<void> => {
    const waitingOnly = options?.waitingOnly !== false;
    // A slow SAIPEN launcher must not queue passes behind itself: the next
    // interval simply finds the current one still running and skips.
    if (busy) return;
    busy = true;
    try {
      const services = deps.services();
      const autopilots = services?.getOptional(IZaicodeAuditAutopilotService);
      if (!autopilots) return;
      const campaigns = await autopilots.list();
      for (const campaign of campaigns) {
        // A paused campaign stays paused across a restart, and a stopped or quiescent
        // one does not spin. None of them may be woken by a routine waiting clock.
        if (campaign.state === "PAUSED" || campaign.state === "STOPPED" || campaign.state === "QUIESCENT") continue;
        if (waitingOnly && !hasWaitingProject(campaign)) continue;
        try {
          await autopilots.step(campaign.autopilotId);
        } catch (error) {
          deps.logWarn(`ZAICODE autopilot: heartbeat step failed for ${campaign.autopilotId}`, error);
        }
      }
    } catch (error) {
      deps.logWarn("ZAICODE autopilot: heartbeat pass failed", error);
    } finally {
      busy = false;
    }
  };

  return {
    tick,
    start() {
      if (timer) return;
      // The startup pass is not `waitingOnly`: it also resumes an iteration a
      // shutdown left open. It runs before the first interval, so a restart
      // resumes immediately instead of after a minute.
      void tick({ waitingOnly: false });
      timer = setInterval(() => {
        void tick({ waitingOnly: true });
      }, deps.intervalMs ?? ZAICODE_AUDIT_AUTOPILOT_HEARTBEAT_MS);
      // An autopilot wait must never be the reason the app cannot exit.
      timer.unref?.();
    },
    stop() {
      if (!timer) return;
      clearInterval(timer);
      timer = null;
    },
  };
}

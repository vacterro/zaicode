import { IZaicodeAuditAutopilotService, type ServiceCollection } from "@zcode/services";
import { withDeadline } from "@zcode/services/node";
import { zaicodeAuditAutopilotNeedsWakeup } from "@zcode/shared";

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
  /**
   * T-637: how long ONE campaign step may hold the pass. A hung step used to
   * keep the single-flight flag set forever (measured in the packaged
   * Director: zero executor observations for 150s while a project waited).
   * The step itself is not cancelled here; the pass just stops waiting on it,
   * reports which campaign wedged, and keeps the clock alive for the others.
   */
  stepTimeoutMs?: number;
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

export function createZaicodeAuditAutopilotHeartbeat(
  deps: ZaicodeAuditAutopilotHeartbeatDeps,
): ZaicodeAuditAutopilotHeartbeat {
  let timer: ReturnType<typeof setInterval> | null = null;
  /** One pass at a time per CAMPAIGN, never one pass at a time for the host. */
  const inFlight = new Set<string>();

  const stepOne = async (autopilotId: string, autopilots: { step(id: string): Promise<unknown> }): Promise<void> => {
    inFlight.add(autopilotId);
    try {
      await withDeadline(
        autopilots.step(autopilotId),
        deps.stepTimeoutMs ?? 180_000,
        `autopilot step ${autopilotId}`,
      );
    } catch (error) {
      deps.logWarn(`ZAICODE autopilot: heartbeat step failed for ${autopilotId}`, error);
    } finally {
      inFlight.delete(autopilotId);
    }
  };

  const tick = async (options?: { waitingOnly?: boolean }): Promise<void> => {
    const waitingOnly = options?.waitingOnly !== false;
    try {
      const services = deps.services();
      const autopilots = services?.getOptional(IZaicodeAuditAutopilotService);
      if (!autopilots) return;
      void autopilots.admitDirectorOneshots?.({}).catch((error: unknown) =>
        deps.logWarn("ZAICODE Director one-shot reconciliation failed", error),
      );
      const campaigns = await autopilots.list();
      // T-686 / SAIHANDOFF §10: one authoritative recovery-wakeup eligibility
      // predicate (`zaicodeAuditAutopilotNeedsWakeup`) shared across heartbeat
      // and startup reconciliation. Covers WAITING_EXECUTOR, PUBLISHING,
      // RE_AUDITING, WAITING_AUTHORIZATION, RUNNING (both open and between-
      // iteration), recoverable BLOCKED/AUDIT_INCOMPLETE, pending feedback
      // retries, pending supervisory decisions, and elapsed provider cooldowns.
      const nowIso = new Date().toISOString();
      const eligible = campaigns.filter((campaign) => {
        if (campaign.state === "PAUSED" || campaign.state === "STOPPED") return false;
        if (campaign.missionPolicy?.revokedAt) return false;
        if (inFlight.has(campaign.autopilotId)) return false;
        if (waitingOnly) return zaicodeAuditAutopilotNeedsWakeup(campaign, nowIso);
        // Startup pass (`waitingOnly: false`) wakes any non-quiescent campaign
        // plus any quiescent campaign with a pending wakeup condition.
        return campaign.state !== "QUIESCENT" || zaicodeAuditAutopilotNeedsWakeup(campaign, nowIso);
      });
      if (eligible.length === 0) return;
      await Promise.allSettled(eligible.map((campaign) => stepOne(campaign.autopilotId, autopilots)));
    } catch (error) {
      deps.logWarn("ZAICODE autopilot: heartbeat pass failed", error);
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

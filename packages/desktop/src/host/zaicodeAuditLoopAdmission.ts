/**
 * Audit Loop admission (T-289, SRC-202) — the host's half of "start only from an
 * authoritative execution completion event".
 *
 * The one place in the host that knows a job really ended is the terminal
 * outcome callback in `zaicodeRunDispatch.ts`, right where `reportRunOutcome`
 * succeeds. This adapter is handed that event and nothing else: no chat text,
 * no idle timer, no model claim that the work is done. It resolves the durable
 * services for that workspace, asks the project's own automatic-audit switch
 * whether auditing is permitted, and admits one run.
 *
 * Everything the loop itself decides -- stable source evidence, no overlapping
 * worker, no conflicting loop, one reviewer, one remediation -- lives in the
 * service; this file only carries the event across the process boundary.
 */
import { basename } from "node:path";
import {
  IZaicodeAuditAutopilotService,
  IZaicodeAuditLoopService,
  IZaicodeAuditService,
  type ServiceCollection,
} from "@zcode/services";
// 常量住在实现模块里，只能从 host 入口取：根入口必须保持 browser-safe。
import { AUDIT_LOOP_JOB_PREFIX } from "@zcode/services/node";
import type { ZaicodeTerminalOutcomeEvent } from "./zaicodeRunDispatch.js";

export interface ZaicodeAuditLoopAdmissionDeps {
  resolveServices: (request: { workspacePath: string; workspaceIdentity?: string }) => ServiceCollection;
  logWarn: (message: string, error?: unknown) => void;
}

/**
 * Advance every running autopilot the workspace's host knows about.
 *
 * A tick is driven by the same authoritative event the loop admits from: a job
 * really ended, so any interview that completion just unblocked is ready to be
 * judged. There is deliberately no timer here -- a second clock polling the same
 * durable campaigns is exactly the competing writer T-427 forbids. The one clock
 * that does exist (`zaicodeAuditAutopilotHeartbeat`) exists because a published
 * audit's owner lives in another harness and emits no local event at all; it
 * calls the same `step()`, and the store's per-campaign lock serializes it
 * against this path.
 */
async function advanceAutopilots(
  services: ServiceCollection,
  event: ZaicodeTerminalOutcomeEvent,
  logWarn: ZaicodeAuditLoopAdmissionDeps["logWarn"],
): Promise<void> {
  const autopilots = services.getOptional(IZaicodeAuditAutopilotService);
  if (!autopilots) return;
  const campaigns = await autopilots.list();
  for (const campaign of campaigns) {
    // WAITING_EXECUTOR is live work: its findings sit in the project's SAIPEN
    // inbox and the owner, not this process, is what moves them. A terminal
    // event is still a fair moment to look again -- the owner's repair may well
    // have run as a job here -- so the wait is observed, not skipped.
    if (campaign.state !== "RUNNING" && campaign.state !== "WAITING_EXECUTOR") continue;
    // Only a campaign that actually lists this project can be moved by this
    // event. Ticking an unrelated workspace's campaign would let one project's
    // completion spend another project's authority.
    if (!campaign.projects.some((project) => project.workspaceKey === event.workspaceKey)) continue;
    try {
      await autopilots.step(campaign.autopilotId);
    } catch (error) {
      logWarn(`ZAICODE autopilot: step failed for ${campaign.autopilotId}`, error);
    }
  }
}

/** Fire-and-forget: a terminal outcome never waits on the audit layer. */
export function createZaicodeAuditLoopAdmission(
  deps: ZaicodeAuditLoopAdmissionDeps,
): (event: ZaicodeTerminalOutcomeEvent) => void {
  return (event) => {
    void (async () => {
      try {
        // The loop dispatches ordinary queue jobs of its own. Their completion is
        // never a new audit subject: it is the signal that the EXISTING run may take
        // its next step. The run is located by the DURABLE job id it recorded, never
        // by the title, so a duplicate or stale notification finds no run and is a
        // no-op. A failed reviewer or fix job resumes too, because that is how the
        // run reaches its own terminal state instead of waiting for a poller.
        if (event.title.startsWith(AUDIT_LOOP_JOB_PREFIX)) {
          const loopServices = deps.resolveServices({ workspacePath: event.workspacePath });
          const ownedLoops = loopServices.getOptional(IZaicodeAuditLoopService);
          if (ownedLoops?.resumeFromTerminalJob) {
            await ownedLoops.resumeFromTerminalJob({
              workspaceKey: event.workspaceKey,
              jobId: event.jobId,
              terminalDisposition: `job ${event.jobId} ${event.outcome}`,
            });
          }
          // The autopilot's own repair job ending is the other thing that must
          // move it forward: that completion is what it is waiting on.
          await advanceAutopilots(loopServices, event, deps.logWarn);
          return;
        }
        if (event.outcome !== "succeeded") {
          // A failure still ends work the autopilot may be waiting on, so it is
          // observed; no new audit is admitted from a failure.
          await advanceAutopilots(deps.resolveServices({ workspacePath: event.workspacePath }), event, deps.logWarn);
          return;
        }
        const services = deps.resolveServices({ workspacePath: event.workspacePath });
        // A completion of ordinary project work is what unblocks a running
        // autopilot's next iteration, so it is advanced on the same event the
        // loop admits from. This runs before the loop gate below: the autopilot
        // does not depend on the loop being registered.
        await advanceAutopilots(services, event, deps.logWarn);
        const loops = services.getOptional(IZaicodeAuditLoopService);
        if (!loops) return;
        // The EXISTING A3 automatic-audit switch is the operator's permission to
        // audit this project automatically. The loop reuses it rather than
        // introducing a second preference.
        const audits = services.getOptional(IZaicodeAuditService);
        const settings = audits ? await audits.getState().catch(() => null) : null;
        const admitted = await loops.admit({
          workspaceKey: event.workspaceKey,
          workspacePath: event.workspacePath,
          projectName: basename(event.workspacePath) || event.workspacePath,
          executor: { agentId: event.agentId, jobId: event.jobId, sessionId: event.sessionId },
          taskId: event.taskId,
          goalId: null,
          terminalDisposition: `job ${event.jobId} completed`,
          authorityRef: null,
          autoAudits: settings?.autoAudits === true,
        });
        if (!admitted.ok) {
          // A refusal is a decision, not an incident: an operator who switched
          // auditing off must not get a warning on every finished job.
          if (admitted.code !== "AUDIT_MODE_DISABLED" && admitted.code !== "CONFLICTING_LOOP") {
            deps.logWarn(`ZAICODE audit loop: admission refused (${admitted.code}): ${admitted.reason}`);
          }
          return;
        }
        await loops.advance(admitted.run.loopId);
      } catch (error) {
        deps.logWarn("ZAICODE audit loop: admission failed", error);
      }
    })();
  };
}

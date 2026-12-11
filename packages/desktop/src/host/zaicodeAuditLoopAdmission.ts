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
import { isDirectorAuditSession, resolveZaicodeReviewerPolicy } from "@zcode/shared";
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
  options: { isAuditWorker?: boolean } = {},
): Promise<void> {
  const autopilots = services.getOptional(IZaicodeAuditAutopilotService);
  if (!autopilots) return;
  const campaigns = await autopilots.list();
  const isAuditWorker = options.isAuditWorker === true || event.isAuditJob === true;
  for (const campaign of campaigns) {
    // Only genuine global Stop/Pause/revocation suppresses the whole campaign.
    // Aggregate labels (e.g. sibling BLOCKED or WAITING_AUTHORIZATION) must
    // NEVER filter out a healthy project's completion events (SAIHANDOFF §7).
    if (campaign.state === "STOPPED" || campaign.state === "PAUSED" || campaign.missionPolicy?.revokedAt) {
      continue;
    }
    const isDirector = campaign.directorConfig?.enabled === true;
    // Only a campaign that actually lists this project can be moved by this
    // event. Ticking an unrelated workspace's campaign would let one project's
    // completion spend another project's authority.
    const project = campaign.projects.find((entry) => entry.workspaceKey === event.workspaceKey);
    // T-619: when an audit worker finishes it may free one of the four global
    // audit slots; wake any other live Director campaign waiting on a slot.
    const slotWaiter =
      !project &&
      isAuditWorker &&
      isDirector &&
      campaign.projects.some(
        (entry) =>
          entry.state === "RUNNING" &&
          entry.campaignId === null &&
          entry.directorStopReason === "WAITING_FOR_AUDIT_SLOT",
      );
    if (!project && !slotWaiter) continue;
    if (slotWaiter) {
      try {
        await autopilots.step(campaign.autopilotId);
      } catch (error) {
        logWarn(`ZAICODE autopilot: slot-wakeup step failed for ${campaign.autopilotId}`, error);
      }
      continue;
    }
    if (!project) continue;
    const projectState = project.state ?? campaign.state;
    const projectLive =
      projectState === "RUNNING" ||
      projectState === "WAITING_EXECUTOR" ||
      projectState === "RE_AUDITING" ||
      projectState === "PUBLISHING";
    // Ordinary A3 campaigns stay untouched after CLEAN_VERIFIED. A Director
    // campaign watching a converged/quiescent project may admit a NEW terminal
    // fact and schedule a fresh review; PAUSED/STOPPED/BLOCKED/WAITING_AUTHORIZATION
    // on THAT project are never re-opened automatically.
    const directorReopenable =
      isDirector &&
      !isAuditWorker &&
      event.outcome === "succeeded" &&
      (projectState === "CLEAN_VERIFIED" || projectState === "QUIESCENT");
    if (!projectLive && !directorReopenable) continue;
    try {
      // D1: Never promote a generic queue job completion to TICKET_TERMINAL,
      // and never self-admit an audit worker's own completion into a new review.
      let admittedReview = false;
      if (isDirector && !isAuditWorker && autopilots.admitDirectorLifecycle) {
        const admission = await autopilots.admitDirectorLifecycle(campaign.autopilotId, {
          eventId: event.jobId,
          at: new Date().toISOString(),
          kind: event.outcome === "succeeded" ? "JOB_TERMINAL" : "EXECUTOR_HAND_BACK",
          workspaceKey: event.workspaceKey,
          sourceIdentity: project.sourceIdentity ?? null,
          campaignId: campaign.autopilotId,
          outcome: event.outcome,
          sourceOrigin: "job_queue",
          evidence: [`job ${event.jobId} ${event.outcome}`, event.title],
          executorSessionId: event.sessionId ?? null,
          goalSummary: event.title || null,
        });
        admittedReview = admission.admitted && admission.scheduledReview === true;
      }
      if (projectLive || admittedReview) {
        await autopilots.step(campaign.autopilotId);
      }
    } catch (error) {
      logWarn(`ZAICODE autopilot: step failed for ${campaign.autopilotId}`, error);
    }
  }
}

/**
 * SAIHANDOFF-25 §10: admit eligible ordinary live project conversation turn
 * completions (not just queued audit jobs) into watching Director campaigns.
 * Never self-triggers from Director's own audit wave sessions, and ignores
 * unrelated/non-executor tool traffic or paused/stopped/blocked campaigns.
 */
export interface ZaicodeDirectorSessionTurnEvent {
  workspaceKey: string;
  workspacePath: string;
  sessionId: string;
  turnId?: string | null;
  kind: "turn.completed" | "turn.failed";
  at?: string;
  /** Genuine final executor response summary for Director handback context (SAIHANDOFF §6). */
  finalResponseSummary?: string | null;
  /** Original task or goal summary associated with this session, when known. */
  originalGoal?: string | null;
  /** Current workspace source identity, when already observed. */
  sourceIdentity?: string | null;
  /** Set when the Host knows the prior bound session disappeared, completed, or compacted. */
  priorSessionInactive?: boolean;
  rebindReason?: "initial_bind" | "session_replaced" | "session_compacted" | "operator_selected" | "new_task";
}

export function createZaicodeDirectorSessionTurnAdmission(
  deps: ZaicodeAuditLoopAdmissionDeps,
): (event: ZaicodeDirectorSessionTurnEvent) => Promise<void> {
  return async (event) => {
    if (isDirectorAuditSession(event.sessionId)) return;
    try {
      const services = deps.resolveServices({ workspacePath: event.workspacePath });
      const autopilots = services.getOptional(IZaicodeAuditAutopilotService);
      if (!autopilots) return;
      const audits = services.getOptional(IZaicodeAuditService);
      const auditState = audits ? await audits.getState().catch(() => null) : null;
      const auditSessionIds = new Set(
        (auditState?.campaigns ?? [])
          .map((c) => c.live?.sessionId)
          .filter((sid): sid is string => Boolean(sid)),
      );
      // Never self-trigger from Director's own A3/Quick3 audit wave sessions.
      if (auditSessionIds.has(event.sessionId)) return;

      const campaigns = await autopilots.list();
      for (const campaign of campaigns) {
        if (!campaign.directorConfig?.enabled) continue;
        // Honor only genuine global Stop/Pause/revocation, never an unrelated sibling's aggregate label (§7).
        if (campaign.state === "STOPPED" || campaign.state === "PAUSED" || campaign.missionPolicy?.revokedAt) {
          continue;
        }
        const project = campaign.projects.find(
          (entry) => entry.workspaceKey === event.workspaceKey || entry.workspacePath === event.workspacePath,
        );
        if (!project) continue;
        const projectState = project.state ?? campaign.state;
        const projectLive =
          projectState === "RUNNING" ||
          projectState === "WAITING_EXECUTOR" ||
          projectState === "RE_AUDITING" ||
          projectState === "PUBLISHING";
        const projectReopenable =
          event.kind === "turn.completed" &&
          (projectState === "CLEAN_VERIFIED" || projectState === "QUIESCENT");
        // SAIHANDOFF-12 §6: a failed executor terminal on a converged project
        // still reaches the lifecycle admission -- it never rebinds and never
        // claims a completion, but the source it observed can invalidate the
        // stale certification; the shared admission decides the reopen.
        const projectFailedTerminal =
          event.kind === "turn.failed" &&
          (projectState === "CLEAN_VERIFIED" || projectState === "QUIESCENT");
        if (!projectLive && !projectReopenable && !projectFailedTerminal) continue;

        const at = event.at ?? new Date().toISOString();
        // Safe session binding & rebinding (SAIHANDOFF §8):
        // - If unbound, bind this legitimate active executor session.
        // - If bound to a different session, reconcile via Host (allows legitimate
        //   replacement/compaction/new task while refusing unrelated session hijacking).
        if (projectFailedTerminal) {
          // A failed turn is not a completed task: never bind, never adopt,
          // never reconcile the executor session from it. The admission below
          // records the terminal fact; only a source that moved away from the
          // certified revision can reopen the review.
        } else if (project.lastExecutorSessionId && project.lastExecutorSessionId !== event.sessionId) {
          if (!autopilots.reconcileExecutorSession) continue;
          const reconciled = await autopilots.reconcileExecutorSession({
            autopilotId: campaign.autopilotId,
            workspaceKey: project.workspaceKey,
            candidateSessionId: event.sessionId,
            reason: event.rebindReason ?? (projectReopenable ? "new_task" : "session_replaced"),
            priorSessionInactive: event.priorSessionInactive === true || projectReopenable,
            at,
          });
          if (!reconciled.bound) continue;
        } else if (!project.lastExecutorSessionId && autopilots.reconcileExecutorSession) {
          await autopilots.reconcileExecutorSession({
            autopilotId: campaign.autopilotId,
            workspaceKey: project.workspaceKey,
            candidateSessionId: event.sessionId,
            reason: "initial_bind",
            at,
          });
        }

        const eventId = `session-turn:${event.sessionId}:${event.turnId ?? at}`;
        let shouldStep = projectLive;
        if (autopilots.admitDirectorLifecycle) {
          const admission = await autopilots.admitDirectorLifecycle(campaign.autopilotId, {
            eventId,
            at,
            kind: "EXECUTOR_HAND_BACK",
            workspaceKey: project.workspaceKey,
            sourceIdentity: event.sourceIdentity ?? project.sourceIdentity ?? null,
            campaignId: campaign.autopilotId,
            outcome: event.kind === "turn.completed" ? "completed" : "failed",
            sourceOrigin: "remediation",
            executorSessionId: event.sessionId,
            executorReplyId: event.turnId ?? eventId,
            executorReplySummary: event.finalResponseSummary ?? null,
            goalSummary: event.originalGoal ?? null,
            evidence: [
              `sessionTurn ${event.kind} session=${event.sessionId}`,
              `session ${event.sessionId}`,
              ...(event.turnId ? [`executorTurnId ${event.turnId}`] : []),
              ...(event.finalResponseSummary ? [`executorSummary ${event.finalResponseSummary.slice(0, 300)}`] : []),
            ],
          });
          if (admission.admitted && admission.scheduledReview) shouldStep = true;
        }
        if (shouldStep) {
          await autopilots.step(campaign.autopilotId);
        }
      }
    } catch (error) {
      deps.logWarn("ZAICODE Director session turn admission failed", error);
    }
  };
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
          await advanceAutopilots(loopServices, event, deps.logWarn, { isAuditWorker: true });
          return;
        }
        if (event.isAuditJob) {
          // Audit wave worker completion advances the active Quick3 campaign but
          // must never self-admit a fresh Director review or loop admission.
          await advanceAutopilots(
            deps.resolveServices({ workspacePath: event.workspacePath }),
            event,
            deps.logWarn,
            { isAuditWorker: true },
          );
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
        const reviewerPolicy = settings ? resolveZaicodeReviewerPolicy(settings, event.workspaceKey) : null;
        const admitted = await loops.admit({
          workspaceKey: event.workspaceKey,
          workspacePath: event.workspacePath,
          projectName: basename(event.workspacePath) || event.workspacePath,
          executor: { agentId: event.agentId, jobId: event.jobId, sessionId: event.sessionId },
          taskId: event.taskId,
          goalId: null,
          terminalDisposition: `job ${event.jobId} completed`,
          authorityRef: null,
          autoAudits: reviewerPolicy ? reviewerPolicy.mode !== "off" : settings?.autoAudits === true,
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

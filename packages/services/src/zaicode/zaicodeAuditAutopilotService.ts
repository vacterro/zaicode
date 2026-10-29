import { randomUUID } from "node:crypto";
import {
  evaluateA3AutopilotPrecedence,
  zaicodeAuditAutopilotAdmitIteration,
  zaicodeAuditAutopilotDeferToExecutor,
  zaicodeAuditAutopilotGrantCovers,
  zaicodeAuditAutopilotNewCampaign,
  zaicodeAuditAutopilotNoteFindings,
  zaicodeAuditAutopilotObserveExecutor,
  zaicodeAuditAutopilotPause,
  zaicodeAuditAutopilotResume,
  zaicodeAuditAutopilotRollUp,
  zaicodeAuditAutopilotStop,
  zaicodeAuditAutopilotWatchable,
  zaicodeAuditAutopilotWorkspaceConflict,
  ZAICODE_AUDIT_WAVE_ATTEMPT_LIMIT,
  type ZaicodeA3AutopilotEffectiveStatus,
  type ZaicodeAuditAutopilotCampaign,
  type ZaicodeAuditAutopilotObservation,
  type ZaicodeAuditAutopilotProject,
} from "@zcode/shared";
import type { IZaicodeAuditAutopilotService } from "./zaicodeAuditAutopilots.js";
import { readAuditAutopilotEvidence } from "./zaicodeAuditAutopilotEvidence.js";
import {
  autopilotCompletedObservation,
  autopilotFailedObservation,
  autopilotRecordResult,
  errorText,
} from "./zaicodeAuditAutopilotObservation.js";
import type {
  Audited,
  ZaicodeAuditAutopilotDeps,
  ZaicodeAuditAutopilotGrantAnswer,
  ZaicodeAuditAutopilotStartInput,
  ZaicodeAuditAutopilotStepResult,
} from "./zaicodeAuditAutopilotPorts.js";

/**
 * The A3 Quick3 autopilot: the parent that carries one operator Start across
 * many audit iterations.
 *
 * This file owns sequencing and nothing else. It does not audit, does not fix
 * and never parses an auditor's prose; those belong to `zaicodeAuditService`
 * (three bounded waves plus the combined handoff), `zaicodeAuditLoopService`
 * (review / remediate / verify inside one run) and the canonical validator.
 * A tick means: read the open iteration's durable state, turn it into an
 * observation, hand that observation to the parent's single transition, then
 * dispatch only what that transition authorized.
 *
 * Three properties are load-bearing:
 *
 * 1. The audit is read-only. This file never writes into an audited project.
 * 2. One writer. Every tick runs inside the store's per-campaign queue, so a
 *    restart, a poller and an operator action cannot interleave into two
 *    dispatches.
 * 3. No inferred success. A wave counts only when its saved digest is on disk
 *    and its report still passes the profile's own gate; a repair counts only
 *    when its job reached a terminal state; an iteration is clean only when its
 *    own audit filed nothing.
 */

/** The audit service surface this driver needs; the real service satisfies it. */
export type {
  Audited,
  ZaicodeAuditAutopilotAuditPort,
  ZaicodeAuditAutopilotDeps,
  ZaicodeAuditAutopilotGrantAnswer,
  ZaicodeAuditAutopilotJobsPort,
  ZaicodeAuditAutopilotStartInput,
  ZaicodeAuditAutopilotStepResult,
} from "./zaicodeAuditAutopilotPorts.js";

const TERMINAL_JOB_FAILURES = ["failed", "cancelled", "blocked"];

export class ZaicodeAuditAutopilotService implements IZaicodeAuditAutopilotService {
  constructor(private readonly deps: ZaicodeAuditAutopilotDeps) {}

  private now(): string {
    return (this.deps.now?.() ?? new Date()).toISOString();
  }

  /** One operator Start creates exactly one campaign. A repeat returns the same one. */
  async start(input: ZaicodeAuditAutopilotStartInput): Promise<ZaicodeAuditAutopilotCampaign> {
    const existing = this.deps.store
      .list()
      .find((campaign) => campaign.operatorActionId === input.operatorActionId);
    if (existing) return existing;
    // Born unprivileged: `start` is the published entry point and therefore the
    // one an untrusted caller reaches. Authority is attached only by
    // refreshGrant and the per-repair check, which read SAIPEN and take no
    // grant argument.
    const campaign = zaicodeAuditAutopilotNewCampaign({
      autopilotId: randomUUID(),
      operatorActionId: input.operatorActionId,
      mode: input.mode,
      maxIterations: input.maxIterations ?? null,
      projects: input.projects,
      now: this.now(),
    });
    // Persist before any dispatch: a campaign living only in memory cannot be
    // resumed, and the operator would start it a second time.
    await this.deps.store.withCampaign(campaign.autopilotId, () => {
      this.deps.store.save(campaign);
    });
    // The operator's Start is itself the event that unblocks this campaign.
    // Without this kick nothing would ever advance it: the only other clock is
    // a terminal job outcome, and an autopilot that has not opened its first
    // iteration has no job whose completion could fire one. This is the same
    // single `step()`, not a second controller.
    if (campaign.state === "RUNNING") await this.step(campaign.autopilotId);
    return (await this.deps.store.load(campaign.autopilotId)) ?? campaign;
  }

  async load(autopilotId: string): Promise<ZaicodeAuditAutopilotCampaign | null> {
    return this.deps.store.load(autopilotId);
  }

  /**
   * File ONE project's SAIPEN answer into the campaign record.
   *
   * Both the operator's explicit refresh and the scheduler's per-repair check
   * come through here, so authority has a single write path and can never mean
   * two different things depending on which one ran. A refusal deletes the
   * entry: a record SAIPEN no longer backs must not survive as permission.
   */
  private recordGrantAnswer(
    campaign: ZaicodeAuditAutopilotCampaign,
    workspaceKey: string,
    answer: ZaicodeAuditAutopilotGrantAnswer,
    at: string,
  ): void {
    // The record comes from disk; a file written before authority became
    // per-project has no map, and writing into `undefined` would throw.
    campaign.grants ??= {};
    if (!answer.grant) {
      delete campaign.grants[workspaceKey];
      return;
    }
    campaign.grants[workspaceKey] = {
      authoritySource: answer.grant.authoritySource,
      scope: answer.grant.scope,
      goalIngress: answer.grant.goalIngress,
      issuedAt: at,
      checkpointDue: answer.grant.checkpointDue,
    };
  }

  /**
   * Re-read the standing grant from SAIPEN for ONE project and record it there.
   *
   * This is the operator's explicit refresh. It takes no grant argument on
   * purpose: the caller can ask the engine, but it cannot tell the engine what
   * to answer. It is also per workspace: SAIPEN answers about a directory, so
   * the answer is filed under that directory's key and never spread across the
   * campaign's other projects.
   *
   * It is NOT the only way authority arrives -- `verifyGrantForRepair` asks the
   * same engine at every repair decision, so an authorized campaign never waits
   * for this call to be made by hand.
   */
  async refreshGrant(
    autopilotId: string,
    workspaceKey: string,
    workspacePath: string,
  ): Promise<{ granted: boolean; detail: string } | null> {
    const answer = await this.deps.readGrant(workspacePath);
    const at = this.now();
    const campaign = await this.mutate(autopilotId, (entry) => {
      this.recordGrantAnswer(entry, workspaceKey, answer, at);
    });
    return campaign ? { granted: answer.granted, detail: answer.detail } : null;
  }

  /**
   * One authoritative toggle for A3 Autopilot (Brick A / G2).
   *
   * Enforces deterministic precedence:
   * 1. Emergency/global Stop.
   * 2. Explicit project A3 OFF.
   * 3. Explicit manual Pause.
   * 4. Canonical SAIPEN authorization and Work ownership.
   * 5. Resource/provider availability.
   * 6. Project A3 ON.
   * 7. Automatic scheduling.
   */
  async setProjectAutopilotEnabled(
    workspaceKey: string,
    workspacePath: string,
    projectName: string,
    enabled: boolean,
    operatorActionId = "operator_toggle",
  ): Promise<{
    campaign: ZaicodeAuditAutopilotCampaign;
    effectiveStatus: ZaicodeA3AutopilotEffectiveStatus;
  }> {
    const existing = this.deps.store
      .list()
      .find((candidate) => candidate.projects.some((p) => p.workspaceKey === workspaceKey));

    let campaign: ZaicodeAuditAutopilotCampaign;
    if (existing) {
      campaign = existing;
    } else {
      campaign = zaicodeAuditAutopilotNewCampaign({
        autopilotId: randomUUID(),
        operatorActionId,
        mode: "UNTIL_CLEAN",
        projects: [{ workspaceKey, workspacePath, projectName }],
        now: this.now(),
      });
      await this.deps.store.withCampaign(campaign.autopilotId, () => {
        this.deps.store.save(campaign);
      });
    }

    const at = this.now();
    let grantAnswer: ZaicodeAuditAutopilotGrantAnswer = { granted: false, detail: "not verified" };
    if (enabled) {
      try {
        grantAnswer = await this.deps.readGrant(workspacePath);
      } catch (err) {
        grantAnswer = { granted: false, detail: errorText(err) };
      }
    }

    let statusResult: ZaicodeA3AutopilotEffectiveStatus = evaluateA3AutopilotPrecedence({
      globalStop: campaign.state === "STOPPED",
      projectEnabled: enabled,
      manualPause: campaign.state === "PAUSED",
      saipenAuthorized: grantAnswer.granted,
    });

    await this.deps.store.withCampaign(campaign.autopilotId, () => {
      const live = this.deps.store.load(campaign.autopilotId);
      if (!live) return;
      this.recordGrantAnswer(live, workspaceKey, grantAnswer, at);
      let project = live.projects.find((p) => p.workspaceKey === workspaceKey);
      if (!project) {
        project = {
          workspaceKey,
          workspacePath,
          projectName,
          state: "RUNNING",
          iteration: 0,
          campaignId: null,
          runId: null,
          sourceIdentity: null,
          executorWait: null,
          consecutiveClean: 0,
          lastOpenFindingFingerprint: null,
          repeatedFindingStreak: 0,
          iterations: [],
          findings: [],
          stop: null,
        };
        live.projects.push(project);
      }
      project.autopilotEnabled = enabled;

      statusResult = evaluateA3AutopilotPrecedence({
        globalStop: live.state === "STOPPED",
        projectEnabled: enabled,
        manualPause: live.state === "PAUSED",
        saipenAuthorized: grantAnswer.granted,
      });

      if (!enabled) {
        if (project.state === "RUNNING" || project.state === "WAITING_AUTHORIZATION") {
          project.state = "PAUSED";
        }
      } else if (statusResult.effectiveStatus === "WAITING_AUTHORIZATION") {
        project.state = "WAITING_AUTHORIZATION";
      } else if (statusResult.effectiveStatus === "RUNNING") {
        if (project.state === "WAITING_AUTHORIZATION" || project.state === "PAUSED") {
          project.state = "RUNNING";
        }
      }

      zaicodeAuditAutopilotRollUp(live, at);
      this.deps.store.save(live);
      campaign = live;
    });

    if (enabled && statusResult.effectiveStatus === "RUNNING") {
      await this.step(campaign.autopilotId);
      campaign = (await this.deps.store.load(campaign.autopilotId)) ?? campaign;
    }

    return { campaign, effectiveStatus: statusResult };
  }

  async list(): Promise<ZaicodeAuditAutopilotCampaign[]> {
    return this.deps.store.list();
  }

  async pause(autopilotId: string): Promise<ZaicodeAuditAutopilotCampaign | null> {
    return this.mutate(autopilotId, (campaign) => zaicodeAuditAutopilotPause(campaign, this.now()));
  }

  async resume(autopilotId: string): Promise<ZaicodeAuditAutopilotCampaign | null> {
    return this.mutate(autopilotId, (campaign) => zaicodeAuditAutopilotResume(campaign, this.now()));
  }

  async stop(
    autopilotId: string,
    reason = "the operator stopped this campaign",
  ): Promise<ZaicodeAuditAutopilotCampaign | null> {
    // Stop the in-flight audits FIRST, outside the campaign lock: cancelling a
    // wave talks to the job worker and can take a while, and holding the
    // campaign lock across that would block every observation meanwhile.
    const current = this.deps.store.load(autopilotId);
    const running = current?.projects.filter((project) => project.campaignId !== null) ?? [];
    const stopped: string[] = [];
    const stuck: string[] = [];
    for (const project of running) {
      try {
        const after = await this.deps.audit.cancel(project.campaignId!);
        // A cancel that leaves the campaign running means the worker refused to
        // stop. The work is still going, so the parent must not claim it ended.
        if (after && !["cancelled", "complete", "blocked"].includes(after.status)) stuck.push(project.projectName);
        else stopped.push(project.projectName);
      } catch (error) {
        this.deps.logger?.warn(`ZAICODE autopilot: could not cancel ${project.projectName}'s audit`, error);
        stuck.push(project.projectName);
      }
    }
    const campaign = await this.mutate(autopilotId, (entry) => {
      zaicodeAuditAutopilotStop(entry, this.now(), reason);
      if (stuck.length > 0) {
        // The campaign is stopped (no new work), but the state must say that
        // some work could not be interrupted rather than implying it is gone.
        entry.stop = {
          by: "operator",
          code: null,
          reason: `${reason} — still running and could not be interrupted: ${stuck.join(", ")}`,
          at: this.now(),
        };
      }
    });
    this.deps.logger?.info?.(
      `ZAICODE autopilot ${autopilotId}: stopped (${stopped.length} audit(s) cancelled` +
        `${stuck.length ? `, ${stuck.length} still running` : ""})`,
    );
    return campaign;
  }

  private async mutate(
    autopilotId: string,
    change: (campaign: ZaicodeAuditAutopilotCampaign) => void,
  ): Promise<ZaicodeAuditAutopilotCampaign | null> {
    return this.deps.store.withCampaign(autopilotId, () => {
      const campaign = this.deps.store.load(autopilotId);
      if (!campaign) return null;
      change(campaign);
      this.deps.store.save(campaign);
      return campaign;
    });
  }

  /**
   * One tick: advance every live project by exactly one safe step.
   *
   * Safe means the step follows from durable state alone. A project whose audit
   * is still running gets no new dispatch, so a restart resumes observation
   * instead of duplicating work that already exists. A project waiting on an
   * executor is OBSERVED, not dispatched: the tick reads the published layer's
   * own lifecycle and only opens a new audit once that layer is closed and the
   * tree moved.
   */
  async step(autopilotId: string): Promise<ZaicodeAuditAutopilotStepResult | null> {
    return this.deps.store.withCampaign(autopilotId, async () => {
      const campaign = this.deps.store.load(autopilotId);
      if (!campaign) return null;
      const actions: string[] = [];
      const decisions: ZaicodeAuditAutopilotStepResult["decisions"] = [];
      const at = this.now();
      // A paused or stopped campaign dispatches nothing. Project states are left
      // as they were: pausing is not a project outcome.
      if (campaign.state === "PAUSED" || campaign.state === "STOPPED") {
        return { autopilotId, state: campaign.state, actions, decisions };
      }
      const running = campaign.projects.filter((project) => project.state === "RUNNING");
      const waiting = campaign.projects.filter(
        (project) => project.state === "WAITING_EXECUTOR" && project.executorWait !== null,
      );
      if (running.length > 0) {
        // Reconcile once for the whole tick: the audit service owns wave
        // progression, so reading it before this would judge stale state.
        await this.deps.audit.settle();
      }
      // `zaicodeAuditAutopilotWatchable` is the single declaration of which
      // projects a tick must look at; this loop must not grow a second one.
      const watched = new Set(zaicodeAuditAutopilotWatchable(campaign).map((project) => project.workspaceKey));
      for (const project of [...running, ...waiting]) {
        if (!watched.has(project.workspaceKey)) continue;
        // Two campaigns repairing one tree would interleave their edits, and
        // each would read the other's half-finished revision as drift. The
        // later campaign waits rather than failing: the claim is temporary.
        const rival = zaicodeAuditAutopilotWorkspaceConflict(campaign, project.workspaceKey, this.deps.store.list());
        if (rival) {
          decisions.push({
            workspaceKey: project.workspaceKey,
            code: "WORKSPACE_CLAIMED_ELSEWHERE",
            reason: `another campaign (${rival.autopilotId}) is already working this project`,
          });
          actions.push(`${project.projectName}: waiting for campaign ${rival.autopilotId}`);
          continue;
        }
        try {
          if (project.state === "WAITING_EXECUTOR") {
            await this.observeExecutor(campaign, project, decisions, actions, at);
            continue;
          }
          const advanced = await this.advance(campaign, project, decisions, at);
          if (advanced.action) actions.push(advanced.action);
          // The transition decided a NEW audit is now required (a clean
          // iteration short of the second one, or a verified repair on new
          // bytes). Nothing else will ever start it: the open iteration it just
          // closed has no job left whose completion could fire another tick.
          // Exactly one fresh iteration per tick, so a step stays a step.
          if (advanced.dispatchNext && project.campaignId === null) {
            actions.push(await this.openIteration(campaign, project, at));
          }
        } catch (error) {
          this.deps.logger?.warn(`ZAICODE autopilot: ${project.projectName} could not advance`, error);
          actions.push(`${project.projectName}: advance failed (${errorText(error)})`);
        }
      }
      zaicodeAuditAutopilotRollUp(campaign, at);
      this.deps.store.save(campaign);
      return { autopilotId, state: campaign.state, actions, decisions };
    });
  }

  /**
   * Observe a published layer the owning executor is responsible for.
   *
   * The source identity is read BEFORE the layer's state, and that order is
   * deliberate: if the executor is still editing, the revision observed here is
   * older than the one a closed layer would describe, which makes the drift
   * check conservative instead of optimistic. Reading it after could see a
   * half-finished edit and conclude the repair moved the tree.
   */
  private async observeExecutor(
    campaign: ZaicodeAuditAutopilotCampaign,
    project: ZaicodeAuditAutopilotProject,
    decisions: ZaicodeAuditAutopilotStepResult["decisions"],
    actions: string[],
    at: string,
  ): Promise<void> {
    const wait = project.executorWait!;
    const sourceIdentity = await this.deps.audit.sourceIdentityOf(project.workspacePath);
    const observation = await this.deps.readLayer(project.workspacePath, wait.layerRel, sourceIdentity, at);
    const decision = zaicodeAuditAutopilotObserveExecutor(campaign, project.workspaceKey, observation);
    decisions.push({ workspaceKey: project.workspaceKey, code: decision.code, reason: decision.reason });
    if (decision.dispatchNext) {
      // The owner is done and the bytes moved: a fresh full Quick3 iteration on
      // the new revision is the only thing that can prove the repair worked.
      actions.push(`${project.projectName}: ${decision.reason}`);
      actions.push(await this.openIteration(campaign, project, at));
      return;
    }
    // A continuing wait is still worth recording: `checks`, `unanswered` and
    // `lastCheckAt` are the evidence that the campaign is alive, not wedged.
    if (decision.code !== "EXECUTOR_WORKING") actions.push(`${project.projectName}: ${decision.reason}`);
  }

  /**
   * Observe the open iteration if there is one, otherwise open the next.
   *
   * `dispatchNext` is the transition's own answer to "does the chain need
   * another audit now?", carried out of here so the caller can act on it while
   * the campaign lock is still held.
   */
  private async advance(
    campaign: ZaicodeAuditAutopilotCampaign,
    project: ZaicodeAuditAutopilotProject,
    decisions: ZaicodeAuditAutopilotStepResult["decisions"],
    at: string,
  ): Promise<{ action: string | null; dispatchNext: boolean }> {
    if (project.campaignId === null) return { action: await this.openIteration(campaign, project, at), dispatchNext: false };
    return this.observeIteration(campaign, project, decisions, at);
  }

  private async openIteration(
    campaign: ZaicodeAuditAutopilotCampaign,
    project: ZaicodeAuditAutopilotProject,
    at: string,
  ): Promise<string> {
    const sourceIdentity = await this.deps.audit.sourceIdentityOf(project.workspacePath);
    // The adapter passes REPORTS_ONLY, so a generated campaign never starts its
    // own repair: repair happens here, on explicit evidence, where the single
    // grant check lives.
    const generated = await this.deps.audit.generate({
      workspaceKey: project.workspaceKey,
      workspacePath: project.workspacePath,
      projectName: project.projectName,
    });
    if (!generated) return `${project.projectName}: the audit campaign could not be created`;
    if (generated.postAuditPolicy === "FIX_WITH_SAIPEN") {
      // A campaign that would repair on its own bypasses this parent's evidence
      // gate and its grant check. Refusing is the only safe answer.
      return `${project.projectName}: refusing an audit wired to self-repair`;
    }

    const admitted = zaicodeAuditAutopilotAdmitIteration(campaign, {
      workspaceKey: project.workspaceKey,
      campaignId: generated.campaignId,
      runId: generated.runId ?? generated.campaignId,
      sourceIdentity: generated.sourceIdentity ?? sourceIdentity,
      at,
    });
    if (!admitted.admitted) {
      // An unadmitted campaign would be an orphan audit spending worker
      // capacity on no iteration. It stays planned (never worked) instead.
      return `${project.projectName}: iteration not admitted (${admitted.reason})`;
    }
    await this.deps.audit.work(generated.campaignId);
    return `${project.projectName}: iteration ${admitted.iteration} opened (${generated.campaignId})`;
  }

  private async observeIteration(
    campaign: ZaicodeAuditAutopilotCampaign,
    project: ZaicodeAuditAutopilotProject,
    decisions: ZaicodeAuditAutopilotStepResult["decisions"],
    at: string,
  ): Promise<{ action: string | null; dispatchNext: boolean }> {
    const audit = await this.deps.audit.getCampaign(project.campaignId!);
    if (!audit) {
      return autopilotRecordResult(
        campaign,
        project,
        autopilotFailedObservation(project, "the audit campaign this iteration was running no longer exists", at),
        decisions,
        `${project.projectName}: audit record lost`,
      );
    }

    const evidence = await readAuditAutopilotEvidence(audit, {
      readReport: (campaignId, waveId) => this.deps.audit.readReport(campaignId, waveId),
    });
    if (evidence.kind === "waiting") return { action: null, dispatchNext: false };
    if (evidence.kind === "blocked") {
      // The one block that is not an outcome: the inspector finished but its
      // report never landed, so nothing was judged and nothing was rejected.
      // Re-running the SAME wave (same indices, same campaign, same frozen
      // source identity) repeats only the finalization step; the campaign's
      // earlier validated artifacts stay binding, and the attempt counter on the
      // campaign is the budget -- never a counter invented here.
      if (evidence.recoverable) {
        const { waveId, attempt } = evidence.recoverable;
        if (attempt < ZAICODE_AUDIT_WAVE_ATTEMPT_LIMIT) {
          const redispatched = await this.deps.audit.retry(project.campaignId!);
          // A retry that leaves the campaign blocked means the worker or the
          // queue refused the re-dispatch. Reporting it as dispatched would be a
          // lie, so the next tick observes the same durable state again.
          if (redispatched?.status === "running" || redispatched?.status === "planned") {
            return {
              action: `${project.projectName}: wave ${waveId} wrote no report; re-dispatching attempt ${attempt + 1}`,
              dispatchNext: false,
            };
          }
          return {
            action: `${project.projectName}: wave ${waveId} report missing, and the re-dispatch was refused (${redispatched?.status ?? "campaign gone"})`,
            dispatchNext: false,
          };
        }
        // Budget spent: the failure is real and named, and it says what was
        // tried. The iteration closes as failed exactly once.
        return autopilotRecordResult(
          campaign,
          project,
          autopilotFailedObservation(
            project,
            `wave ${waveId} completed ${attempt} dispatch(es) without writing its report (limit ${ZAICODE_AUDIT_WAVE_ATTEMPT_LIMIT}); ${evidence.reason}`,
            at,
          ),
          decisions,
          `${project.projectName}: wave ${waveId} never produced an artifact after ${attempt} attempts`,
        );
      }
      return autopilotRecordResult(
        campaign,
        project,
        autopilotFailedObservation(project, evidence.reason, at),
        decisions,
        `${project.projectName}: audit blocked (${evidence.reason})`,
      );
    }
    if (evidence.findings.length === 0) {
      return autopilotRecordResult(
        campaign,
        project,
        autopilotCompletedObservation(project, evidence, at),
        decisions,
        `${project.projectName}: audit produced no findings`,
      );
    }
    return this.repair(campaign, project, evidence, decisions, at);
  }

  /**
   * Ask SAIPEN for this project's authority at the moment repair is decided.
   *
   * The recorded grant is a snapshot of an earlier answer, and an operator can
   * revoke authority at any time. Dispatching an edit on a stale record would
   * let withdrawn authority keep changing source, so the check that actually
   * decides the dispatch is made against the engine NOW. This reads SAIPEN and
   * takes no grant argument, so it can only confirm or withdraw what the
   * operator already granted -- never widen it.
   *
   * An answer that cannot be obtained withdraws as well: unverifiable authority
   * is not permission.
   *
   * This runs once per repair decision, not on every tick: the cost is one
   * launcher call (bounded by SAIPEN_STATUS_TIMEOUT_MS) inside the campaign
   * lock, and a wave that produced no findings never reaches it.
   */
  private async verifyGrantForRepair(
    campaign: ZaicodeAuditAutopilotCampaign,
    project: ZaicodeAuditAutopilotProject,
    at: string,
  ): Promise<{ covered: boolean; reason: string; detail: string; checkpointDue: boolean }> {
    let answer: ZaicodeAuditAutopilotGrantAnswer;
    try {
      answer = await this.deps.readGrant(project.workspacePath);
    } catch (error) {
      // Fail closed and forget the record: a query that throws is not evidence
      // that the grant still exists.
      this.recordGrantAnswer(campaign, project.workspaceKey, { granted: false, detail: "query failed" }, at);
      return {
        covered: false,
        reason: `repair needs authority, and the SAIPEN query failed (${errorText(error)})`,
        detail: "the authority query failed",
        checkpointDue: false,
      };
    }
    // The record follows the live answer in both directions. Keeping a grant
    // SAIPEN no longer reports is exactly how a revoked permission would survive
    // in a durable file.
    this.recordGrantAnswer(campaign, project.workspaceKey, answer, at);
    const covers = zaicodeAuditAutopilotGrantCovers(campaign, project.workspaceKey);
    return {
      covered: covers.covered,
      reason: `repair needs authority, and ${covers.reason}`,
      detail: answer.detail,
      checkpointDue: answer.grant?.checkpointDue === true,
    };
  }

  /**
   * Findings exist, so this iteration cannot close until a repair has been
   * attempted. The audit service is idempotent on its own fix title, so a
   * restart cannot create a second job for the same campaign.
   */
  private async repair(
    campaign: ZaicodeAuditAutopilotCampaign,
    project: ZaicodeAuditAutopilotProject,
    evidence: Audited,
    decisions: ZaicodeAuditAutopilotStepResult["decisions"],
    at: string,
  ): Promise<{ action: string | null; dispatchNext: boolean }> {
    // Repair is the one step that needs authority, and the audit engine may not
    // grant it to itself. It is verified against SAIPEN on every repair decision
    // rather than trusting the campaign's memory, so an authorized campaign
    // continues with no operator interaction and a revoked one stops here.
    const granted = await this.verifyGrantForRepair(campaign, project, at);
    if (!granted.covered) {
      // The findings stay recorded; nothing dispatches.
      return autopilotRecordResult(
        campaign,
        project,
        autopilotFailedObservation(project, granted.reason, at),
        decisions,
        `${project.projectName}: ${granted.reason}`,
      );
    }

    // The iteration stays open while the repair runs, but what it found is
    // already a fact: record it now so the operator can see it and a restart
    // does not have to re-derive it from artifacts.
    zaicodeAuditAutopilotNoteFindings(campaign, {
      workspaceKey: project.workspaceKey,
      campaignId: project.campaignId!,
      runId: project.runId!,
      findings: evidence.findings,
    });

    // T-430: a published audit belongs to SAIPEN. Its findings are SAIPEN Work
    // now, and whoever executes them must be that Work's admitted executor. This
    // driver cannot observe another harness's Work through the job queue, so
    // instead of parking (which would end every governed campaign after its
    // first audit) it enters a durable WAIT on the published layer itself. The
    // inbox is then the observation channel, and the next audit happens only
    // once that layer is closed AND the bytes moved.
    //
    // The condition is DELIVERY, not the recorded post-audit policy. Delivery is
    // the fact that the findings are physically in SAIPEN's inbox, and from that
    // moment SAIPEN's maintainer will read them there; the policy field only says
    // what the audit campaign itself intended to do afterwards. Keying on the
    // policy would miss every audit generated under REPORTS_ONLY -- which is
    // exactly what this parent generates -- and would then fall through to
    // `fixWithSaipen`, starting a SECOND implementer on a tree whose findings
    // another harness has already been handed. One audit, one implementer.
    const audit = await this.deps.audit.getCampaign(project.campaignId!);
    if (audit?.delivery?.state === "delivered") {
      const where = audit.delivery.rel;
      if (!where) {
        // A delivered receipt without a layer path cannot be observed: the
        // whole wait depends on naming the publication. Parking keeps the
        // findings and the campaign intact and states the real defect instead
        // of guessing a layer name and watching the wrong file.
        return autopilotRecordResult(
          campaign,
          project,
          autopilotFailedObservation(project, "the published audit has no layer path to observe", at),
          decisions,
          `${project.projectName}: published audit records no layer path`,
        );
      }
      const decision = zaicodeAuditAutopilotDeferToExecutor(
        campaign,
        autopilotCompletedObservation(project, evidence, at),
        { rel: where, sha256: audit.delivery.bodySha256 },
        null,
      );
      decisions.push({ workspaceKey: project.workspaceKey, code: decision.code, reason: decision.reason });
      return {
        action: `${project.projectName}: ${evidence.findings.length} finding(s) published as ${where}; waiting for the SAIPEN executor that owns them`,
        dispatchNext: decision.dispatchNext,
      };
    }

    const fixed = await this.deps.audit.fixWithSaipen(project.campaignId!);
    const jobId = fixed?.fixJobId;
    if (!jobId) return { action: `${project.projectName}: findings reported but no remediation job was created`, dispatchNext: false };
    const job = await this.deps.jobs.get(jobId);
    const finished = job?.status === "completed";
    if (!job || (!finished && !TERMINAL_JOB_FAILURES.includes(job.status))) return { action: null, dispatchNext: false };

    const sourceNow = await this.deps.audit.sourceIdentityOf(project.workspacePath);
    const observation: ZaicodeAuditAutopilotObservation = {
      // The report was produced on the admitted revision, so the artifact
      // evidence is the admitted one; the revision named here is the tree the
      // observation is made against, which is what the drift check compares.
      ...autopilotCompletedObservation(project, evidence, at),
      sourceIdentity: sourceNow,
      remediation: { jobIds: [jobId], applied: finished },
    };
    return autopilotRecordResult(
      campaign,
      project,
      observation,
      decisions,
      `${project.projectName}: ${evidence.findings.length} finding(s), remediation ${finished ? "finished" : "did not finish"}`,
    );
  }
}

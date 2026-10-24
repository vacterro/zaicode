import { randomUUID } from "node:crypto";
import {
  zaicodeAuditAutopilotAdmitIteration,
  zaicodeAuditAutopilotGrantCovers,
  zaicodeAuditAutopilotNewCampaign,
  zaicodeAuditAutopilotNoteFindings,
  zaicodeAuditAutopilotPause,
  zaicodeAuditAutopilotRecordDelegation,
  zaicodeAuditAutopilotRecordIteration,
  zaicodeAuditAutopilotResume,
  zaicodeAuditAutopilotRollUp,
  zaicodeAuditAutopilotStop,
  zaicodeAuditAutopilotWorkspaceConflict,
  ZAICODE_AUDIT_WAVE_ATTEMPT_LIMIT,
  type ZaicodeAuditAutopilotCampaign,
  type ZaicodeAuditAutopilotCode,
  type ZaicodeAuditAutopilotMode,
  type ZaicodeAuditAutopilotObservation,
  type ZaicodeAuditAutopilotProject,
  type ZaicodeAuditCampaign,
} from "@zcode/shared";
import type { ZaicodeAuditAutopilotStore } from "./zaicodeAuditAutopilotStore.js";
import type { IZaicodeAuditAutopilotService } from "./zaicodeAuditAutopilots.js";
import {
  readAuditAutopilotEvidence,
  type AuditAutopilotEvidence,
} from "./zaicodeAuditAutopilotEvidence.js";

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
export interface ZaicodeAuditAutopilotAuditPort {
  /** Reconcile every active campaign with its jobs, so the read below is fresh. */
  settle(): Promise<void>;
  /** Generate a campaign into the review queue. It must not auto-repair. */
  generate(project: {
    workspaceKey: string;
    workspacePath: string;
    projectName: string;
  }): Promise<ZaicodeAuditCampaign | null>;
  work(campaignId: string): Promise<ZaicodeAuditCampaign | null>;
  getCampaign(campaignId: string): Promise<ZaicodeAuditCampaign | null>;
  /** Stop a campaign's in-flight wave. Refuses (returns it unchanged) if the worker will not stop. */
  cancel(campaignId: string): Promise<ZaicodeAuditCampaign | null>;
  /**
   * Re-dispatch the wave a blocked campaign is stopped at, preserving the wave
   * identity and its already-inspected context. Only the output-finalization
   * step is repeated; the audit is not restarted from scratch.
   */
  retry(campaignId: string): Promise<ZaicodeAuditCampaign | null>;
  fixWithSaipen(campaignId: string): Promise<ZaicodeAuditCampaign | null>;
  readReport(campaignId: string, waveId: string): Promise<string | null>;
  /** Content identity of a project's sources, from the helper the audit freezes. */
  sourceIdentityOf(workspacePath: string): Promise<string>;
}

export interface ZaicodeAuditAutopilotJobsPort {
  get(jobId: string): Promise<{ status: string } | null>;
}

export interface ZaicodeAuditAutopilotDeps {
  store: ZaicodeAuditAutopilotStore;
  audit: ZaicodeAuditAutopilotAuditPort;
  jobs: ZaicodeAuditAutopilotJobsPort;
  /** Ask SAIPEN what standing authority this workspace has. Read-only. */
  readGrant: (workspacePath: string) => Promise<ZaicodeAuditAutopilotGrantAnswer>;
  now?: () => Date;
  logger?: { warn(message: string, error?: unknown): void; info?(message: string): void };
}

/** What asking SAIPEN produced. A refusal is an answer, not an error. */
export interface ZaicodeAuditAutopilotGrantAnswer {
  granted: boolean;
  grant?: {
    authoritySource: string;
    scope: "goal_complete" | "continuous_maintenance";
    goalIngress: string;
    checkpointDue: boolean;
    detail: string;
  };
  detail: string;
}

export interface ZaicodeAuditAutopilotStartInput {
  operatorActionId: string;
  mode: ZaicodeAuditAutopilotMode;
  maxIterations?: number | null;
  projects: readonly { workspaceKey: string; workspacePath: string; projectName: string }[];
}

export interface ZaicodeAuditAutopilotStepResult {
  autopilotId: string;
  state: ZaicodeAuditAutopilotCampaign["state"];
  actions: string[];
  decisions: { workspaceKey: string; code: ZaicodeAuditAutopilotCode; reason: string }[];
}

type Audited = Extract<AuditAutopilotEvidence, { kind: "audited" }>;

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
    // refreshGrant, which reads SAIPEN and takes no grant argument.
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
   * Re-read the standing grant from SAIPEN for ONE project and record it there.
   *
   * This is the only way a campaign's authority changes after `start`. It takes
   * no grant argument on purpose: the caller can ask the engine, but it cannot
   * tell the engine what to answer. It is also per workspace: SAIPEN answers
   * about a directory, so the answer is filed under that directory's key and
   * never spread across the campaign's other projects.
   */
  async refreshGrant(
    autopilotId: string,
    workspaceKey: string,
    workspacePath: string,
  ): Promise<{ granted: boolean; detail: string } | null> {
    const answer = await this.deps.readGrant(workspacePath);
    const campaign = await this.mutate(autopilotId, (entry) => {
      // The record comes from disk; a file written before authority became
      // per-project has no map, and writing into `undefined` would throw.
      entry.grants ??= {};
      if (!answer.grant) {
        // Withdrawing authority must also withdraw the stored grant: a stale
        // record would otherwise keep authorizing repairs SAIPEN no longer
        // backs.
        delete entry.grants[workspaceKey];
        return;
      }
      entry.grants[workspaceKey] = {
        authoritySource: answer.grant.authoritySource,
        scope: answer.grant.scope,
        goalIngress: answer.grant.goalIngress,
        issuedAt: this.now(),
        checkpointDue: answer.grant.checkpointDue,
      };
    });
    return campaign ? { granted: answer.granted, detail: answer.detail } : null;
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
   * One tick: advance every running project by exactly one safe step.
   *
   * Safe means the step follows from durable state alone. A project whose audit
   * is still running gets no new dispatch, so a restart resumes observation
   * instead of duplicating work that already exists.
   */
  async step(autopilotId: string): Promise<ZaicodeAuditAutopilotStepResult | null> {
    return this.deps.store.withCampaign(autopilotId, async () => {
      const campaign = this.deps.store.load(autopilotId);
      if (!campaign) return null;
      const actions: string[] = [];
      const decisions: ZaicodeAuditAutopilotStepResult["decisions"] = [];
      const at = this.now();
      // A paused, stopped, blocked or converged campaign dispatches nothing.
      // Project states are left as they were: pausing is not a project outcome.
      if (campaign.state !== "RUNNING") {
        return { autopilotId, state: campaign.state, actions, decisions };
      }
      const running = campaign.projects.filter((project) => project.state === "RUNNING");
      if (running.length > 0) {
        // Reconcile once for the whole tick: the audit service owns wave
        // progression, so reading it before this would judge stale state.
        await this.deps.audit.settle();
      }
      // Every RUNNING project is visited, open iteration or not: one with an
      // open campaign must be observed, one without must be dispatched.
      for (const project of running) {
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
      return this.record(
        campaign,
        project,
        this.failed(project, "the audit campaign this iteration was running no longer exists", at),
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
        return this.record(
          campaign,
          project,
          this.failed(
            project,
            `wave ${waveId} completed ${attempt} dispatch(es) without writing its report (limit ${ZAICODE_AUDIT_WAVE_ATTEMPT_LIMIT}); ${evidence.reason}`,
            at,
          ),
          decisions,
          `${project.projectName}: wave ${waveId} never produced an artifact after ${attempt} attempts`,
        );
      }
      return this.record(
        campaign,
        project,
        this.failed(project, evidence.reason, at),
        decisions,
        `${project.projectName}: audit blocked (${evidence.reason})`,
      );
    }
    if (evidence.findings.length === 0) {
      return this.record(
        campaign,
        project,
        this.completed(project, evidence, at),
        decisions,
        `${project.projectName}: audit produced no findings`,
      );
    }
    return this.repair(campaign, project, evidence, decisions, at);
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
    const granted = zaicodeAuditAutopilotGrantCovers(campaign, project.workspaceKey);
    if (!granted.covered) {
      // Repair is the one step that needs authority, and the audit engine may
      // not grant it to itself. The findings stay recorded; nothing dispatches.
      const reason = `repair needs authority, and ${granted.reason}`;
      return this.record(
        campaign,
        project,
        this.failed(project, reason, at),
        decisions,
        `${project.projectName}: ${reason}`,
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
    // driver cannot observe another harness's Work, so dispatching its own
    // implementer would be a second, uncoordinated editor of the same findings --
    // and it cannot even verify the outcome, which is the other half of the same
    // rule. The iteration therefore closes as DELEGATED with the evidence it
    // really produced, and the project parks on the operator. It is deliberately
    // NOT recorded as a failure: all three waves validated and the combined
    // handoff is in the project's inbox, so calling this iteration failed would
    // misreport a successful audit.
    const audit = await this.deps.audit.getCampaign(project.campaignId!);
    if (audit?.remediationOwner === "SAIPEN_OWNED" && audit.delivery?.state === "delivered") {
      const where = audit.delivery.rel ?? "the project's SAIPEN audit inbox";
      const reason =
        `the audit is published to SAIPEN as ${where}, so SAIPEN owns these findings; ` +
        "this autopilot does not dispatch a second implementer and cannot verify another executor's repair";
      const decision = zaicodeAuditAutopilotRecordDelegation(
        campaign,
        this.completed(project, evidence, at),
        reason,
      );
      decisions.push({ workspaceKey: project.workspaceKey, code: decision.code, reason: decision.reason });
      return {
        action: `${project.projectName}: ${evidence.findings.length} finding(s) handed to SAIPEN (${where})`,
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
      ...this.completed(project, evidence, at),
      sourceIdentity: sourceNow,
      remediation: { jobIds: [jobId], applied: finished },
    };
    return this.record(
      campaign,
      project,
      observation,
      decisions,
      `${project.projectName}: ${evidence.findings.length} finding(s), remediation ${finished ? "finished" : "did not finish"}`,
    );
  }


  private completed(
    project: ZaicodeAuditAutopilotProject,
    evidence: Audited,
    at: string,
  ): ZaicodeAuditAutopilotObservation {
    return {
      workspaceKey: project.workspaceKey,
      campaignId: project.campaignId!,
      runId: project.runId!,
      waveArtifacts: evidence.waveArtifacts,
      combinedSha256: evidence.combinedSha256,
      sourceIdentity: project.sourceIdentity ?? "",
      findings: evidence.findings,
      remediation: null,
      at,
    };
  }

  private failed(
    project: ZaicodeAuditAutopilotProject,
    reason: string,
    at: string,
  ): ZaicodeAuditAutopilotObservation {
    return {
      workspaceKey: project.workspaceKey,
      campaignId: project.campaignId!,
      runId: project.runId!,
      waveArtifacts: {},
      combinedSha256: null,
      sourceIdentity: project.sourceIdentity ?? "",
      findings: [],
      remediation: null,
      failure: reason,
      at,
    };
  }

  /**
   * The single write path for an iteration result.
   *
   * Returns the transition's own `dispatchNext` rather than only a log line:
   * the transition decides that another audit is now safe and MUST happen
   * (a clean iteration that is not yet the second one, or a verified repair
   * that needs re-auditing). Nobody else can act on that decision -- the next
   * audit has to be created before any job exists to fire a later tick.
   */
  private record(
    campaign: ZaicodeAuditAutopilotCampaign,
    project: ZaicodeAuditAutopilotProject,
    observation: ZaicodeAuditAutopilotObservation,
    decisions: ZaicodeAuditAutopilotStepResult["decisions"],
    action: string,
  ): { action: string; dispatchNext: boolean } {
    const decision = zaicodeAuditAutopilotRecordIteration(campaign, observation);
    decisions.push({ workspaceKey: project.workspaceKey, code: decision.code, reason: decision.reason });
    return { action, dispatchNext: decision.dispatchNext };
  }
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}


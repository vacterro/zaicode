import type {
  ZaicodeAuditAutopilotCampaign,
  ZaicodeAuditAutopilotCode,
  ZaicodeAuditAutopilotExecutorObservation,
  ZaicodeAuditAutopilotMode,
  ZaicodeAuditCampaign,
} from "@zcode/shared";
import type { ZaicodeAuditAutopilotStore } from "./zaicodeAuditAutopilotStore.js";
import type { AuditAutopilotEvidence } from "./zaicodeAuditAutopilotEvidence.js";

/**
 * The autopilot's dependencies, declared apart from the sequencer that uses them.
 *
 * These are deliberately narrow ports rather than the concrete audit and job
 * services: the driver has to be testable without a queue, and it must not be
 * able to reach a capability nobody granted it. Keeping the shapes here also
 * keeps the driver itself to sequencing, which is the one thing this subsystem
 * is allowed to own.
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
  /**
   * Read ONE published audit layer's own lifecycle from the project's inbox.
   * Read-only, and the only way this service can learn whether the executor
   * that owns a published audit has finished with it.
   */
  readLayer: (
    workspacePath: string,
    layerRel: string,
    sourceIdentity: string,
    at: string,
  ) => Promise<ZaicodeAuditAutopilotExecutorObservation>;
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

/** A finished audit that produced at least one re-proven finding. */
export type Audited = Extract<AuditAutopilotEvidence, { kind: "audited" }>;

import type { Event } from "@zcode/rpc";
import { ServiceChannels } from "@zcode/shared";
import type {
  ZaicodeA3AutopilotEffectiveStatus,
  ZaicodeAuditAutopilotCampaign,
  ZaicodeDirectorChatRequest,
  ZaicodeDirectorChatResult,
  ZaicodeDirectorConcurrencyBudget,
  ZaicodeDirectorConfig,
  ZaicodeDirectorConversationItem,
  ZaicodeDirectorHandoffArtifact,
  ZaicodeDirectorHistoryPage,
  ZaicodeDirectorHistoryQuery,
  ZaicodeDirectorStreamEvent,
  ZaicodeDirectorVerificationReceipt,
} from "@zcode/shared";
import { createServiceDescriptor } from "../descriptors.js";
import type { ZaicodeAuditAutopilotStepResult } from "./zaicodeAuditAutopilotService.js";

/**
 * The A3 Quick3 autopilot service (T-427, SRC-318).
 *
 * One durable parent campaign per operator Start. The audit it drives is
 * read-only; a repair is dispatched only under a grant SAIPEN itself verifies,
 * and only after the campaign's own gate re-proved the finding. This surface is
 * the whole control plane: start, look, pause, resume, stop, tick.
 */
export interface IZaicodeAuditAutopilotService {
  /**
   * Start a campaign. One operator action creates exactly one campaign: a
   * repeat with the same `operatorActionId` returns the existing record instead
   * of dispatching more work.
   *
   * No authority field here on purpose. A request that could carry a grant
   * would let the caller authenticate itself; the campaign starts unprivileged
   * and gains coverage only from an answer SAIPEN itself gives -- either this
   * explicit refresh or the live check made at every repair decision.
   */
  start(input: {
    operatorActionId: string;
    mode: "UNTIL_CLEAN" | "BOUNDED";
    maxIterations?: number | null;
    directorConfig?: ZaicodeDirectorConfig;
    projects: {
      workspaceKey: string;
      workspacePath: string;
      projectName: string;
      /** Binding hint, not authority: pin this executor session at campaign birth (composer "Director here"). */
      executorSessionId?: string | null;
    }[];
  }): Promise<ZaicodeAuditAutopilotCampaign>;
  load(autopilotId: string): Promise<ZaicodeAuditAutopilotCampaign | null>;
  /**
   * Asynchronous because this crosses a channel: a synchronous signature here
   * would hand the caller a Promise typed as an array, and the first loop over
   * it would silently iterate nothing.
   */
  list(options?: { includeArchived?: boolean }): Promise<ZaicodeAuditAutopilotCampaign[]>;
  /** T-619: hide one terminal/stopped campaign from the active dashboard without deleting durable NDJSON history. */
  archive?(autopilotId: string): Promise<ZaicodeAuditAutopilotCampaign | null>;
  /** T-619: archive all non-live terminal/stopped campaigns in one safe action. */
  archiveFinished?(): Promise<{ archivedIds: string[] }>;
  /** T-619: bounded cursor-paginated read over full durable director-events.ndjson history. */
  listDirectorHistory?(query?: ZaicodeDirectorHistoryQuery): Promise<ZaicodeDirectorHistoryPage>;
  /** T-619: read-only projection of real model, tool, wave, and delivery events from Host/Core. */
  listDirectorLiveEvents?(params?: {
    autopilotId?: string | null;
    workspaceKey?: string | null;
    afterSequence?: number;
    limit?: number;
  }): Promise<ZaicodeDirectorStreamEvent[]>;
  /** T-619: correlated canonical Director <-> Host <-> Executor conversation view. */
  listDirectorConversations?(params?: {
    autopilotId?: string | null;
    workspaceKey?: string | null;
    limit?: number;
  }): Promise<ZaicodeDirectorConversationItem[]>;
  /** T-619: list full persisted SAIHANDOFF artifacts across Director campaigns. */
  listDirectorHandoffs?(params?: {
    autopilotId?: string | null;
    workspaceKey?: string | null;
    limit?: number;
  }): Promise<ZaicodeDirectorHandoffArtifact[]>;
  /** T-619: load and digest-verify one complete persisted SAIHANDOFF artifact. */
  readDirectorHandoff?(autopilotId: string, handoffId: string): Promise<ZaicodeDirectorHandoffArtifact | null>;
  /** T-619: read verified combined and wave A3 reports for one audit campaign. */
  readDirectorAuditReport?(
    auditCampaignId: string,
  ): Promise<{ combined: string | null; waves: Record<string, string> } | null>;
  /** T-619: Host-backed direct chat with the selected Director model (budgeted and persisted). */
  askDirectorModel?(request: ZaicodeDirectorChatRequest): Promise<ZaicodeDirectorChatResult>;
  /**
   * Ask SAIPEN for ONE project's standing grant and record it there. There is
   * deliberately no way to supply a grant: a caller that could state its own
   * authority would be granting it to itself. Per project, because SAIPEN
   * answers about a directory and that answer says nothing about another one.
   *
   * This is the operator's explicit refresh, not a prerequisite: the scheduler
   * verifies the same authority with the same engine when it decides a repair,
   * so an authorized campaign needs no click to keep working.
   */
  refreshGrant(
    autopilotId: string,
    workspaceKey: string,
    workspacePath: string,
  ): Promise<{ granted: boolean; detail: string } | null>;
  /** Freeze changed Director settings onto the active campaign for its next iteration. */
  updateDirectorConfig(
    autopilotId: string,
    config: ZaicodeDirectorConfig,
  ): Promise<ZaicodeAuditAutopilotCampaign | null>;
  /**
   * SAIHANDOFF XXVII §3: one authoritative global concurrency policy.
   *
   * Applies ONLY the concurrency fields to every Director-enabled campaign that
   * still holds its workspace, wakes each for immediate scheduler
   * reconsideration, and never requires a project-set match, a selected model,
   * a stopped campaign or a mission-generation reset. Campaigns with a
   * deliberate different value remain visible as their own effective setting.
   */
  updateConcurrencyPolicy(
    policy: ZaicodeDirectorConcurrencyBudget,
  ): Promise<{ updated: string[]; skipped: string[] }>;
  /**
   * Authoritative project-scoped A3 Autopilot toggle (Brick A / G2).
   *
   * SAIHANDOFF §4: pass `targetAutopilotId` to act on a specific campaign; a
   * local Director OFF then detaches only this project while sibling projects
   * of the same campaign keep their supervision.
   */
  setProjectAutopilotEnabled(
    workspaceKey: string,
    workspacePath: string,
    projectName: string,
    enabled: boolean,
    operatorActionId?: string,
    targetAutopilotId?: string | null,
  ): Promise<{
    campaign: ZaicodeAuditAutopilotCampaign;
    effectiveStatus: ZaicodeA3AutopilotEffectiveStatus;
  }>;
  /** T-609: publish one structured Director finding into a real work session, exactly once. */
  deliverDirectorSessionFinding(input: {
    autopilotId: string;
    workspaceKey: string;
    workspacePath: string;
    sessionId: string;
    auditCampaignId: string;
    auditRunId: string;
    modelIdentity: string;
    finding: import("./zaicodeDirectorSessionMessage.js").DirectorSessionFinding;
    at: string;
  }): Promise<{ delivered: boolean; reason: string; messageId: string | null }>;
  pause(autopilotId: string): Promise<ZaicodeAuditAutopilotCampaign | null>;
  resume(autopilotId: string): Promise<ZaicodeAuditAutopilotCampaign | null>;
  stop(autopilotId: string, reason?: string): Promise<ZaicodeAuditAutopilotCampaign | null>;
  /**
   * SAIHANDOFF §3: the durable one-shot AUDIT+repair queue. The Host owns the
   * intent; the renderer is a projection. Enqueue is idempotent per
   * `operatorActionId`; admission is consumed only by an accepted Host
   * operation (a started campaign or an attached verification request).
   */
  listDirectorOneshots?(): Promise<import("@zcode/shared").ZaicodeDirectorOneshotRecord[]>;
  enqueueDirectorOneshot?(input: {
    operatorActionId: string;
    workspaceKey: string;
    workspacePath: string;
    projectName: string;
    executorSessionId?: string | null;
    executionMode?: import("@zcode/shared").ZaicodeDirectorOneshotRecord["executionMode"];
  }): Promise<import("@zcode/shared").ZaicodeDirectorOneshotRecord>;
  cancelDirectorOneshot?(recordId: string): Promise<{ cancelled: boolean; reason: string }>;
  admitDirectorOneshots?(trigger: {
    sessionId?: string | null;
    immediateRecordId?: string | null;
  }): Promise<{ admitted: number; settled: number; refused: number }>;
  /** Advance every running project by one safe step. The caller owns the clock. */
  step(autopilotId: string): Promise<ZaicodeAuditAutopilotStepResult | null>;
  /**
   * Admit one authoritative completion fact into exactly one Director review.
   * Re-delivery of the same event is deduplicated by its durable key.
   */
  admitDirectorLifecycle(
    autopilotId: string,
    event: {
      eventId: string;
      at: string;
      kind: import("@zcode/shared").ZaicodeDirectorLifecycleKind;
      workspaceKey: string;
      sourceIdentity: string | null;
      evidence: readonly string[];
      campaignId?: string | null;
      goalGeneration?: string | null;
      ticketId?: string | null;
      outcome?: string | null;
      sourceOrigin?: "job_queue" | "saipen_ticket" | "goal_ledger" | "remediation" | "operator" | "build";
      executorSessionId?: string | null;
      executorReplyId?: string | null;
      executorReplySummary?: string | null;
  executorReplyFinal?: boolean;
  executorGoalBound?: boolean;
      goalSummary?: string | null;
    },
  ): Promise<{ admitted: boolean; reason: string; scheduledReview?: boolean }>;
  /**
   * Safe executor session binding/rebinding reconciliation (SAIHANDOFF §8):
   * binds an already-running legitimate executor or reconciles a replacement
   * session when the prior session ended, compacted, or was explicitly replaced.
   */
  reconcileExecutorSession?(input: {
    autopilotId: string;
    workspaceKey: string;
    candidateSessionId: string;
    reason?: "initial_bind" | "session_replaced" | "session_compacted" | "operator_selected" | "new_task";
    priorSessionInactive?: boolean;
    at?: string;
  }): Promise<{ bound: boolean; sessionId: string | null; status: string; reason: string }>;
  /** D3: Record a provenance-backed verification receipt observed for one project/source. */
  recordDirectorVerification?(
    autopilotId: string,
    workspaceKey: string,
    receipt: ZaicodeDirectorVerificationReceipt,
  ): Promise<ZaicodeAuditAutopilotCampaign | null>;
  /** Fires after a durable campaign write; the renderer subscribes via the RPC Event bridge. */
  readonly onDidChange: Event<{ autopilotId: string; at: string }>;
}

export const IZaicodeAuditAutopilotService =
  createServiceDescriptor<IZaicodeAuditAutopilotService>(ServiceChannels.ZaicodeAuditAutopilots);

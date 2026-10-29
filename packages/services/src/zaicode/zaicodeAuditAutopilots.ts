import { ServiceChannels } from "@zcode/shared";
import type {
  ZaicodeA3AutopilotEffectiveStatus,
  ZaicodeAuditAutopilotCampaign,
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
    projects: { workspaceKey: string; workspacePath: string; projectName: string }[];
  }): Promise<ZaicodeAuditAutopilotCampaign>;
  load(autopilotId: string): Promise<ZaicodeAuditAutopilotCampaign | null>;
  /**
   * Asynchronous because this crosses a channel: a synchronous signature here
   * would hand the caller a Promise typed as an array, and the first loop over
   * it would silently iterate nothing.
   */
  list(): Promise<ZaicodeAuditAutopilotCampaign[]>;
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
  /**
   * Authoritative project-scoped A3 Autopilot toggle (Brick A / G2).
   */
  setProjectAutopilotEnabled(
    workspaceKey: string,
    workspacePath: string,
    projectName: string,
    enabled: boolean,
    operatorActionId?: string,
  ): Promise<{
    campaign: ZaicodeAuditAutopilotCampaign;
    effectiveStatus: ZaicodeA3AutopilotEffectiveStatus;
  }>;
  pause(autopilotId: string): Promise<ZaicodeAuditAutopilotCampaign | null>;
  resume(autopilotId: string): Promise<ZaicodeAuditAutopilotCampaign | null>;
  stop(autopilotId: string, reason?: string): Promise<ZaicodeAuditAutopilotCampaign | null>;
  /** Advance every running project by one safe step. The caller owns the clock. */
  step(autopilotId: string): Promise<ZaicodeAuditAutopilotStepResult | null>;
}

export const IZaicodeAuditAutopilotService =
  createServiceDescriptor<IZaicodeAuditAutopilotService>(ServiceChannels.ZaicodeAuditAutopilots);

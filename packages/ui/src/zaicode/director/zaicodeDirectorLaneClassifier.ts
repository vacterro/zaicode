import type {
  ZaicodeAuditAutopilotCampaign,
  ZaicodeAuditCampaign,
  ZaicodeDirectorStreamEvent,
} from "@zcode/shared";
import { zaicodeAuditAutopilotHoldsWorkspace } from "@zcode/shared";
import { zaicodeAuditAutopilotIsLive } from "../zaicodeAuditAutopilotView.js";

export const DIRECTOR_LIVE_STATES = [
  "CONFIGURED",
  "WATCHING",
  "AUDIT_QUEUED",
  "AUDIT_JOB_RUNNING",
  "AUDIT_RUNNING",
  "TURN_ACTIVE",
  "MODEL_OUTPUT_RECENT",
  "MODEL_REQUEST_RUNNING",
  "TOOL_RUNNING",
  "WAITING_PROVIDER",
  "WAITING_TOOL",
  "WAITING_MODEL",
  "WAITING_EXECUTOR",
  "WAITING_QUOTA",
  "WAITING_AUTHORIZATION",
  "REQUEST_UNCONFIRMED",
  "NO_PROGRESS",
  "EXECUTION_UNCONFIRMED",
  "DISCONNECTED",
  "INTERRUPTED",
  "STOPPED",
  "FAILED",
  "VERIFIED_CLEAN",
] as const;

export type DirectorLiveState = (typeof DIRECTOR_LIVE_STATES)[number];

export const DIRECTOR_LIVENESS_STATES = [
  "CONFIRMED_ACTIVE",
  "WAITING",
  "NO_PROGRESS",
  "EXECUTION_UNCONFIRMED",
  "DISCONNECTED",
  "INTERRUPTED",
  "STOPPED",
  "FAILED",
] as const;

export type DirectorLivenessState = (typeof DIRECTOR_LIVENESS_STATES)[number];

/** A heartbeat older than this cannot prove active execution. */
export const MODEL_LIVENESS_WINDOW_MS = 5 * 60 * 1000;

const ACTIVE_JOB_STATUSES = new Set(["running", "active", "in_progress", "executing"]);
const TERMINAL_JOB_STATUSES = new Set([
  "completed",
  "complete",
  "succeeded",
  "done",
  "failed",
  "cancelled",
  "canceled",
  "stopped",
  "blocked",
  "interrupted",
]);
const WAITING_JOB_STATUSES = new Set(["queued", "pending", "ready", "waiting", "draft"]);

export interface StreamExecutionEvidence {
  providerInFlight: boolean;
  turnActive: boolean;
  outputRecent: boolean;
  waitingProvider: boolean;
  activeToolName: string | null;
  modelOutputPreview: string | null;
  latestEventMs: number | null;
}

function freshEpoch(at: number | null | undefined, now: number): boolean {
  if (at == null || !Number.isFinite(at)) return false;
  return now - at <= MODEL_LIVENESS_WINDOW_MS && at <= now + 60_000;
}

function normalizeStatus(status: string | null | undefined): string {
  return (status ?? "").trim().toLowerCase();
}

export function isTerminalJobStatus(status: string | null | undefined, explicitTerminal?: boolean): boolean {
  if (explicitTerminal === true) return true;
  return TERMINAL_JOB_STATUSES.has(normalizeStatus(status));
}

function isActiveJobStatus(status: string | null | undefined, explicitTerminal?: boolean): boolean {
  if (isTerminalJobStatus(status, explicitTerminal)) return false;
  return ACTIVE_JOB_STATUSES.has(normalizeStatus(status));
}

export function isCampaignOrProjectTerminal(
  campaign: ZaicodeAuditAutopilotCampaign,
  project: ZaicodeAuditAutopilotCampaign["projects"][number],
): boolean {
  return (
    campaign.state === "STOPPED" ||
    project.state === "STOPPED" ||
    project.state === "CLEAN_VERIFIED" ||
    project.state === "QUIESCENT" ||
    project.state === "NO_PROGRESS"
  );
}

export function indexStreamEvidenceByJob(
  streamEvents: readonly ZaicodeDirectorStreamEvent[] | undefined,
): Map<string, StreamExecutionEvidence> {
  const byJob = new Map<string, StreamExecutionEvidence>();
  if (!streamEvents || streamEvents.length === 0) return byJob;
  const openToolsByJob = new Map<string, Map<string, string>>();
  for (const ev of streamEvents) {
    if (!ev.jobId) continue;
    let entry = byJob.get(ev.jobId);
    if (!entry) {
      entry = {
        providerInFlight: false,
        turnActive: false,
        outputRecent: false,
        waitingProvider: false,
        activeToolName: null,
        modelOutputPreview: null,
        latestEventMs: null,
      };
      byJob.set(ev.jobId, entry);
    }
    const ts = Date.parse(ev.timestamp);
    if (Number.isFinite(ts)) {
      entry.latestEventMs = Math.max(entry.latestEventMs ?? 0, ts);
    }
    let tools = openToolsByJob.get(ev.jobId);
    if (!tools) {
      tools = new Map();
      openToolsByJob.set(ev.jobId, tools);
    }
    if (ev.eventType === "MODEL_REQUEST_ADMITTED") {
      entry.waitingProvider = true;
    } else if (ev.eventType === "TURN_ACTIVE") {
      entry.turnActive = true;
      entry.waitingProvider = false;
    } else if (ev.eventType === "MODEL_REQUEST_STARTED") {
      entry.providerInFlight = true;
      entry.turnActive = true;
      entry.waitingProvider = false;
    } else if (ev.eventType === "MODEL_OUTPUT_AVAILABLE") {
      entry.outputRecent = true;
      entry.providerInFlight = ev.streaming === true;
      entry.turnActive = true;
      entry.waitingProvider = false;
      if (ev.outputPreview) entry.modelOutputPreview = ev.outputPreview;
    } else if (ev.eventType === "MODEL_REQUEST_COMPLETED" || ev.eventType === "MODEL_REQUEST_FAILED") {
      entry.providerInFlight = false;
      entry.turnActive = false;
      entry.outputRecent = false;
      entry.waitingProvider = false;
      tools.clear();
      if (ev.outputPreview) entry.modelOutputPreview = ev.outputPreview;
    } else if (ev.eventType === "TOOL_STARTED" || ev.eventType === "TOOL_OUTPUT_AVAILABLE") {
      const key = ev.toolCallId ?? ev.toolName ?? ev.eventId;
      tools.set(key, ev.toolName ?? "tool");
      entry.providerInFlight = false;
    } else if (ev.eventType === "TOOL_COMPLETED" || ev.eventType === "TOOL_FAILED") {
      if (ev.toolCallId) tools.delete(ev.toolCallId);
      else tools.clear();
    }
    entry.activeToolName = [...tools.values()].at(-1) ?? null;
  }
  return byJob;
}

export function classifyDirectorLaneState(
  campaign: ZaicodeAuditAutopilotCampaign,
  project: ZaicodeAuditAutopilotCampaign["projects"][number],
  audit: ZaicodeAuditCampaign | undefined,
  now: number,
  streamEvidence: StreamExecutionEvidence | undefined,
  disconnected: boolean,
): {
  state: DirectorLiveState;
  liveness: DirectorLivenessState;
  /** Bundle id for the reason (preferred), or raw host text when present. */
  reasonId?: string;
  reasonValues?: Record<string, string | number>;
  reason?: string;
  activeWorker: boolean;
  activeModelRequest: boolean;
} {
  if (campaign.state === "STOPPED" || project.state === "STOPPED") {
    return {
      state: "STOPPED",
      liveness: "STOPPED",
      reasonId: "zaicode.director.reason.campaignStopped",
      reason: project.stop?.reason ?? campaign.stop?.reason ?? undefined,
      activeWorker: false,
      activeModelRequest: false,
    };
  }
  // T-686 / F32: a lane is presented from ITS OWN state. The campaign label is
  // an aggregate and the roll-up derives it from whichever project needed it,
  // so reading it here let one parked sibling relabel a healthy lane: a project
  // waiting normally for its executor was drawn as NO_PROGRESS/BLOCKED/
  // WAITING_AUTHORIZATION because a neighbour sat in that state. Authority, an
  // authority grant and a park all stay per project. Only campaign-wide STOPPED
  // above is global, because an operator Stop really is global.
  if (project.state === "NO_PROGRESS") {
    return {
      state: "NO_PROGRESS",
      liveness: "NO_PROGRESS",
      reasonId: "zaicode.director.reason.identicalFindings",
      reason: project.stop?.reason ?? undefined,
      activeWorker: false,
      activeModelRequest: false,
    };
  }
  if (project.state === "BLOCKED") {
    return {
      state: "FAILED",
      liveness: "FAILED",
      reasonId: "zaicode.director.reason.blocked",
      reason: project.stop?.reason ?? campaign.directorStopReason ?? undefined,
      activeWorker: false,
      activeModelRequest: false,
    };
  }
  if (project.state === "WAITING_AUTHORIZATION") {
    return {
      state: "WAITING_AUTHORIZATION",
      liveness: "WAITING",
      reasonId: "zaicode.director.reason.waitingAuthority",
      activeWorker: false,
      activeModelRequest: false,
    };
  }
  if (project.state === "WAITING_EXECUTOR") {
    return {
      state: "WAITING_EXECUTOR",
      liveness: "WAITING",
      reasonId: project.executorWait?.layerRel ? "zaicode.director.reason.waitingExecutorOn" : "zaicode.director.reason.executorWaitRecorded",
      reasonValues: project.executorWait?.layerRel ? { layer: project.executorWait.layerRel } : undefined,
      activeWorker: false,
      activeModelRequest: false,
    };
  }
  if (project.state === "CLEAN_VERIFIED" || project.state === "QUIESCENT") {
    return {
      state: "VERIFIED_CLEAN",
      liveness: "WAITING",
      reasonId: "zaicode.director.reason.convergedClean",
      activeWorker: false,
      activeModelRequest: false,
    };
  }

  const live = audit?.live;
  const auditTerminal = audit?.status === "complete" || audit?.status === "cancelled" || audit?.status === "blocked";

  if (live?.jobId && !auditTerminal && !isTerminalJobStatus(live.status, live.terminal)) {
    const normalized = normalizeStatus(live.status);
    if (WAITING_JOB_STATUSES.has(normalized)) {
      return {
        state: "AUDIT_QUEUED",
        liveness: disconnected ? "DISCONNECTED" : "WAITING",
        reasonId: "zaicode.director.reason.hostJobState",
        reasonValues: { job: live.jobId, status: live.status },
        activeWorker: false,
        activeModelRequest: false,
      };
    }

    const latestEvidenceMs = Math.max(
      live.heartbeatAt ?? 0,
      live.lastActivityAt ?? 0,
      live.startedAt ?? 0,
      streamEvidence?.latestEventMs ?? 0,
    );
    const hasFreshEvidence = latestEvidenceMs > 0 && freshEpoch(latestEvidenceMs, now);

    if (disconnected) {
      return {
        state: "DISCONNECTED",
        liveness: "DISCONNECTED",
        reasonId: "zaicode.director.reason.hostDisconnectedStale",
        reasonValues: { job: live.jobId },
        activeWorker: false,
        activeModelRequest: false,
      };
    }

    if (isActiveJobStatus(live.status, live.terminal) && hasFreshEvidence) {
      const activeTool = live.activeToolName ?? streamEvidence?.activeToolName ?? null;
      if (activeTool) {
        return {
          state: "TOOL_RUNNING",
          liveness: "CONFIRMED_ACTIVE",
          reasonId: "zaicode.director.reason.runningTool",
          reasonValues: { job: live.jobId, tool: activeTool },
          activeWorker: true,
          activeModelRequest: false,
        };
      }
      const providerInFlight = live.providerRequestInFlight === true || streamEvidence?.providerInFlight === true;
      if (providerInFlight) {
        return {
          state: "MODEL_REQUEST_RUNNING",
          liveness: "CONFIRMED_ACTIVE",
          reasonId: "zaicode.director.reason.providerInference",
          reasonValues: { job: live.jobId },
          activeWorker: true,
          activeModelRequest: true,
        };
      }
      if (live.providerSignal === "MODEL_OUTPUT_RECENT" || streamEvidence?.outputRecent) {
        return {
          state: "MODEL_OUTPUT_RECENT",
          liveness: "CONFIRMED_ACTIVE",
          reasonId: "zaicode.director.reason.modelOutputRecent",
          reasonValues: { job: live.jobId },
          activeWorker: true,
          activeModelRequest: false,
        };
      }
      if (live.providerSignal === "WAITING_PROVIDER" || streamEvidence?.waitingProvider) {
        return {
          state: "WAITING_PROVIDER",
          liveness: "WAITING",
          reasonId: "zaicode.director.reason.admittedAwaiting",
          reasonValues: { job: live.jobId },
          activeWorker: true,
          activeModelRequest: false,
        };
      }
      if (live.providerSignal === "TURN_ACTIVE" || streamEvidence?.turnActive) {
        return {
          state: "TURN_ACTIVE",
          liveness: "CONFIRMED_ACTIVE",
          reasonId: "zaicode.director.reason.turnActive",
          reasonValues: { job: live.jobId },
          activeWorker: true,
          activeModelRequest: false,
        };
      }
      if (live.providerSignal === "REQUEST_UNCONFIRMED") {
        return {
          state: "REQUEST_UNCONFIRMED",
          liveness: "WAITING",
          reasonId: "zaicode.director.reason.requestUnconfirmed",
          reasonValues: { job: live.jobId },
          activeWorker: true,
          activeModelRequest: false,
        };
      }
      return {
        state: "AUDIT_JOB_RUNNING",
        liveness: "CONFIRMED_ACTIVE",
        reasonId: "zaicode.director.reason.freshAuditJob",
        reasonValues: { job: live.jobId, status: live.status },
        activeWorker: true,
        activeModelRequest: false,
      };
    }

    return {
      state: "EXECUTION_UNCONFIRMED",
      liveness: "EXECUTION_UNCONFIRMED",
      reasonId: "zaicode.director.reason.heartbeatExpired",
      reasonValues: { job: live.jobId },
      activeWorker: false,
      activeModelRequest: false,
    };
  }

  if (disconnected && zaicodeAuditAutopilotIsLive(campaign)) {
    return {
      state: "DISCONNECTED",
      liveness: "DISCONNECTED",
      reasonId: "zaicode.director.reason.hostLost",
      activeWorker: false,
      activeModelRequest: false,
    };
  }
  // The lane's own workspace claim, never the aggregate's. A campaign rolled up
  // to BLOCKED by one parked sibling must not draw its healthy sibling as "not
  // supervised" (T-686 / F32).
  if (!zaicodeAuditAutopilotHoldsWorkspace(project.state)) {
    return {
      state: "CONFIGURED",
      liveness: "STOPPED",
      reasonId: "zaicode.director.reason.noLiveWorkspace",
      activeWorker: false,
      activeModelRequest: false,
    };
  }
  if (project.directorStopReason === "WAITING_FOR_AUDIT_SLOT") {
    return {
      state: "AUDIT_QUEUED",
      liveness: "WAITING",
      reasonId: "zaicode.director.reason.waitingAuditSlot",
      activeWorker: false,
      activeModelRequest: false,
    };
  }
  if (project.campaignId) {
    return {
      state: "AUDIT_QUEUED",
      liveness: "WAITING",
      reasonId: "zaicode.director.reason.openCampaignNoJob",
      activeWorker: false,
      activeModelRequest: false,
    };
  }
  return {
    state: "WATCHING",
    liveness: "WAITING",
    reasonId: "zaicode.director.reason.watchingNoJob",
    activeWorker: false,
    activeModelRequest: false,
  };
}

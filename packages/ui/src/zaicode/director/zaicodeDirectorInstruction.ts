/**
 * T-618 / T-619: operator interactions from the AI Director Live Console.
 *
 * Separates three distinct workflows (D6):
 *   A. Read-only Director status question (zero model calls, system-generated
 *      explanation strictly from authoritative Host snapshots/events).
 *   B. Direct Director model chat (invokes the selected Director model through
 *      the authorized Host-backed `askDirectorModel` route, budgeted & persisted).
 *   C. Explicit executor session instruction (`sendText` to a verified session
 *      in the target workspace with valid canonical provenance, D7).
 *
 * Never uses unrecognized provenance origins, never forges `origin: "real_user"`,
 * and normalizes Windows paths + `workspaceIdentity` to prevent cross-workspace leakage.
 */

import type {
  ZCodeSessionInfo,
  ZaicodeAuditAutopilotCampaign,
  ZaicodeAuditCampaign,
  ZaicodeDirectorChatResult,
  ZaicodeDirectorConversationItem,
  ZaicodeDirectorStreamEvent,
} from "@zcode/shared";
import { createCommandEnvelope } from "@/v4/commandFactory.js";
import type { DirectorLiveProjection } from "./zaicodeDirectorLiveProjection.js";

export interface DirectorInstructionTarget {
  workspacePath: string;
  workspaceIdentity?: string;
  sessionId: string;
}

export interface DirectorInstructionReceipt {
  commandId: string;
  status: string;
  reasonCode: string | null;
  accepted: boolean;
  /** Host ACK proves admission/rejection only, never downstream model execution. */
  deliveryStatus: "HOST_ADMITTED_QUEUED" | "HOST_DUPLICATE_RECONCILED" | "HOST_REJECTED";
  targetWorkspacePath: string;
  targetSessionId: string;
  provenanceSource: "operator_ingress";
  producerId: string;
}

export interface DirectorInstructionPorts {
  listSessions(params: {
    workspacePath: string;
    workspaceIdentity?: string;
    sessionIds?: string[];
    includeArchived?: boolean;
    limit?: number;
  }): Promise<ZCodeSessionInfo[]>;
  sendCommand(params: {
    workspacePath: string;
    workspaceIdentity?: string;
    envelope: ReturnType<typeof createCommandEnvelope>;
  }): Promise<{ status: string; reasonCode?: string | null; commandId?: string }>;
}

/**
 * Canonical workspace path normalization (Windows drive-case & separator safe)
 * so `V:\Repo\`, `v:/Repo`, and `V:/repo` resolve to the same workspace.
 */
export function normalizeDirectorWorkspacePath(pathValue: string | null | undefined): string {
  if (!pathValue) return "";
  const trimmed = pathValue.trim();
  if (!trimmed) return "";
  const slashes = trimmed.replace(/\\/g, "/").replace(/\/+$/, "");
  // Windows drive-letter or UNC paths are case-insensitive.
  if (/^[a-zA-Z]:\//.test(slashes) || /^[a-zA-Z]:$/.test(slashes) || slashes.startsWith("//")) {
    return slashes.toLowerCase();
  }
  return slashes;
}

/** True iff `session` belongs to the exact target workspace (identity first, normalized path fallback). */
export function sessionMatchesDirectorWorkspace(
  session: ZCodeSessionInfo,
  target: { workspacePath: string; workspaceIdentity?: string },
): boolean {
  const sessionIdentity = session.workspace?.workspaceIdentity?.trim();
  const targetIdentity = target.workspaceIdentity?.trim();
  if (targetIdentity && sessionIdentity) {
    return sessionIdentity === targetIdentity;
  }
  const normalizedTarget = normalizeDirectorWorkspacePath(target.workspacePath);
  const normalizedSession = normalizeDirectorWorkspacePath(session.workspace?.workspacePath);
  return Boolean(normalizedTarget) && normalizedSession === normalizedTarget;
}

export interface DirectorSessionChoiceOptions {
  workspaceIdentity?: string;
  includeArchived?: boolean;
}

/**
 * Only non-forked sessions belonging to the selected workspace may be offered
 * to the operator. Handles Windows path normalization, workspaceIdentity,
 * archived exclusion by default, and deduplication.
 */
export function directorSessionChoices(
  sessions: readonly ZCodeSessionInfo[],
  workspacePath: string,
  options: DirectorSessionChoiceOptions = {},
): ZCodeSessionInfo[] {
  const seen = new Set<string>();
  const matched: ZCodeSessionInfo[] = [];
  for (const session of sessions) {
    if (!session.sessionId || seen.has(session.sessionId)) continue;
    if (!sessionMatchesDirectorWorkspace(session, { workspacePath, workspaceIdentity: options.workspaceIdentity })) {
      continue;
    }
    if (!options.includeArchived && session.archivedAt) continue;
    // Side/forked child sessions must not silently steal primary executor target.
    if (session.parentSessionId) continue;
    seen.add(session.sessionId);
    matched.push(session);
  }
  return matched;
}

/**
 * Load workspace sessions including any explicit/MAIN session IDs that might
 * sit beyond the initial pagination window (R15).
 */
export async function resolveDirectorWorkspaceSessions(
  ports: Pick<DirectorInstructionPorts, "listSessions">,
  target: {
    workspacePath: string;
    workspaceIdentity?: string;
    knownSessionIds?: readonly string[];
    includeArchived?: boolean;
  },
): Promise<ZCodeSessionInfo[]> {
  const base = await ports.listSessions({
    workspacePath: target.workspacePath,
    ...(target.workspaceIdentity ? { workspaceIdentity: target.workspaceIdentity } : {}),
    includeArchived: target.includeArchived === true,
    limit: 200,
  });
  const missingKnown = (target.knownSessionIds ?? []).filter(
    (id) => Boolean(id) && !base.some((s) => s.sessionId === id),
  );
  if (missingKnown.length === 0) {
    return directorSessionChoices(base, target.workspacePath, {
      workspaceIdentity: target.workspaceIdentity,
      includeArchived: target.includeArchived,
    });
  }
  const extra = await ports
    .listSessions({
      workspacePath: target.workspacePath,
      ...(target.workspaceIdentity ? { workspaceIdentity: target.workspaceIdentity } : {}),
      sessionIds: missingKnown,
      includeArchived: true,
    })
    .catch(() => [] as ZCodeSessionInfo[]);
  return directorSessionChoices([...extra, ...base], target.workspacePath, {
    workspaceIdentity: target.workspaceIdentity,
    includeArchived: target.includeArchived,
  });
}

/**
 * Submit ONE explicit human operator instruction to a verified executor session.
 *
 * Provenance (D7): uses canonical `source: "operator_ingress"` + `producerId`
 * (NO unrecognized origin like `"director-live-console"` and NO forged wire
 * `origin: "real_user"`). Host `admittedInputProvenance()` derives authoritative
 * `origin: "real_user"` + `humanAuthored: true` from the operator ingress route.
 */
export async function sendDirectorInstruction(
  ports: DirectorInstructionPorts,
  target: DirectorInstructionTarget,
  text: string,
  options: { verifyTargetSession?: boolean } = {},
): Promise<DirectorInstructionReceipt> {
  const instruction = text.trim();
  if (!instruction) throw new Error("instruction must not be empty");
  if (!target.sessionId) throw new Error("a real target session must be selected");
  if (!target.workspacePath.trim()) throw new Error("a real target workspace must be selected");

  // Guard against stale or cross-workspace target selection before sending.
  if (options.verifyTargetSession !== false) {
    const verified = await ports.listSessions({
      workspacePath: target.workspacePath,
      ...(target.workspaceIdentity ? { workspaceIdentity: target.workspaceIdentity } : {}),
      sessionIds: [target.sessionId],
      includeArchived: true,
    });
    const match = verified.find(
      (session) =>
        session.sessionId === target.sessionId &&
        sessionMatchesDirectorWorkspace(session, {
          workspacePath: target.workspacePath,
          workspaceIdentity: target.workspaceIdentity,
        }),
    );
    if (!match) {
      throw new Error(
        `Target session ${target.sessionId} is stale or does not belong to workspace ${target.workspacePath}.`,
      );
    }
  }

  const producerId = "director-live-console-operator";
  const envelope = createCommandEnvelope({
    type: "sendText",
    sessionId: target.sessionId,
    payload: {
      text: instruction,
      heldQueueDisposition: "keepQueueAndSend",
      inputProvenance: {
        source: "operator_ingress",
        producerId,
      },
    },
  } as never);
  const ack = await ports.sendCommand({
    workspacePath: target.workspacePath,
    ...(target.workspaceIdentity ? { workspaceIdentity: target.workspaceIdentity } : {}),
    envelope,
  });
  const accepted = ack.status === "accepted" || ack.status === "duplicate";
  const deliveryStatus: DirectorInstructionReceipt["deliveryStatus"] =
    ack.status === "duplicate"
      ? "HOST_DUPLICATE_RECONCILED"
      : ack.status === "accepted"
        ? "HOST_ADMITTED_QUEUED"
        : "HOST_REJECTED";
  return {
    commandId: ack.commandId ?? envelope.commandId,
    status: ack.status,
    reasonCode: ack.reasonCode ?? null,
    accepted,
    deliveryStatus,
    targetWorkspacePath: target.workspacePath,
    targetSessionId: target.sessionId,
    provenanceSource: "operator_ingress",
    producerId,
  };
}

/**
 * Workflow A (D6 / R11): deterministic read-only status answer strictly from
 * authoritative Host snapshots & events. Makes zero model calls and clearly
 * identifies itself as a system status projection, never a model response.
 */
export interface DirectorStatusAnswer {
  source: "SYSTEM_READ_ONLY_EVIDENCE";
  question: string;
  answer: string;
  evidenceLines: string[];
  modelCalled: false;
}

export function answerDirectorStatusQuestion(
  question: string,
  context: {
    projection: DirectorLiveProjection;
    campaigns: readonly ZaicodeAuditAutopilotCampaign[];
    auditCampaigns: readonly ZaicodeAuditCampaign[];
    streamEvents?: readonly ZaicodeDirectorStreamEvent[];
    conversations?: readonly ZaicodeDirectorConversationItem[];
    workspaceKey?: string | null;
  },
): DirectorStatusAnswer {
  const q = question.trim();
  const { projection, campaigns, auditCampaigns, conversations = [] } = context;
  const lanes = context.workspaceKey
    ? projection.lanes.filter((lane) => lane.workspaceKey === context.workspaceKey)
    : projection.lanes;

  const lines: string[] = [];
  if (lanes.length === 0) {
    lines.push("No Director project lane is currently recorded in the Host snapshot.");
  } else {
    for (const lane of lanes) {
      const camp = campaigns.find((c) => c.autopilotId === lane.autopilotId);
      const proj = camp?.projects.find((p) => p.workspaceKey === lane.workspaceKey);
      const audit = lane.auditCampaignId
        ? auditCampaigns.find((a) => a.campaignId === lane.auditCampaignId)
        : undefined;
      const openFindings = proj?.findings.filter((f) => !f.resolved) ?? [];
      const conv = [...conversations]
        .reverse()
        .find((c) => c.workspaceKey === lane.workspaceKey && c.targetSessionId);
      lines.push(
        `${lane.projectName}: state=${lane.state} (liveness=${lane.liveness}), ` +
          `model=${lane.model ?? "unknown"}, wave=${lane.currentWave ?? "none"}, ` +
          `job=${lane.jobId ?? "none"} (${lane.jobStatus ?? "none"}), ` +
          `openFindings=${openFindings.length}, ` +
          `executorSession=${conv?.targetSessionId ?? lane.sessionId ?? "none"}, ` +
          `reason=${lane.reason}`,
      );
      if (openFindings.length > 0) {
        lines.push(
          `  findings: ${openFindings.map((f) => f.ticket).slice(0, 5).join("; ")}`,
        );
      }
      if (audit?.reconcileError) {
        lines.push(`  audit error: ${audit.reconcileError}`);
      }
    }
  }

  const lower = q.toLowerCase();
  let summary: string;
  if (/wait|block|stuck|why|почему|ждёт|блок/.test(lower)) {
    const waiting = lanes.filter(
      (l) =>
        l.liveness === "WAITING" ||
        l.liveness === "FAILED" ||
        l.liveness === "NO_PROGRESS" ||
        l.liveness === "EXECUTION_UNCONFIRMED" ||
        l.liveness === "DISCONNECTED",
    );
    summary =
      waiting.length > 0
        ? waiting.map((l) => `${l.projectName}: ${l.state} (${l.reason})`).join(" | ")
        : "No project lane is currently waiting or blocked in the Host snapshot.";
  } else if (/finding|defect|bug|ошибк|дефект|замечан/.test(lower)) {
    const allOpen = campaigns.flatMap((c) =>
      c.projects
        .filter((p) => !context.workspaceKey || p.workspaceKey === context.workspaceKey)
        .flatMap((p) => p.findings.filter((f) => !f.resolved).map((f) => `${p.projectName}: ${f.ticket}`)),
    );
    summary =
      allOpen.length > 0
        ? `${allOpen.length} open finding(s): ${allOpen.slice(0, 8).join("; ")}`
        : "0 open findings recorded in current Host campaign snapshots.";
  } else if (/executor|session|исполнит|сесси/.test(lower)) {
    const execLines = lanes.map((lane) => {
      const conv = [...conversations]
        .reverse()
        .find((c) => c.workspaceKey === lane.workspaceKey && c.targetSessionId);
      return `${lane.projectName}: session=${conv?.targetSessionId ?? lane.sessionId ?? "unassigned"} (${conv?.deliveryState ?? lane.state})`;
    });
    summary = execLines.length > 0 ? execLines.join(" | ") : "No executor session linked in current snapshot.";
  } else {
    summary =
      `Active model requests: ${projection.activeModelRequests}, active worker jobs: ${projection.activeWorkerJobs}, ` +
      `open iterations: ${projection.openIterations}, historical iterations: ${projection.historicalIterations}, ` +
      `waiting audits: ${projection.waitingAudits}, waiting executors: ${projection.waitingExecutors}, ` +
      `liveness: ${projection.liveness}.`;
  }

  return {
    source: "SYSTEM_READ_ONLY_EVIDENCE",
    question: q,
    answer: summary,
    evidenceLines: lines,
    modelCalled: false,
  };
}

/** Workflow B (D6 / R12): direct chat with the selected Director model via Host service. */
export async function sendDirectorModelChat(
  askDirectorModel: (request: {
    autopilotId: string;
    workspaceKey?: string | null;
    prompt: string;
    operationId: string;
    allowActions?: boolean;
  }) => Promise<ZaicodeDirectorChatResult>,
  input: {
    autopilotId: string;
    workspaceKey?: string | null;
    prompt: string;
    operationId?: string;
    allowActions?: boolean;
  },
): Promise<ZaicodeDirectorChatResult> {
  const prompt = input.prompt.trim();
  if (!prompt) throw new Error("question to Director model must not be empty");
  if (!input.autopilotId) throw new Error("a Director campaign must be selected");
  const operationId =
    input.operationId ?? `director-chat-${globalThis.crypto?.randomUUID?.() ?? Date.now()}`;
  return askDirectorModel({
    autopilotId: input.autopilotId,
    workspaceKey: input.workspaceKey ?? null,
    prompt,
    operationId,
    ...(input.allowActions !== undefined ? { allowActions: input.allowActions } : {}),
  });
}

/**
 * T-619: Live Console event stream, bounded durable history, correlated
 * conversations, Host-backed Director model chat, and Host reconnection
 * lifecycle contracts.
 */

export const ZAICODE_DIRECTOR_STREAM_EVENT_TYPES = [
  "MODEL_REQUEST_ADMITTED",
  "MODEL_REQUEST_STARTED",
  "MODEL_OUTPUT_AVAILABLE",
  "MODEL_REQUEST_COMPLETED",
  "MODEL_REQUEST_FAILED",
  "TURN_ACTIVE",
  "REQUEST_UNCONFIRMED",
  "TOOL_STARTED",
  "TOOL_OUTPUT_AVAILABLE",
  "TOOL_COMPLETED",
  "TOOL_FAILED",
  "AUDIT_WAVE_STARTED",
  "AUDIT_WAVE_COMPLETED",
  "FINDING_RECORDED",
  "AUDIT_COMPLETED",
  "HANDOFF_PERSISTED",
  "FEEDBACK_QUEUED",
  "FEEDBACK_DELIVERED",
  "FEEDBACK_REJECTED",
  "FEEDBACK_RETRY_SCHEDULED",
  "JOB_TERMINAL",
  "LAYER_CLOSED",
  "EXECUTOR_HAND_BACK",
  "EXECUTOR_STARTED",
  "EXECUTOR_MESSAGE",
  "EXECUTOR_REPLIED",
  "VERIFIED_REMEDIATION",
  "REAUDIT_STARTED",
  "SUPERVISORY_DECISION_RECORDED",
  "SUPERVISORY_ACTION_DISPATCHED",
] as const;

export type ZaicodeDirectorStreamEventType = (typeof ZAICODE_DIRECTOR_STREAM_EVENT_TYPES)[number];

/** Honest provider inference signal derived from real session protocol frames. */
export type ZaicodeDirectorProviderSignal =
  | "TURN_ACTIVE"
  | "MODEL_OUTPUT_RECENT"
  | "TOOL_RUNNING"
  | "WAITING_PROVIDER"
  | "REQUEST_UNCONFIRMED"
  | "IDLE";

export type ZaicodeDirectorStreamActor = "DIRECTOR" | "MODEL" | "TOOL" | "HOST" | "EXECUTOR" | "OPERATOR";

export interface ZaicodeDirectorStreamEvent {
  eventId: string;
  /** Durable monotonic sequence assigned per eventId; never renumbered across window shifts. */
  eventSequence: number;
  /** Deterministic replay cursor (`seq:<eventSequence>`). */
  cursor?: string;
  /** Origin stream before merge. */
  sourceStream?: "lifecycle" | "audit_wave" | "session_event";
  /** Source-local sequence number before merge. */
  sourceSequence?: number;
  timestamp: string;
  workspaceIdentity: string;
  directorCampaignId: string;
  auditCampaignId: string | null;
  jobId: string | null;
  sessionId?: string | null;
  modelIdentity: string | null;
  actor: ZaicodeDirectorStreamActor;
  eventType: ZaicodeDirectorStreamEventType;
  status: string;
  summary: string;
  artifactRef: string | null;
  /** Structured tool metadata (never extracted via regex from free-text evidence). */
  toolCallId?: string | null;
  toolName?: string | null;
  commandSummary?: string | null;
  startedAt?: string | null;
  completedAt?: string | null;
  exitStatus?: string | number | null;
  durationMs?: number | null;
  outputPreview?: string | null;
  /** True only when real provider streaming output arrived over the session protocol. */
  streaming?: boolean;
}

export const ZAICODE_DIRECTOR_HISTORY_CATEGORIES = [
  "ALL",
  "PROJECT",
  "MODEL",
  "TOOLS",
  "FEEDBACK",
  "ERRORS",
  "BLOCKERS",
  "VERIFICATION",
  "RESOURCE",
] as const;

export type ZaicodeDirectorHistoryCategory = (typeof ZAICODE_DIRECTOR_HISTORY_CATEGORIES)[number];

export interface ZaicodeDirectorHistoryFilters {
  workspaceKey?: string | null;
  category?: ZaicodeDirectorHistoryCategory | null;
  modelIdentity?: string | null;
  jobId?: string | null;
  errorsOnly?: boolean;
  blockersOnly?: boolean;
}

export interface ZaicodeDirectorHistoryQuery {
  campaignId?: string | null;
  /** Stable opaque cursor (`seq:<n>` or `idx:<n>`), null for first/latest page. */
  cursor?: string | null;
  /** Ordering: newest first by default; `"oldest"` starts at record 1. */
  order?: "newest" | "oldest";
  /** Optional 1-based page number when cursor is omitted. */
  page?: number;
  limit?: number;
  filters?: ZaicodeDirectorHistoryFilters;
}

export interface ZaicodeDirectorHistoryRecord {
  eventId: string;
  eventSequence: number;
  at: string;
  campaignId: string;
  workspaceKey: string;
  project: string;
  kind: string;
  state: string;
  stage: string | null;
  modelIdentity: string | null;
  jobId: string | null;
  evidence: readonly string[];
  ticketId: string | null;
  artifactRef: string | null;
}

export interface ZaicodeDirectorHistoryPage {
  entries: ZaicodeDirectorHistoryRecord[];
  total: number;
  page: number;
  pageSize: number;
  pageCount: number;
  cursor: string | null;
  nextCursor: string | null;
  prevCursor: string | null;
  hasMoreOlder: boolean;
  hasMoreNewer: boolean;
  source: "ndjson_durable";
}

export type ZaicodeDirectorConversationActor = "DIRECTOR" | "HOST" | "EXECUTOR" | "OPERATOR";

export interface ZaicodeDirectorConversationItem {
  id: string;
  at: string;
  actor: ZaicodeDirectorConversationActor;
  kind: string;
  directorCampaignId: string;
  auditCampaignId?: string | null;
  auditRunId: string | null;
  handoffArtifactId?: string | null;
  handoffDigest?: string | null;
  directorFeedbackId: string | null;
  hostCommandId: string | null;
  pendingInputId?: string | null;
  targetSessionId: string | null;
  modelInputCommitId?: string | null;
  executorTurnId: string | null;
  executorResponseId: string | null;
  goalGeneration?: string | null;
  sourceIdentity: string | null;
  workId: string | null;
  workspaceKey: string;
  workspacePath: string;
  modelIdentity: string | null;
  deliveryState: string | null;
  /**
   * T-620: `UNCONFIRMED` is the honest answer when a message looks like Director
   * feedback but no stable identity proves WHICH round it belongs to. It is
   * never promoted to a causal claim.
   */
  correlationStatus?: "AUTHORITATIVE" | "UNLINKED_RESPONSE" | "UNCONFIRMED";
  sessionAvailable: boolean;
  summary: string;
  body: string;
}

/** Structured finding carried verbatim from a verified Quick3 audit wave into a SAIHANDOFF. */
export interface ZaicodeDirectorHandoffFinding {
  id: string;
  waveId: string;
  ticket: string;
  severity: "P0" | "P1" | "P2" | "P3" | "UNSPECIFIED";
  title: string;
  evidence: string[];
  affectedFiles: string[];
  reproduction: string[];
  requiredFixes: string[];
  acceptanceTests: string[];
  classification?: string | null;
  investigationRequired?: string | null;
}

/** Authoritative typed delivery state for one SAIHANDOFF remediation package. */
export type ZaicodeDirectorHandoffDeliveryState =
  | "PREPARED"
  | "ADMITTED"
  | "QUEUED"
  | "REFUSED_RETRYABLE"
  | "REFUSED_TERMINAL"
  | "NO_SESSION"
  | "AMBIGUOUS_SESSION"
  | "AUTHORITY_BLOCKED"
  | "SOURCE_DRIFT"
  | "MODEL_INPUT_COMMITTED"
  | "EXECUTOR_TURN_STARTED"
  | "EXECUTOR_REPLIED";

/** Full 13-stage causal lifecycle for one Director SAIHANDOFF round. */
export type ZaicodeDirectorHandoffLifecycleStage =
  | "HANDOFF_CREATED"
  | "HANDOFF_VERIFIED"
  | "HANDOFF_PERSISTED"
  | "FEEDBACK_PREPARED"
  | "HOST_ADMISSION_PENDING"
  | "HOST_ADMITTED"
  | "FEEDBACK_QUEUED"
  | "MODEL_INPUT_COMMITTED"
  | "EXECUTOR_TURN_STARTED"
  | "EXECUTOR_REPLIED"
  | "REVIEW_PENDING"
  | "REAUDIT_STARTED"
  | "REAUDIT_COMPLETED";

/** Durable persisted SAIHANDOFF artifact stored beside the Director campaign. */
export interface ZaicodeDirectorHandoffArtifact {
  schemaVersion: 1;
  handoffId: string;
  sequenceNumber: number;
  directorCampaignId: string;
  auditCampaignId: string;
  auditRunId: string;
  workspaceKey: string;
  workspacePath: string;
  projectName: string;
  /** Frozen source identity actually audited; never overwritten on source drift. */
  sourceIdentity: string;
  observedDeliverySourceIdentity?: string | null;
  previousSourceIdentity: string | null;
  sourceDriftDetected: boolean;
  modelIdentity: string;
  policyVersion: string;
  policyFingerprint: string | null;
  goalIdentity: string;
  goalGeneration: string | null;
  originalGoal: string | null;
  previousHandoffId: string | null;
  previousExecutorReplyRef: string | null;
  previousExecutorReplySummary: string | null;
  combinedArtifactPath: string | null;
  combinedSha256: string;
  waveArtifacts: Record<string, { sha256: string; reportFile?: string | null }>;
  findings: ZaicodeDirectorHandoffFinding[];
  linkedWorkIds: string[];
  deliveryState: ZaicodeDirectorHandoffDeliveryState;
  deliveryReason?: string | null;
  lifecycleStage: ZaicodeDirectorHandoffLifecycleStage;
  targetSessionId: string | null;
  hostCommandId: string | null;
  pendingInputId: string | null;
  feedbackId: string | null;
  modelInputCommitId: string | null;
  executorTurnId: string | null;
  executorResponseId: string | null;
  executorResponseSummary?: string | null;
  reauditCampaignId: string | null;
  reauditOutcome: string | null;
  contentSha256: string;
  artifactPath: string | null;
  markdown: string;
  createdAt: string;
  updatedAt: string;
}

/** Durable pending retry state for a temporarily refused SAIHANDOFF delivery. */
export interface ZaicodeDirectorPendingFeedbackRetry {
  handoffId: string;
  deliveryKey: string;
  auditCampaignId: string;
  auditRunId: string;
  auditedSourceIdentity: string;
  attempts: number;
  lastError: string;
  lastState: ZaicodeDirectorHandoffDeliveryState;
  lastAttemptAt: string;
  nextRetryAt: string | null;
  disabled: boolean;
}

export type ZaicodeDirectorChatActionKind =
  | "DISPATCH_EXECUTOR_INSTRUCTION"
  | "REQUEST_PROJECT_AUDIT"
  | "SET_PROJECT_GOAL"
  | "PAUSE_CAMPAIGN"
  | "RESUME_CAMPAIGN";

export interface ZaicodeDirectorChatActionReceipt {
  kind: ZaicodeDirectorChatActionKind;
  workspaceKey: string | null;
  accepted: boolean;
  reason: string;
  targetSessionId?: string | null;
  commandId?: string | null;
}

export interface ZaicodeDirectorChatRequest {
  autopilotId: string;
  workspaceKey?: string | null;
  prompt: string;
  operationId: string;
  /** When true, allows validated Host execution of explicit operator directives parsed from Director reply. */
  allowActions?: boolean;
}

export interface ZaicodeDirectorChatResult {
  ok: boolean;
  operationId: string;
  autopilotId: string;
  workspaceKey: string | null;
  modelIdentity: string | null;
  text: string | null;
  error: string | null;
  at: string;
  budgetRemaining: number | null;
  persistedEventId: string | null;
  executedActions?: ZaicodeDirectorChatActionReceipt[];
}

export type ZaicodeDirectorHostLifecycleState =
  | "HOST_ATTACHED"
  | "HOST_DISCONNECTED"
  | "RECONNECTING"
  | "HOST_REATTACHED"
  | "SNAPSHOT_RESTORED"
  | "EVENT_REPLAY_COMPLETE";

/**
 * T-620: the project a caller was looking at when it asked for the Live
 * Console. The console selects this canonical workspace identity instead of
 * guessing from the focused window; both fields are the identity the sidebar
 * row itself uses, never a shortened label.
 */
export interface ZaicodeDirectorSelection {
  workspaceKey: string | null;
  workspacePath: string | null;
  /** Monotonic request id, so a repeated click on the same project re-selects. */
  requestId: number;
}

export interface ZaicodeDirectorHostStatusPayload {
  state: ZaicodeDirectorHostLifecycleState;
  hostId: string | null;
  hostPid: number | null;
  windowId: number | null;
  workspaceLabel: string | null;
  focusedHostId?: string | null;
  focusedWorkspaceLabel?: string | null;
  generation: number;
  reconnectCount?: number;
  reason?: string | null;
  at: string;
}

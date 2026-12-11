/**
 * T-748 / T-752 / MODE2-40 §8-§9: durable original-to-replacement lineage for
 * confirmed-missing sessions.
 *
 * - One confirmed-missing incident mints at most ONE replacement conversation.
 * - Repeatedly selecting a confirmed-missing session navigates to its existing
 *   replacement conversation when one exists, or opens a usable draft in the
 *   same project when no message has been sent yet — never traps the operator
 *   on a dead idle pane.
 * - Reconciles active Director executor bindings when a replacement session is
 *   created, without ever resuming a STOPPED/PAUSED goal or fabricating history.
 * - Never authorises deleting or retiring the original record.
 */

const STORAGE_KEY = "zaicode.sessionFreshChatFallback.v1";
const PENDING_STORAGE_KEY = "zaicode.sessionFreshChatPending.v1";
const MAX_CLAIMS = 200;

export interface ZaicodeSessionFallbackClaim {
  sessionId: string;
  /**
   * Explicit recovery-incident identity. A replacement may bind to this claim
   * only when the draft creation carries the SAME id; belonging to the same
   * workspace can never select an unrelated newly created conversation.
   */
  incidentId: string;
  /** Last-seen metadata watermark; null = unknown incident version. */
  observedUpdatedAt: number | null;
  workspacePath: string;
  workspaceIdentity?: string | null;
  /** When the replacement draft was opened. */
  replacedAt: number;
  /** Bound replacement conversation id once created, or null while still a draft. */
  replacementSessionId?: string | null;
  /** When the replacement conversation id was bound to this incident. */
  linkedAt?: number | null;
  /** Surviving SAIPEN context observed at fallback time (metadata only). */
  saipenPhase?: string | null;
  saipenTicket?: string | null;
  reason: "confirmed_missing";
}

export interface PendingSessionFallbackRecord {
  claimKey: string;
  incidentId: string;
  originalSessionId: string;
  observedUpdatedAt: number | null;
  workspacePath: string;
  workspaceIdentity: string | null;
  createdAt: number;
  saipenPhase: string | null;
  saipenTicket: string | null;
}

type ClaimMap = Record<string, ZaicodeSessionFallbackClaim>;
type PendingMap = Record<string, PendingSessionFallbackRecord>;

function workspaceKeyOf(workspacePath: string, workspaceIdentity?: string | null): string {
  const identity = workspaceIdentity?.trim();
  if (identity) return identity.toLowerCase();
  return workspacePath.trim().replace(/\\/g, "/").replace(/\/+$/g, "").toLowerCase();
}

function readJsonMap<T>(storageKey: string): Record<string, T> {
  if (typeof globalThis.localStorage === "undefined") return {};
  try {
    const raw = globalThis.localStorage.getItem(storageKey);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    return parsed as Record<string, T>;
  } catch {
    return {};
  }
}

function writeJsonMap(storageKey: string, map: Record<string, unknown>): void {
  if (typeof globalThis.localStorage === "undefined") return;
  try {
    globalThis.localStorage.setItem(storageKey, JSON.stringify(map));
  } catch {
    // A blocked quota must not become a replacement loop: the in-memory claim
    // still guards this renderer session.
  }
}

function readMap(): ClaimMap {
  return readJsonMap<ZaicodeSessionFallbackClaim>(STORAGE_KEY);
}

function writeMap(map: ClaimMap): void {
  writeJsonMap(STORAGE_KEY, map);
}

function readPendingMap(): PendingMap {
  return readJsonMap<PendingSessionFallbackRecord>(PENDING_STORAGE_KEY);
}

function writePendingMap(map: PendingMap): void {
  writeJsonMap(PENDING_STORAGE_KEY, map);
}

export function sessionFreshChatClaimKey(
  sessionId: string,
  observedUpdatedAt: number | null | undefined,
): string {
  return `${sessionId}:${observedUpdatedAt ?? "unknown"}`;
}

export interface ClaimSessionFallbackResult {
  claimed: boolean;
  /** The exact incident this call owns or observed. */
  incidentId: string;
  prior?: ZaicodeSessionFallbackClaim;
}

function armPendingFallback(
  claimKey: string,
  claim: ZaicodeSessionFallbackClaim,
  now: number,
): void {
  if (!claim.incidentId) return;
  const pending = readPendingMap();
  // Keyed by incident, not workspace: two confirmed-missing sessions in the same
  // project are two independent recovery incidents and must not overwrite each
  // other's pending replacement draft.
  pending[claim.incidentId] = {
    claimKey,
    incidentId: claim.incidentId,
    originalSessionId: claim.sessionId,
    observedUpdatedAt: claim.observedUpdatedAt,
    workspacePath: claim.workspacePath,
    workspaceIdentity: claim.workspaceIdentity ?? null,
    createdAt: now,
    saipenPhase: claim.saipenPhase ?? null,
    saipenTicket: claim.saipenTicket ?? null,
  };
  writePendingMap(pending);
}

function newIncidentId(): string {
  const cryptoApi = globalThis.crypto as { randomUUID?: () => string } | undefined;
  if (cryptoApi?.randomUUID) return cryptoApi.randomUUID();
  return `inc-${Date.now()}-${Math.random().toString(36).slice(2, 12)}`;
}

/** A claim written before incident ids existed is not allowed to bind untargeted. */
function withIncidentId(claim: ZaicodeSessionFallbackClaim): ZaicodeSessionFallbackClaim {
  return claim.incidentId ? claim : { ...claim, incidentId: newIncidentId() };
}

/**
 * Atomically claim the single automatic replacement for this incident.
 * Returns `{claimed:false, prior}` when a replacement already exists.
 */
export function claimZaicodeSessionFreshChat(input: {
  sessionId: string;
  workspacePath: string;
  workspaceIdentity?: string | null;
  observedUpdatedAt?: number | null;
  saipenPhase?: string | null;
  saipenTicket?: string | null;
  now?: number;
}): ClaimSessionFallbackResult {
  const key = sessionFreshChatClaimKey(input.sessionId, input.observedUpdatedAt ?? null);
  const map = readMap();
  const prior = map[key];
  if (prior) {
    const normalized = withIncidentId(prior);
    if (normalized !== prior) {
      map[key] = normalized;
      writeMap(map);
      armPendingFallback(key, normalized, prior.replacedAt);
    }
    return { claimed: false, incidentId: normalized.incidentId, prior: normalized };
  }
  const entries = Object.entries(map);
  if (entries.length >= MAX_CLAIMS) {
    entries.sort((a, b) => a[1].replacedAt - b[1].replacedAt);
    for (const [staleKey] of entries.slice(0, entries.length - MAX_CLAIMS + 1)) {
      delete map[staleKey];
    }
  }
  const now = input.now ?? Date.now();
  const created: ZaicodeSessionFallbackClaim = {
    sessionId: input.sessionId,
    incidentId: newIncidentId(),
    observedUpdatedAt: input.observedUpdatedAt ?? null,
    workspacePath: input.workspacePath,
    ...(input.workspaceIdentity !== undefined
      ? { workspaceIdentity: input.workspaceIdentity }
      : {}),
    replacedAt: now,
    replacementSessionId: null,
    linkedAt: null,
    ...(input.saipenPhase !== undefined ? { saipenPhase: input.saipenPhase } : {}),
    ...(input.saipenTicket !== undefined ? { saipenTicket: input.saipenTicket } : {}),
    reason: "confirmed_missing",
  };
  map[key] = created;
  writeMap(map);
  armPendingFallback(key, created, now);
  return { claimed: true, incidentId: created.incidentId };
}

export type SessionFallbackNavigationResolution =
  | {
      action: "open_draft";
      claimed: boolean;
      /** The exact incident this draft belongs to; the created session binds only to it. */
      incidentId: string;
      prior?: ZaicodeSessionFallbackClaim;
      replacementSessionId: null;
    }
  | {
      action: "open_replacement";
      claimed: false;
      prior: ZaicodeSessionFallbackClaim;
      replacementSessionId: string;
    };

/**
 * T-752 / MODE2-40 §8: decide where selecting a confirmed-missing session must
 * navigate so the operator is NEVER stranded on an idle dead-end pane and NEVER
 * gets duplicate replacement conversations.
 */
export function resolveZaicodeSessionFallbackNavigation(input: {
  sessionId: string;
  workspacePath: string;
  workspaceIdentity?: string | null;
  observedUpdatedAt?: number | null;
  saipenPhase?: string | null;
  saipenTicket?: string | null;
  /** Known live/persisted session ids for this project when available. */
  existingSessionIds?: ReadonlySet<string> | null;
  now?: number;
}): SessionFallbackNavigationResolution {
  const now = input.now ?? Date.now();
  const claim = claimZaicodeSessionFreshChat({
    sessionId: input.sessionId,
    workspacePath: input.workspacePath,
    workspaceIdentity: input.workspaceIdentity,
    observedUpdatedAt: input.observedUpdatedAt,
    saipenPhase: input.saipenPhase,
    saipenTicket: input.saipenTicket,
    now,
  });
  if (claim.claimed) {
    return {
      action: "open_draft",
      claimed: true,
      incidentId: claim.incidentId,
      replacementSessionId: null,
    };
  }
  const prior = claim.prior;
  const candidate = prior?.replacementSessionId?.trim() || null;
  const candidateStillUsable =
    Boolean(candidate) &&
    candidate !== input.sessionId &&
    (input.existingSessionIds == null || input.existingSessionIds.has(candidate!));
  if (prior && candidate && candidateStillUsable) {
    return {
      action: "open_replacement",
      claimed: false,
      prior,
      replacementSessionId: candidate,
    };
  }
  // No persisted replacement exists yet (or the earlier replacement was itself
  // removed): re-arm pending lineage so the next created session binds to this
  // incident, and navigate to a usable draft without minting a duplicate chat.
  const key = sessionFreshChatClaimKey(input.sessionId, input.observedUpdatedAt ?? null);
  if (prior) {
    if (prior.replacementSessionId) {
      const map = readMap();
      if (map[key]) {
        map[key] = { ...map[key]!, replacementSessionId: null, linkedAt: null };
        writeMap(map);
      }
    }
    armPendingFallback(key, { ...prior, replacementSessionId: null }, now);
  }
  return {
    action: "open_draft",
    claimed: false,
    incidentId: prior?.incidentId ?? claim.incidentId,
    ...(prior ? { prior } : {}),
    replacementSessionId: null,
  };
}

/**
 * Bind a newly created session id to the pending confirmed-missing fallback in
 * this project, establishing durable original -> replacement lineage.
 */
export function bindZaicodeSessionReplacement(input: {
  workspacePath: string;
  workspaceIdentity?: string | null;
  /** The incident the draft was created for; workspace membership is not enough. */
  incidentId: string;
  replacementSessionId: string;
  now?: number;
}): ZaicodeSessionFallbackClaim | null {
  const replacementId = input.replacementSessionId?.trim();
  const incidentId = input.incidentId?.trim();
  if (!replacementId || !incidentId) return null;
  const wsKey = workspaceKeyOf(input.workspacePath, input.workspaceIdentity);
  if (!wsKey) return null;
  const pending = readPendingMap();
  const entry = pending[incidentId];
  if (!entry || entry.originalSessionId === replacementId) return null;
  const entryWorkspaceKey = workspaceKeyOf(entry.workspacePath, entry.workspaceIdentity);
  if (entryWorkspaceKey !== wsKey) return null;
  if (entry.incidentId !== incidentId) {
    // A session created for another draft (or with no incident at all) never
    // inherits this incident's replacement lineage.
    return null;
  }

  const map = readMap();
  const claim = map[entry.claimKey];
  const now = input.now ?? Date.now();
  const updated: ZaicodeSessionFallbackClaim = claim
    ? {
        ...claim,
        replacementSessionId: replacementId,
        linkedAt: now,
      }
    : {
        sessionId: entry.originalSessionId,
        incidentId: entry.incidentId,
        observedUpdatedAt: entry.observedUpdatedAt,
        workspacePath: entry.workspacePath,
        workspaceIdentity: entry.workspaceIdentity,
        replacedAt: entry.createdAt,
        replacementSessionId: replacementId,
        linkedAt: now,
        saipenPhase: entry.saipenPhase,
        saipenTicket: entry.saipenTicket,
        reason: "confirmed_missing",
      };
  map[entry.claimKey] = updated;
  writeMap(map);
  delete pending[incidentId];
  writePendingMap(pending);
  return updated;
}

/**
 * Look up the newest bound replacement lineage for a confirmed-missing session
 * in the same project (used for instant sidebar/navigation redirection).
 */
export function findZaicodeSessionReplacement(input: {
  sessionId: string;
  workspacePath?: string | null;
  workspaceIdentity?: string | null;
  observedUpdatedAt?: number | null;
}): ZaicodeSessionFallbackClaim | null {
  const sid = input.sessionId?.trim();
  if (!sid) return null;
  const map = readMap();
  if (input.observedUpdatedAt !== undefined) {
    const exact = map[sessionFreshChatClaimKey(sid, input.observedUpdatedAt)];
    if (exact?.replacementSessionId && exact.replacementSessionId !== sid) return exact;
  }
  const targetWsKey =
    input.workspacePath || input.workspaceIdentity
      ? workspaceKeyOf(input.workspacePath ?? "", input.workspaceIdentity)
      : null;
  let newest: ZaicodeSessionFallbackClaim | null = null;
  for (const claim of Object.values(map)) {
    if (claim.sessionId !== sid) continue;
    if (!claim.replacementSessionId || claim.replacementSessionId === sid) continue;
    if (targetWsKey) {
      const claimWsKey = workspaceKeyOf(claim.workspacePath, claim.workspaceIdentity);
      if (claimWsKey && claimWsKey !== targetWsKey) continue;
    }
    if (!newest || (claim.linkedAt ?? claim.replacedAt) > (newest.linkedAt ?? newest.replacedAt)) {
      newest = claim;
    }
  }
  return newest;
}

/** Minimal Director service subset needed to reconcile executor ownership on fallback. */
export interface DirectorSessionReconcileService {
  list(): Promise<
    ReadonlyArray<{
      autopilotId: string;
      state: string;
      directorConfig?: { enabled?: boolean } | null;
      missionPolicy?: { revokedAt?: string | null } | null;
      projects: ReadonlyArray<{
        workspaceKey: string;
        workspacePath: string;
        state?: string | null;
        autopilotEnabled?: boolean;
        lastExecutorSessionId?: string | null;
      }>;
    }>
  >;
  reconcileExecutorSession?: (input: {
    autopilotId: string;
    workspaceKey: string;
    candidateSessionId: string;
    reason:
      | "initial_bind"
      | "session_replaced"
      | "session_compacted"
      | "operator_selected"
      | "new_task";
    priorSessionInactive?: boolean;
    at?: string;
  }) => Promise<{ bound: boolean }>;
}

/**
 * T-752 / MODE2-40 §9: reconcile active Director executor binding when a
 * confirmed-missing session is replaced by a fresh conversation.
 *
 * Safety invariants:
 * - Never resumes a STOPPED, PAUSED or revoked campaign/project.
 * - Never hijacks a project already bound to a different live session.
 * - Never fabricates missing historical messages.
 */
export async function reconcileDirectorAfterSessionReplacement(input: {
  autopilots: DirectorSessionReconcileService | null | undefined;
  workspacePath: string;
  workspaceIdentity?: string | null;
  originalSessionId: string;
  replacementSessionId: string;
  at?: string;
}): Promise<{ reconciledCampaignIds: string[] }> {
  const reconciledCampaignIds: string[] = [];
  if (!input.autopilots?.reconcileExecutorSession) return { reconciledCampaignIds };
  const targetWsKey = workspaceKeyOf(input.workspacePath, input.workspaceIdentity);
  const at = input.at ?? new Date().toISOString();
  let campaigns;
  try {
    campaigns = await input.autopilots.list();
  } catch {
    return { reconciledCampaignIds };
  }
  for (const campaign of campaigns) {
    if (!campaign.directorConfig?.enabled) continue;
    if (
      campaign.state === "STOPPED" ||
      campaign.state === "PAUSED" ||
      campaign.missionPolicy?.revokedAt
    ) {
      continue;
    }
    const project = campaign.projects.find((entry) => {
      if (input.workspaceIdentity && entry.workspaceKey === input.workspaceIdentity) return true;
      return (
        workspaceKeyOf(entry.workspacePath, entry.workspaceKey) === targetWsKey ||
        workspaceKeyOf(entry.workspacePath) === workspaceKeyOf(input.workspacePath)
      );
    });
    if (!project) continue;
    const projectState = project.state ?? campaign.state;
    if (
      projectState === "STOPPED" ||
      projectState === "PAUSED" ||
      project.autopilotEnabled === false
    ) {
      continue;
    }
    // Only rebind when unbound or bound to the confirmed-missing original session.
    if (
      project.lastExecutorSessionId &&
      project.lastExecutorSessionId !== input.originalSessionId
    ) {
      continue;
    }
    try {
      const res = await input.autopilots.reconcileExecutorSession({
        autopilotId: campaign.autopilotId,
        workspaceKey: project.workspaceKey,
        candidateSessionId: input.replacementSessionId,
        reason: "session_replaced",
        priorSessionInactive: true,
        at,
      });
      if (res.bound) reconciledCampaignIds.push(campaign.autopilotId);
    } catch {
      // Non-fatal: replacement conversation stays usable even if Director is unavailable.
    }
  }
  return { reconciledCampaignIds };
}

export function readZaicodeSessionFreshChatClaims(): ClaimMap {
  return readMap();
}

export function clearAllZaicodeSessionFreshChatClaims(): void {
  writeMap({});
  writePendingMap({});
}

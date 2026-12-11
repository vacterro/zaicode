/**
 * T-612: canonical executor session resolution for Director feedback.
 *
 * The resolver is pure and Host-owned: the caller supplies the session and Work
 * facts it can prove, and this module picks one target or refuses. It never
 * ranks by time, array position, project name, or an unchecked path. A missing
 * or ambiguous owner is a typed refusal, never a guessed conversation.
 */

import { resolveWorkspaceKey } from "@zcode/shared";

export const DIRECTOR_SESSION_RESOLUTION_STATUSES = [
  "RESOLVED",
  "CREATE_ELIGIBLE",
  "NOT_FOUND",
  "AMBIGUOUS",
  "INACTIVE",
  "WRONG_WORKSPACE",
  "AUTHORITY_BLOCKED",
] as const;

export type DirectorSessionResolutionStatus = (typeof DIRECTOR_SESSION_RESOLUTION_STATUSES)[number];

export interface DirectorSessionResolutionInput {
  workspaceKey: string;
  workspacePath: string;
  workspaceIdentity?: string;
  /** The user's explicit project target, when one exists. */
  explicitSessionId?: string | null;
  /** Work/SAIPEN ticket this finding belongs to. */
  relatedWorkId?: string | null;
  /** Goal generation the audit was frozen against, when known. */
  goalGeneration?: string | null;
  sourceIdentity?: string | null;
  authorityGranted: boolean;
  sessions: readonly DirectorSessionCandidate[];
  jobs: readonly DirectorWorkCandidate[];
}

export interface DirectorSessionCandidate {
  sessionId: string;
  workspaceKey: string;
  workspacePath: string;
  workspaceIdentity?: string;
  parentSessionId?: string | null;
  sessionKind: string;
  status: string;
  archivedAt?: string | null;
  goal?: {
    targetId: string;
    objective: string;
    status: string;
  } | null;
  sourceIdentity?: string | null;
}

export interface DirectorWorkCandidate {
  jobId: string;
  workspaceKey: string;
  workspacePath: string;
  workspaceIdentity?: string;
  sessionId?: string | null;
  agentId: string;
  status: string;
  workId?: string | null;
}

interface ResolvedBase {
  workspaceIdentity: string;
  sessionId: string;
  executorIdentity: string;
  goalGeneration: string | null;
  relatedWorkId: string | null;
  resolutionSource: "explicit_target" | "work_executor_session" | "goal_work_association";
}

export type DirectorSessionResolution =
  | ({ status: "RESOLVED" } & ResolvedBase)
  | { status: "CREATE_ELIGIBLE"; reason: string; workspaceIdentity: string }
  | { status: Exclude<DirectorSessionResolutionStatus, "RESOLVED" | "CREATE_ELIGIBLE">; reason: string };

const ELIGIBLE_KINDS = new Set(["interactive"]);
const INACTIVE_STATUSES = new Set(["completed", "error", "paused"]);
const OPEN_JOB_STATUSES = new Set(["queued", "ready", "running", "waiting", "blocked"]);

function sameWorkspace(
  candidate: {
    workspaceKey: string;
    workspacePath: string;
    workspaceIdentity?: string;
  },
  input: Pick<DirectorSessionResolutionInput, "workspaceKey" | "workspacePath" | "workspaceIdentity">,
): boolean {
  // Remote identity, when present on both sides, is the only safe discriminator.
  // Otherwise the canonical key must be the recorded workspace key or path.
  if (input.workspaceIdentity && candidate.workspaceIdentity) {
    return candidate.workspaceIdentity === input.workspaceIdentity;
  }
  return (
    candidate.workspaceKey === input.workspaceKey ||
    candidate.workspaceKey === input.workspacePath ||
    candidate.workspacePath === input.workspacePath
  );
}

function eligibleSession(session: DirectorSessionCandidate): boolean {
  return (
    ELIGIBLE_KINDS.has(session.sessionKind) &&
    !session.parentSessionId &&
    !session.archivedAt &&
    !INACTIVE_STATUSES.has(session.status)
  );
}

function refusal(status: DirectorSessionResolutionStatus, reason: string): DirectorSessionResolution {
  return { status: status as Exclude<DirectorSessionResolutionStatus, "RESOLVED" | "CREATE_ELIGIBLE">, reason };
}

/**
 * Resolve one executor session. Priority: explicit user target, Work's admitted
 * executor, then a goal-bearing session tied to the Work. Nothing else qualifies.
 */
export function resolveDirectorSession(
  input: DirectorSessionResolutionInput,
): DirectorSessionResolution {
  const identity = resolveWorkspaceKey({
    workspacePath: input.workspacePath,
    workspaceIdentity: input.workspaceIdentity,
  });
  if (identity !== input.workspaceKey) {
    return refusal(
      "WRONG_WORKSPACE",
      `workspace identity ${identity} does not match campaign workspace ${input.workspaceKey}`,
    );
  }
  const inWorkspace = input.sessions.filter((session) => sameWorkspace(session, input));
  const explicit = input.explicitSessionId
    ? input.sessions.find((session) => session.sessionId === input.explicitSessionId)
    : undefined;
  if (explicit && !sameWorkspace(explicit, input)) {
    return refusal("WRONG_WORKSPACE", "explicit target session belongs to another workspace");
  }
  const eligible = inWorkspace.filter(eligibleSession);
  const jobs = input.jobs.filter((job) => sameWorkspace(job, input));
  const workJobs = input.relatedWorkId
    ? jobs.filter((job) => job.workId === input.relatedWorkId || job.jobId === input.relatedWorkId)
    : jobs.filter((job) => OPEN_JOB_STATUSES.has(job.status));
  const workSessions = workJobs
    .filter((job) => job.sessionId && OPEN_JOB_STATUSES.has(job.status))
    .map((job) => ({
      job,
      session: eligible.find((session) => session.sessionId === job.sessionId),
    }))
    .filter((entry): entry is { job: DirectorWorkCandidate; session: DirectorSessionCandidate } =>
      Boolean(entry.session),
    );
  const staleSource = [explicit, ...workSessions.map((entry) => entry.session)].find(
    (session): session is DirectorSessionCandidate =>
      Boolean(
        session?.sourceIdentity &&
          input.sourceIdentity &&
          session.sourceIdentity !== input.sourceIdentity,
      ),
  );
  if (staleSource) {
    return refusal("INACTIVE", "candidate session is bound to a different source generation");
  }

  if (input.explicitSessionId) {
    const session = eligible.find((entry) => entry.sessionId === input.explicitSessionId);
    if (!session) {
      const found = inWorkspace.find((entry) => entry.sessionId === input.explicitSessionId);
      return refusal(
        found ? "INACTIVE" : "NOT_FOUND",
        found
          ? "explicit target session is inactive, archived, or not a working session"
          : "explicit target session was not found in this workspace",
      );
    }
    const job = workSessions.find((entry) => entry.session.sessionId === session.sessionId)?.job;
    if (!input.authorityGranted) {
      return refusal("AUTHORITY_BLOCKED", "no verified authority for the audited Work");
    }
    // T-612 / SAIHANDOFF-25 §8: an explicit target is its own provenance. The
    // Host supplies it either as the operator's chosen project target or as
    // the session the campaign bound through admission (EXECUTOR_HAND_BACK via
    // reconcileExecutorSession), so a Work agent identity exists only for
    // Work-linked sessions and must not gate operator-driven ones: demanding
    // it here would refuse every legitimately bound executor session.
    return {
      status: "RESOLVED",
      workspaceIdentity: identity,
      sessionId: session.sessionId,
      executorIdentity: job?.agentId ?? session.sessionId,
      goalGeneration: session.goal?.targetId ?? input.goalGeneration ?? null,
      relatedWorkId: input.relatedWorkId ?? job?.workId ?? job?.jobId ?? null,
      resolutionSource: "explicit_target",
    };
  }

  if (!input.authorityGranted) {
    return refusal("AUTHORITY_BLOCKED", "no verified authority for the audited Work");
  }

  if (workSessions.length === 1) {
    const { job, session } = workSessions[0]!;
    return {
      status: "RESOLVED",
      workspaceIdentity: identity,
      sessionId: session.sessionId,
      executorIdentity: job.agentId,
      goalGeneration: session.goal?.targetId ?? input.goalGeneration ?? null,
      relatedWorkId: input.relatedWorkId ?? job.workId ?? job.jobId,
      resolutionSource: "work_executor_session",
    };
  }
  if (workSessions.length > 1) {
    const distinct = new Set(workSessions.map((entry) => entry.session.sessionId));
    if (distinct.size > 1) {
      return refusal("AMBIGUOUS", "more than one Work executor session matches this finding");
    }
  }

  const goalMatches = eligible.filter(
    (session) =>
      session.goal?.status === "active" &&
      input.relatedWorkId &&
      session.goal.objective.includes(input.relatedWorkId),
  );
  if (goalMatches.length === 1) {
    const session = goalMatches[0]!;
    const job = workSessions.find((entry) => entry.session.sessionId === session.sessionId)?.job;
    if (job?.agentId) {
      return {
        status: "RESOLVED",
        workspaceIdentity: identity,
        sessionId: session.sessionId,
        executorIdentity: job.agentId,
        goalGeneration: session.goal!.targetId,
        relatedWorkId: input.relatedWorkId ?? null,
        resolutionSource: "goal_work_association",
      };
    }
  }
  if (goalMatches.length > 1) {
    return refusal("AMBIGUOUS", "more than one active goal session references this Work");
  }

  if (eligible.length === 0) {
    return {
      status: "CREATE_ELIGIBLE",
      reason: "no admissible working session in this workspace",
      workspaceIdentity: identity,
    };
  }
  return refusal(
    "NOT_FOUND",
    "no session is provably associated with this Work, goal, and executor owner",
  );
}

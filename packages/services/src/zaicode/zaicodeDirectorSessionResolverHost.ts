/**
 * T-612: Host adapter for canonical executor session resolution.
 *
 * Reads the CLI session store, task index and job queue through their existing
 * public service ports, then delegates every decision to the pure resolver.
 * It never creates a session by itself; CREATE_ELIGIBLE is returned to the
 * caller, which may use the Host's normal session creation API with a goal.
 */

import { realpath, stat } from "node:fs/promises";
import { isAbsolute, normalize } from "node:path";
import type { AppSettings, ZaicodeDirectorOneshotRecord } from "@zcode/shared";
import { isDirectorAuditSession, isZaicodeAuditJob } from "@zcode/shared";
import type { IZCodeAgentService } from "../zcode-agent/zcodeAgent.js";
import type { ZaicodeAuditAutopilotDeps } from "./zaicodeAuditAutopilotPorts.js";
import type { IZaicodeJobService } from "./zaicodeJobs.js";
import {
  resolveDirectorSession,
  type DirectorSessionResolution,
  type DirectorSessionResolutionInput,
} from "./zaicodeDirectorSessionResolution.js";

export interface DirectorSessionResolverDeps {
  agentService: Pick<IZCodeAgentService, "listSessions">;
  jobs: Pick<IZaicodeJobService, "list">;
  /** Fix job of the audited campaign, read from the Host's audit model. */
  fixJobId?: (campaignId: string) => string | null | undefined | Promise<string | null | undefined>;
  /** User's explicit per-project target, supplied by the Host, not localStorage. */
  explicitSessionId?: (workspaceKey: string) => string | null | undefined;
}

function canonicalPathKey(path: string): string {
  const resolved = normalize(path);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

export async function readDirectorOneshotBoundary(
  record: ZaicodeDirectorOneshotRecord,
  settings: AppSettings,
  agent: Pick<IZCodeAgentService, "listSessions" | "readSessionEvents">,
): ReturnType<NonNullable<ZaicodeAuditAutopilotDeps["readDirectorOneshotBoundary"]>> {
  if (!isAbsolute(record.workspacePath)) {
    return { ready: false, terminal: true, reason: "one-shot workspace path must be absolute" };
  }
  const workspacePath = await realpath(record.workspacePath);
  const workspaceKey = canonicalPathKey(workspacePath);
  const registered = [
    ...settings.recentProjects,
    ...(settings.lastWorkspaceSession ?? []).flatMap((entry) =>
      entry.kind === "local" && entry.workspacePurpose === "project" ? [entry.workspacePath] : [],
    ),
  ];
  const submittedKey = canonicalPathKey(record.workspacePath);
  if (!registered.some((path) => {
    const key = canonicalPathKey(path);
    return key === workspaceKey || key === submittedKey;
  })) {
    return { ready: false, reason: "workspace is absent from the Host project roster" };
  }
  if (!(await stat(workspacePath)).isDirectory()) {
    return { ready: false, terminal: true, reason: "one-shot workspace must be a directory" };
  }
  if (canonicalPathKey(record.workspaceKey) !== submittedKey && canonicalPathKey(record.workspaceKey) !== workspaceKey) {
    return { ready: false, terminal: true, reason: "workspace key does not identify the registered local project" };
  }
  const sessions = (await agent.listSessions({ workspacePath: record.workspacePath })).filter((session) =>
    !isDirectorAuditSession(session.sessionId) && session.sessionKind === "interactive" && !session.parentSessionId && !session.archivedAt &&
    canonicalPathKey(session.workspace.workspacePath) === submittedKey,
  );
  const executor = sessions.find((session) => session.sessionId === record.executorSessionId);
  if (record.executorSessionId && !executor) {
    return { ready: false, reason: "requested executor is unavailable as an interactive session of the project" };
  }
  const busy = sessions.some((session) => ["running", "waiting", "paused"].includes(session.status));
  if (!executor) {
    return record.executionMode === "IMMEDIATE" && !busy
      ? { ready: true, turnId: null }
      : { ready: false, reason: "waiting for a safe executor boundary" };
  }
  const events = await agent.readSessionEvents({ workspacePath: record.workspacePath, sessionId: executor.sessionId, limit: 128 });
  const terminal = events.findLast((event) =>
    event.sessionId === executor.sessionId && (event.type === "turn.completed" || event.type === "turn.failed") &&
    Boolean(event.turnId) && event.timestamp >= Date.parse(record.enqueuedAt),
  );
  const active = events.findLast((event) => event.sessionId === executor.sessionId && event.type === "turn.started");
  if (busy) {
    return {
      ready: false, reason: "an interactive executor still owns the workspace",
      turnId: record.executorTurnId ?? active?.turnId ?? null,
    };
  }
  if (record.executionMode !== "IMMEDIATE" && !terminal) {
    return {
      ready: false, reason: "waiting for the requested executor turn to settle",
      turnId: record.executorTurnId ?? active?.turnId ?? null,
    };
  }
  return { ready: true, turnId: terminal?.turnId ?? null };
}

export async function resolveDirectorSessionFromHost(
  input: Omit<DirectorSessionResolutionInput, "sessions" | "jobs">,
  deps: DirectorSessionResolverDeps,
  options: {
    workId?: string | null;
    explicitSessionId?: string | null;
    auditCampaignId?: string | null;
  } = {},
): Promise<DirectorSessionResolution> {
  const [sessionList, jobList] = await Promise.all([
    deps.agentService.listSessions({
      workspacePath: input.workspacePath,
      ...(input.workspaceIdentity ? { workspaceIdentity: input.workspaceIdentity } : {}),
      ...(options.explicitSessionId ? { sessionIds: [options.explicitSessionId] } : {}),
    }),
    deps.jobs.list({ workspaceKey: input.workspaceKey }),
  ]);
  const explicitSessionId =
    options.explicitSessionId ?? deps.explicitSessionId?.(input.workspaceKey) ?? null;
  const workId = options.workId ?? null;
  // The only proven Work-to-executor link is the audited campaign's own fix
  // job: campaign -> fixJobId -> job.sessionId -> session. Never stamp the
  // caller's relatedWorkId onto every job; that manufactures an owner proof.
  const fixJobId = options.auditCampaignId ? await deps.fixJobId?.(options.auditCampaignId) : null;
  const auditSessionIds = new Set(jobList.jobs.flatMap((job) =>
    job.sessionId && isZaicodeAuditJob(job.auditMetadata) ? [job.sessionId] : [],
  ));
  return resolveDirectorSession({
    ...input,
    explicitSessionId,
    sessions: sessionList.filter((session) => !isDirectorAuditSession(session.sessionId) && !auditSessionIds.has(session.sessionId)).map((session) => ({
      sessionId: session.sessionId,
      workspaceKey: session.workspace.workspaceKey,
      workspacePath: session.workspace.workspacePath,
      ...(session.workspace.workspaceIdentity
        ? { workspaceIdentity: session.workspace.workspaceIdentity }
        : {}),
      parentSessionId: session.parentSessionId ?? null,
      sessionKind: session.sessionKind,
      status: session.status,
      ...(session.archivedAt ? { archivedAt: new Date(session.archivedAt).toISOString() } : {}),
      ...(session.target
        ? {
            goal: {
              targetId: session.target.targetId,
              objective: session.target.objective,
              status: session.target.status,
            },
          }
        : {}),
    })),
    jobs: jobList.jobs.filter((job) => !isZaicodeAuditJob(job.auditMetadata)).map((job) => ({
      jobId: job.id,
      workspaceKey: job.workspaceKey,
      workspacePath: job.workspacePath,
      ...(job.workspaceIdentity ? { workspaceIdentity: job.workspaceIdentity } : {}),
      sessionId: job.sessionId ?? null,
      agentId: job.agentId,
      status: job.status,
      workId: fixJobId && job.id === fixJobId ? workId : null,
    })),
  });
}

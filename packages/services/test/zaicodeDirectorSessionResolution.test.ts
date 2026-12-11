import assert from "node:assert/strict";
import { test } from "node:test";
import {
  resolveDirectorSession,
  type DirectorSessionResolutionInput,
} from "../src/zaicode/zaicodeDirectorSessionResolution.js";
import { resolveDirectorSessionFromHost } from "../src/zaicode/zaicodeDirectorSessionResolverHost.js";

const workspace = {
  // Canonical key is workspaceIdentity?.trim() || workspacePath.
  workspaceKey: "host-a|v-project",
  workspacePath: "V:\\project",
  workspaceIdentity: "host-a|v-project",
};

function base(): DirectorSessionResolutionInput {
  return {
    ...workspace,
    authorityGranted: true,
    relatedWorkId: "T-611",
    goalGeneration: "goal-1",
    sourceIdentity: "git:head-1",
    sessions: [
      {
        sessionId: "session-exec",
        workspaceKey: workspace.workspaceKey,
        workspacePath: workspace.workspacePath,
        workspaceIdentity: workspace.workspaceIdentity,
        sessionKind: "interactive",
        status: "idle",
      },
    ],
    jobs: [
      {
        jobId: "job-1",
        workspaceKey: "V:\\project",
        workspacePath: workspace.workspacePath,
        sessionId: "session-exec",
        agentId: "agent-exec",
        status: "running",
        workId: "T-611",
      },
    ],
  };
}

test("resolves the Work's executor session with full provenance", () => {
  const result = resolveDirectorSession(base());
  assert.equal(result.status, "RESOLVED");
  if (result.status !== "RESOLVED") return;
  assert.equal(result.sessionId, "session-exec");
  assert.equal(result.executorIdentity, "agent-exec");
  assert.equal(result.relatedWorkId, "T-611");
  assert.equal(result.resolutionSource, "work_executor_session");
  assert.equal(result.workspaceIdentity, workspace.workspaceIdentity);
});

test("explicit target wins; an admission-bound session needs no Work job", () => {
  const input = base();
  input.explicitSessionId = "session-exec";
  const resolved = resolveDirectorSession(input);
  assert.equal(resolved.status, "RESOLVED");
  if (resolved.status === "RESOLVED") assert.equal(resolved.resolutionSource, "explicit_target");

  // SAIHANDOFF-25 §8: the campaign binds the operator's real executor session
  // through admission (EXECUTOR_HAND_BACK via reconcileExecutorSession), and
  // that binding is its own provenance -- an operator-driven session has no
  // SAIPEN Work job, so demanding one would refuse every legitimately bound
  // target. Eligibility, workspace and source-generation guards still apply.
  input.jobs = [];
  const bound = resolveDirectorSession(input);
  assert.equal(bound.status, "RESOLVED");
  if (bound.status === "RESOLVED") {
    assert.equal(bound.resolutionSource, "explicit_target");
    assert.equal(bound.sessionId, "session-exec");
    assert.equal(bound.executorIdentity, "session-exec");
  }

  const noAuthority = resolveDirectorSession({ ...input, authorityGranted: false });
  assert.equal(noAuthority.status, "AUTHORITY_BLOCKED");
});

test("foreign workspace and side sessions are refused", () => {
  const foreign = base();
  foreign.sessions[0]!.workspaceIdentity = "host-b|v-project";
  foreign.explicitSessionId = "session-exec";
  assert.equal(resolveDirectorSession(foreign).status, "WRONG_WORKSPACE");

  const side = base();
  side.sessions[0]!.sessionKind = "selection_side_chat";
  assert.equal(resolveDirectorSession(side).status, "CREATE_ELIGIBLE");
});

test("stale source generation, ambiguity, inactivity and no authority are distinct", () => {
  const stale = base();
  stale.sessions[0]!.sourceIdentity = "git:head-0";
  assert.equal(resolveDirectorSession(stale).status, "INACTIVE");

  const ambiguous = base();
  ambiguous.jobs.push({
    ...ambiguous.jobs[0]!,
    jobId: "job-2",
    sessionId: "session-2",
  });
  ambiguous.sessions.push({
    ...ambiguous.sessions[0]!,
    sessionId: "session-2",
  });
  assert.equal(resolveDirectorSession(ambiguous).status, "AMBIGUOUS");

  const inactive = base();
  inactive.sessions[0]!.status = "completed";
  assert.equal(resolveDirectorSession(inactive).status, "CREATE_ELIGIBLE");

  const unauthorized = base();
  unauthorized.authorityGranted = false;
  assert.equal(resolveDirectorSession(unauthorized).status, "AUTHORITY_BLOCKED");
});

test("empty workspace is create-eligible, never a guessed session", () => {
  const input = base();
  input.sessions = [];
  input.jobs = [];
  const result = resolveDirectorSession(input);
  assert.equal(result.status, "CREATE_ELIGIBLE");
});

test("host adapter binds the Work only to the audited campaign's fix job", async () => {
  const session = (id: string) => ({
    sessionId: id,
    workspace,
    parentSessionId: null,
    sessionKind: "interactive",
    status: "idle",
  });
  const job = (id: string, sessionId: string) => ({
    id,
    workspaceKey: workspace.workspaceKey,
    workspacePath: workspace.workspacePath,
    sessionId,
    agentId: `agent-${id}`,
    status: "running",
    title: `A3 FIX ${id}`,
    instructions: "Implement verified findings",
  });
  const deps = (sessions: unknown[], jobs: unknown[], fixJobId: string | null) => ({
    agentService: { async listSessions() { return sessions as never; } },
    jobs: { async list() { return { jobs, diagnostics: [] } as never; } },
    fixJobId: (_campaignId: string) => fixJobId,
  });
  const input = {
    workspaceKey: workspace.workspaceKey,
    workspacePath: workspace.workspacePath,
    workspaceIdentity: workspace.workspaceIdentity,
    authorityGranted: true,
    relatedWorkId: "T-611",
    sourceIdentity: "git:head-1",
  };

  const unrelatedOwner = await resolveDirectorSessionFromHost(
    input,
    deps([session("sess-other")], [job("job-other", "sess-other")], "job-different"),
    { workId: "T-611", auditCampaignId: "camp-1" },
  );
  assert.equal(unrelatedOwner.status, "NOT_FOUND");

  const bound = await resolveDirectorSessionFromHost(
    input,
    deps([session("sess-exec")], [job("job-fix", "sess-exec")], "job-fix"),
    { workId: "T-611", auditCampaignId: "camp-1" },
  );
  assert.equal(bound.status, "RESOLVED");
  if (bound.status === "RESOLVED") {
    assert.equal(bound.sessionId, "sess-exec");
    assert.equal(bound.executorIdentity, "agent-job-fix");
  }

  const noCampaign = await resolveDirectorSessionFromHost(
    input,
    deps([session("sess-exec")], [job("job-fix", "sess-exec")], "job-fix"),
    { workId: "T-611" },
  );
  assert.equal(noCampaign.status, "NOT_FOUND");

  const auditSession = await resolveDirectorSessionFromHost(
    input,
    deps([session("sess-audit")], [{
      ...job("job-audit", "sess-audit"),
      status: "completed",
      auditMetadata: { campaignId: "camp-1", waveId: "core", attempt: 1 },
    }], "job-fix"),
    { explicitSessionId: "sess-audit" },
  );
  assert.equal(auditSession.status, "NOT_FOUND");
});

import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  zaicodeAuditAutopilotGrantCovers,
  zaicodeAuditAutopilotNewCampaign,
  zaicodeDirectorMissionAuthority,
  type ZaicodeAuditAutopilotCampaign,
  type ZaicodeDirectorConfig,
  type ZaicodeDirectorHandoffArtifact,
} from "@zcode/shared";
import {
  directorCorrectiveTurnWentSilent,
  observeDirectorSessionLayer,
  readSaipen0InboxLayer,
} from "../src/zaicode/zaicodeDirectorExecutorLayer.js";
import { createDirectorMissionPolicy } from "../src/zaicode/zaicodeDirectorMission.js";
import { readDirectorMissionGrant } from "../src/zaicode/zaicodeDirectorMissionGrant.js";

/**
 * T43: DIRECTOR ON is the operator's repair authority, and the executor that
 * owns an audit is read from SAIPEN 0.x's inbox or from the corrective handoff.
 */

const NOW = "2026-12-17T10:00:00.000Z";
const WORKSPACE = { workspaceKey: "wk", workspacePath: "/repo", projectName: "Repo" };

function mission(directorOn = true): ZaicodeAuditAutopilotCampaign {
  const directorConfig: ZaicodeDirectorConfig = {
    enabled: directorOn,
    modelId: "provider/model",
    mode: "UNTIL_CLEAN",
    policy: { kind: "default", version: "default-1" },
    modelPolicy: { projectModelIds: {}, reasoningEffort: null, fallback: { mode: "fail_closed", modelId: null } },
    projects: [{ ...WORKSPACE, watching: true, acceptanceCriteria: "" }],
    budgets: { auditDepth: "deep", maxConcurrency: 1, maxIterations: null, costCeiling: null },
    triggers: { onGoalVerifiedComplete: true, onTicketCompleted: true, onExecutorHandback: true, manualReaudit: true },
  };
  const campaign = zaicodeAuditAutopilotNewCampaign({
    autopilotId: "ap-t43",
    operatorActionId: "op-t43",
    mode: "UNTIL_CLEAN",
    directorConfig,
    projects: [WORKSPACE],
    now: NOW,
  });
  campaign.state = "RUNNING";
  campaign.missionPolicy = createDirectorMissionPolicy({ authorityId: "op-t43", config: directorConfig, startedAt: NOW });
  return campaign;
}

test("DIRECTOR ON authorizes repair; OFF, Pause, Stop, revocation and the deadline end it", () => {
  const ask = (change: (campaign: ZaicodeAuditAutopilotCampaign) => void, at: string | null = NOW) => {
    const campaign = mission();
    change(campaign);
    return zaicodeDirectorMissionAuthority(campaign, "wk", at);
  };
  assert.ok(ask(() => {}).authorityId, "the switched-on mission stands");
  assert.equal(zaicodeDirectorMissionAuthority(mission(false), "wk", NOW).authorityId, null, "no Director");
  assert.equal(zaicodeDirectorMissionAuthority(mission(), "other", NOW).authorityId, null, "another project");
  assert.equal(ask((c) => { c.projects[0]!.autopilotEnabled = false; }).authorityId, null, "OFF");
  assert.equal(ask((c) => { c.state = "PAUSED"; }).authorityId, null, "Pause");
  assert.equal(ask((c) => { c.state = "STOPPED"; }).authorityId, null, "Stop");
  assert.equal(ask((c) => { c.missionPolicy!.revokedAt = NOW; }).authorityId, null, "revoked");
  assert.equal(ask((c) => { c.missionPolicy!.until = NOW; }).authorityId, null, "the deadline has come");
  assert.ok(ask((c) => { c.missionPolicy!.until = "2026-12-17T10:00:01.000Z"; }).authorityId, "before the deadline");
});

test("a DIRECTOR-ON grant covers only its own standing mission", () => {
  const grant = {
    authoritySource: "DIRECTOR-ON",
    scope: "goal_complete" as const,
    goalIngress: "goal-0123456789abcdef",
    projects: ["wk"],
    issuedAt: NOW,
  };
  const campaign = mission();
  campaign.grants = { wk: grant } as never;
  assert.equal(zaicodeAuditAutopilotGrantCovers(campaign, "wk").covered, true);
  campaign.state = "STOPPED";
  assert.equal(zaicodeAuditAutopilotGrantCovers(campaign, "wk").covered, false, "a record that outlived the mission");
  const plain = mission(false);
  plain.grants = { wk: grant } as never;
  assert.equal(zaicodeAuditAutopilotGrantCovers(plain, "wk").covered, false, "a campaign without a Director");
  const named = mission();
  named.grants = { wk: { ...grant, authoritySource: "ANYTHING" } } as never;
  assert.equal(zaicodeAuditAutopilotGrantCovers(named, "wk").covered, false, "an unknown source");
  const ending = mission();
  ending.grants = { wk: grant } as never;
  ending.missionPolicy!.until = "2026-12-17T11:00:00.000Z";
  assert.equal(zaicodeAuditAutopilotGrantCovers(ending, "wk", NOW).covered, true, "before the deadline");
  assert.equal(
    zaicodeAuditAutopilotGrantCovers(ending, "wk", "2026-12-17T11:00:00.000Z").covered,
    false,
    "a grant ends with its mission's deadline",
  );
});

test("the grant reader follows the mission and the project's SAIPEN goal", async () => {
  const on = { authorityId: "auth-1", reason: "on" };
  const snapshot = (goal: unknown, reason: string | null = null) =>
    (async () => ({ snapshot: goal === undefined ? null : { goal }, reason })) as never;
  const ask = (asked: typeof on | { authorityId: null; reason: string } | null, goal?: unknown) =>
    readDirectorMissionGrant("/repo", asked, { governed: () => true, read: snapshot(goal, "cli timeout") });

  const none = await ask({ authorityId: null, reason: "the Director is off for this project" }, null);
  assert.deepEqual([none.granted, none.detail], [false, "the Director is off for this project"]);
  assert.equal((await ask(null, null)).granted, false);

  const unreadable = await ask(on, undefined);
  assert.equal(unreadable.granted, false, "an unreadable store is not a permission");
  assert.match(unreadable.detail, /cli timeout/);

  const paused = await ask(on, { id: "g1", status: "active", auto: false });
  assert.equal(paused.granted, false, "the operator paused the SAIPEN goal");

  const open = await ask(on, { id: "g1", status: "active", auto: true });
  const other = await ask(on, { id: "g2", status: "active", auto: true });
  const done = await ask(on, { id: "g1", status: "done", auto: false });
  const idle = await ask(on, null);
  const ungoverned = await readDirectorMissionGrant("/repo", on, {
    governed: () => false,
    read: (() => { throw new Error("a project without SAIPEN has no state to read"); }) as never,
  });
  assert.equal(open.granted, true);
  assert.match(open.grant!.goalIngress, /^goal-[0-9a-f]{16}$/);
  assert.notEqual(open.grant!.goalIngress, other.grant!.goalIngress, "one identity per SAIPEN goal");
  assert.equal(done.grant!.goalIngress, idle.grant!.goalIngress, "a finished goal names nothing");
  assert.equal(idle.grant!.goalIngress, ungoverned.grant!.goalIngress);
});

test("SAIPEN 0.x's inbox answers pending, working and closed for one handoff", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "zaicode-t43-inbox-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const ingest = join(root, "audit", "ingest");
  const archive = join(root, "audit", "archive");
  mkdirSync(ingest, { recursive: true });
  mkdirSync(archive, { recursive: true });
  const phase = async (rel = "audit/ingest/a1.md") =>
    (await readSaipen0InboxLayer(root, rel, "sha256:rev-1", NOW)).phase;

  assert.equal(await phase(), "unknown", "no file anywhere");
  writeFileSync(join(ingest, "a1.md"), "x");
  assert.equal(await phase(), "pending");
  renameSync(join(ingest, "a1.md"), join(ingest, "a1.taken.md"));
  assert.equal(await phase(), "working");
  assert.equal(await phase("audit\\ingest\\a1.md"), "working", "Windows separators");
  renameSync(join(ingest, "a1.taken.md"), join(archive, ".a1.closing"));
  assert.equal(await phase(), "working");
  renameSync(join(archive, ".a1.closing"), join(archive, "a1.md"));
  assert.equal(await phase(), "closed");
  assert.equal(await phase("audit/ingest/../../secret.md"), "unknown", "only a file of the inbox itself");
  assert.equal(await phase("__00_AUDIT_ALL_3.md"), "unknown", "an 8.x layer has no 0.x owner");
});

test("the session layer closes on an answer and never on silence", () => {
  const handoff = (change: Partial<ZaicodeDirectorHandoffArtifact> = {}) =>
    ({
      handoffId: "h1",
      targetSessionId: "sess",
      deliveryState: "QUEUED",
      lifecycleStage: "FEEDBACK_QUEUED",
      updatedAt: "2026-12-17T09:00:00.000Z",
      ...change,
    }) as ZaicodeDirectorHandoffArtifact;
  const phase = (
    artifact: ZaicodeDirectorHandoffArtifact | null,
    executorActive: boolean | null = null,
    retry: { attempts: number; disabled: boolean } | null = null,
    executorSeenActive: { sessionId: string; at: string } | null = null,
  ) =>
    observeDirectorSessionLayer({
      project: {
        pendingFeedbackRetry: retry ? ({ ...retry, handoffId: "h1", lastError: "busy", nextRetryAt: null } as never) : null,
        executorSeenActive,
      },
      handoffId: "h1",
      handoff: artifact,
      executorActive,
      sourceIdentity: "sha256:rev-1",
      at: NOW,
    }).phase;

  assert.equal(phase(handoff(), true), "working");
  assert.equal(phase(handoff(), null), "working", "no answer from the Host is not silence");
  assert.equal(phase(handoff(), false), "unknown", "idle for an hour");
  assert.equal(phase(handoff({ updatedAt: "2026-12-17T09:45:00.000Z" }), false), "working", "a turn boundary");
  const workedUntil = (sessionId: string, at: string) => phase(handoff(), false, null, { sessionId, at });
  assert.equal(workedUntil("sess", "2026-12-17T09:55:00.000Z"), "working", "first idle moment after hours of work");
  assert.equal(workedUntil("sess", "2026-12-17T09:29:59.000Z"), "unknown", "idle for half an hour since it last worked");
  assert.equal(workedUntil("other", "2026-12-17T09:55:00.000Z"), "unknown", "another session's work says nothing");
  assert.equal(phase(handoff({ deliveryState: "EXECUTOR_REPLIED" })), "closed");
  assert.equal(phase(handoff({ deliveryState: "REFUSED_TERMINAL" })), "closed", "its turn failed or was dropped");
  assert.equal(
    phase(handoff({ deliveryState: "REFUSED_TERMINAL", lifecycleStage: "HANDOFF_PERSISTED" as never })),
    "unknown",
    "it never reached the session",
  );
  assert.equal(phase(handoff({ deliveryState: "SOURCE_DRIFT" })), "closed");
  assert.equal(phase(null), "unknown");
  assert.equal(phase(handoff(), true, { attempts: 2, disabled: false }), "pending");
  assert.equal(phase(handoff(), true, { attempts: 10, disabled: false }), "unknown", "refused ten times");
  assert.equal(phase(handoff(), true, { attempts: 2, disabled: true }), "working", "a closed retry decides nothing");
});

test("a corrective turn ends on silence, and on a Host that never answers after a bound", () => {
  const turn = { decisionId: "d1", sessionId: "sess", inputIds: ["i1"], at: "2026-12-17T09:00:00.000Z" };
  const later = (hours: number) => new Date(Date.parse(turn.at) + hours * 3_600_000).toISOString();
  assert.equal(directorCorrectiveTurnWentSilent(turn, true, later(8)), false, "working");
  assert.equal(directorCorrectiveTurnWentSilent(turn, false, later(1)), true, "idle for an hour");
  assert.equal(directorCorrectiveTurnWentSilent(turn, false, later(1), later(0.9)), false, "worked until minutes ago");
  assert.equal(directorCorrectiveTurnWentSilent(turn, null, later(5)), false, "no answer yet is not silence");
  assert.equal(directorCorrectiveTurnWentSilent(turn, null, later(6)), true, "six hours without any answer end the wait");
  assert.equal(directorCorrectiveTurnWentSilent(turn, null, later(6), later(1)), false, "counted from the last sign of work");
});

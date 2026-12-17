import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  DIRECTOR_SUPERVISORY_SYSTEM_PROMPT,
  buildSupervisoryContextText,
} from "../src/zaicode/zaicodeDirectorSupervisor.js";
import { ZaicodeAuditAutopilotService } from "../src/zaicode/zaicodeAuditAutopilotService.js";
import {
  loadDirectorHandoffArtifact,
  saveDirectorHandoffArtifact,
} from "../src/zaicode/zaicodeDirectorHandoff.js";

const NOW = "2026-12-07T07:00:00.000Z";
const GRANT = {
  authoritySource: "E-10131",
  scope: "continuous_maintenance" as const,
  until: "budget" as const,
  goalIngress: "goal-0f1e92d1031c9389",
  projects: ["wk"],
  issuedAt: NOW,
};

function campaign(overrides: Record<string, unknown> = {}): any {
  return {
    autopilotId: "ap-758",
    operatorActionId: "op-1",
    mode: "UNTIL_CLEAN",
    maxIterations: null,
    cleanIterationsRequired: 2,
    state: "RUNNING",
    projects: [],
    grants: { wk: GRANT },
    createdAt: "2026-12-07T06:00:00.000Z",
    updatedAt: NOW,
    stop: null,
    missionGeneration: 1,
    directorConfig: {
      enabled: true,
      modelId: "provider/director",
      projects: [{ workspaceKey: "wk", workspacePath: "V:\\workspace", projectName: "Repo", acceptanceCriteria: "" }],
      budgets: { costCeiling: null },
      modelPolicy: { projectModelIds: {}, specialists: {}, reasoningEffort: null, fallback: null },
    },
    directorBudget: { modelCallsUsed: 0, modelCallLimit: 24, cost: null, costKnown: false, unlimitedModelCalls: false },
    ...overrides,
  };
}

function project(overrides: Record<string, unknown> = {}): any {
  return {
    workspaceKey: "wk",
    workspacePath: "V:\\workspace",
    projectName: "Repo",
    state: "RUNNING",
    iteration: 0,
    campaignId: null,
    runId: null,
    sourceIdentity: null,
    executorWait: null,
    consecutiveClean: 0,
    lastOpenFindingFingerprint: null,
    repeatedFindingStreak: 0,
    iterations: [],
    findings: [],
    stop: null,
    ...overrides,
  };
}

function service(): ZaicodeAuditAutopilotService {
  return new ZaicodeAuditAutopilotService({ store: { root: () => tmpdir() } } as never);
}

test("T-758 XXV §3: the supervisory prompt mandates proactive discovery, not waiting", () => {
  assert.match(DIRECTOR_SUPERVISORY_SYSTEM_PROMPT, /PROACTIVE BOOTSTRAP/);
  assert.match(DIRECTOR_SUPERVISORY_SYSTEM_PROMPT, /DIRECTOR ON is an instruction to investigate, not to watch/);
  assert.match(DIRECTOR_SUPERVISORY_SYSTEM_PROMPT, /NOT prerequisites for a read-only review/);
  assert.match(DIRECTOR_SUPERVISORY_SYSTEM_PROMPT, /Do not answer an unexamined project with OBSERVE_EXECUTOR or WAIT_FOR_DEPENDENCY/);
  assert.match(DIRECTOR_SUPERVISORY_SYSTEM_PROMPT, /Never treat "no executor" as a permanent blocker/);
  assert.match(DIRECTOR_SUPERVISORY_SYSTEM_PROMPT, /DEPENDENCY DISCIPLINE/);
  assert.match(DIRECTOR_SUPERVISORY_SYSTEM_PROMPT, /RECONCILE_UNCERTAIN_STATE is for state you can actually reconcile now/);
});

test("T-758 XXV §3: an unexamined project is labelled NOT ESTABLISHED with no producers", () => {
  const text = buildSupervisoryContextText({
    campaign: campaign(),
    project: project(),
    sourceIdentity: "deadbeef",
    missionMode: "GENERAL_QUALITY_SUPERVISION",
    previousHandoffSummary: null,
    at: NOW,
  });
  assert.match(text, /Workspace path: V:\\workspace/);
  assert.match(text, /Examination baseline: NOT ESTABLISHED/);
  assert.match(text, /Available producers: audit=none; executor=none \(Host can resolve\/create one on an authorized corrective dispatch\); handoff=none; verification=none; directReview=none; executorWait=none/);
});

test("T-758 XXV §6: WAIT_FOR_DEPENDENCY without an assigned producer is refused", () => {
  const svc = service();
  const wait = (svc as unknown as {
    supervisoryWaitDependency: (c: unknown, p: unknown, d: unknown) => unknown;
  }).supervisoryWaitDependency.bind(svc);
  const decision = (action: string, extra: Record<string, unknown> = {}) => ({
    action,
    decisionId: "d-1",
    sourceIdentity: "src-1",
    targetSessionId: null,
    ...extra,
  });

  // Grant exists but no audit/direct review/attached verification is producing evidence.
  assert.equal(wait(campaign(), project(), decision("WAIT_FOR_DEPENDENCY")), null);

  // An open audit iteration IS the producer.
  const withAudit = wait(campaign(), project({ campaignId: "audit-1" }), decision("WAIT_FOR_DEPENDENCY"));
  assert.deepEqual(withAudit, { kind: "VERIFICATION", id: "src-1", condition: "fresh objective verification evidence" });

  // A bound executor with nothing outstanding cannot produce a completion.
  const bound = project({ lastExecutorSessionId: "sess-1", bindingReconciliationStatus: { status: "BOUND_ACTIVE", at: NOW } });
  assert.equal(wait(campaign(), bound, decision("OBSERVE_EXECUTOR", { targetSessionId: "sess-1" })), null);

  // A delivered handoff/await record is a real producer.
  const withHandoff = wait(
    campaign(),
    project({ lastExecutorSessionId: "sess-1", executorWait: { layerRel: "layer-1" }, bindingReconciliationStatus: { status: "BOUND_ACTIVE", at: NOW } }),
    decision("OBSERVE_EXECUTOR", { targetSessionId: "sess-1" }),
  );
  assert.deepEqual(withHandoff, { kind: "EXECUTOR", id: "sess-1", condition: "a new bound executor completion" });

  // RECONCILE_UNCERTAIN_STATE without a durable command outcome has nothing to reconcile.
  assert.equal(wait(campaign(), project(), decision("RECONCILE_UNCERTAIN_STATE")), null);
});

test("T-758 XXV §6: a voided wait settles instead of stalling forever", async () => {
  const svc = service();
  const observe = (svc as unknown as {
    observeSupervisoryWait: (c: unknown, p: unknown, d: unknown, at: string) => Promise<boolean>;
  }).observeSupervisoryWait.bind(svc);
  const decision = {
    action: "RECONCILE_UNCERTAIN_STATE",
    decisionId: "d-1",
    sourceIdentity: "src-1",
    wait: {
      dependency: "DELIVERY",
      dependencyId: "missing-handoff",
      startedAt: NOW,
      nextEligibleAt: NOW,
      completionCondition: "a durable command outcome",
    },
  };
  assert.equal(await observe(campaign(), project(), decision, NOW), true, "missing artifact releases the wait");

  const verification = {
    action: "WAIT_FOR_DEPENDENCY",
    decisionId: "d-2",
    sourceIdentity: "src-1",
    wait: {
      dependency: "VERIFICATION",
      dependencyId: "src-1",
      startedAt: NOW,
      nextEligibleAt: NOW,
      completionCondition: "fresh objective verification evidence",
    },
  };
  assert.equal(await observe(campaign(), project(), verification, NOW), true, "no assigned verifier releases the wait");

  const executor = {
    action: "OBSERVE_EXECUTOR",
    decisionId: "d-3",
    sourceIdentity: "src-1",
    wait: {
      dependency: "EXECUTOR",
      dependencyId: "sess-old",
      startedAt: NOW,
      nextEligibleAt: NOW,
      completionCondition: "a new bound executor completion",
    },
  };
  assert.equal(
    await observe(campaign(), project({ lastExecutorSessionId: "sess-new" }), executor, NOW),
    true,
    "a replaced executor releases the stale wait",
  );
});

test("T-758 XXV §6/§9: the Host wires producer refusal, meaningful lifecycle and audit dispatch", () => {
  // The lifecycle stages are set through the service's own lifecycle module.
  const source = ["zaicodeAuditAutopilotService.ts", "zaicodeDirectorLifecycle.ts"]
    .map((file) => readFileSync(join(import.meta.dirname, "../src/zaicode", file), "utf8"))
    .join("\n");
  assert.match(source, /no-producer-investigation:/, "refused waits fall through to a read-only investigation");
  assert.match(source, /"DISCOVERING_PROJECT"/);
  assert.match(source, /"INSPECTING_SOURCE"/);
  assert.match(source, /"AUDITING"/);
  assert.match(source, /"WAITING_FOR_EXTERNAL_DEPENDENCY"/);
  assert.match(source, /"VERIFIED_WATCHING"/);
  assert.match(source, /"QUEUED_FOR_SLOT"/);
  assert.match(source, /reconciled the uncertain command outcome/, "RECONCILE_UNCERTAIN_STATE triggers its reconciliation");
  assert.doesNotMatch(source, /wait for a fifth audit/, "no fixed four-slot ceiling language");
});

test("T-758 XXV §9: the shared lifecycle vocabulary exposes every required state", () => {
  const shared = readFileSync(join(import.meta.dirname, "../../shared/src/zaicode-audit-autopilot.ts"), "utf8");
  for (const stage of [
    "DISCOVERING_PROJECT",
    "INSPECTING_SOURCE",
    "AUDITING",
    "PREPARING_HANDOFF",
    "WAITING_FOR_EXTERNAL_DEPENDENCY",
    "AUTHORIZATION_REQUIRED",
    "MODEL_UNAVAILABLE",
    "VERIFIED_WATCHING",
    "QUEUED_FOR_SLOT",
  ]) {
    assert.match(shared, new RegExp(`"${stage}"`), `${stage} is part of the lifecycle vocabulary`);
  }
});

test("T-758 XXV §6: a progressed handoff is not re-reconciled or downgraded", async () => {
  const root = mkdtempSync(join(tmpdir(), "t758-handoff-"));
  try {
    const markdown = "# Handoff\n\nalready replied\n";
    const contentSha256 = createHash("sha256").update(markdown, "utf8").digest("hex");
    const artifact = {
      schemaVersion: 1, handoffId: "ho-1", sequenceNumber: 1,
      directorCampaignId: "ap-758", auditCampaignId: "audit-1", auditRunId: "run-1",
      workspaceKey: "wk", workspacePath: "V:\\workspace", projectName: "Repo",
      sourceIdentity: "src-1", previousSourceIdentity: null, sourceDriftDetected: false,
      modelIdentity: "provider/model", policyVersion: "v1", policyFingerprint: null,
      goalIdentity: "goal", goalGeneration: null, originalGoal: null,
      previousHandoffId: null, previousExecutorReplyRef: null, previousExecutorReplySummary: null,
      combinedArtifactPath: null, combinedSha256: "", waveArtifacts: {}, findings: [], linkedWorkIds: [],
      deliveryState: "EXECUTOR_REPLIED", lifecycleStage: "HANDOFF_PERSISTED",
      targetSessionId: "sess-1", hostCommandId: "cmd-1", pendingInputId: null, feedbackId: null,
      modelInputCommitId: null, executorTurnId: "turn-1", executorResponseId: "resp-1",
      reauditCampaignId: null, reauditOutcome: null,
      contentSha256, artifactPath: null, markdown, createdAt: NOW, updatedAt: NOW,
    };
    saveDirectorHandoffArtifact(root, artifact as never);
    const svc = new ZaicodeAuditAutopilotService({ store: { root: () => root } } as never);
    const wait = (svc as unknown as {
      supervisoryWaitDependency: (c: unknown, p: unknown, d: unknown) => unknown;
    }).supervisoryWaitDependency.bind(svc);
    assert.equal(
      wait(campaign(), project({ latestHandoffId: "ho-1" }), {
        action: "RECONCILE_UNCERTAIN_STATE", decisionId: "d-1", sourceIdentity: "src-1", targetSessionId: null,
      }),
      null,
      "a replied handoff has no uncertain command left to reconcile",
    );

    const observe = (svc as unknown as {
      observeSupervisoryWait: (c: unknown, p: unknown, d: unknown, at: string) => Promise<boolean>;
    }).observeSupervisoryWait.bind(svc);
    assert.equal(await observe(campaign(), project({ latestHandoffId: "ho-1" }), {
      action: "RECONCILE_UNCERTAIN_STATE", decisionId: "d-1", sourceIdentity: "src-1",
      wait: {
        dependency: "DELIVERY", dependencyId: "ho-1", startedAt: NOW, nextEligibleAt: NOW,
        completionCondition: "a durable command outcome",
      },
    }, NOW), true, "the persisted wait settles without querying");
    assert.equal(
      loadDirectorHandoffArtifact(root, "ap-758", "ho-1")?.deliveryState,
      "EXECUTOR_REPLIED",
      "reconciliation never downgrades an advanced delivery state",
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("T-758: a project with no recorded lifecycle evidence projects as unexamined, never fabricated clean", () => {
  const projection = readFileSync(
    join(import.meta.dirname, "../../ui/src/zaicode/director/zaicodeDirectorLiveProjection.ts"), "utf8",
  );
  // The projection reads the shown lifecycle; with no recorded lifecycle the view returns null, never a stage.
  assert.ok(projection.includes("const lifecycle = directorShownLifecycle(project);"));
  assert.ok(projection.includes("lifecycleStage: lifecycle?.stage ?? null"));
  assert.ok(projection.includes("stateElapsedMs"));
  const view = readFileSync(join(import.meta.dirname, "../../ui/src/zaicode/zaicodeAuditAutopilotView.ts"), "utf8");
  assert.ok(view.includes("const recorded = project.directorLifecycle ?? null;"));
  assert.ok(view.includes("if (!recorded ||"));
});

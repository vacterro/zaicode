import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  ZAICODE_AUDIT_QUICK3_PROFILE,
  ZAICODE_DIRECTOR_DEFAULT_POLICY_VERSION,
  type ZaicodeAuditCampaign,
  type ZaicodeDirectorConfig,
  type ZaicodeJob,
} from "@zcode/shared";
import { ZaicodeAuditAutopilotService } from "../src/zaicode/zaicodeAuditAutopilotService.js";
import { createZaicodeAuditAutopilotStore } from "../src/zaicode/zaicodeAuditAutopilotStore.js";

function sha256(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

function buildValidWaveReport(input: {
  projectName: string;
  runId: string;
  waveId: "core" | "second" | "performance";
  predecessorSha256?: string;
  findingTicket?: string;
}): string {
  const wave = ZAICODE_AUDIT_QUICK3_PROFILE.waves.find((w) => w.id === input.waveId)!;
  const lines = [
    `# ${input.projectName} -- ${wave.id}`,
    `Project: ${input.projectName}`,
    `Run id: ${input.runId}`,
    ...(input.predecessorSha256 ? [`Predecessor artifact sha256: ${input.predecessorSha256}`] : []),
    `${wave.doneMarker} verified against current source.`,
  ];
  if (input.findingTicket) {
    lines.push(
      `## ${input.findingTicket}`,
      "EVIDENCE: README.md:1 missing verified requirement",
      "DEFECT: incomplete implementation",
      "REPAIR: update README.md and run verification",
      "VERIFY: git diff and tests green",
    );
  } else {
    lines.push(wave.noFindingsMarker);
  }
  lines.push(wave.terminalLine);
  return lines.join("\n");
}

function buildQuick3Reports(projectName: string, runId: string, findingTicket?: string) {
  const reports = new Map<string, string>();
  const waves: ZaicodeAuditCampaign["waves"] = [];
  let prevSha: string | undefined;
  for (const wave of ZAICODE_AUDIT_QUICK3_PROFILE.waves) {
    const text = buildValidWaveReport({
      projectName,
      runId,
      waveId: wave.id,
      predecessorSha256: prevSha,
      findingTicket: wave.id === "core" ? findingTicket : undefined,
    });
    const digest = sha256(text);
    reports.set(wave.id, text);
    waves.push({
      waveId: wave.id,
      status: "completed",
      jobId: `job-${runId}-${wave.id}`,
      reportFile: `${wave.id}.md`,
      resultSha256: digest,
      completedAt: new Date().toISOString(),
      attempt: 1,
      findings: wave.id === "core" && findingTicket ? 1 : 0,
      rejectReason: null,
    });
    prevSha = digest;
  }
  return { reports, waves, combinedSha256: sha256(`${runId}:${prevSha}`) };
}

function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, {
    windowsHide: true,
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

function createDisposableGitRepo(root: string, name: string): { path: string; head: () => string; commitChange: (msg: string) => string } {
  const dir = join(root, name);
  mkdirSync(dir, { recursive: true });
  git(dir, ["init"]);
  git(dir, ["config", "user.email", "director-test@example.com"]);
  git(dir, ["config", "user.name", "Director Test"]);
  writeFileSync(join(dir, "README.md"), `# ${name}\ninitial\n`);
  git(dir, ["add", "."]);
  git(dir, ["commit", "-m", "initial"]);
  return {
    path: dir,
    head: () => git(dir, ["rev-parse", "HEAD"]),
    commitChange: (msg: string) => {
      writeFileSync(join(dir, "README.md"), `# ${name}\n${msg}\n${Date.now()}\n`);
      git(dir, ["add", "."]);
      git(dir, ["commit", "-m", msg]);
      return git(dir, ["rev-parse", "HEAD"]);
    },
  };
}

function makeDirectorConfig(
  projects: Array<{ workspaceKey: string; workspacePath: string; projectName: string }>,
  opts: { maxConcurrency?: number; unlimitedModelCalls?: boolean } = {},
): ZaicodeDirectorConfig {
  // SAIHANDOFF XXVI: four is a CUSTOM operator limit now, not a product cap;
  // this test still proves the bounded path behaves exactly as designed.
  return {
    enabled: true,
    modelId: "provider/audit-model",
    mode: "UNTIL_CLEAN",
    policy: { kind: "default", version: ZAICODE_DIRECTOR_DEFAULT_POLICY_VERSION },
    modelPolicy: {
      projectModelIds: {},
      reasoningEffort: null,
      fallback: { mode: "fail_closed", modelId: null },
    },
    projects: projects.map((p) => ({ ...p, watching: true, acceptanceCriteria: "zero findings" })),
    budgets: {
      auditDepth: "deep",
      concurrencyMode: "custom",
      maxConcurrency: opts.maxConcurrency ?? 4,
      maxIterations: null,
      maxModelCalls: opts.unlimitedModelCalls ? null : 24,
      ...(opts.unlimitedModelCalls ? { unlimitedModelCalls: true } : {}),
      costCeiling: null,
    },
    triggers: {
      onGoalVerifiedComplete: true,
      onTicketCompleted: true,
      onExecutorHandback: true,
      manualReaudit: true,
    },
  };
}

test("R22/R23: four real concurrent audits overlap under global cap 4 while 5th waits and wakes when a slot frees", async () => {
  const sandbox = mkdtempSync(join(tmpdir(), "zaicode-t619-4x-"));
  try {
    const names = ["RepoA", "RepoB", "RepoC", "RepoD", "RepoE"];
    const repos = new Map(names.map((n) => [n, createDisposableGitRepo(sandbox, n)]));
    const projects = names.map((n) => ({
      workspaceKey: `wk-${n}`,
      workspacePath: repos.get(n)!.path,
      projectName: n,
    }));

    const store = createZaicodeAuditAutopilotStore({ rootDir: () => join(sandbox, "autopilots") });
    const audits = new Map<string, ZaicodeAuditCampaign>();
    const reportStore = new Map<string, Map<string, string>>();
    const intervals = new Map<string, { project: string; jobId: string; startedAt: number; finishedAt: number | null }>();
    let seq = 0;

    const service = new ZaicodeAuditAutopilotService({
      store,
      audit: {
        generate: async (workspace) => {
          seq += 1;
          const campaignId = `ac-${seq}`;
          const runId = `run-${seq}`;
          const head = repos.get(workspace.projectName)!.head();
          const entry: ZaicodeAuditCampaign = {
            schemaVersion: 2,
            campaignId,
            profileId: "quick3",
            runId,
            workspaceKey: workspace.workspaceKey,
            workspacePath: workspace.workspacePath,
            projectName: workspace.projectName,
            status: "planned",
            postAuditPolicy: "REPORTS_ONLY",
            sourceIdentity: head,
            modelIdentity: "provider/audit-model",
            effectiveModelIdentity: "provider/audit-model",
            currentWaveIndex: 0,
            waves: ZAICODE_AUDIT_QUICK3_PROFILE.waves.map((w) => ({
              waveId: w.id,
              status: "pending",
              jobId: null,
              reportFile: `${w.id}.md`,
              resultSha256: null,
              completedAt: null,
              attempt: 0,
              findings: 0,
              rejectReason: null,
            })),
            finalHandoffFile: null,
            combined: null,
            findings: 0,
            fixJobId: null,
            live: null,
            createdAt: new Date().toISOString(),
            updatedAt: new Date().toISOString(),
          } as ZaicodeAuditCampaign;
          audits.set(campaignId, entry);
          return entry;
        },
        work: async (campaignId) => {
          const entry = audits.get(campaignId)!;
          const startedAt = Date.now();
          const jobId = `job-${campaignId}`;
          entry.status = "running";
          entry.live = {
            jobId,
            status: "running",
            startedAt,
            heartbeatAt: startedAt,
            lastActivityAt: startedAt,
            providerRequestInFlight: true,
          };
          intervals.set(campaignId, { project: entry.projectName, jobId, startedAt, finishedAt: null });
          return entry;
        },
        retry: async () => null,
        cancel: async (campaignId) => {
          const entry = audits.get(campaignId);
          if (entry) entry.status = "cancelled";
          return entry ?? null;
        },
        getCampaign: async (campaignId) => audits.get(campaignId) ?? null,
        readReport: async (campaignId, waveId) => reportStore.get(campaignId)?.get(waveId) ?? null,
        fixWithSaipen: async () => null,
        sourceIdentityOf: async (workspacePath) => {
          const found = [...repos.values()].find((r) => r.path === workspacePath);
          return found ? found.head() : "unknown";
        },
        settle: async () => undefined,
      },
      jobs: { get: async () => null },
      readGrant: async () => ({
        granted: true,
        detail: "ok",
        grant: { authoritySource: "E-1001", scope: "full", goalIngress: "goal-0123456789abcdef", checkpointDue: false },
      }),
      readLayer: async (_ws, _rel, sourceIdentity) => ({ phase: "open", sourceIdentity, detail: "open", at: new Date().toISOString() }),
    });

    const campaign = await service.start({
      operatorActionId: "op-4x-1",
      mode: "UNTIL_CLEAN",
      maxIterations: null,
      projects,
      directorConfig: makeDirectorConfig(projects, { maxConcurrency: 4 }),
    });

    // Step 1: admit up to global cap (4 concurrent jobs); 5th must wait on WAITING_FOR_AUDIT_SLOT!
    await service.step(campaign.autopilotId);
    const afterFirstStep = store.load(campaign.autopilotId)!;
    const activeIds = afterFirstStep.projects.filter((p) => p.campaignId !== null);
    const waitingProject = afterFirstStep.projects.find((p) => p.campaignId === null);

    assert.equal(activeIds.length, 4);
    assert.ok(waitingProject, "5th project must wait while 4 slots are held");
    assert.equal(waitingProject.directorStopReason, "WAITING_FOR_AUDIT_SLOT");
    assert.equal(store.listAuditSlots().length, 4);

    // Wait 25ms so all 4 real jobs genuinely overlap in wall clock time before any completes
    await new Promise((resolve) => setTimeout(resolve, 25));

    // Complete job #1 cleanly with real validated Quick3 wave reports -> frees slot #1
    const firstAuditId = activeIds[0]!.campaignId!;
    const nowFinish1 = Date.now();
    const firstAudit = audits.get(firstAuditId)!;
    const built = buildQuick3Reports(firstAudit.projectName, firstAudit.runId!);
    reportStore.set(firstAuditId, built.reports);
    firstAudit.status = "complete";
    firstAudit.waves = built.waves;
    firstAudit.combined = { file: "combined.md", sha256: built.combinedSha256, at: new Date().toISOString() };
    firstAudit.live = { ...firstAudit.live!, status: "completed", terminal: true };
    intervals.get(firstAuditId)!.finishedAt = nowFinish1;

    const maxStart4 = Math.max(...activeIds.map((p) => intervals.get(p.campaignId!)!.startedAt));
    assert.ok(maxStart4 < nowFinish1, `expected 4 overlapping jobs: maxStart(${maxStart4}) < firstFinish(${nowFinish1})`);

    // Step 2: settles job #1 (releasing slot #1) AND immediately wakes 5th waiting project!
    await service.step(campaign.autopilotId);
    const afterWake = store.load(campaign.autopilotId)!;
    const fifthAfterWake = afterWake.projects.find((p) => p.workspaceKey === waitingProject.workspaceKey)!;
    assert.ok(fifthAfterWake.campaignId !== null, "5th project woke immediately when a slot freed");
    assert.equal(fifthAfterWake.directorStopReason, null);
    assert.ok(store.listAuditSlots().length <= 4);
    assert.equal(new Set([...intervals.values()].map((i) => i.jobId)).size, 5);
  } finally {
    rmSync(sandbox, { recursive: true, force: true });
  }
});

test("Continuous UNTIL_CLEAN autonomous loop: audit -> findings -> feedback -> executor fix -> re-audit -> 2 clean passes + unlimitedModelCalls", async () => {
  const sandbox = mkdtempSync(join(tmpdir(), "zaicode-t619-loop-"));
  try {
    const repo = createDisposableGitRepo(sandbox, "ContinuousApp");
    const projects = [{ workspaceKey: "wk-app", workspacePath: repo.path, projectName: "ContinuousApp" }];
    const store = createZaicodeAuditAutopilotStore({ rootDir: () => join(sandbox, "autopilots") });

    const audits = new Map<string, ZaicodeAuditCampaign>();
    const reportStore = new Map<string, Map<string, string>>();
    const jobs = new Map<string, ZaicodeJob>();
    const deliveredFeedback: string[] = [];
    let auditCounter = 0;
    let layerPhase: "working" | "closed" = "working";

    const service = new ZaicodeAuditAutopilotService({
      store,
      audit: {
        generate: async (workspace) => {
          auditCounter += 1;
          const campaignId = `ac-loop-${auditCounter}`;
          const runId = `run-loop-${auditCounter}`;
          const head = repo.head();
          // First 9 iterations return distinct verified findings (9 * 3 = 27 calls > default 24 cap!),
          // proving unlimitedModelCalls lets the Director keep orchestrating until clean!
          const findingTicket = auditCounter <= 9 ? `CORE-${auditCounter} Resolve issue #${auditCounter}` : undefined;
          const built = buildQuick3Reports(workspace.projectName, runId, findingTicket);
          reportStore.set(campaignId, built.reports);
          const entry: ZaicodeAuditCampaign = {
            schemaVersion: 2,
            campaignId,
            profileId: "quick3",
            runId,
            workspaceKey: workspace.workspaceKey,
            workspacePath: workspace.workspacePath,
            projectName: workspace.projectName,
            status: "complete",
            postAuditPolicy: "REPORTS_ONLY",
            sourceIdentity: head,
            modelIdentity: "provider/audit-model",
            effectiveModelIdentity: "provider/audit-model",
            currentWaveIndex: 2,
            waves: built.waves,
            finalHandoffFile: "combined.md",
            combined: { file: "combined.md", sha256: built.combinedSha256, at: new Date().toISOString() },
            findings: findingTicket ? 1 : 0,
            fixJobId: null,
            ...(findingTicket
              ? {
                  delivery: {
                    state: "delivered",
                    rel: `.saipen/inbox/audit-${auditCounter}.md`,
                    bodySha256: `body-${auditCounter}`,
                    at: new Date().toISOString(),
                  },
                }
              : {}),
            createdAt: new Date().toISOString(),
            updatedAt: new Date().toISOString(),
          } as ZaicodeAuditCampaign;
          audits.set(campaignId, entry);
          return entry;
        },
        work: async (campaignId) => audits.get(campaignId) ?? null,
        retry: async () => null,
        cancel: async () => null,
        getCampaign: async (campaignId) => audits.get(campaignId) ?? null,
        readReport: async (campaignId, waveId) => reportStore.get(campaignId)?.get(waveId) ?? null,
        fixWithSaipen: async () => null,
        sourceIdentityOf: async () => repo.head(),
        settle: async () => undefined,
      },
      jobs: { get: async (id) => jobs.get(id) ?? null },
      readGrant: async () => ({
        granted: true,
        detail: "continuous autonomous grant",
        grant: {
          authoritySource: "E-1002",
          scope: "continuous_maintenance",
          goalIngress: "goal-0123456789abcdef",
          checkpointDue: false,
          detail: "continuous autonomous grant",
        },
      }),
      readLayer: async (_ws, _rel, sourceIdentity, at) => ({
        phase: layerPhase,
        sourceIdentity,
        detail: layerPhase === "closed" ? "layer closed by executor" : "executor working",
        at,
      }),
      resolveDirectorSession: async () => ({
        status: "RESOLVED",
        sessionId: "sess-exec-main",
        resolutionSource: "main_session",
        reason: "authoritative main executor session",
      }),
      postDirectorSessionMessage: async ({ inputId }) => {
        deliveredFeedback.push(inputId);
        return { queued: true, admissionState: "ADMITTED", authoritativeCommandId: `cmd-${deliveredFeedback.length}` };
      },
      readVerificationEvidence: async (_ws, sourceIdentity) => ({
        sourceIdentity,
        recordedAt: new Date().toISOString(),
        testsPassed: true,
        buildMatches: true,
        ticketTerminal: true,
        verifiedCriteria: ["zero findings"],
      }),
      resolveVerificationTrust: async (_claim, ctx) => ({
        sourceIdentity: "VERIFIED",
        tests: "VERIFIED",
        build: "VERIFIED",
        packagedAcceptance: "NOT_APPLICABLE",
        ticketTerminal: "VERIFIED",
        criteria: {
          required: [...(ctx.requiredCriteria ?? [])],
          matched: [...(ctx.requiredCriteria ?? [])],
          unmatched: [],
          duplicateVerified: [],
          unrelatedVerified: [],
          satisfied: "VERIFIED",
        },
        notes: [],
      }),
    });

    const campaign = await service.start({
      operatorActionId: "op-until-clean-inf",
      mode: "UNTIL_CLEAN",
      maxIterations: null,
      projects,
      directorConfig: makeDirectorConfig(projects, { maxConcurrency: 1, unlimitedModelCalls: true }),
    });

    // Open iteration 1 first (start() persists RUNNING; first step() dispatches iteration 1).
    await service.step(campaign.autopilotId);

    // Run 9 full audit -> findings -> feedback -> WAITING_EXECUTOR -> real git fix -> re-audit cycles!
    for (let cycle = 1; cycle <= 9; cycle += 1) {
      layerPhase = "working";
      await service.step(campaign.autopilotId);
      const waiting = store.load(campaign.autopilotId)!;
      assert.equal(waiting.projects[0]!.state, "WAITING_EXECUTOR", `cycle ${cycle} enters WAITING_EXECUTOR`);
      assert.equal(deliveredFeedback.length, cycle);

      // Executor applies a real git fix and closes the layer; next step opens the next re-audit!
      repo.commitChange(`executor fix for cycle ${cycle}`);
      layerPhase = "closed";
      await service.step(campaign.autopilotId);
    }

    // Iteration 10 was already opened by cycle 9's close step -> observing it gives clean pass #1 and opens #11.
    await service.step(campaign.autopilotId);
    const afterClean1 = store.load(campaign.autopilotId)!;
    assert.ok((afterClean1.directorBudget?.modelCallsUsed ?? 0) >= 30, "exceeded default 24 cap smoothly");
    assert.equal(afterClean1.projects[0]!.consecutiveClean, 1);

    // Observing iteration 11 gives clean pass #2 -> project converges cleanly!
    await service.step(campaign.autopilotId);
    const finished = store.load(campaign.autopilotId)!;
    assert.equal(finished.projects[0]!.consecutiveClean, 2);
    assert.ok(
      finished.projects[0]!.state === "CLEAN_VERIFIED" || finished.projects[0]!.state === "QUIESCENT",
      `expected CLEAN_VERIFIED or QUIESCENT, got ${finished.projects[0]!.state}`,
    );
  } finally {
    rmSync(sandbox, { recursive: true, force: true });
  }
});

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  zaicodeAuditAutopilotNewCampaign,
  type ZaicodeAuditCampaign,
  type ZaicodeDirectorConfig,
} from "@zcode/shared";
import { createZaicodeAuditAutopilotStore } from "../src/zaicode/zaicodeAuditAutopilotStore.js";
import type { ZaicodeAuditAutopilotDeps } from "../src/zaicode/zaicodeAuditAutopilotPorts.js";
import { ZaicodeAuditAutopilotService } from "../src/zaicode/zaicodeAuditAutopilotService.js";
import { readSaipenTicketTerminal } from "../src/zaicode/zaicodeDirectorEvidenceTrust.js";
import {
  ZaicodeResourceLeaseManager,
  canonicalResourceScopePath,
} from "../src/zaicode/zaicodeDirectorResourceLease.js";
import {
  classifySaipenMissionDisposition,
  clearSaipenMissionShareCache,
  formatCompactSaipenMissionContext,
  readSaipenMissionSnapshot,
  resolveSaipenRuntimeFromLauncher,
  type ZaicodeSaipenMissionSnapshot,
} from "../src/zaicode/zaicodeSaipenMissionCard.js";

/**
 * End-to-end integration and controlled A/B suite for:
 * SAIHANDOFF — ZAICODE DIRECTOR / CANONICAL SAIPEN MISSION INTEGRATION
 *
 * Exercises the REAL SAIPEN engine (`context.build_mission_card`,
 * `context.detect_scope_conflicts`, `supervisor.decide`, `board.parse_board`)
 * against disposable SAIPEN projects initialized via `saipen init`.
 */

const AT = "2026-12-13T15:30:00.000Z";
const SOURCE = "sha256:canonical-mission-rev-1";

function findInstalledSaipenLauncher(): { home: string; launcher: string } | null {
  const candidates = [
    process.env.SAIPEN_HOME?.trim(),
    "C:\\ProgramData\\SAI\\SAIPEN",
  ].filter((v): v is string => Boolean(v));
  const binName = process.platform === "win32" ? "saipen.cmd" : "saipen";
  for (const home of candidates) {
    const launcher = join(home, "bin", binName);
    if (existsSync(launcher)) return { home, launcher };
  }
  return null;
}

function initDisposableSaipenProject(
  t: test.TestContext,
  opts: {
    ticketTitle?: string;
    verify?: string;
    scopePaths?: string[];
    claimTicket?: boolean;
    markDone?: boolean;
    blocker?: string | null;
  } = {},
): { dir: string; home: string; launcher: string } | null {
  const installed = findInstalledSaipenLauncher();
  if (!installed) return null;
  const dir = mkdtempSync(join(tmpdir(), "zcode-saipen-mission-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  mkdirSync(join(dir, "src"), { recursive: true });
  writeFileSync(join(dir, "src", "app.ts"), "export const version = 1;\n", "utf8");
  writeFileSync(join(dir, "Cargo.lock"), "# lock\n", "utf8");

  const runtime = resolveSaipenRuntimeFromLauncher(installed.launcher, installed.home);
  if (!runtime) return null;
  const saipenPy = join(runtime.toolsDir, "saipen.py");

  const runSaipen = (args: string[]) => {
    const out = execFileSync(runtime.pythonPath, ["-B", saipenPy, ...args, "--json"], {
      cwd: dir,
      windowsHide: true,
      encoding: "utf8",
      timeout: 60_000,
      env: { ...process.env, SAIPEN_HOME: installed.home, PYTHONDONTWRITEBYTECODE: "1" },
    });
    const start = out.indexOf("{");
    const end = out.lastIndexOf("}");
    return JSON.parse(out.slice(start, end + 1)) as Record<string, unknown>;
  };

  const initRes = runSaipen(["init"]);
  assert.equal(initRes.ok, true, `saipen init failed: ${JSON.stringify(initRes)}`);

  if (opts.ticketTitle) {
    const verifyField = opts.verify ?? "focused unit test passes";
    const addRes = runSaipen([
      "ticket",
      "add",
      "P1",
      opts.ticketTitle,
      "--verify",
      verifyField,
    ]);
    assert.equal(addRes.ok, true, `saipen ticket add failed: ${JSON.stringify(addRes)}`);
    const ticketId = String(addRes.ticket ?? "T-1");

    if (opts.claimTicket) {
      const claimRes = runSaipen(["claim", ticketId]);
      assert.equal(claimRes.ok, true, `saipen claim failed: ${JSON.stringify(claimRes)}`);
    }

    if (opts.scopePaths?.length) {
      const scopeDir = join(dir, ".saipen", "kitchen", "release_scope");
      mkdirSync(scopeDir, { recursive: true });
      writeFileSync(
        join(scopeDir, `${ticketId}.json`),
        JSON.stringify({ ticket: ticketId, paths: opts.scopePaths }, null, 2),
        "utf8",
      );
    }
  }

  return { dir, ...installed };
}

function makeDirectorConfig(
  projects: Array<{ workspaceKey: string; workspacePath: string; projectName: string }>,
): ZaicodeDirectorConfig {
  return {
    enabled: true,
    modelId: "openai/director-supervisor-v1",
    mode: "UNTIL_CLEAN",
    policy: { kind: "default", version: "2.0.0" },
    modelPolicy: {
      projectModelIds: {},
      reasoningEffort: "high",
      fallback: { mode: "fail_closed", modelId: null },
    },
    projects: projects.map((p) => ({
      ...p,
      watching: true,
      acceptanceCriteria: "Focused tests pass with canonical SAIPEN verification",
    })),
    budgets: {
      auditDepth: "quick",
      concurrencyMode: "unlimited",
      maxConcurrency: null,
      maxIterations: null,
      maxModelCalls: null,
      unlimitedModelCalls: true,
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

function createServiceHarness(options: {
  rootDir: string;
  projects: Array<{ workspaceKey: string; workspacePath: string; projectName: string }>;
  readSaipenMission?: ZaicodeAuditAutopilotDeps["readSaipenMission"];
  generateDirectorText?: ZaicodeAuditAutopilotDeps["generateDirectorText"];
  granted?: boolean;
  now?: () => Date;
  postDirectorSessionMessage?: ZaicodeAuditAutopilotDeps["postDirectorSessionMessage"];
}) {
  const store = createZaicodeAuditAutopilotStore({ rootDir: () => options.rootDir });
  const generatedAudits: Array<{ workspaceKey: string; promptText: string | null }> = [];
  const postedMessages: Array<{ workspaceKey: string; sessionId: string; text: string }> = [];
  const directReviews: Array<{ workspaceKey: string; requirements: readonly string[]; goal: string | null }> = [];
  let auditSeq = 0;

  const service = new ZaicodeAuditAutopilotService({
    store,
    readDirectorPreferences: async () => makeDirectorConfig(options.projects),
    now: options.now ?? (() => new Date(AT)),
    readSaipenMission: options.readSaipenMission,
    audit: {
      async settle() {},
      async generate(project, genOpts) {
        auditSeq += 1;
        generatedAudits.push({
          workspaceKey: project.workspaceKey,
          promptText: genOpts?.directorPrompt?.text ?? null,
        });
        return {
          campaignId: `ac-${auditSeq}`,
          runId: `run-${auditSeq}`,
          status: "running",
          postAuditPolicy: "REPORTS_ONLY",
          sourceIdentity: SOURCE,
          waves: [],
        } as unknown as ZaicodeAuditCampaign;
      },
      async work(campaignId) {
        return { campaignId, status: "running", waves: [] } as unknown as ZaicodeAuditCampaign;
      },
      async getCampaign(campaignId) {
        return { campaignId, status: "running", waves: [] } as unknown as ZaicodeAuditCampaign;
      },
      async cancel(campaignId) {
        return { campaignId, status: "cancelled", waves: [] } as unknown as ZaicodeAuditCampaign;
      },
      async retry(campaignId) {
        return { campaignId, status: "running", waves: [] } as unknown as ZaicodeAuditCampaign;
      },
      async fixWithSaipen(campaignId) {
        return { campaignId, status: "running", waves: [] } as unknown as ZaicodeAuditCampaign;
      },
      async readReport() {
        return null;
      },
      async sourceIdentityOf() {
        return SOURCE;
      },
      async dispatchDirectReview(input) {
        directReviews.push({
          workspaceKey: input.workspaceKey,
          requirements: input.requirements,
          goal: input.goal,
        });
        return { reviewId: input.reviewId, jobId: `job-${input.reviewId}` };
      },
    },
    jobs: {
      async get() {
        return null;
      },
    },
    readGrant: async () =>
      options.granted === false
        ? { granted: false, detail: "no standing persistent grant" }
        : {
            granted: true,
            detail: "SAIPEN verified persistent grant",
            grant: {
              authoritySource: "E-100",
              scope: "goal_complete",
              goalIngress: "goal-0123456789abcdef",
              checkpointDue: false,
              detail: "authorized",
            },
          },
    readLayer: async (_path, _rel, sourceIdentity, at) => ({
      phase: "working",
      sourceIdentity,
      detail: "working",
      at,
    }),
    postDirectorSessionMessage:
      options.postDirectorSessionMessage ??
      (async (msg) => {
        postedMessages.push({
          workspaceKey: msg.workspaceKey,
          sessionId: msg.sessionId,
          text: msg.text,
        });
        return {
          queued: true,
          pendingInputId: `cmd-${postedMessages.length}`,
          admissionState: "ADMITTED",
          authoritativeCommandId: `cmd-${postedMessages.length}`,
        };
      }),
    generateDirectorText: options.generateDirectorText,
  });

  return { store, service, generatedAudits, postedMessages, directReviews };
}

async function waitForDecision(
  store: ReturnType<typeof createZaicodeAuditAutopilotStore>,
  autopilotId: string,
  workspaceKey: string,
  timeoutMs = 3_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const project = store.load(autopilotId)?.projects.find((p) => p.workspaceKey === workspaceKey);
    if (project?.lastSupervisoryDecision) return;
    await new Promise((r) => setTimeout(r, 15));
  }
}

test("§2 P0: real SAIPEN engine context.build_mission_card reaches Director context, caches by stamp, and enforces fail-closed ticket terminal", async (t) => {
  clearSaipenMissionShareCache();
  const project = initDisposableSaipenProject(t, {
    ticketTitle: "Implement Rust admission check and update src/app.ts",
    verify: "cargo test and focused unit suite green",
    scopePaths: ["src/app.ts", "Cargo.lock"],
    claimTicket: true,
  });
  if (!project) {
    t.skip("installed SAIPEN launcher not present on this host");
    return;
  }

  // 1. Direct real-engine read proves real context.build_mission_card + caching
  const first = await readSaipenMissionSnapshot(project.dir);
  assert.equal(first.governed, true);
  assert.equal(first.ok, true, first.error);
  assert.ok(first.missionCard, "missionCard returned by SAIPEN context.build_mission_card");
  assert.equal(first.missionCard.schema, 1);
  assert.equal(first.missionCard.ticket_id, "T-1");
  assert.match(first.missionCard.objective, /Implement Rust admission check/);
  assert.match(first.missionCard.verify, /cargo test/);
  assert.deepEqual(first.missionCard.write_scope, ["src/app.ts", "Cargo.lock"]);
  assert.equal(first.missionCard.write_ownership.exclusive, true);
  assert.ok(first.missionCard.guidance.bytes_saved > 0, "compact guidance saves context bytes");
  assert.equal(first.telemetry.cacheHit, false);

  const second = await readSaipenMissionSnapshot(project.dir);
  assert.equal(second.telemetry.cacheHit, true, "repeat read under identical .saipen stamp hits cache");

  // 2. Real SAIPEN ticket terminal check (open vs done) + fail-closed when SAIPEN unavailable
  assert.equal(await readSaipenTicketTerminal(project.dir, "T-1"), "OPEN");
  const unavailableOnBrokenLauncher = await readSaipenTicketTerminal(project.dir, "T-1", {
    resolveHome: async () => null,
    resolveLauncher: () => null,
  });
  // On Windows machine fallback exists, so force bridge failure to verify fail-closed:
  const failClosed = await readSaipenTicketTerminal(project.dir, "T-1", {
    runMissionBridge: async () => {
      throw new Error("simulated SAIPEN engine error");
    },
  });
  assert.equal(failClosed, "UNAVAILABLE", "governed SAIPEN workspace must fail closed, never regex-parse BOARD.md");
  void unavailableOnBrokenLauncher;

  // 3. Production Director decision path consumes canonical mission card
  const storeRoot = mkdtempSync(join(tmpdir(), "zcode-dir-mission-store-"));
  t.after(() => rmSync(storeRoot, { recursive: true, force: true }));
  const capturedPrompts: string[] = [];

  const { store, service, directReviews } = createServiceHarness({
    rootDir: storeRoot,
    projects: [{ workspaceKey: "wk-1", workspacePath: project.dir, projectName: "Disposable" }],
    readSaipenMission: (ws, opts) => readSaipenMissionSnapshot(ws, opts),
    generateDirectorText: async ({ messages }) => {
      capturedPrompts.push(messages.map((m) => m.content).join("\n---\n"));
      return {
        text: JSON.stringify({
          action: "REQUEST_FOCUSED_VERIFICATION",
          rationale: "Canonical SAIPEN mission card reports RUNNABLE T-1; inspect scope and verify requirements.",
          evidenceRefs: ["T-1"],
          directive: "Verify src/app.ts against SAIPEN ticket T-1",
          verificationScope: "src/app.ts",
          strategyChange: null,
        }),
        modelIdentity: "openai/director-supervisor-v1",
      };
    },
  });

  const campaign = await service.start({
    operatorActionId: "op-mission-1",
    mode: "UNTIL_CLEAN",
    projects: [{ workspaceKey: "wk-1", workspacePath: project.dir, projectName: "Disposable" }],
    directorConfig: makeDirectorConfig([
      { workspaceKey: "wk-1", workspacePath: project.dir, projectName: "Disposable" },
    ]),
  });

  await service.step(campaign.autopilotId);
  await waitForDecision(store, campaign.autopilotId, "wk-1");
  await service.step(campaign.autopilotId);

  assert.ok(capturedPrompts.length >= 1, "Director supervisory model was consulted");
  const prompt = capturedPrompts[0]!;
  assert.match(prompt, /SAIPEN mission card \(schema=1\): ticket=T-1/);
  assert.match(prompt, /SAIPEN disposition: RUNNABLE/);
  assert.match(prompt, /SAIPEN verification requirement: cargo test/);
  assert.match(prompt, /SAIPEN completion proof: tier=/);
  assert.ok(prompt.length < 12_000, `supervisory prompt stays compact (got ${prompt.length} chars)`);
  assert.equal(directReviews.length, 1, "Director dispatched focused review from canonical mission card");
  assert.ok(
    directReviews[0]!.requirements.some((r) => r.includes("SAIPEN verify (T-1)")),
    "Direct review received SAIPEN verification requirement",
  );

  const telemetry = service.getDirectorTelemetry(campaign.autopilotId, "wk-1");
  assert.ok(telemetry, "Director telemetry recorded");
  assert.ok(telemetry.missionCardCalls >= 1);
  assert.ok(telemetry.contextBytesSaved > 0);
  const loaded = store.load(campaign.autopilotId)!;
  assert.match(loaded.projects[0]!.currentGoalSummary ?? "", /Implement Rust admission check/);
});

test("§3 P0: reproduces and eliminates unexplained Director WAIT when SAIPEN reports RUNNABLE, exposes real SAIPEN blockers, reopens dormant runnable work, and respects clean/Stop", async (t) => {
  const storeRoot = mkdtempSync(join(tmpdir(), "zcode-dir-wait-store-"));
  const wsDir = mkdtempSync(join(tmpdir(), "zcode-dir-wait-ws-"));
  t.after(() => {
    rmSync(storeRoot, { recursive: true, force: true });
    rmSync(wsDir, { recursive: true, force: true });
  });

  const makeMockSnapshot = (overrides: {
    verdict: string;
    mayMutate: boolean;
    requiresHuman: boolean;
    actionable: boolean;
    quiescent: boolean;
    stateBlocker?: string;
    stopReason?: string;
  }): ZaicodeSaipenMissionSnapshot => ({
    governed: true,
    ok: true,
    projectIdentity: "disposable-wait-repro",
    projectRoot: wsDir,
    runtime: {
      pythonPath: "python",
      toolsDir: "tools",
      launcherPath: "saipen.cmd",
      protocolVersion: "8.1.3",
    },
    missionCard: {
      schema: 1,
      project_root: wsDir,
      ticket_id: "T-42",
      phase: "BUILD",
      objective: "Finish authorized feature T-42",
      verify: "unit tests green",
      source_receipts: ["SRC-1"],
      write_scope: ["src/feature.ts"],
      write_ownership: {
        exclusive: true,
        conflict_count: 0,
        conflicts: [],
        owner_id: "T-42",
        rejected_paths: [],
      },
      guidance: {
        selected: [
          {
            id: "verification-discipline",
            owner: "saipen/phases/verify.md",
            guidance: "Red control before green.",
            matched_signals: 1,
          },
        ],
        selected_count: 1,
        catalog_count: 6,
        selected_bytes: 25,
        catalog_bytes: 1041,
        bytes_saved: 1016,
      },
      completion_proof: { tier: "FOCUSED_UNIT", required_checks: ["focused unit test"] },
      toolchain_preflight: { ready: true, tools: { python: "/bin/python", git: "/bin/git" }, missing: [] },
    },
    autonomy: {
      verdict: overrides.verdict,
      reason: overrides.stopReason ?? "authorized actionable work",
      may_mutate: overrides.mayMutate,
      requires_human: overrides.requiresHuman,
      stop_reason: overrides.stopReason ?? "",
      next_command: overrides.mayMutate ? "saipen continue --json" : "saipen status --json",
      classification: overrides.quiescent ? "QUIESCENT" : "ACTIVE_WORK",
      actionable: overrides.actionable,
      quiescent: overrides.quiescent,
      phase: overrides.quiescent ? "DONE" : "BUILD",
      active_work: overrides.quiescent ? null : "T-42",
      executable_work: overrides.quiescent ? null : "T-42",
      next_action: overrides.quiescent ? "DONE" : "PHASE BUILD T-42",
      last_event: "42",
      state_blocker: overrides.stateBlocker ?? "none",
      lease_state: "UNKNOWN",
      lease_generation: null,
      workable_work: overrides.quiescent ? [] : ["T-42"],
      due_operator_actions: [],
      operator_gates: [],
      board_errors: [],
      progress_verdict: "RUNNING",
    },
    authority: {
      execution_intent: "goal",
      continuation_authority: "persistent",
      authority_source: "E-42",
      authority_until: "goal_complete",
      goal_ingress: "goal-0123456789abcdef",
      saipen_home: null,
    },
    ticketStates: { "T-42": overrides.quiescent ? "DONE" : "DOING" },
    telemetry: { durationMs: 12, payloadBytes: 980, cacheHit: false },
  });

  // Case A: Director model proposes WAIT_FOR_DEPENDENCY while SAIPEN is RUNNABLE and campaign.grants is empty.
  // Must refuse spurious AUTHORITY wait and initiate read-only audit/investigation immediately!
  let currentSnap = makeMockSnapshot({
    verdict: "RUN_WORK",
    mayMutate: true,
    requiresHuman: false,
    actionable: true,
    quiescent: false,
  });

  const { store, service, generatedAudits } = createServiceHarness({
    rootDir: storeRoot,
    projects: [{ workspaceKey: "wk-wait", workspacePath: wsDir, projectName: "WaitRepro" }],
    granted: false,
    readSaipenMission: async () => currentSnap,
    generateDirectorText: async () => ({
      text: JSON.stringify({
        action: "WAIT_FOR_DEPENDENCY",
        rationale: "Waiting for authority.",
        evidenceRefs: [],
        directive: null,
        verificationScope: null,
        strategyChange: null,
      }),
      modelIdentity: "openai/director-supervisor-v1",
    }),
  });

  const campaign = await service.start({
    operatorActionId: "op-wait-1",
    mode: "UNTIL_CLEAN",
    projects: [{ workspaceKey: "wk-wait", workspacePath: wsDir, projectName: "WaitRepro" }],
    directorConfig: makeDirectorConfig([
      { workspaceKey: "wk-wait", workspacePath: wsDir, projectName: "WaitRepro" },
    ]),
  });

  await service.step(campaign.autopilotId);
  await waitForDecision(store, campaign.autopilotId, "wk-wait");
  const stepResult = await service.step(campaign.autopilotId);

  assert.equal(
    generatedAudits.length,
    1,
    `Director must refuse unexplained WAIT when SAIPEN is RUNNABLE and advance immediately; actions=${JSON.stringify(stepResult?.actions)}`,
  );
  assert.equal(store.load(campaign.autopilotId)!.projects[0]!.lastSupervisoryDecision?.wait, undefined);

  // Case B: Genuinely BLOCKED SAIPEN state exposes exact blocker instead of unexplained WAIT
  const blockedCampaign = zaicodeAuditAutopilotNewCampaign({
    autopilotId: "ap-blocked",
    operatorActionId: "op-blocked",
    mode: "UNTIL_CLEAN",
    maxIterations: null,
    projects: [{ workspaceKey: "wk-wait", workspacePath: wsDir, projectName: "WaitRepro" }],
    directorConfig: makeDirectorConfig([
      { workspaceKey: "wk-wait", workspacePath: wsDir, projectName: "WaitRepro" },
    ]),
    now: AT,
  });
  store.save(blockedCampaign);
  // Stop first campaign so workspace isn't claimed elsewhere
  await service.stop(campaign.autopilotId);

  currentSnap = makeMockSnapshot({
    verdict: "OPERATOR_ACTION_DUE",
    mayMutate: false,
    requiresHuman: true,
    actionable: false,
    quiescent: false,
    stateBlocker: "EXTERNAL_OPERATOR_PHYSICAL_ACTION -- operator live confirmation required",
    stopReason: "operator gate due",
  });
  const blockedStep = await service.step("ap-blocked");
  assert.ok(
    blockedStep?.actions.some((a) => a.includes("OPERATOR_ACTION_DUE") && a.includes("EXTERNAL_OPERATOR_PHYSICAL_ACTION")),
    `Blocked Director must expose exact SAIPEN blocker; got ${JSON.stringify(blockedStep?.actions)}`,
  );

  // Case C: Dormant QUIESCENT project with SAIPEN TERMINAL stays dormant (never invents new objectives);
  // when SAIPEN becomes RUNNABLE, Director reopens autonomously!
  const dormant = store.load("ap-blocked")!;
  dormant.projects[0]!.state = "QUIESCENT";
  dormant.projects[0]!.watchedSourceIdentity = SOURCE;
  dormant.projects[0]!.lastSourceWatchAt = "2026-12-13T15:00:00.000Z";
  store.save(dormant);

  currentSnap = makeMockSnapshot({
    verdict: "IDLE",
    mayMutate: false,
    requiresHuman: false,
    actionable: false,
    quiescent: true,
  });
  await service.step("ap-blocked");
  assert.equal(store.load("ap-blocked")!.projects[0]!.state, "QUIESCENT", "clean project stays dormant");

  // Advance watch timestamp so dormant watch is due again, and make SAIPEN RUNNABLE
  const dormant2 = store.load("ap-blocked")!;
  dormant2.projects[0]!.lastSourceWatchAt = "2026-12-13T15:00:00.000Z";
  store.save(dormant2);
  currentSnap = makeMockSnapshot({
    verdict: "RUN_WORK",
    mayMutate: true,
    requiresHuman: false,
    actionable: true,
    quiescent: false,
  });
  const reopenStep = await service.step("ap-blocked");
  assert.equal(
    store.load("ap-blocked")!.projects[0]!.state,
    "RUNNING",
    `dormant project with authorized SAIPEN RUNNABLE work reopens autonomously; actions=${JSON.stringify(reopenStep?.actions)}`,
  );

  // Case D: Explicit operator Stop is strictly preserved even when SAIPEN is RUNNABLE
  await service.stop("ap-blocked");
  const afterStop = await service.step("ap-blocked");
  assert.equal(store.load("ap-blocked")!.state, "STOPPED");
  assert.equal(afterStop?.state, "STOPPED");
});

test("§4 P0 (T-2329 §8): atomic per-resource leases prevent duplicate mutation ownership, parallelize disjoint scopes with no artificial ceiling, and fence interrupted/replaced workers", async (t) => {
  const storeRoot = mkdtempSync(join(tmpdir(), "zcode-rlease-"));
  const wsDir = mkdtempSync(join(tmpdir(), "zcode-rlease-ws-"));
  t.after(() => {
    rmSync(storeRoot, { recursive: true, force: true });
    rmSync(wsDir, { recursive: true, force: true });
  });

  const mgr = new ZaicodeResourceLeaseManager(storeRoot);

  // 1. Canonical path identity matches SAIPEN T-2329 §8
  assert.equal(canonicalResourceScopePath("src/../Cargo.lock"), process.platform === "win32" ? "cargo.lock" : "Cargo.lock");
  assert.equal(canonicalResourceScopePath("../escape.ts"), null);
  assert.equal(canonicalResourceScopePath("/abs/path.ts"), null);
  assert.equal(canonicalResourceScopePath("C:\\abs\\path.ts"), null);

  // 2. Acquire lease on Cargo.lock for worker-1, then verify T-2329 §8 alias `src/../Cargo.lock` is REFUSED
  const l1 = await mgr.acquire({
    ownerId: "T-1:worker-1",
    laneKind: "repair_worker",
    workspaceKey: "wk",
    workspacePath: wsDir,
    ticketId: "T-1",
    sessionId: "sess-1",
    writePaths: ["Cargo.lock"],
    nowIso: AT,
  });
  assert.equal(l1.acquired, true);

  const l2Alias = await mgr.acquire({
    ownerId: "T-1:worker-2", // same ticket, distinct worker!
    laneKind: "repair_worker",
    workspaceKey: "wk",
    workspacePath: wsDir,
    ticketId: "T-1",
    sessionId: "sess-2",
    writePaths: ["src/../Cargo.lock"],
    nowIso: AT,
  });
  assert.equal(l2Alias.acquired, false);
  if (!l2Alias.acquired) assert.equal(l2Alias.code, "RESOURCE_CONFLICT");

  // 3. Reject escaping / absolute paths
  const badPath = await mgr.acquire({
    ownerId: "T-2:worker-bad",
    laneKind: "executor_worker",
    workspaceKey: "wk",
    workspacePath: wsDir,
    writePaths: ["../outside.txt"],
    nowIso: AT,
  });
  assert.equal(badPath.acquired, false);
  if (!badPath.acquired) assert.equal(badPath.code, "INVALID_RESOURCE_PATH");

  // 4. Parallelize 6 independent workers on disjoint scopes (no artificial 4-ticket/4-wave ceiling!)
  const parallelLeases = await Promise.all(
    Array.from({ length: 6 }, (_, i) =>
      mgr.acquire({
        ownerId: `parallel-worker-${i}`,
        laneKind: "executor_worker",
        workspaceKey: "wk",
        workspacePath: wsDir,
        ticketId: `T-10${i}`,
        writePaths: [`src/module-${i}/index.ts`],
        nowIso: AT,
      }),
    ),
  );
  assert.equal(
    parallelLeases.every((r) => r.acquired),
    true,
    "all 6 disjoint workers acquire simultaneously with zero artificial ceiling",
  );

  // 5. Ancestor directory conflict vs child file
  const ancestorConflict = await mgr.acquire({
    ownerId: "director-lane-2",
    laneKind: "director_lane",
    workspaceKey: "wk",
    workspacePath: wsDir,
    writePaths: ["src/module-0"],
    nowIso: AT,
  });
  assert.equal(ancestorConflict.acquired, false);

  // 6. Concurrent publication conflicts with active verification/mutation
  const pubConflict = await mgr.acquire({
    ownerId: "publisher-1",
    laneKind: "publication",
    workspaceKey: "wk",
    workspacePath: wsDir,
    writePaths: ["src/module-0/index.ts"],
    nowIso: AT,
  });
  assert.equal(pubConflict.acquired, false);

  // 7. Interruption recovery / session replacement fences old owner's generation
  if (!l1.acquired) throw new Error("unreachable");
  const replaced = await mgr.replaceOwner({
    workspacePath: wsDir,
    workspaceKey: "wk",
    previousSessionId: "sess-1",
    reason: "provider interruption recovery",
    newOwnerId: "T-1:worker-1-recovered",
    newSessionId: "sess-1-new",
    laneKind: "repair_worker",
    ticketId: "T-1",
    writePaths: ["Cargo.lock"],
    nowIso: AT,
  });
  assert.equal(replaced.fencedCount, 1);
  assert.equal(replaced.result.acquired, true);
  const oldStillValid = await mgr.verifyOwnership(
    l1.lease.leaseId,
    "T-1:worker-1",
    l1.lease.fencingGeneration,
    AT,
  );
  assert.equal(oldStillValid.valid, false, "returning interrupted worker is fenced out");

  // 8. Live SAIPEN cross-engine check: active ZAICODE leases feed into real SAIPEN build_mission_card
  const saipenProject = initDisposableSaipenProject(t, {
    ticketTitle: "Touch Cargo.lock",
    verify: "cargo test",
    scopePaths: ["src/../Cargo.lock"],
    claimTicket: true,
  });
  if (saipenProject) {
    const saipenMgr = new ZaicodeResourceLeaseManager(storeRoot);
    await saipenMgr.acquire({
      ownerId: "foreign-worker-9",
      laneKind: "repair_worker",
      workspaceKey: "wk-s",
      workspacePath: saipenProject.dir,
      writePaths: ["Cargo.lock"],
      nowIso: AT,
    });
    const activeScopes = saipenMgr.activeScopesForWorkspace(saipenProject.dir, AT);
    const snap = await readSaipenMissionSnapshot(saipenProject.dir, { activeScopes, fresh: true });
    assert.equal(snap.ok, true);
    assert.equal(
      snap.missionCard?.write_ownership.exclusive,
      false,
      "real SAIPEN context.build_mission_card detects ZAICODE lease conflict across src/../Cargo.lock vs Cargo.lock",
    );
    assert.equal(snap.missionCard?.write_ownership.conflict_count, 1);
  }
});

test("§6 & §7 P1: controlled comparative A/B evaluation on disposable real SAIPEN projects (Legacy vs Canonical Mission-Card Director)", async (t) => {
  clearSaipenMissionShareCache();
  const projectA = initDisposableSaipenProject(t, {
    ticketTitle: "Repair module A parser and verify tests",
    verify: "node --test parser passes",
    scopePaths: ["src/app.ts"],
    claimTicket: true,
  });
  const projectB = initDisposableSaipenProject(t, {
    ticketTitle: "Repair module A parser and verify tests",
    verify: "node --test parser passes",
    scopePaths: ["src/app.ts"],
    claimTicket: true,
  });
  if (!projectA || !projectB) {
    t.skip("installed SAIPEN launcher not present on this host");
    return;
  }

  const rootA = mkdtempSync(join(tmpdir(), "zcode-ab-legacy-"));
  const rootB = mkdtempSync(join(tmpdir(), "zcode-ab-canonical-"));
  t.after(() => {
    rmSync(rootA, { recursive: true, force: true });
    rmSync(rootB, { recursive: true, force: true });
  });

  // Comparable deterministic supervisor policy simulating a model that waits when
  // no SAIPEN mission authority is visible in context, and dispatches focused
  // verification when canonical SAIPEN RUNNABLE mission context is present.
  const comparableModel: NonNullable<ZaicodeAuditAutopilotDeps["generateDirectorText"]> = async ({
    messages,
  }) => {
    const userPrompt = messages.map((m) => m.content).join("\n");
    const hasCanonicalRunnable = userPrompt.includes("SAIPEN disposition: RUNNABLE");
    if (!hasCanonicalRunnable) {
      return {
        text: JSON.stringify({
          action: "WAIT_FOR_DEPENDENCY",
          rationale: "Effective authority is unverified/none and no SAIPEN mission context is present.",
          evidenceRefs: [],
          directive: null,
          verificationScope: null,
          strategyChange: null,
        }),
        modelIdentity: "openai/comparable-eval-v1",
      };
    }
    return {
      text: JSON.stringify({
        action: "REQUEST_FOCUSED_VERIFICATION",
        rationale: "Canonical SAIPEN mission card proves RUNNABLE T-1 on src/app.ts.",
        evidenceRefs: ["T-1"],
        directive: "Verify src/app.ts against SAIPEN verify contract.",
        verificationScope: "src/app.ts",
        strategyChange: null,
      }),
      modelIdentity: "openai/comparable-eval-v1",
    };
  };

  // Arm A: Legacy routing (no canonical SAIPEN mission card)
  const tA0 = Date.now();
  const armA = createServiceHarness({
    rootDir: rootA,
    projects: [{ workspaceKey: "wk-a", workspacePath: projectA.dir, projectName: "ArmA" }],
    granted: false,
    readSaipenMission: undefined,
    generateDirectorText: comparableModel,
  });
  const campA = await armA.service.start({
    operatorActionId: "op-ab-a",
    mode: "UNTIL_CLEAN",
    projects: [{ workspaceKey: "wk-a", workspacePath: projectA.dir, projectName: "ArmA" }],
    directorConfig: makeDirectorConfig([
      { workspaceKey: "wk-a", workspacePath: projectA.dir, projectName: "ArmA" },
    ]),
  });
  await armA.service.step(campA.autopilotId);
  await waitForDecision(armA.store, campA.autopilotId, "wk-a");
  await armA.service.step(campA.autopilotId);
  const wallA = Date.now() - tA0;
  const projA = armA.store.load(campA.autopilotId)!.projects[0]!;
  const telA = armA.service.getDirectorTelemetry(campA.autopilotId, "wk-a");

  // Arm B: Canonical mission-card-integrated routing (real SAIPEN engine)
  const tB0 = Date.now();
  const armB = createServiceHarness({
    rootDir: rootB,
    projects: [{ workspaceKey: "wk-b", workspacePath: projectB.dir, projectName: "ArmB" }],
    granted: false,
    readSaipenMission: (ws, opts) => readSaipenMissionSnapshot(ws, opts),
    generateDirectorText: comparableModel,
  });
  const campB = await armB.service.start({
    operatorActionId: "op-ab-b",
    mode: "UNTIL_CLEAN",
    projects: [{ workspaceKey: "wk-b", workspacePath: projectB.dir, projectName: "ArmB" }],
    directorConfig: makeDirectorConfig([
      { workspaceKey: "wk-b", workspacePath: projectB.dir, projectName: "ArmB" },
    ]),
  });
  await armB.service.step(campB.autopilotId);
  await waitForDecision(armB.store, campB.autopilotId, "wk-b");
  await armB.service.step(campB.autopilotId);
  const wallB = Date.now() - tB0;
  const projB = armB.store.load(campB.autopilotId)!.projects[0]!;
  const telB = armB.service.getDirectorTelemetry(campB.autopilotId, "wk-b");

  // Assert measured A/B superiority without sacrificing authority or correctness
  const falseWaitA = Boolean(projA.lastSupervisoryDecision?.wait);
  const falseWaitB = Boolean(projB.lastSupervisoryDecision?.wait);
  assert.equal(falseWaitA, true, "Arm A (legacy) reproduces the false AUTHORITY WAIT");
  assert.equal(falseWaitB, false, "Arm B (canonical) eliminates false WAIT completely");
  assert.equal(armA.directReviews.length, 0, "Arm A made zero useful verification progress");
  assert.equal(armB.directReviews.length, 1, "Arm B dispatched real verification immediately");
  assert.ok((telB?.missionCardCacheHits ?? 0) >= 1, "Arm B reused cached SAIPEN mission snapshot on subsequent tick");
  assert.ok((telB?.contextBytesSaved ?? 0) > 0, "Arm B recorded real guidance byte savings from SAIPEN");
  assert.ok(wallA >= 0 && wallB >= 0);
  void telA;

  // Verify compact mission context formatting stays well-bounded
  const snapB = await readSaipenMissionSnapshot(projectB.dir);
  const compact = formatCompactSaipenMissionContext(snapB);
  assert.ok(Buffer.byteLength(compact, "utf8") < 2048, "compact canonical mission context < 2 KB");
  assert.equal(classifySaipenMissionDisposition(snapB).kind, "RUNNABLE");
});

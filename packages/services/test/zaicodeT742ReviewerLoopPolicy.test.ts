import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  buildZaicodeAuditLoopReviewProtocol,
  normalizeZaicodeAuditReview,
  zaicodeAuditFindingIsActionableDefect,
  type ZaicodeReviewerMode,
} from "@zcode/shared";
import { ZaicodeAgentRepo } from "../src/zaicode/zaicodeAgentRepo.js";
import { ZaicodeAgentService } from "../src/zaicode/zaicodeAgentService.js";
import { ZaicodeJobRepo } from "../src/zaicode/zaicodeJobRepo.js";
import { ZaicodeJobService } from "../src/zaicode/zaicodeJobService.js";
import { ZaicodeAuditLoopService } from "../src/zaicode/zaicodeAuditLoopService.js";
import type { ZaicodeJobExecutor } from "../src/zaicode/zaicodeJobs.js";

const REVIEW_FILE_RE = /Write the review artifact to this exact file, creating it:\r?\n(.+)/;
const IDENTITY_RE = /(AUDIT_LOOP_REVIEW_IDENTITY: .+)/;
const JOB_RE = /AuditLoop (\S+) c(\d+) (review|fix)/;

function makeReviewArtifact(identityLine: string, findings: Record<string, unknown>[]): string {
  return [
    identityLine,
    "",
    "AUDIT_LOOP_REVIEW_BEGIN",
    JSON.stringify(
      {
        verdict: findings.length > 0 ? "findings" : "clean",
        findings,
        deterministicChecks: [{ command: "node -e process.exit(0)", exitCode: 0 }],
        unknowns: [],
        requiredValidation: [],
        remainingRisks: [],
        stopRecommendation: null,
      },
      null,
      2,
    ),
    "AUDIT_LOOP_REVIEW_END",
    "STATUS: AUDIT_LOOP_REVIEW: COMPLETE",
  ].join("\n");
}

async function createHarness(options: {
  reviewerMode: () => ZaicodeReviewerMode;
  reviewFindings: () => Record<string, unknown>[];
  onReviewWritten?: () => void;
}) {
  const dir = await mkdtemp(join(tmpdir(), "zaicode-t742-loop-"));
  const workspace = join(dir, "repo");
  mkdirSync(workspace, { recursive: true });
  writeFileSync(join(workspace, "index.ts"), "export const answer = 42;\n");

  const dbPath = join(dir, "jobs.sqlite");
  const agentRepo = new ZaicodeAgentRepo(dbPath, 500);
  const agentService = new ZaicodeAgentService({ repo: agentRepo });
  const jobRepo = new ZaicodeJobRepo(dbPath, 500);
  let dispatchedFixJobs = 0;
  let dispatchedReviewJobs = 0;
  let jobServiceRef: ZaicodeJobService | null = null;

  function scheduleOutcome(job: { id: string; runId?: string; attempt: number }): void {
    setTimeout(() => {
      void jobServiceRef
        ?.reportRunOutcome({
          jobId: job.id,
          runId: job.runId ?? "",
          attempt: job.attempt,
          outcome: "succeeded",
          resultSummary: "done",
        })
        .catch(() => undefined);
    }, 0);
  }

  const executor: ZaicodeJobExecutor = async ({ job }) => {
    const match = JOB_RE.exec(job.title);
    if (match?.[3] === "review") {
      dispatchedReviewJobs += 1;
      const file = REVIEW_FILE_RE.exec(job.instructions)?.[1]?.trim() ?? "";
      const identityLine = IDENTITY_RE.exec(job.instructions)?.[1]?.trim() ?? "";
      mkdirSync(join(file, ".."), { recursive: true });
      writeFileSync(file, makeReviewArtifact(identityLine, options.reviewFindings()), "utf8");
      options.onReviewWritten?.();
    } else if (match?.[3] === "fix") {
      dispatchedFixJobs += 1;
    }
    scheduleOutcome(job);
    return { sessionId: `sess-${job.id}` };
  };

  const jobService = new ZaicodeJobService({
    repo: jobRepo,
    getAgent: (agentId) => agentService.get(agentId),
    getExecutor: () => executor,
  });
  jobServiceRef = jobService;
  await jobService.ensureReady();
  await jobService.setAutoRun(true);

  const implementer = await agentService.create({
    name: "Implementer",
    role: "implementer",
    instructions: "Implement features",
    model: "test/model",
  });
  await agentService.create({
    name: "Auditor",
    role: "auditor",
    instructions: "Audit read-only",
    model: "test/model",
  });

  const seedJob = await jobService.create({
    workspaceKey: "ws-proj",
    workspacePath: workspace,
    agentId: implementer.id,
    title: "Implement feature",
    instructions: "Do work",
  });
  await new Promise((resolve) => setTimeout(resolve, 120));

  const loops = new ZaicodeAuditLoopService({
    jobService,
    agentService,
    rootDir: () => join(dir, "loops"),
    runGates: async () => [{ command: "node -e process.exit(0)", exitCode: 0 }],
    resolveProjectReviewerMode: () => options.reviewerMode(),
  });
  await loops.setEnabled(true);

  async function completeAllRunningJobs(): Promise<void> {
    for (let i = 0; i < 40; i += 1) {
      const listed = await jobService.list({ workspaceKey: "ws-proj" });
      const active = listed.jobs.filter((job) => !["completed", "failed", "cancelled"].includes(job.status));
      if (active.length === 0) return;
      await new Promise((resolve) => setTimeout(resolve, 40));
    }
  }

  return {
    dir,
    workspace,
    seedJob,
    implementer,
    loops,
    completeAllRunningJobs,
    counts: () => ({ dispatchedReviewJobs, dispatchedFixJobs }),
    cleanup: async () => {
      jobRepo.close();
      agentRepo.close();
      await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    },
  };
}

test("T-742 §7: protocol names defect vs preference categories and normalizer enforces them", () => {
  const protocol = buildZaicodeAuditLoopReviewProtocol().join("\n");
  assert.match(protocol, /functional_defect/);
  assert.match(protocol, /security_or_correctness/);
  assert.match(protocol, /optional_improvement/);
  assert.match(protocol, /architectural_preference/);
  assert.match(protocol, /cosmetic/);
  assert.match(protocol, /NEVER trigger corrective rework/i);

  const parsed = normalizeZaicodeAuditReview(
    makeReviewArtifact("AUDIT_LOOP_REVIEW_IDENTITY: l1#1 fp", [
      {
        severity: "low",
        category: "cosmetic",
        location: "index.ts:1",
        evidence: "naming style",
        expected: "camelCase",
        observed: "snake_case",
        reproduction: "read index.ts",
        acceptance: "rename",
      },
      {
        severity: "high",
        category: "functional_defect",
        location: "index.ts:1",
        evidence: "wrong return value",
        expected: "42",
        observed: "0",
        reproduction: "run test",
        acceptance: "returns 42",
      },
    ]),
  );
  assert.equal(parsed.ok, true);
  if (!parsed.ok) return;
  assert.equal(zaicodeAuditFindingIsActionableDefect(parsed.findings[0]!), false);
  assert.equal(zaicodeAuditFindingIsActionableDefect(parsed.findings[1]!), true);
});

test("T-742 R02/R15: project reviewerMode OFF refuses automatic admission while manual review still works", async () => {
  const h = await createHarness({
    reviewerMode: () => "off",
    reviewFindings: () => [],
  });
  try {
    const auto = await h.loops.admit({
      workspaceKey: "ws-proj",
      workspacePath: h.workspace,
      projectName: "proj",
      executor: { agentId: h.implementer.id, jobId: h.seedJob.id, sessionId: null },
      taskId: "T-1",
      goalId: null,
      terminalDisposition: "job succeeded",
      authorityRef: null,
      autoAudits: true,
    });
    assert.equal(auto.ok, false);
    if (!auto.ok) assert.equal(auto.code, "AUDIT_MODE_DISABLED");

    const manual = await h.loops.auditNow({
      workspaceKey: "ws-proj",
      workspacePath: h.workspace,
      projectName: "proj",
      executor: { agentId: h.implementer.id, jobId: h.seedJob.id, sessionId: null },
      taskId: "T-1",
      goalId: null,
      terminalDisposition: "manual audit",
      authorityRef: "operator",
      autoAudits: false,
    });
    assert.equal(manual.ok, true);
  } finally {
    await h.cleanup();
  }
});

test("T-742 R07/R08: project reviewerMode ADVISORY runs review and records findings without dispatching automatic rework", async () => {
  const h = await createHarness({
    reviewerMode: () => "advisory",
    reviewFindings: () => [
      {
        severity: "high",
        category: "functional_defect",
        location: "index.ts:1",
        evidence: "wrong export",
        expected: "42",
        observed: "41",
        reproduction: "import answer",
        acceptance: "answer === 42",
      },
    ],
  });
  try {
    const admitted = await h.loops.admit({
      workspaceKey: "ws-proj",
      workspacePath: h.workspace,
      projectName: "proj",
      executor: { agentId: h.implementer.id, jobId: h.seedJob.id, sessionId: null },
      taskId: "T-2",
      goalId: null,
      terminalDisposition: "job succeeded",
      authorityRef: null,
      autoAudits: true,
    });
    assert.equal(admitted.ok, true);
    if (!admitted.ok) return;

    await h.loops.advance(admitted.run.loopId);
    await h.completeAllRunningJobs();
    const after = await h.loops.advance(admitted.run.loopId);
    assert.equal(after?.state, "WAITING_OPERATOR");
    assert.equal(after?.blocker?.code, "REVIEWER_ADVISORY_ONLY");
    assert.equal(after?.unresolvedFindings.length, 1);
    assert.equal(h.counts().dispatchedReviewJobs, 1);
    assert.equal(h.counts().dispatchedFixJobs, 0, "ADVISORY must never dispatch automatic rework");
  } finally {
    await h.cleanup();
  }
});

test("T-742 R06: toggling project reviewerMode OFF during an active review prevents late results from dispatching automatic rework", async () => {
  let mode: ZaicodeReviewerMode = "auto";
  const h = await createHarness({
    reviewerMode: () => mode,
    reviewFindings: () => [
      {
        severity: "high",
        category: "regression",
        location: "index.ts:1",
        evidence: "regression found",
        expected: "pass",
        observed: "fail",
        reproduction: "run test",
        acceptance: "passes",
      },
    ],
    onReviewWritten: () => {
      mode = "off";
    },
  });
  try {
    const admitted = await h.loops.admit({
      workspaceKey: "ws-proj",
      workspacePath: h.workspace,
      projectName: "proj",
      executor: { agentId: h.implementer.id, jobId: h.seedJob.id, sessionId: null },
      taskId: "T-3",
      goalId: null,
      terminalDisposition: "job succeeded",
      authorityRef: null,
      autoAudits: true,
    });
    assert.equal(admitted.ok, true);
    if (!admitted.ok) return;

    await h.loops.advance(admitted.run.loopId);
    await h.completeAllRunningJobs();
    const after = await h.loops.advance(admitted.run.loopId);
    assert.equal(after?.state, "WAITING_OPERATOR");
    assert.equal(after?.blocker?.code, "REVIEWER_DISABLED");
    assert.equal(h.counts().dispatchedFixJobs, 0, "late review after REV OFF must not dispatch rework");
  } finally {
    await h.cleanup();
  }
});

test("T-742 §7: preference/cosmetic-only findings never trigger corrective rework even in AUTO mode", async () => {
  const h = await createHarness({
    reviewerMode: () => "auto",
    reviewFindings: () => [
      {
        severity: "low",
        category: "architectural_preference",
        location: "index.ts:1",
        evidence: "could split into helper",
        expected: "helper file",
        observed: "inline export",
        reproduction: "read index.ts",
        acceptance: "extract helper",
      },
      {
        severity: "low",
        category: "cosmetic",
        location: "index.ts:1",
        evidence: "comment style",
        expected: "jsdoc",
        observed: "line comment",
        reproduction: "read index.ts",
        acceptance: "use jsdoc",
      },
    ],
  });
  try {
    const admitted = await h.loops.admit({
      workspaceKey: "ws-proj",
      workspacePath: h.workspace,
      projectName: "proj",
      executor: { agentId: h.implementer.id, jobId: h.seedJob.id, sessionId: null },
      taskId: "T-4",
      goalId: null,
      terminalDisposition: "job succeeded",
      authorityRef: null,
      autoAudits: true,
    });
    assert.equal(admitted.ok, true);
    if (!admitted.ok) return;

    await h.loops.advance(admitted.run.loopId);
    await h.completeAllRunningJobs();
    const after = await h.loops.advance(admitted.run.loopId);
    assert.equal(after?.state, "WAITING_OPERATOR");
    assert.equal(after?.blocker?.code, "REVIEWER_PREFERENCE_ONLY");
    assert.equal(after?.unresolvedFindings.length, 0);
    assert.equal(h.counts().dispatchedFixJobs, 0, "preferences/cosmetics must never trigger corrective rework");
  } finally {
    await h.cleanup();
  }
});

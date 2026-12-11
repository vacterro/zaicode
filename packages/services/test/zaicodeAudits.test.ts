import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, readdirSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { resolveZaicodeReviewerPolicy, zaicodeAuditCampaignIsActive, zaicodeAuditIdle } from "@zcode/shared";
import { ZaicodeAgentRepo } from "../src/zaicode/zaicodeAgentRepo.js";
import { ZaicodeAgentService } from "../src/zaicode/zaicodeAgentService.js";
import { ZaicodeJobRepo } from "../src/zaicode/zaicodeJobRepo.js";
import { ZaicodeJobService } from "../src/zaicode/zaicodeJobService.js";
import { ZaicodeAuditService } from "../src/zaicode/zaicodeAuditService.js";
import type { ZaicodeJobExecutor } from "../src/zaicode/zaicodeJobs.js";

/**
 * T-66 (SRC-049) + Wave 5: the A3 campaign machine on the ZAICODE queue, under
 * the AUDAPACK Quick3 contract.
 *
 * The fake executor is the model's stand-in, and it behaves like one: it reads
 * what the wave prompt TOLD it — where to write, which run it belongs to, which
 * predecessor digest it must chain to — and writes a report that obeys the
 * contract. A test that wants an invalid report simply writes one that does
 * not, and the service has to refuse it.
 */

const sha256 = (text: string) => createHash("sha256").update(text, "utf8").digest("hex");

const WS = { workspaceKey: "ws-1", workspacePath: "C:\\proj\\_ZAICODE", projectName: "_ZAICODE" };

test("T-337: project AUTO overrides survive reopen and preserve peers, defaults and run identity", async () => {
  const h = await createHarness(null);
  try {
    await h.audits.setSmartMode(true);
    const runId = (await h.audits.getState()).runId;
    await h.audits.setProjectAutoSettings("host-A/project", { smartMode: false, autoAudits: false, maxCycles: 2 });
    await h.audits.setProjectAutoSettings("host-B/project", { smartMode: true });
    await h.audits.setAutoAudits(false);
    const reopened = new ZaicodeAuditService({ jobService: h.jobService, agentService: h.agentService, rootDir: () => h.auditRoot });
    const state = await reopened.getState();
    assert.equal(state.smartMode, true);
    assert.equal(state.autoAudits, false);
    assert.equal(state.runId, runId);
    assert.deepEqual(state.autoProjects, {
      "host-A/project": { smartMode: false, autoAudits: false, maxCycles: 2 },
      "host-B/project": { smartMode: true },
    });
    await reopened.setProjectAutoSettings("host-A/project", null);
    assert.deepEqual((await h.audits.getState()).autoProjects, { "host-B/project": { smartMode: true } });
    await assert.rejects(() => reopened.setProjectAutoSettings(" ", { smartMode: true }), /project/i);
  } finally { await h.dispose(); }
});

test("T-337: global OFF admits only an enabled project, including its A3 override", async () => {
  const h = await createHarness(null, undefined, () => "## TODO\n\n## DONE\n");
  try {
    const peer = { ...WS, workspaceKey: "ws-2", workspacePath: "C:\\proj\\peer" };
    await h.audits.publishProjects([{ ...peer, noWorkConfirmed: true }, { ...WS, noWorkConfirmed: true }]);
    await h.audits.setAutoAudits(false);
    await h.audits.setProjectAutoSettings(WS.workspaceKey, { smartMode: true, autoAudits: true });
    assert.deepEqual((await h.audits.smartSweep()).started, [WS.workspacePath]);
    assert.equal((await h.audits.getState()).smartMode, false, "project-only admission never enables the global default");
    assert.deepEqual((await h.audits.smartSweep()).started, [], "accepted work cannot start twice");
  } finally { await h.dispose(); }
});

test("T-337: global ON respects an OFF project while admitting its enabled peer", async () => {
  const h = await createHarness(null, undefined, () => "## TODO\n\n## DONE\n");
  try {
    const peer = { ...WS, workspaceKey: "ws-2", workspacePath: "C:\\proj\\peer" };
    await h.audits.publishProjects([{ ...WS, noWorkConfirmed: true }, { ...peer, noWorkConfirmed: true }]);
    await h.audits.setSmartMode(true);
    await h.audits.setProjectAutoSettings(WS.workspaceKey, { smartMode: false });
    assert.deepEqual((await h.audits.smartSweep()).started, [peer.workspacePath]);
  } finally { await h.dispose(); }
});

test("T-337: disabling a project during queue inspection rejects stale automatic admission", async () => {
  const h = await createHarness(null, undefined, () => "## TODO\n\n## DONE\n");
  try {
    await h.audits.publishProjects([{ ...WS, noWorkConfirmed: true }]);
    await h.audits.setSmartMode(true);
    const originalList = h.jobService.list.bind(h.jobService);
    let inspected = false;
    h.jobService.list = async (input) => {
      if (!inspected) {
        inspected = true;
        await h.audits.setProjectAutoSettings(WS.workspaceKey, { smartMode: false });
      }
      return originalList(input);
    };
    assert.deepEqual((await h.audits.smartSweep()).started, []);
    assert.equal((await originalList({})).jobs.length, 0);
  } finally { await h.dispose(); }
});

/** What the prompt tells the auditor, as the auditor reads it back. */
interface WaveCtx {
  slug: string;
  projectName: string;
  runId: string;
  predecessorSha: string | null;
  path: string;
  title: string;
  ticketPrefix: string;
  fields: string[];
  noFindings: string;
  doneMarker: string;
  terminalLine: string;
  classifications: string[] | null;
}

/** null = the wave produces nothing and stays running, like a session at work. */
type ReportFactory = (ctx: WaveCtx) => string | null;

const QUICK3: Record<string, Omit<WaveCtx, "slug" | "projectName" | "runId" | "predecessorSha" | "path">> = {
  core: {
    title: "AUDIT CORE",
    ticketPrefix: "CORE-",
    fields: ["EVIDENCE", "DEFECT", "REPAIR", "VERIFY"],
    noFindings: "NO VERIFIED CORE DEFECTS.",
    doneMarker: "CORE_DONE_WHEN:",
    terminalLine: "STATUS: AUDIT_CORE: COMPLETE",
    classifications: null,
  },
  second: {
    title: "AUDIT SECOND WAVE",
    ticketPrefix: "W2-",
    fields: ["EVIDENCE", "DEFECT", "REPAIR", "VERIFY"],
    noFindings: "NO NEW VERIFIED SECOND-WAVE DEFECTS.",
    doneMarker: "SECOND_WAVE_DONE_WHEN:",
    terminalLine: "STATUS: SECOND_WAVE: COMPLETE",
    classifications: null,
  },
  performance: {
    title: "AUDIT PERFORMANCE / STABILITY / EFFECTIVENESS",
    ticketPrefix: "PERF-",
    fields: ["EVIDENCE", "ISSUE", "OPTIMIZE", "GUARDRAIL", "VERIFY"],
    noFindings: "NO MATERIAL PERFORMANCE/STABILITY FINDINGS.",
    doneMarker: "PERFORMANCE_DONE_WHEN:",
    terminalLine: "STATUS: PERFORMANCE: COMPLETE",
    classifications: ["PROVEN BOTTLENECK", "STRONGLY EVIDENCED WASTE", "LOW-RISK SIMPLIFICATION"],
  },
};

const SLUGS: Record<string, string> = {
  core: "AUDIT_CORE",
  second: "AUDIT_SECOND_WAVE",
  performance: "AUDIT_PERFORMANCE",
};

/** Read the wave's own contract back out of the prompt the model was given. */
function readWaveCtx(instructions: string): WaveCtx | null {
  const path = /Write the report to this exact file[^\n]*\n(.+)/.exec(instructions)?.[1]?.trim();
  if (!path) return null;
  const slug = /__0\d_([A-Z_]+)\.md$/.exec(path)?.[1] ?? "";
  const waveId = Object.keys(SLUGS).find((key) => SLUGS[key] === slug);
  if (!waveId) return null;
  const spec = QUICK3[waveId]!;
  return {
    slug,
    projectName: /- Project: (.*?) \(/.exec(instructions)?.[1] ?? "",
    runId: /- Run id: (\S+)/.exec(instructions)?.[1] ?? "",
    predecessorSha: /predecessor artifact sha256 `([0-9a-f]{64})`/.exec(instructions)?.[1] ?? null,
    path,
    ...spec,
  };
}

/** A report that satisfies the Quick3 gate: identity, findings, machine lines. */
function validReport(ctx: WaveCtx, withFindings = true): string {
  const lines: string[] = [`# ${ctx.title}`, "", `- Project: ${ctx.projectName}`, `- Run id: ${ctx.runId}`];
  if (withFindings) {
    // The fields are this wave's OWN list, verbatim. Emitting Core's names into
    // a Performance report is exactly the defect the gate exists to catch, so
    // the fixture walks the profile rather than hard-coding a shape.
    const body: Record<string, string> = {
      EVIDENCE: "packages/services/src/zaicode/zaicodeJobService.ts:210",
      DEFECT: "a completed job leaves the campaign on running until the next poll",
      ISSUE: "each completed wave costs one extra poll before the campaign advances",
      OPTIMIZE: "reconcile inside reportRunOutcome",
      REPAIR: "reconcile the terminal state inside reportRunOutcome",
      GUARDRAIL: "a regression that polls twice must still see one dispatch",
      VERIFY: "the focused service suite covers the double poll",
    };
    lines.push(
      "",
      `### ${ctx.ticketPrefix}1 the job queue never releases a finished wave`,
      ...ctx.fields.map((field) => `${field}: ${body[field] ?? "see the evidence"}`),
    );
    if (ctx.classifications) {
      lines.push(`Classification: ${ctx.classifications[2]} — the poll interval is the only cost`);
    }
  } else {
    lines.push("", ctx.noFindings);
  }
  if (ctx.predecessorSha) lines.push(`- Predecessor sha256: ${ctx.predecessorSha}`);
  lines.push("", `${ctx.doneMarker} every finding names a file, a line and a check`, "");
  // The terminal line is LAST. That is the whole gate: a report that merely
  // mentions it is not a finished wave.
  lines.push(ctx.terminalLine);
  return lines.join("\n");
}

function allValid(): ReportFactory {
  return (ctx) => validReport(ctx);
}

function makeExecutor(
  factory: ReportFactory,
  writes: string[],
  getJobService: () => ZaicodeJobService,
): ZaicodeJobExecutor {
  return async ({ job }) => {
    const ctx = readWaveCtx(job.instructions);
    if (!ctx) return { sessionId: `session-${job.id}` };
    const body = factory(ctx);
    if (body === null) {
      // A wave that produced nothing stays running, like a session at work.
      return { sessionId: `session-${job.id}` };
    }
    await mkdir(join(ctx.path, ".."), { recursive: true });
    await writeFile(ctx.path, body, "utf8");
    writes.push(ctx.slug);
    const runId = job.runId ?? "";
    const attempt = job.attempt;
    setTimeout(() => {
      void getJobService()
        .reportRunOutcome({ jobId: job.id, runId, attempt, outcome: "succeeded", resultSummary: "audit wave done" })
        .catch(() => undefined);
    }, 0);
    return { sessionId: `session-${job.id}` };
  };
}

interface Harness {
  dir: string;
  auditRoot: string;
  agentService: ZaicodeAgentService;
  jobService: ZaicodeJobService;
  audits: ZaicodeAuditService;
  writes: string[];
  dispose: () => Promise<void>;
}

async function createHarness(
  factory: ReportFactory,
  logger?: { warn(message: string): void },
  readBoard?: () => string | null,
  refuseCancel?: string,
): Promise<Harness> {
  const dir = await mkdtemp(join(tmpdir(), "zaicode-audit-"));
  const dbPath = join(dir, "tasks-index.sqlite");
  const auditRoot = join(dir, "audits");
  const agentRepo = new ZaicodeAgentRepo(dbPath, 500);
  const agentService = new ZaicodeAgentService({ repo: agentRepo });
  const jobRepo = new ZaicodeJobRepo(dbPath, 500);
  const writes: string[] = [];
  let jobServiceRef: ZaicodeJobService | null = null;
  const jobService = new ZaicodeJobService({
    repo: jobRepo,
    getAgent: (agentId) => agentService.get(agentId),
    getExecutor: () => makeExecutor(factory, writes, () => jobServiceRef!),
  });
  jobServiceRef = jobService;
  await jobService.ensureReady();
  await jobService.setAutoRun(true);
  // T-244: the queue refuses the stop the way `cancelZaicodeJob` does when a worker's
  // `stop()` fails — the row keeps `cancel_stop_failed` and the handle stays live.
  const queue = refuseCancel
    ? new Proxy(jobService, {
        get: (target, property, receiver) =>
          property === "cancel"
            ? () => Promise.reject(new Error(`cancel_stop_failed: ${refuseCancel}`))
            : Reflect.get(target, property, receiver),
      })
    : jobService;
  const audits = new ZaicodeAuditService({
    jobService: queue,
    agentService,
    rootDir: () => auditRoot,
    ...(logger ? { logger } : {}),
    ...(readBoard ? { readBoard } : {}),
  });
  return {
    dir,
    auditRoot,
    agentService,
    jobService,
    audits,
    writes,
    dispose: async () => {
      jobService.dispose();
      agentRepo.close();
      jobRepo.close();
      // Smart mode dispatches real wave jobs whose executor writes reports on a
      // later tick; let those settle so rm() does not race a concurrent write.
      await new Promise((resolve) => setTimeout(resolve, 30));
      for (let attempt = 0; attempt < 5; attempt += 1) {
        try {
          await rm(dir, { recursive: true, force: true });
          return;
        } catch {
          await new Promise((resolve) => setTimeout(resolve, 20));
        }
      }
    },
  };
}

async function settle(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 20));
}

// A campaign advances across several async hops (executor -> outcome report ->
// next wave). Patience used to be a poll COUNT (eight fixed 20 ms rounds), which
// is enough on an idle machine and runs out on a loaded one, leaving a healthy
// campaign `running` and failing the caller's assertion. Wait on PROGRESS
// instead: stop when the campaign settles, when nothing observable changes for
// DRIVE_STALL_MS, or at the wall deadline.
const DRIVE_TIMEOUT_MS = 15_000;
const DRIVE_STALL_MS = 2_000;
function campaignFingerprint(state: { status: string; currentWaveIndex: number; autoAdvanceHeld?: boolean; waves: Array<{ status: string; jobId: string | null; findings?: number | null }> }): string {
  return JSON.stringify({
    status: state.status,
    wave: state.currentWaveIndex,
    held: state.autoAdvanceHeld === true,
    waves: state.waves.map((wave) => [wave.status, wave.jobId, wave.findings ?? null]),
  });
}
async function drive(
  h: Harness,
  campaignId: string,
  // Kept so existing call sites still compile; patience comes from `timeoutMs`.
  _rounds = 8,
  timeoutMs = DRIVE_TIMEOUT_MS,
) {
  const deadline = Date.now() + timeoutMs;
  let state = (await h.audits.getCampaign(campaignId))!;
  let fingerprint = campaignFingerprint(state);
  let changedAt = Date.now();
  while (state.status !== "complete" && state.status !== "blocked" && Date.now() < deadline) {
    await settle();
    state = (await h.audits.getState()).campaigns.find((c) => c.campaignId === campaignId)!;
    const next = campaignFingerprint(state);
    if (next !== fingerprint) {
      fingerprint = next;
      changedAt = Date.now();
    } else if (Date.now() - changedAt >= DRIVE_STALL_MS) {
      break;
    }
  }
  return state;
}

test("generate is generate-first: planned, no job dispatched", async () => {
  const h = await createHarness(allValid());
  try {
    const campaign = await h.audits.generate(WS);
    assert.ok(campaign);
    assert.equal(campaign!.status, "planned");
    assert.equal(campaign!.workspaceKey, WS.workspaceKey);
    assert.equal(campaign!.waves.length, 3);
    assert.ok(campaign!.waves.every((wave) => wave.jobId === null));
    const jobs = await h.jobService.list({});
    assert.equal(jobs.jobs.length, 0, "a planned campaign dispatches nothing");
  } finally {
    await h.dispose();
  }
});

test("work dispatches wave 1 and the campaign starts running", async () => {
  const h = await createHarness(allValid());
  try {
    const planned = await h.audits.generate(WS);
    const worked = await h.audits.work(planned!.campaignId);
    assert.equal(worked!.status, "running");
    assert.equal(worked!.waves[0]!.status, "running");
    assert.ok(worked!.waves[0]!.jobId, "wave 1 has a queue job");
    const jobs = await h.jobService.list({});
    assert.equal(jobs.jobs.length, 1, "exactly one wave job exists");
  } finally {
    await h.dispose();
  }
});

test("Director prompt is persisted and reaches the real Quick3 job instructions", async () => {
  const h = await createHarness(allValid());
  try {
    const directorText = "Apply the workspace acceptance criteria and record evidence.";
    const planned = await h.audits.generate(WS, undefined, {
      directorPrompt: {
        text: directorText,
        binding: {
          version: "director-policy-1",
          fingerprint: sha256(directorText),
          composedAt: "2026-11-22T00:00:00.000Z",
        },
      },
    });
    assert.equal(planned?.directorPrompt?.text, directorText);
    await h.audits.work(planned!.campaignId);
    const jobs = await h.jobService.list({ workspaceKey: WS.workspaceKey });
    const waveJob = jobs.jobs.find((job) => job.auditMetadata?.campaignId === planned!.campaignId);
    assert.ok(waveJob, "work created the real audit wave job");
    assert.ok(waveJob.instructions.includes(directorText));
    assert.match(waveJob.instructions, /Write the report to this exact file/);
  } finally {
    await h.dispose();
  }
});

test("a campaign is bound to one run, one profile manifest and one source identity", async () => {
  const h = await createHarness(allValid());
  try {
    const campaign = await h.audits.generate(WS);
    assert.equal(campaign!.profileId, "quick3");
    assert.equal(campaign!.profileVersion, "1.0.0");
    assert.match(campaign!.manifestHash!, /^fnv1a64:/);
    assert.ok(campaign!.runId, "the run is identified at generate time");
    assert.ok(campaign!.sourceIdentity, "the audited source is frozen at generate time");
    // The per-wave key is stable per (run, wave) -- that is what makes a retry
    // the same dispatch rather than a new one.
    const keys = campaign!.waves.map((wave) => wave.idempotencyKey);
    assert.equal(new Set(keys).size, 3, "one key per wave");
    assert.ok(keys.every((key) => key.includes(campaign!.runId!)));
  } finally {
    await h.dispose();
  }
});

test("full A3: three valid reports chain to complete AND write the combined handoff", async () => {
  const h = await createHarness(allValid());
  try {
    const campaign = await h.audits.start(WS);
    const state = await drive(h, campaign!.campaignId);
    assert.equal(state.status, "complete", `expected complete, got ${state.status}`);
    assert.ok(state.waves.every((wave) => wave.status === "complete"));
    assert.ok(state.waves.every((wave) => wave.resultSha256 && wave.resultSha256.length === 64));
    assert.equal(state.waves[1]!.findings, 1, "the gate counted the finding it validated");

    // T-429 / TEST-01: no stage of this chain consulted a human. All three
    // waves were produced by the executor's own terminal report, and the audit
    // service has no interaction channel to consult -- there is nothing here for
    // a model to ask and nothing for an operator to answer. Advance is decided
    // by the validated artifact alone.
    assert.deepEqual(h.writes, [SLUGS.core, SLUGS.second, SLUGS.performance], "each wave wrote its report once, without a prompt in between");
    assert.equal(h.jobService.list && (await h.jobService.list({})).jobs.length, 3, "exactly one job per wave: the chain added no confirmation round");

    // The combined file is the deliverable, and it is what makes the campaign
    // complete -- not the third wave on its own.
    assert.ok(state.combined, "the campaign records the combined artifact");
    assert.match(state.combined!.file, /__00_AUDIT_ALL_3\.md$/);
    assert.equal(state.combined!.kind, "quick3_combined");
    assert.match(state.combined!.sha256, /^[0-9a-f]{64}$/);
    assert.equal(state.finalHandoffFile, state.combined!.file);

    const path = join(h.auditRoot, campaign!.campaignId, state.combined!.file);
    assert.ok(existsSync(path), "the combined file is on disk");
    const markdown = await readFile(path, "utf8");
    assert.match(markdown, /- Artifact kind: quick3_combined/);
    assert.ok(markdown.includes(state.runId!), "the handoff names the run");
    for (const slug of Object.values(SLUGS)) {
      assert.ok(markdown.includes(slug), `the handoff carries the ${slug} report verbatim`);
    }
    // Findings are carried, not summarised away.
    assert.ok(markdown.includes("the job queue never releases a finished wave"));
  } finally {
    await h.dispose();
  }
});

test("the combined handoff is byte-stable: its recorded digest IS the file on disk", async () => {
  const h = await createHarness(allValid());
  try {
    const campaign = await h.audits.start(WS);
    const state = await drive(h, campaign!.campaignId);
    assert.equal(state.status, "complete");
    const path = join(h.auditRoot, campaign!.campaignId, state.combined!.file);
    const onDisk = await readFile(path, "utf8");
    // The digest the campaign published is the digest of these exact bytes.
    // That is what makes the handoff citable by identity.
    assert.equal(sha256(onDisk), state.combined!.sha256);
    // Re-reconciling a complete campaign changes nothing: no rewrite, no new
    // timestamp, no drift in the file the fix job will later be handed.
    await h.audits.getState();
    await h.audits.getState();
    assert.equal(await readFile(path, "utf8"), onDisk);
    assert.equal((await h.audits.getCampaign(campaign!.campaignId))!.combined!.sha256, state.combined!.sha256);
  } finally {
    await h.dispose();
  }
});

test("a report missing the terminal line blocks the campaign and never advances", async () => {
  const h = await createHarness(() => "# Findings\n\nno machine lines here\n");
  try {
    const campaign = await h.audits.start(WS);
    const state = await drive(h, campaign!.campaignId);
    assert.equal(state.status, "blocked", "a partial wave blocks");
    assert.equal(state.waves[0]!.status, "partial");
    assert.ok(state.waves[0]!.rejectReason, "the operator is told WHY");
    assert.match(state.waves[0]!.rejectReason!, /AUDIT_CORE: COMPLETE/);
    assert.equal(state.waves[1]!.jobId, null, "the second wave is never dispatched");
    assert.equal(state.combined, null, "no handoff without three valid waves");
  } finally {
    await h.dispose();
  }
});

test("T-133 a blocked wave is re-checked quietly: one warning, no rewrite, and a report fixed later still advances it", async () => {
  const warnings: string[] = [];
  // T-768 audit: only verdict warnings matter here. A legitimate
  // "source identity is partial" warning is not a re-check of the blocked wave.
  const rejectionWarnings = () => warnings.filter((message) => /\bwave \S+ rejected \(/.test(message));
  let coreCtx: WaveCtx | null = null;
  const h = await createHarness(
    (ctx) => {
      if (ctx.slug !== SLUGS.core) return null; // stop after Core
      coreCtx = ctx;
      return "# Findings\n\nno machine lines here\n";
    },
    { warn: (message) => warnings.push(message) },
  );
  try {
    const campaign = await h.audits.start(WS);
    const blocked = await drive(h, campaign!.campaignId);
    assert.equal(blocked.status, "blocked");
    assert.equal(rejectionWarnings().length, 1, "the rejection is reported once");
    const file = join(h.auditRoot, campaign!.campaignId, "campaign.json");
    const saved = await readFile(file, "utf8");

    // The host polls every minute; the verdict has not changed.
    for (let pass = 0; pass < 3; pass += 1) {
      await settle();
      await h.audits.getState();
    }
    assert.equal(rejectionWarnings().length, 1, "no warning per pass for a verdict that did not change");
    assert.equal(await readFile(file, "utf8"), saved, "the campaign file is not rewritten");

    // The report is put right on disk (a late artifact): the next pass advances the campaign.
    await writeFile(coreCtx!.path, validReport(coreCtx!), "utf8");
    await h.audits.getState();
    const advanced = (await h.audits.getCampaign(campaign!.campaignId))!;
    assert.equal(advanced.waves[0]!.status, "complete");
    assert.equal(advanced.currentWaveIndex, 1);
    assert.notEqual(advanced.status, "blocked");
  } finally {
    await h.dispose();
  }
});

test("T-629: a saved CORE report with a heading-form done marker is accepted on the first pass", async () => {
  const h = await createHarness((ctx) => {
    if (ctx.slug !== SLUGS.core) return null;
    // The real BZ_MAP_MAG shape: the contract sentence is a Markdown heading,
    // not a `CORE_DONE_WHEN:` field. The report is otherwise complete.
    const bare = ctx.doneMarker.replace(/:$/, "");
    return validReport(ctx).replace(
      new RegExp(`^${ctx.doneMarker}.*$`, "m"),
      `## ${bare}\n\nEvery repair is applied and the suite is green.`,
    );
  });
  try {
    const campaign = await h.audits.start(WS);
    const first = (await h.audits.getCampaign(campaign!.campaignId))!;
    assert.notEqual(first.status, "blocked", "the marker shape alone never blocks a complete report");
    const state = await drive(h, campaign!.campaignId);
    assert.equal(state.waves[0]!.status, "complete");
    assert.equal(state.waves[0]!.findings, 1);
    assert.equal(state.currentWaveIndex, 1, "the same campaign advances to SECOND");
  } finally { await h.dispose(); }
});

test("T-629: a Director-style campaign keeps its own wave policy when the manual switch is off", async () => {
  const h = await createHarness(allValid());
  try {
    await h.audits.setAutoWaves(false);
    const autonomous = await h.audits.generate(WS, undefined, { batchAutoWaves: true });
    await h.audits.work(autonomous!.campaignId);
    const completed = await drive(h, autonomous!.campaignId);
    assert.equal(
      completed.waves.filter((wave) => wave.status === "complete").length,
      3,
      "campaign-scoped policy is not held by the manual A3 switch",
    );
    // Control: the same switch still parks a campaign that has no scoped policy.
    const manual = await h.audits.start(WS);
    const parked = await drive(h, manual!.campaignId);
    assert.equal(parked.status, "planned");
    assert.equal(parked.autoAdvanceHeld, true);
    assert.equal(parked.currentWaveIndex, 1);
  } finally { await h.dispose(); }
});

test("plan-shaped output is rejected by name and does not advance the wave", async () => {
  const h = await createHarness(
    (ctx) =>
      [
        "# AUDIT CORE",
        `- Project: ${ctx.projectName}`,
        `- Run id: ${ctx.runId}`,
        "",
        "Here's how I would audit this: first I would run the tests, then I would map the modules.",
        "",
        `${ctx.doneMarker} nothing yet`,
        ctx.terminalLine,
      ].join("\n"),
  );
  try {
    const campaign = await h.audits.start(WS);
    const state = await drive(h, campaign!.campaignId);
    assert.equal(state.status, "blocked");
    assert.equal(state.waves[0]!.status, "partial");
    assert.match(state.waves[0]!.rejectReason!, /plan/i);
    assert.equal(state.waves[1]!.jobId, null);
  } finally {
    await h.dispose();
  }
});

test("a report from another run cannot satisfy this campaign", async () => {
  const h = await createHarness((ctx) => validReport(ctx).replace(ctx.runId, "some-older-run"));
  try {
    const campaign = await h.audits.start(WS);
    const state = await drive(h, campaign!.campaignId);
    assert.equal(state.status, "blocked");
    assert.match(state.waves[0]!.rejectReason!, /run/i);
  } finally {
    await h.dispose();
  }
});

test("a chained wave must carry its predecessor's hash", async () => {
  let seen = 0;
  const h = await createHarness((ctx) => {
    seen += 1;
    // Wave 2 answers honestly but drops the digest the gate requires.
    return seen === 2 ? validReport(ctx).replace(/^- Predecessor sha256: .*$/m, "") : validReport(ctx);
  });
  try {
    const campaign = await h.audits.start(WS);
    const state = await drive(h, campaign!.campaignId, 12);
    assert.equal(state.status, "blocked");
    assert.equal(state.waves[1]!.status, "partial");
    assert.match(state.waves[1]!.rejectReason!, /predecessor/i);
    assert.equal(state.waves[2]!.jobId, null, "Performance is never dispatched on an unchained Second");
  } finally {
    await h.dispose();
  }
});

test("retry re-runs the SAME wave and never moves the wave index", async () => {
  let coreAttempt = 0;
  const h = await createHarness((ctx) => {
    if (ctx.slug !== SLUGS.core) return null; // stop after Core
    coreAttempt += 1;
    return coreAttempt === 1 ? "# nothing useful\n" : validReport(ctx);
  });
  try {
    const campaign = await h.audits.start(WS);
    const blocked = await drive(h, campaign!.campaignId);
    assert.equal(blocked.status, "blocked");
    assert.equal(blocked.currentWaveIndex, 0, "still on wave 1");

    const retried = await h.audits.retry(campaign!.campaignId);
    assert.equal(retried!.currentWaveIndex, 0, "a retry does not advance the index");
    assert.equal(retried!.waves[0]!.attempt, 2, "the attempt number is what changed");
    assert.equal(retried!.waves[1]!.jobId, null, "wave 2 is not dispatched by a retry of wave 1");
    assert.equal(
      retried!.waves[0]!.idempotencyKey,
      blocked!.waves[0]!.idempotencyKey,
      "the idempotency key is per (run, wave), so it survives the retry",
    );
    const advanced = await drive(h, campaign!.campaignId, 12);
    assert.equal(advanced.waves[0]!.status, "complete", "the second attempt produced a valid Core");
  } finally {
    await h.dispose();
  }
});

test("a restart before dispatch produces exactly one Core", async () => {
  const h = await createHarness(allValid());
  try {
    const campaign = await h.audits.generate(WS);
    // A brand new service instance over the same root: this is a cold start
    // reading campaign.json, not the process that wrote it.
    const cold = new ZaicodeAuditService({
      jobService: h.jobService,
      agentService: h.agentService,
      rootDir: () => h.auditRoot,
    });
    await cold.work(campaign!.campaignId);
    await cold.getState();
    const jobs = await h.jobService.list({});
    const cores = jobs.jobs.filter((job) => job.title.startsWith("A3 1/3 "));
    assert.equal(cores.length, 1, "recovery adopts the wave, it does not send a second Core");
  } finally {
    await h.dispose();
  }
});

test("a restart after dispatch never duplicates the Core", async () => {
  const h = await createHarness(null);
  try {
    const campaign = await h.audits.start(WS);
    await settle();
    const cold = new ZaicodeAuditService({
      jobService: h.jobService,
      agentService: h.agentService,
      rootDir: () => h.auditRoot,
    });
    for (let i = 0; i < 3; i += 1) {
      await settle();
      await cold.getState();
    }
    const jobs = await h.jobService.list({});
    const cores = jobs.jobs.filter((job) => job.title.startsWith("A3 1/3 "));
    assert.equal(cores.length, 1, `three cold reconciles made ${cores.length} Core jobs`);
    const state = await cold.getCampaign(campaign!.campaignId);
    assert.equal(state!.currentWaveIndex, 0, "still the first wave");
  } finally {
    await h.dispose();
  }
});

test("cancel stops a running campaign and its wave job", async () => {
  const h = await createHarness(allValid());
  try {
    const campaign = await h.audits.start(WS);
    const cancelled = await h.audits.cancel(campaign!.campaignId);
    assert.equal(cancelled!.status, "cancelled");
  } finally {
    await h.dispose();
  }
});

test("a cancelled campaign keeps the artifacts it already proved", async () => {
  const h = await createHarness((ctx) => (ctx.slug === SLUGS.core ? validReport(ctx) : null));
  try {
    const campaign = await h.audits.start(WS);
    let state = await drive(h, campaign!.campaignId, 4);
    assert.equal(state.waves[0]!.status, "complete");
    const digest = state.waves[0]!.resultSha256;
    state = (await h.audits.cancel(campaign!.campaignId))!;
    assert.equal(state.status, "cancelled");
    assert.equal(state.waves[0]!.resultSha256, digest, "cancelling does not undo what was proven");
    const after = (await h.audits.getCampaign(campaign!.campaignId))!;
    assert.equal(after.waves[0]!.resultSha256, digest);
  } finally {
    await h.dispose();
  }
});

test("SRC-058: a reconcile queued behind cancel does not turn the cancelled campaign into blocked", async () => {
  const h = await createHarness(allValid());
  try {
    const campaign = await h.audits.start(WS);
    // The poller's getState() snapshots every campaign before it takes the
    // campaign's lock. Issued right after cancel(), it waits for that lock
    // while holding the pre-cancel "running" copy.
    const cancelling = h.audits.cancel(campaign!.campaignId);
    const polling = h.audits.getState();
    await Promise.all([cancelling, polling]);
    const stored = JSON.parse(
      await readFile(join(h.auditRoot, campaign!.campaignId, "campaign.json"), "utf8"),
    ) as { status: string };
    assert.equal(stored.status, "cancelled");
  } finally {
    await h.dispose();
  }
});

test("Fix with SAIPEN consumes the exact combined artifact and records the drift", async () => {
  const h = await createHarness(allValid());
  try {
    const campaign = await h.audits.start(WS);
    const state = await drive(h, campaign!.campaignId);
    assert.equal(state.status, "complete");

    const fixed = await h.audits.fixWithSaipen(campaign!.campaignId);
    assert.ok(fixed!.fixJobId, "one implementation job is created");
    assert.ok(fixed!.sourceDrift, "the drift against the audited source is recorded");
    assert.equal(typeof fixed!.sourceDrift!.changed, "boolean");

    const jobs = await h.jobService.list({});
    const fixJob = jobs.jobs.find((job) => job.id === fixed!.fixJobId)!;
    assert.ok(fixJob, "the fix job is on the queue");
    // The audit input is named by identity AND digest, and the drift is stated
    // so the implementer verifies before it changes anything.
    assert.ok(fixJob.instructions.includes(state.combined!.sha256), "the fix names the artifact digest");
    assert.ok(fixJob.instructions.includes(state.combined!.file), "the fix names the artifact file");
    assert.match(fixJob.instructions, /Verify every finding against the current source/i);
    assert.match(fixJob.instructions, /Do not edit the audit artifacts/i);

    // A second press must not dispatch the same findings to a second agent.
    const again = await h.audits.fixWithSaipen(campaign!.campaignId);
    assert.equal(again!.fixJobId, fixed!.fixJobId, "the fix is started once");
  } finally {
    await h.dispose();
  }
});

test("Fix with SAIPEN refuses before the combined artifact exists", async () => {
  const h = await createHarness(null);
  try {
    const campaign = await h.audits.start(WS);
    await settle();
    await assert.rejects(
      () => h.audits.fixWithSaipen(campaign!.campaignId),
      /not ready/i,
      "there is nothing to hand over at 0/3",
    );
  } finally {
    await h.dispose();
  }
});

test("an old campaign's artifacts cannot satisfy a new run", async () => {
  const h = await createHarness(allValid());
  try {
    const first = await h.audits.start(WS);
    const done = await drive(h, first!.campaignId);
    assert.equal(done.status, "complete");
    const second = await h.audits.start(WS);
    assert.notEqual(second!.runId, first!.runId, "a new campaign is a new run");
    assert.notEqual(second!.campaignId, first!.campaignId);
    // The first campaign's directory is untouched evidence for its own run.
    assert.ok(existsSync(join(h.auditRoot, first!.campaignId, done.combined!.file)));
    assert.equal(existsSync(join(h.auditRoot, second!.campaignId, done.combined!.file)), false);
  } finally {
    await h.dispose();
  }
});

test("SRC-060: getState says who audits, on which model, and where the running wave is", async () => {
  // No reports: every wave stays running, so the readout is about a campaign
  // that is still on its first wave.
  const h = await createHarness(() => null);
  try {
    const before = await h.audits.getState();
    assert.equal(before.auditor, null, "no auditor agent exists before the first audit");
    const campaign = await h.audits.start(WS);
    await settle();
    const state = await h.audits.getState();
    assert.ok(state.auditor, "the first audit created the auditor");
    assert.equal(typeof state.auditor!.name, "string");
    const running = state.campaigns.find((entry) => entry.campaignId === campaign!.campaignId)!;
    assert.equal(running.status, "running");
    assert.ok(running.startedAt, "the campaign records its first dispatch");
    assert.ok(running.waves[0]!.startedAt, "the wave records when it was queued");
    assert.ok(running.live, "the running wave's job is read out");
    assert.equal(running.live!.jobId, running.waves[0]!.jobId);
    assert.equal(running.live!.agentName, state.auditor!.name);
    // T-398: no host projection was supplied here, so the wave's own activity is
    // unknown -- and must stay unknown instead of borrowing the host's lease.
    assert.equal(
      running.live!.lastActivityAt,
      null,
      "getState never substitutes the host heartbeat for the wave's own activity",
    );
    // `live` is a view of the queue, never written into campaign.json.
    const stored = JSON.parse(
      await readFile(join(h.auditRoot, campaign!.campaignId, "campaign.json"), "utf8"),
    ) as Record<string, unknown>;
    assert.equal("live" in stored, false);
  } finally {
    await h.dispose();
  }
});

test("T-398: getState reads the wave's activity from the session projection, not the host lease", async () => {
  const h = await createHarness(() => null);
  try {
    const campaign = await h.audits.start(WS);
    await settle();
    const running = (await h.audits.getState()).campaigns.find(
      (entry) => entry.campaignId === campaign!.campaignId,
    )!;
    const waveSession = running.live!.sessionId;
    assert.ok(waveSession, "the dispatched wave attached a session");
    // A projection that answers for this session and declines every other one:
    // the service must ask per-session, and it must prefer this answer over
    // `job.heartbeatAt`, which the harness's own heartbeat timer keeps fresh.
    const seen: string[] = [];
    const activityAt = Date.now() - 42 * 60_000;
    const audits = new ZaicodeAuditService({
      jobService: h.jobService,
      agentService: h.agentService,
      rootDir: () => h.auditRoot,
      sessionActivityAt: (target) => {
        seen.push(target.sessionId);
        return target.sessionId === waveSession ? activityAt : null;
      },
    });
    const live = (await audits.getState()).campaigns.find(
      (entry) => entry.campaignId === campaign!.campaignId,
    )!.live!;
    assert.deepEqual(seen, [waveSession], "the projection is asked for the wave's own session");
    assert.equal(live.lastActivityAt, activityAt);
    assert.ok(
      live.heartbeatAt !== null && live.heartbeatAt! > activityAt,
      "the host lease is fresher than the wave -- that is exactly the trap",
    );
    const idle = zaicodeAuditIdle(
      { ...running, live },
      Date.now(),
    );
    assert.equal(idle!.level, "stalled", "42 minutes of silence reads as stalled despite a fresh lease");
  } finally {
    await h.dispose();
  }
});

test("smart mode: empty board + nothing running starts a campaign; a full board does not", async () => {
  const h = await createHarness(allValid());
  try {
    // Smart mode off -> no sweep effect.
    await h.audits.publishProjects([WS]);
    let report = await h.audits.smartSweep();
    assert.deepEqual(report.started, [], "smart mode off starts nothing");

    await h.audits.setSmartMode(true);
    // A board with open tickets is not empty -> no campaign.
    const busy = new ZaicodeAuditService({
      jobService: h.jobService,
      agentService: h.agentService,
      rootDir: () => join(h.dir, "audits-busy"),
      readBoard: () => "## DOING\n- [/] T-1 something | verify: x\n",
    });
    await busy.publishProjects([WS]);
    await busy.setSmartMode(true);
    report = await busy.smartSweep();
    assert.deepEqual(report.started, [], "a non-empty board is not audited");

    // An empty board with nothing running -> one campaign starts.
    const empty = new ZaicodeAuditService({
      jobService: h.jobService,
      agentService: h.agentService,
      rootDir: () => join(h.dir, "audits-empty"),
      readBoard: () => "## DOING\n\n## TODO\n\n## DONE\n\n## BLOCKED\n",
    });
    await empty.publishProjects([{ ...WS, noWorkConfirmed: true }]);
    await empty.setSmartMode(true);
    report = await empty.smartSweep();
    assert.deepEqual(report.started, [WS.workspacePath], "an empty board starts exactly one campaign");
    // No board (.saipen absent) -> null -> skipped.
    const noBoard = new ZaicodeAuditService({
      jobService: h.jobService,
      agentService: h.agentService,
      rootDir: () => join(h.dir, "audits-none"),
      readBoard: () => null,
    });
    await noBoard.publishProjects([WS]);
    await noBoard.setSmartMode(true);
    report = await noBoard.smartSweep();
    assert.deepEqual(report.started, [], "a project without a SAIPEN board is skipped");
  } finally {
    await h.dispose();
  }
});

test("parallel: an audit campaign runs alongside other queue work (own jobs, shared queue)", async () => {
  const h = await createHarness(allValid());
  try {
    const agent = await h.agentService.create({ name: "Worker", role: "implementer", instructions: "work", enabled: true });
    // Ordinary project work already queued.
    await h.jobService.create({ ...WS, agentId: agent.id, title: "normal work", instructions: "do a thing" });
    // An audit campaign starts in parallel; it creates its own wave job.
    const campaign = await h.audits.start(WS);
    assert.equal(campaign!.status, "running");
    const jobs = await h.jobService.list({});
    const auditJobs = jobs.jobs.filter((job) => job.title.startsWith("A3 "));
    assert.equal(auditJobs.length, 1, "the campaign added its own wave job to the shared queue");
    assert.ok(jobs.jobs.length >= 2, "audit work and normal work coexist");
  } finally {
    await h.dispose();
  }
});

test("state persists to campaign.json under the audit root", async () => {
  const h = await createHarness(allValid());
  try {
    const campaign = await h.audits.generate(WS);
    const dirs = readdirSync(h.auditRoot, { withFileTypes: true }).filter((entry) => entry.isDirectory());
    assert.equal(dirs.length, 1);
    const raw = await readFile(join(h.auditRoot, campaign!.campaignId, "campaign.json"), "utf8");
    const parsed = JSON.parse(raw);
    assert.equal(parsed.schemaVersion, 2);
    assert.equal(parsed.status, "planned");
    assert.equal(parsed.projectName, WS.projectName);
    assert.equal(parsed.runId, campaign!.runId);
    assert.equal(parsed.manifestHash, campaign!.manifestHash);
  } finally {
    await h.dispose();
  }
});

test("T-141: archiving a planned audit preserves its files and hides the entry across reloads", async () => {
  const h = await createHarness(allValid());
  try {
    const campaign = (await h.audits.generate(WS))!;
    const archived = await h.audits.archive(campaign.campaignId);
    assert.equal(archived?.status, "cancelled");
    assert.ok(archived?.archivedAt);
    assert.ok(existsSync(join(h.auditRoot, campaign.campaignId, "campaign.json")));
    assert.equal((await h.audits.getState()).campaigns.length, 0);
    assert.deepEqual(await h.audits.archive(campaign.campaignId), archived);
    const next = await h.audits.generate(WS);
    assert.ok(next);
    assert.notEqual(next.campaignId, campaign.campaignId);
  } finally { await h.dispose(); }
});

test("T-141: archiving refuses a running wave and keeps it visible", async () => {
  const h = await createHarness(() => null);
  try {
    const campaign = (await h.audits.start(WS))!;
    await assert.rejects(h.audits.archive(campaign.campaignId), /Stop.*audit/);
    assert.equal((await h.audits.getState()).campaigns[0]?.campaignId, campaign.campaignId);
  } finally { await h.dispose(); }
});

test("T-141: a cancelled audit with a failed runtime stop cannot be archived", async () => {
  const h = await createHarness(() => null);
  const repo = new ZaicodeJobRepo(join(h.dir, "tasks-index.sqlite"), 500);
  try {
    const campaign = (await h.audits.start(WS))!;
    await h.audits.cancel(campaign.campaignId);
    await repo.ensureReady();
    await repo.setCancellationStopError(campaign.waves[0]!.jobId!, "cancel_stop_failed: offline", Date.now());
    await assert.rejects(h.audits.archive(campaign.campaignId), /Retry cancellation/);
    assert.equal((await h.audits.getState()).campaigns[0]?.campaignId, campaign.campaignId);
  } finally { repo.close(); await h.dispose(); }
});

test("T-244: a rejected cancel leaves the campaign running and launches nothing", async () => {
  const h = await createHarness(() => null, undefined, undefined, "runtime stop timed out");
  try {
    const campaign = (await h.audits.start(WS))!;
    const jobId = campaign.waves[0]!.jobId;
    assert.ok(jobId, "wave 1 has a queue job");
    const before = (await h.jobService.list({})).jobs.length;

    const after = await h.audits.cancel(campaign.campaignId);
    assert.equal(after!.status, "running", "a worker that would not stop means the work is still going");
    assert.equal(after!.waves[0]!.jobId, jobId, "the live job stays reachable");
    assert.match(after!.waves[0]!.rejectReason!, /could not be stopped: cancel_stop_failed/);
    assert.equal((await h.jobService.list({})).jobs.length, before, "nothing new was enqueued");

    // The verdict is durable: a cold reader sees a live campaign, not a cancelled one.
    const cold = new ZaicodeAuditService({
      jobService: h.jobService,
      agentService: h.agentService,
      rootDir: () => h.auditRoot,
    });
    assert.equal((await cold.getCampaign(campaign.campaignId))!.status, "running");
  } finally {
    await h.dispose();
  }
});

test("T-244: a rejected cancel inside retry never launches a replacement wave", async () => {
  const h = await createHarness(
    (ctx) => (ctx.slug === SLUGS.core ? "# nothing useful\n" : null),
    undefined,
    undefined,
    "the worker is still alive",
  );
  try {
    const campaign = (await h.audits.start(WS))!;
    const blocked = await drive(h, campaign.campaignId);
    assert.equal(blocked.status, "blocked");
    const wave = blocked.waves[0]!;
    const before = (await h.jobService.list({})).jobs.length;

    const retried = await h.audits.retry(campaign.campaignId);
    assert.equal(retried!.status, "blocked", "a failed stop is not progress");
    assert.equal(retried!.currentWaveIndex, 0, "the wave index does not move");
    assert.equal(retried!.waves[0]!.jobId, wave.jobId, "the wave still names the job that is alive");
    assert.equal(retried!.waves[0]!.attempt, wave.attempt, "no new attempt was started");
    assert.match(retried!.waves[0]!.rejectReason!, /could not be stopped/);
    assert.equal(retried!.waves[1]!.jobId, null, "wave 2 was not dispatched");
    assert.equal((await h.jobService.list({})).jobs.length, before, "no replacement job was created");
  } finally {
    await h.dispose();
  }
});

test("T-403: a reconcile failure is logged and marked, siblings still reconcile", async () => {
  const warns: string[] = [];
  const logger = { warn: (m: string) => { warns.push(m); } };
  const h = await createHarness(allValid(), logger);
  try {
    const peer = { workspaceKey: "ws-2", workspacePath: "C:\\\\proj\\\\peer", projectName: "peer" };
    const a = await h.audits.start(WS);
    const b = await h.audits.start(peer);
    assert.ok(a && b, "both campaigns started");
    const aJobId = a!.waves[0]!.jobId!;
    assert.ok(aJobId, "campaign A has a wave job id");

    const originalGet = h.jobService.get.bind(h.jobService);
    h.jobService.get = async (jobId: string) => {
      if (jobId === aJobId) throw new Error("boom-get");
      return originalGet(jobId);
    };

    await h.audits.getState();

    assert.ok(
      warns.some((m) => m.includes(a!.campaignId) && m.includes("boom-get")),
      `expected a warn naming campaign A and the error; got ${JSON.stringify(warns)}`,
    );
    const afterA = await h.audits.getCampaign(a!.campaignId);
    assert.equal(afterA!.reconcileError, "boom-get", "campaign A carries the reconcile marker");
    const afterB = await h.audits.getCampaign(b!.campaignId);
    assert.ok(!afterB!.reconcileError, "campaign B has no reconcile marker");
  } finally {
    await h.dispose();
  }
});

test("T-438: a rejected jobService.get for fixJobId or remediationJobId is recorded as a read failure", async () => {
  const warns: string[] = [];
  const logger = { warn: (m: string) => { warns.push(m); } };
  const h = await createHarness(allValid(), logger);
  try {
    const c = await h.audits.generate(WS);
    assert.ok(c, "campaign generated");
    c.fixJobId = "job-fix-1";
    c.remediationStatus = "running";
    (h.audits as any).saveCampaign(c);

    const originalGet = h.jobService.get.bind(h.jobService);
    h.jobService.get = async (jobId: string) => {
      if (jobId === "job-fix-1") throw new Error("db connection error");
      return originalGet(jobId);
    };

    const state = await h.audits.getState();
    const updated = state.campaigns.find((item) => item.campaignId === c.campaignId);
    assert.ok(updated, "campaign present in state");

    assert.equal(updated!.remediationStatus, "running", "must preserve remediation status rather than zeroing to null");
    assert.equal(updated!.remediationReadError, "db connection error");
    assert.equal(updated!.reconcileError, "db connection error");

    const onDisk = await h.audits.getCampaign(c.campaignId);
    assert.equal(onDisk!.remediationStatus, "running");
    assert.equal(onDisk!.remediationReadError, "db connection error");

    assert.ok(
      warns.some((m) => m.includes("job-fix-1") && m.includes("db connection error")),
      "must log warning on rejected read",
    );
  } finally {
    await h.dispose();
  }
});

test("T-67: the campaign history is capped; every active campaign always reconciles", async () => {
  const h = await createHarness(allValid());
  try {
    for (let i = 0; i < 40; i += 1) {
      const campaign = await h.audits.generate(WS);
      await h.audits.cancel(campaign!.campaignId);
    }
    let state = await h.audits.getState();
    assert.equal(state.campaigns.length, 30, "finished history caps at 30");
    // Active campaigns are never dropped by the cap, however many finished ones exist.
    const active = await h.audits.generate(WS);
    state = await h.audits.getState();
    assert.equal(state.campaigns.length, 31);
    assert.ok(state.campaigns.some((c) => c.campaignId === active!.campaignId));
  } finally {
    await h.dispose();
  }
});

// ---------------------------------------------------------------------------
// SRC-151:R008 -- the global "generate the next wave by itself" switch.
//
// The complaint was that waves were generated by themselves with no global
// switch. So the whole clause lives or dies on ONE assertion: with the switch
// off a validated wave does NOT generate the next one, and with no switch
// written at all nothing changes (Predictability #1).
// ---------------------------------------------------------------------------

/** Drive until the campaign stops moving: complete, blocked, or held at `planned`. */
async function driveUntilHeld(h: Harness, campaignId: string, rounds = 8) {
  let state = (await h.audits.getCampaign(campaignId))!;
  for (let i = 0; i < rounds && state.status === "running"; i += 1) {
    await settle();
    state = (await h.audits.getState()).campaigns.find((c) => c.campaignId === campaignId)!;
  }
  return state;
}

test("R008: the wave switch is on when nothing has ever written it", async () => {
  const h = await createHarness(allValid());
  try {
    // No setAutoWaves call anywhere in this harness: this is exactly the state
    // of every campaign that exists today, and it must keep advancing.
    const state = await h.audits.getState();
    assert.equal(state.autoWaves, true, "a missing key means ON, never OFF");
  } finally {
    await h.dispose();
  }
});

test("R008: with the switch off a valid wave 1 parks instead of generating wave 2", async () => {
  const h = await createHarness(allValid());
  try {
    await h.audits.setAutoWaves(false);
    const campaign = await h.audits.start(WS);
    const state = await driveUntilHeld(h, campaign!.campaignId);

    assert.equal(state.status, "planned", `expected a parked campaign, got ${state.status}`);
    assert.equal(state.autoAdvanceHeld, true, "the park is the switch holding it, not an idle plan");
    assert.equal(state.currentWaveIndex, 1, "wave 1 is finished and wave 2 is the one waiting");
    assert.equal(state.waves[0]!.status, "complete", "the finished artifact stays exactly as validated");
    assert.ok(state.waves[0]!.resultSha256?.length === 64, "wave 1 keeps its validated digest");
    assert.equal(state.waves[1]!.status, "pending");
    assert.equal(state.waves[1]!.jobId, null, "nothing was dispatched for the wave nobody asked for");

    // The load-bearing one: exactly one report was written, not two.
    assert.deepEqual(new Set(h.writes), new Set([SLUGS.core]), `wave 2 ran anyway: ${h.writes.join(", ")}`);
  } finally {
    await h.dispose();
  }
});

test("R008: the operator's own Continue starts the next wave even with the switch off", async () => {
  const h = await createHarness(allValid());
  try {
    await h.audits.setAutoWaves(false);
    const campaign = await h.audits.start(WS);
    const held = await driveUntilHeld(h, campaign!.campaignId);
    assert.equal(held.status, "planned");

    const worked = await h.audits.work(campaign!.campaignId);
    assert.equal(worked!.status, "running", "Continue is the only transition out of the park");
    const second = await driveUntilHeld(h, campaign!.campaignId);

    // The switch is per WAVE, not a one-time stop: wave 2 validated, wave 3 waits.
    assert.equal(second.status, "planned");
    assert.equal(second.autoAdvanceHeld, true);
    assert.equal(second.currentWaveIndex, 2);
    assert.equal(second.waves[1]!.status, "complete");
    assert.equal(second.waves[2]!.jobId, null);
    assert.equal(new Set(h.writes).size, 2, `expected two reports, got ${h.writes.join(", ")}`);
  } finally {
    await h.dispose();
  }
});

test("R008: turning the switch back on releases the held campaign by itself", async () => {
  const h = await createHarness(allValid());
  try {
    await h.audits.setAutoWaves(false);
    const campaign = await h.audits.start(WS);
    const held = await driveUntilHeld(h, campaign!.campaignId);
    assert.equal(held.status, "planned", "the precondition: it is parked");

    const switched = await h.audits.setAutoWaves(true);
    assert.equal(switched.autoWaves, true);
    // `drive`, not the held-loop: this one must keep polling PAST `planned`,
    // because leaving the park is the behaviour under test.
    const released = await drive(h, campaign!.campaignId);

    // A switch, not a latch nobody can undo: the campaign finishes untouched.
    assert.equal(released.status, "complete", `expected the release to finish it, got ${released.status}`);
    assert.equal(released.autoAdvanceHeld, false);
    assert.ok(released.waves.every((wave) => wave.status === "complete"));
    assert.ok(released.combined, "the held campaign still produces its handoff");
  } finally {
    await h.dispose();
  }
});

test("R008: the switch does NOT start a campaign the operator planned by hand", async () => {
  const h = await createHarness(allValid());
  try {
    // ON, yet still parked: `planned` without the hold flag means "waiting in the
    // review queue", and only that person's Continue may start it. If the switch
    // released these too, flipping it would start every audit in the list.
    const planned = await h.audits.generate(WS);
    assert.equal((await h.audits.getState()).autoWaves, true);
    const state = await driveUntilHeld(h, planned!.campaignId);

    assert.equal(state.status, "planned");
    assert.equal(state.autoAdvanceHeld, undefined, "a hand-planned campaign carries no hold flag");
    assert.deepEqual(h.writes, [], "the switch dispatched nothing");
    const jobs = await h.jobService.list({});
    assert.equal(jobs.jobs.length, 0);
  } finally {
    await h.dispose();
  }
});

test("R008: the switch is persisted per install, not per session", async () => {
  const h = await createHarness(allValid());
  try {
    await h.audits.setAutoWaves(false);
    // A fresh service over the same root: what the next launch of ZAICODE reads.
    const reopened = new ZaicodeAuditService({
      jobService: h.jobService,
      agentService: h.agentService,
      rootDir: () => h.auditRoot,
    });
    assert.equal((await reopened.getState()).autoWaves, false, "off must survive a restart");

    await reopened.setAutoWaves(true);
    assert.equal((await h.audits.getState()).autoWaves, true, "and on must too");
  } finally {
    await h.dispose();
  }
});

test("E2: with the wave switch off Auto Continue admits ZERO automatic campaigns", async () => {
  const h = await createHarness(allValid(), undefined, () => "## DOING\n\n## TODO\n\n## DONE\n\n## BLOCKED\n");
  try {
    await h.audits.publishProjects([{ ...WS, noWorkConfirmed: true }]);
    await h.audits.setSmartMode(true);
    await h.audits.setAutoWaves(false);

    const report = await h.audits.smartSweep();
    assert.deepEqual(report.started, [], "disabled means zero automatic first waves");
    assert.deepEqual(
      (await h.audits.getState()).campaigns,
      [],
      "not even a planned row may appear from the automatic path",
    );
    assert.deepEqual(h.writes, [], "no wave ran");
    const jobs = await h.jobService.list({});
    assert.equal(jobs.jobs.length, 0, "nothing was queued");

    // Manual admission still works under the same switch position.
    const manual = await h.audits.start(WS);
    assert.ok(manual, "a hand-started audit is still admitted");
    const held = await driveUntilHeld(h, manual!.campaignId);
    assert.equal(held.waves[0]!.status, "complete", "the manual first wave runs, then parks");
  } finally {
    await h.dispose();
  }
});

test("E2: with the switch off the sweep does not resume a hand-planned campaign by itself", async () => {
  const h = await createHarness(allValid(), undefined, () => "## DOING\n\n## TODO\n\n## DONE\n\n## BLOCKED\n");
  try {
    await h.audits.publishProjects([{ ...WS, noWorkConfirmed: true }]);
    await h.audits.setSmartMode(true);
    // Crash residue: a planned campaign of the CURRENT run that never got its first wave.
    const runId = (await h.audits.getState()).runId!;
    const planned = await h.audits.generate(WS, runId);
    await h.audits.setAutoWaves(false);

    const report = await h.audits.smartSweep();
    assert.deepEqual(report.started, []);
    const state = await h.audits.getState();
    const same = state.campaigns.find((c) => c.campaignId === planned!.campaignId)!;
    assert.equal(same.status, "planned", "the plan waits for its operator");
    assert.equal(same.waves[0]!.jobId, null, "no automatic first wave");
    assert.deepEqual(h.writes, [], "no wave ran");

    // The operator's Continue is the only admission out of the wait.
    const worked = await h.audits.work(planned!.campaignId);
    assert.equal(worked!.status, "running");
  } finally {
    await h.dispose();
  }
});

test("E2: re-enabling the switch resumes automatic admission without duplicates", async () => {
  const h = await createHarness(allValid(), undefined, () => "## DOING\n\n## TODO\n\n## DONE\n\n## BLOCKED\n");
  try {
    await h.audits.publishProjects([{ ...WS, noWorkConfirmed: true }]);
    await h.audits.setSmartMode(true);
    await h.audits.setAutoWaves(false);
    assert.deepEqual((await h.audits.smartSweep()).started, []);

    await h.audits.setAutoWaves(true);
    const report = await h.audits.smartSweep();
    assert.deepEqual(report.started, [WS.workspacePath], "re-enable resumes admission");
    const again = await h.audits.smartSweep();
    assert.deepEqual(again.started, [], "no duplicate campaign on the next sweep");
    assert.equal((await h.audits.getState()).campaigns.length, 1);
  } finally {
    await h.dispose();
  }
});

test("AUTO audit opt-out persists independently and manual audits still complete all three waves", async () => {
  const h = await createHarness(allValid());
  try {
    assert.equal((await h.audits.getState()).autoAudits, true, "existing profiles keep their policy");
    await h.audits.setSmartMode(true);
    await h.audits.setAutoAudits(false);
    const reopened = new ZaicodeAuditService({ jobService: h.jobService, agentService: h.agentService, rootDir: () => h.auditRoot });
    const state = await reopened.getState();
    assert.equal(state.smartMode, true, "ordinary AUTO remains enabled");
    assert.equal(state.autoAudits, false, "audit opt-out survives reopening");
    assert.equal(state.autoWaves, true, "manual wave policy is independent");
    const manual = await reopened.start(WS);
    const completed = await drive(h, manual!.campaignId);
    assert.equal(completed.status, "complete");
    assert.equal(completed.waves.filter((wave) => wave.status === "complete").length, 3);
    await reopened.setAutoAudits(true);
    assert.equal((await h.audits.getState()).autoAudits, true);
  } finally { await h.dispose(); }
});

test("T-628: Auto Collect persists independently and defaults OFF", async () => {
  const h = await createHarness(null);
  try {
    assert.equal((await h.audits.getState()).autoCollect, false, "an existing profile has no Auto Collect");
    await h.audits.setSmartMode(true);
    await h.audits.setAutoCollect(true);
    await h.audits.setProjectAutoSettings("host-A/project", { autoCollect: false });
    const reopened = new ZaicodeAuditService({ jobService: h.jobService, agentService: h.agentService, rootDir: () => h.auditRoot });
    const state = await reopened.getState();
    assert.equal(state.smartMode, true, "Auto is untouched by the collect switch");
    assert.equal(state.autoCollect, true, "Auto Collect survives reopening");
    assert.equal(state.autoAudits, true, "Auto audits stay independent");
    assert.deepEqual(state.autoProjects, { "host-A/project": { autoCollect: false } });
    await reopened.setAutoCollect(false);
    assert.equal((await h.audits.getState()).autoCollect, false);
  } finally { await h.dispose(); }
});

test("AUTO audit opt-out admits no campaigns and re-enabling starts exactly one", async () => {
  const h = await createHarness(allValid(), undefined, () => "## DOING\n\n## TODO\n\n## DONE\n\n## BLOCKED\n");
  try {
    await h.audits.publishProjects([{ ...WS, noWorkConfirmed: true }]);
    await h.audits.setSmartMode(true);
    await h.audits.setAutoAudits(false);
    assert.deepEqual((await h.audits.smartSweep()).started, []);
    assert.equal((await h.jobService.list({})).jobs.length, 0);
    assert.equal((await h.audits.getState()).campaigns.length, 0);
    await h.audits.setAutoAudits(true);
    assert.deepEqual((await h.audits.smartSweep()).started, [WS.workspacePath]);
    assert.deepEqual((await h.audits.smartSweep()).started, []);
    assert.equal((await h.audits.getState()).campaigns.length, 1);
  } finally { await h.dispose(); }
});

test("AUTO audit opt-out leaves a previously planned automatic campaign waiting", async () => {
  const h = await createHarness(allValid(), undefined, () => "## DOING\n\n## TODO\n\n## DONE\n\n## BLOCKED\n");
  try {
    await h.audits.setSmartMode(true);
    const planned = await h.audits.generate(WS, (await h.audits.getState()).runId!);
    await h.audits.publishProjects([{ ...WS, noWorkConfirmed: true }]);
    await h.audits.setAutoAudits(false);
    await h.audits.smartSweep();
    assert.equal((await h.audits.getCampaign(planned!.campaignId))!.status, "planned");
    assert.equal((await h.jobService.list({})).jobs.length, 0);
    await h.audits.setAutoAudits(true);
    await h.audits.smartSweep();
    assert.equal((await h.audits.getState()).campaigns.length, 1);
    assert.equal((await h.audits.getCampaign(planned!.campaignId))!.status, "running");
  } finally { await h.dispose(); }
});

test("AUTO audit opt-out during a pending sweep read prevents later admission", async () => {
  const h = await createHarness(allValid(), undefined, () => "## DOING\n\n## TODO\n\n## DONE\n\n## BLOCKED\n");
  const originalList = h.jobService.list.bind(h.jobService);
  const entered = Promise.withResolvers<void>();
  const released = Promise.withResolvers<void>();
  try {
    h.jobService.list = async (input) => {
      if (input.status === "running") { entered.resolve(); await released.promise; }
      return originalList(input);
    };
    await h.audits.setSmartMode(true);
    await h.audits.publishProjects([{ ...WS, noWorkConfirmed: true }]);
    const sweep = h.audits.smartSweep();
    await entered.promise;
    await h.audits.setAutoAudits(false);
    released.resolve();
    assert.deepEqual((await sweep).started, []);
    assert.equal((await h.audits.getState()).campaigns.length, 0);
    assert.equal((await originalList({})).jobs.length, 0);
  } finally { released.resolve(); h.jobService.list = originalList; await h.dispose(); }
});

test("T-737: per-project Reviewer mode persists beside AUTO and leaves AUTO untouched", async () => {
  const h = await createHarness(null);
  try {
    await h.audits.setSmartMode(true);
    await h.audits.setReviewerMode("advisory", "host-A/project");
    let state = await h.audits.getState();
    assert.equal(state.smartMode, true, "REV never changes AUTO");
    assert.equal(
      resolveZaicodeReviewerPolicy(state, "host-A/project").mode,
      "advisory",
      "the project override is explicit",
    );
    assert.equal(
      resolveZaicodeReviewerPolicy(state, "host-B/project").mode,
      "auto",
      "a peer project keeps the legacy/global answer",
    );

    const reopened = new ZaicodeAuditService({
      jobService: h.jobService,
      agentService: h.agentService,
      rootDir: () => h.auditRoot,
    });
    state = await reopened.getState();
    assert.equal(resolveZaicodeReviewerPolicy(state, "host-A/project").mode, "advisory", "survives reopen");
    assert.equal(resolveZaicodeReviewerPolicy(state, "host-A/project").source, "project");

    await reopened.setReviewerMode("off", "host-A/project");
    state = await reopened.getState();
    const off = resolveZaicodeReviewerPolicy(state, "host-A/project");
    assert.equal(off.mode, "off");
    assert.equal(off.lastEnabledMode, "advisory", "the toggle remembers the enabled mode");
    assert.equal(resolveZaicodeReviewerPolicy(state, "host-B/project").mode, "auto", "peer unaffected");

    await reopened.setReviewerMode(null, "host-A/project");
    state = await reopened.getState();
    assert.equal(resolveZaicodeReviewerPolicy(state, "host-A/project").source, "legacy", "override cleared");
  } finally {
    await h.dispose();
  }
});

test("T-737: a global Reviewer default is overridden per project", async () => {
  const h = await createHarness(null);
  try {
    await h.audits.setSmartMode(true);
    await h.audits.setReviewerMode("advisory");
    await h.audits.setReviewerMode("off", "host-A/project");
    const state = await h.audits.getState();
    assert.equal(resolveZaicodeReviewerPolicy(state, "host-A/project").mode, "off");
    assert.equal(resolveZaicodeReviewerPolicy(state, "host-B/project").mode, "advisory");
    assert.equal(state.smartMode, true);
  } finally {
    await h.dispose();
  }
});

test("T-737: REV OFF blocks automatic A3 admission; ADVISORY admits reports only", async () => {
  const h = await createHarness(allValid(), undefined, () => "## TODO\n\n## DONE\n");
  try {
    await h.audits.setSmartMode(true);
    await h.audits.publishProjects([{ ...WS, noWorkConfirmed: true }]);
    await h.audits.setReviewerMode("off", WS.workspaceKey);
    assert.deepEqual((await h.audits.smartSweep()).started, [], "OFF admits no automatic campaign");
    assert.equal((await h.audits.getState()).campaigns.length, 0);

    await h.audits.setReviewerMode("advisory", WS.workspaceKey);
    assert.deepEqual((await h.audits.smartSweep()).started, [WS.workspacePath]);
    const campaign = (await h.audits.getState()).campaigns[0]!;
    assert.equal(campaign.postAuditPolicy, "REPORTS_ONLY", "ADVISORY wires no self-repair");

    await drive(h, campaign.campaignId);
    const completed = (await h.audits.getCampaign(campaign.campaignId))!;
    assert.equal(completed.status, "complete");
    assert.ok((completed.findings ?? 0) > 0);
    await h.audits.smartSweep();
    const settled = (await h.audits.getCampaign(campaign.campaignId))!;
    assert.equal(settled.fixJobId ?? null, null, "ADVISORY dispatches no automatic corrective job");
  } finally {
    await h.dispose();
  }
});

test("T-737: AUTO keeps the automatic repair policy; ADVISORY changes only the follow-up", async () => {
  const h = await createHarness(null);
  try {
    await h.audits.setReviewerMode("auto", WS.workspaceKey);
    const automatic = await h.audits.generate(WS, "smart-run-auto");
    assert.equal(automatic!.postAuditPolicy, "FIX_WITH_SAIPEN");
    await h.audits.setReviewerMode("advisory", WS.workspaceKey);
    const advisory = await h.audits.generate(WS, "smart-run-advisory");
    assert.equal(advisory!.postAuditPolicy, "REPORTS_ONLY");
    await h.audits.setReviewerMode("off", WS.workspaceKey);
    const off = await h.audits.generate(WS, "smart-run-off");
    assert.equal(off!.postAuditPolicy, "REPORTS_ONLY");
  } finally {
    await h.dispose();
  }
});

test("T-737: switching REV OFF cancels an already running automatic review", async () => {
  const h = await createHarness(() => null, undefined, () => "## TODO\n\n## DONE\n");
  try {
    await h.audits.setSmartMode(true);
    await h.audits.setReviewerMode("auto", WS.workspaceKey);
    await h.audits.publishProjects([{ ...WS, noWorkConfirmed: true }]);
    assert.deepEqual((await h.audits.smartSweep()).started, [WS.workspacePath]);
    const campaign = (await h.audits.getState()).campaigns[0]!;
    assert.ok(zaicodeAuditCampaignIsActive(campaign), "the automatic review is live before the switch");

    await h.audits.setReviewerMode("off", WS.workspaceKey);
    const after = (await h.audits.getCampaign(campaign.campaignId))!;
    assert.equal(after.status, "cancelled", "OFF stops the optional Reviewer at its admission boundary");
    assert.ok((await h.audits.getState()).autoProjects[WS.workspaceKey]?.reviewerMode === "off");
  } finally {
    await h.dispose();
  }
});

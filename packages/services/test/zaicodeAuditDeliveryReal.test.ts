import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { ZaicodeAgentRepo } from "../src/zaicode/zaicodeAgentRepo.js";
import { ZaicodeAgentService } from "../src/zaicode/zaicodeAgentService.js";
import { ZaicodeJobRepo } from "../src/zaicode/zaicodeJobRepo.js";
import { ZaicodeJobService } from "../src/zaicode/zaicodeJobService.js";
import { ZaicodeAuditService } from "../src/zaicode/zaicodeAuditService.js";
import { resolveSaipenHome, resolveSaipenLauncher, runLauncherDefault } from "../src/zaicode/zaicodeSaipenOwnership.js";
import { readSaipenAuditLayer } from "../src/zaicode/zaicodeSaipenAuditLayer.js";
import type { ZaicodeJobExecutor } from "../src/zaicode/zaicodeJobs.js";

/**
 * T-430 / §11 cross-harness acceptance, as a test.
 *
 * NOTHING here is mocked except the auditor model: the workspace is a real
 * `saipen init`ed project, publication goes through the real launcher and the
 * real `saipen audit enqueue` producer API, and the consumption half runs the
 * real `saipen audit status` / `audit ingest` / continuation on that project --
 * with no ZAICODE service, campaign store or database in play.
 *
 * That is the whole claim of Wave 3: the deliverable is a file in the target
 * project, and SAIPEN can act on it after this application is gone.
 *
 * The test SKIPS (loudly, in its name) when no SAIPEN installation can be
 * resolved on the host, because an absent installation is not a product defect
 * -- but it never passes by pretending.
 */

const execFileAsync = promisify(execFile);
const sha256 = (text: string) => createHash("sha256").update(text, "utf8").digest("hex");

/**
 * Where this host keeps SAIPEN. The test process runs from a package directory
 * with no `.saipen/` of its own, so resolve upward like a user would: an
 * explicit `SAIPEN_HOME`, then the nearest enclosing SAIPEN project, then the
 * machine installation.
 */
async function resolveHostSaipen(): Promise<{ home: string; launcher: string } | null> {
  const fromEnv = await resolveSaipenHome(process.cwd(), process.env);
  if (fromEnv) {
    const found = resolveSaipenLauncher(fromEnv);
    if (found) return { home: fromEnv, launcher: found };
  }
  let dir = process.cwd();
  for (let depth = 0; depth < 8; depth += 1) {
    if (existsSync(join(dir, ".saipen", "STATE.md"))) {
      const found = await resolveSaipenHome(dir);
      const launcherPath = found ? resolveSaipenLauncher(found) : null;
      if (launcherPath) return { home: found!, launcher: launcherPath };
    }
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  for (const candidate of ["C:\\ProgramData\\SAI\\SAIPEN"]) {
    const found = resolveSaipenLauncher(candidate);
    if (found) return { home: candidate, launcher: found };
  }
  return null;
}

const host = await resolveHostSaipen();
const launcher = host?.launcher ?? null;
const skip = launcher ? false : "no SAIPEN launcher is resolvable on this host";

const SLUGS: Record<string, string> = {
  core: "AUDIT_CORE",
  second: "AUDIT_SECOND_WAVE",
  performance: "AUDIT_PERFORMANCE",
};
const QUICK3: Record<
  string,
  { title: string; prefix: string; fields: string[]; noFindings: string; done: string; terminal: string; classifications: string[] | null }
> = {
  core: {
    title: "AUDIT CORE",
    prefix: "CORE-",
    fields: ["EVIDENCE", "DEFECT", "REPAIR", "VERIFY"],
    noFindings: "NO VERIFIED CORE DEFECTS.",
    done: "CORE_DONE_WHEN:",
    terminal: "STATUS: AUDIT_CORE: COMPLETE",
    classifications: null,
  },
  second: {
    title: "AUDIT SECOND WAVE",
    prefix: "W2-",
    fields: ["EVIDENCE", "DEFECT", "REPAIR", "VERIFY"],
    noFindings: "NO NEW VERIFIED SECOND-WAVE DEFECTS.",
    done: "SECOND_WAVE_DONE_WHEN:",
    terminal: "STATUS: SECOND_WAVE: COMPLETE",
    classifications: null,
  },
  performance: {
    title: "AUDIT PERFORMANCE / STABILITY / EFFECTIVENESS",
    prefix: "PERF-",
    fields: ["EVIDENCE", "ISSUE", "OPTIMIZE", "GUARDRAIL", "VERIFY"],
    noFindings: "NO MATERIAL PERFORMANCE/STABILITY FINDINGS.",
    done: "PERFORMANCE_DONE_WHEN:",
    terminal: "STATUS: PERFORMANCE: COMPLETE",
    classifications: ["PROVEN BOTTLENECK", "STRONGLY EVIDENCED WASTE", "LOW-RISK SIMPLIFICATION"],
  },
};

interface WaveCtx {
  waveId: string;
  path: string;
  projectName: string;
  runId: string;
  predecessorSha: string | null;
}

function readWaveCtx(instructions: string): WaveCtx | null {
  const path = /Write the report to this exact file[^\n]*\n(.+)/.exec(instructions)?.[1]?.trim();
  if (!path) return null;
  const slug = /__0\d_([A-Z_]+)\.md$/.exec(path)?.[1] ?? "";
  const waveId = Object.keys(SLUGS).find((key) => SLUGS[key] === slug);
  if (!waveId) return null;
  return {
    waveId,
    path,
    projectName: /- Project: (.*?) \(/.exec(instructions)?.[1] ?? "",
    runId: /- Run id: (\S+)/.exec(instructions)?.[1] ?? "",
    predecessorSha: /predecessor artifact sha256 `([0-9a-f]{64})`/.exec(instructions)?.[1] ?? null,
  };
}

function report(ctx: WaveCtx): string {
  const spec = QUICK3[ctx.waveId]!;
  const lines = [`# ${spec.title}`, "", `- Project: ${ctx.projectName}`, `- Run id: ${ctx.runId}`];
  const bodies: Record<string, string> = {
    EVIDENCE: `packages/${ctx.waveId}/src/subject.ts:41`,
    DEFECT: `the ${ctx.waveId} wave verified a live defect in the fixture`,
    ISSUE: `the ${ctx.waveId} wave measured avoidable cost in the fixture`,
    REPAIR: `repair the ${ctx.waveId} fixture defect`,
    OPTIMIZE: `optimize the ${ctx.waveId} fixture path`,
    GUARDRAIL: `a guardrail for the ${ctx.waveId} fixture path`,
    VERIFY: `the ${ctx.waveId} fixture check passes`,
  };
  lines.push(
    "",
    `### ${spec.prefix}1 the ${ctx.waveId} verified finding`,
    ...spec.fields.map((field) => `${field}: ${bodies[field] ?? "see evidence"}`),
  );
  if (spec.classifications) lines.push(`Classification: ${spec.classifications[0]}`);
  if (ctx.predecessorSha) lines.push(`- Predecessor sha256: ${ctx.predecessorSha}`);
  lines.push("", `${spec.done} the finding names a file, a line and a check`, "", spec.terminal);
  return lines.join("\n");
}

/** Run the real launcher and return its parsed JSON answer. */
async function saipen(projectRoot: string, args: string[]): Promise<Record<string, unknown>> {
  const output = await runLauncherDefault(launcher!, [...args, "--json", "--project-root", projectRoot], projectRoot, 120_000);
  const start = output.indexOf("{");
  const end = output.lastIndexOf("}");
  assert.ok(start >= 0 && end > start, `launcher printed no JSON for "${args.join(" ")}": ${output.slice(0, 400)}`);
  return JSON.parse(output.slice(start, end + 1)) as Record<string, unknown>;
}

test("TEST-06/TEST-16: an ordinary `saipen continue` routes to a pending layer with no ZAICODE at all", { skip }, async () => {
  // The other half of the handoff, and the one no unit test can prove: the
  // continuation protocol itself -- the same command any compatible harness
  // runs -- must pick the handoff up without being told it exists. Nothing in
  // this test constructs a ZAICODE service, store or database; the only actor
  // is the SAIPEN launcher on a project directory.
  const dir = await mkdtemp(join(tmpdir(), "t430-continue-"));
  const ws = join(dir, "proj");
  await mkdir(ws, { recursive: true });
  try {
    const init = await saipen(ws, ["init"]);
    assert.equal(init.ok, true, `init failed: ${JSON.stringify(init)}`);
    // A brand-new project parks on its own `WAIT: init` until it has a goal; a
    // real target project has one, and its live ticket rightly owns
    // continuation. So close the goal ticket first, then the only outstanding
    // thing is the audit layer -- which is exactly the situation the claim is
    // about.
    const goal = await saipen(ws, ["goal", "probe the inbox routing"]);
    assert.equal(goal.ok, true, `goal failed: ${JSON.stringify(goal)}`);
    const goalTicket = String(goal.ticket);
    for (const phase of ["BUILD", "VERIFY", "REVIEW", "SHIP"]) {
      if (phase === "REVIEW") {
        // VERIFY -> REVIEW demands explicit verification evidence.
        await saipen(ws, ["checkpoint", "RUN", goalTicket, `verify -> PASS [target: ${goalTicket}] conf: high -- probe only`]);
      }
      const step = await saipen(ws, ["transition", phase, goalTicket, "probe"]);
      assert.equal(step.ok, true, `transition ${phase} failed: ${JSON.stringify(step)}`);
    }

    const bodyPath = join(dir, "handoff.md");
    await writeFile(
      bodyPath,
      [
        "<!-- saipen-audit-envelope",
        "audit_schema: 1",
        "producer: zaicode_a3",
        "producer_item_id: probe-item",
        "created_at: 2026-10-24T00:00:00Z",
        "observed_project: ContinueProbe",
        "-->",
        "",
        "# Probe handoff",
        "",
        "## Finding PROBE-1",
        "",
        "EVIDENCE: src/probe.ts:7",
        "DEFECT: the probe value is computed twice",
        "REPAIR: compute it once",
        "VERIFY: the probe check sees one computation",
        "",
        "STATUS: PROBE: COMPLETE",
        "",
      ].join("\n"),
      "utf8",
    );
    const enqueued = await saipen(ws, [
      "audit", "enqueue",
      "--producer", "zaicode_a3",
      "--operation-id", "a3-continue-probe",
      "--item-id", "probe-item",
      "--file", bodyPath,
    ]);
    assert.equal(enqueued.ok, true, `enqueue failed: ${JSON.stringify(enqueued)}`);

    const next = await saipen(ws, ["continue"]);
    assert.equal(next.ok, true, `continue failed: ${JSON.stringify(next)}`);
    assert.equal(next.reason, "audit-inbox", `continuation did not route to the inbox: ${JSON.stringify(next).slice(0, 600)}`);
    assert.match(String(next.action), /^PHASE SCOUT T-\d+$/, "the capture derives ordinary Work");
    assert.match(
      String(next.detail ?? ""),
      new RegExp(`audit/${enqueued.layer}\\.md`),
      "the routed Work names the layer that owns it",
    );

    const status = await saipen(ws, ["audit", "status"]);
    const entry = (status.pending as { layer: number; state: string; receipt: string | null; work: string | null }[]).find(
      (candidate) => candidate.layer === enqueued.layer,
    );
    assert.ok(entry, "the layer is visible in the inbox");
    assert.equal(entry.state, "ACTIVE", "continuation captured it");
    assert.ok(entry.receipt, "continuation created a source receipt");
    assert.equal(entry.work, next.ticket, "and bound the receipt to the derived Work");

    const board = await readFile(join(ws, ".saipen", "BOARD.md"), "utf8");
    assert.ok(board.includes(String(next.ticket)), "the derived Work is on the board");

    const trace = await saipen(ws, ["audit", "trace", String(enqueued.layer)]);
    assert.equal(trace.ok, true, `trace failed: ${JSON.stringify(trace)}`);
    const row = (trace.rows as { producer?: string; work?: string }[])[0];
    assert.equal(row?.producer, "zaicode_a3");
    assert.equal(row?.work, next.ticket);
  } finally {
    for (let attempt = 0; attempt < 5; attempt += 1) {
      try {
        await rm(dir, { recursive: true, force: true });
        break;
      } catch {
        await new Promise((resolve) => setTimeout(resolve, 40));
      }
    }
  }
});

test("§11 cross-harness: ZAICODE publishes into a real SAIPEN project, and SAIPEN alone consumes it", { skip }, async () => {
  const dir = await mkdtemp(join(tmpdir(), "t430-acceptance-"));
  const ws = join(dir, "proj");
  await mkdir(ws, { recursive: true });
  // A real SAIPEN project: STATE/BOARD/LOG/IDENTITY written by `saipen init`.
  const init = await saipen(ws, ["init"]);
  assert.equal(init.ok, true, `init failed: ${JSON.stringify(init)}`);
  // A tiny source tree so the "audit" has something to point at.
  await mkdir(join(ws, "packages", "core", "src"), { recursive: true });
  await writeFile(join(ws, "packages", "core", "src", "subject.ts"), "export const subject = 1;\n", "utf8");

  const dbPath = join(dir, "tasks-index.sqlite");
  const auditRoot = join(dir, "audits");
  const agentRepo = new ZaicodeAgentRepo(dbPath, 500);
  const agentService = new ZaicodeAgentService({ repo: agentRepo });
  const jobRepo = new ZaicodeJobRepo(dbPath, 500);
  let ref: ZaicodeJobService | null = null;
  const executor: ZaicodeJobExecutor = async ({ job }) => {
    const ctx = readWaveCtx(job.instructions);
    if (!ctx) return { sessionId: `session-${job.id}` };
    await mkdir(join(ctx.path, ".."), { recursive: true });
    await writeFile(ctx.path, report(ctx), "utf8");
    const runId = job.runId ?? "";
    const attempt = job.attempt;
    setTimeout(() => {
      void ref!.reportRunOutcome({ jobId: job.id, runId, attempt, outcome: "succeeded", resultSummary: "audit wave done" }).catch(() => undefined);
    }, 0);
    return { sessionId: `session-${job.id}` };
  };
  const jobService = new ZaicodeJobService({ repo: jobRepo, getAgent: (id) => agentService.get(id), getExecutor: () => executor });
  ref = jobService;
  // NO deliverAudit injection: this is the production path.
  const audits = new ZaicodeAuditService({ jobService, agentService, rootDir: () => auditRoot });
  await jobService.ensureReady();
  await jobService.setAutoRun(true);

  try {
    const campaign = await audits.start({ workspaceKey: "ws-real", workspacePath: ws, projectName: "T430Fixture" });
    let state = (await audits.getCampaign(campaign!.campaignId))!;
    for (let i = 0; i < 30 && state.status !== "complete" && state.status !== "blocked"; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 25));
      state = (await audits.getState()).campaigns.find((c) => c.campaignId === campaign!.campaignId)!;
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
    state = (await audits.getCampaign(campaign!.campaignId))!;

    // ---- 1. the publication is real and proved by SAIPEN -------------------
    assert.equal(state.status, "complete", `campaign did not complete: ${JSON.stringify(state.waves)}`);
    assert.ok(state.delivery, `no delivery record: ${state.delivery}`);
    const delivery = state.delivery!;
    assert.equal(delivery.state, "delivered", `delivery failed: ${delivery.failureClass} ${delivery.failure}`);
    assert.ok(delivery.layer && delivery.layer > 0);
    assert.equal(delivery.rel, `audit/${delivery.layer}.md`);

    // ---- 2. the file is in the PROJECT, with our exact bytes ---------------
    const inbox = join(ws, "audit", `${delivery.layer}.md`);
    assert.ok(existsSync(inbox), `the canonical inbox file does not exist: ${inbox}`);
    const published = await readFile(inbox, "utf8");
    assert.equal(sha256(published), delivery.bodySha256, "the inbox bytes are the bytes we hashed");
    assert.equal(sha256(published), delivery.layerSha256, "SAIPEN's digest agrees");
    // The complete handoff, not a pointer.
    for (const waveId of ["core", "second"]) {
      assert.ok(published.includes(`REPAIR: repair the ${waveId} fixture defect`), `${waveId} findings missing from the inbox file`);
    }
    assert.ok(published.includes("OPTIMIZE: optimize the performance fixture path"), "performance findings missing");
    assert.ok(published.includes("## Complete combined audit"));
    assert.ok(published.includes("producer: zaicode_a3"));
    // The audit names the PROJECT it describes and the campaign it came from --
    // both are required provenance, and neither requires access to anything.
    // What it must not name is a ZAICODE-private location a reader on another
    // machine could not open: the audit store, or its own staging copy.
    assert.ok(published.includes(campaign!.campaignId), "the campaign identity is required provenance");
    assert.ok(!published.includes(auditRoot), "the audit must not point into the ZAICODE audit store");
    assert.ok(!published.includes(".audit-body.md"), "the audit must not reference its own staging copy");
    assert.ok(!published.includes(join(dir, "tasks-index.sqlite")), "the audit must not point at a ZAICODE database");

    // ---- 3. ZAICODE's own state is now irrelevant --------------------------
    // Close every ZAICODE-side resource before SAIPEN is asked anything.
    jobService.dispose();
    agentRepo.close();
    jobRepo.close();

    // ---- 4. a DIFFERENT harness inspects the project ----------------------
    const status = await saipen(ws, ["audit", "status"]);
    assert.equal(status.ok, true, `audit status failed: ${JSON.stringify(status)}`);
    const pendingStr = JSON.stringify(status.pending ?? status);
    assert.ok(pendingStr.includes(String(delivery.layer)), `the layer is not visible as pending: ${pendingStr}`);

    const inspect = await saipen(ws, ["audit", "inspect", String(delivery.layer)]);
    assert.equal(inspect.ok, true, `audit inspect failed: ${JSON.stringify(inspect)}`);
    assert.equal(
      JSON.stringify(inspect).includes(delivery.layerSha256!),
      true,
      "inspect must report the same digest the producer recorded",
    );

    // ---- 5. SAIPEN ingests: receipt + derived Work -------------------------
    const ingest = await saipen(ws, ["audit", "ingest"]);
    assert.equal(ingest.ok, true, `audit ingest failed: ${JSON.stringify(ingest)}`);
    const receipt = ingest.receipt as string;
    const work = ingest.work as string;
    assert.ok(receipt, "ingest must create a source receipt");
    assert.ok(work, "ingest must derive tracked Work");
    assert.equal(ingest.file_sha256, delivery.bodySha256, "the receipt must bind the exact published bytes");

    const board = await readFile(join(ws, ".saipen", "BOARD.md"), "utf8");
    assert.ok(board.includes(work), `BOARD does not carry the derived work ${work}`);
    assert.ok(board.includes(`audit/${delivery.layer}.md`), "BOARD does not name the audit layer it came from");

    const sourceMeta = JSON.parse(await readFile(join(ws, ".saipen", "intake", "active", `${receipt}.meta.json`), "utf8"));
    assert.equal(sourceMeta.linked_work, work);
    assert.equal(sourceMeta.source_authority?.mode, "exact");

    // ---- 6. the producer's claims stay untrusted ---------------------------
    // The trace is built from the durable binding, so it answers only after the
    // ingest captured the layer -- and it reports the producer as a claim.
    const trace = await saipen(ws, ["audit", "trace", String(delivery.layer)]);
    assert.equal(trace.ok, true, `audit trace failed: ${JSON.stringify(trace)}`);
    const rows = trace.rows as { producer?: string; producer_claims_trusted?: boolean; maintainer_verdict?: string; work?: string }[];
    assert.equal(rows.length, 1, `expected exactly one trace row: ${JSON.stringify(trace)}`);
    const row = rows[0]!;
    assert.equal(row.producer, "zaicode_a3");
    assert.equal(row.producer_claims_trusted, false, "an envelope is metadata, never authority");
    assert.equal(row.maintainer_verdict, "PENDING", "a producer cannot assert a verdict");
    assert.equal(row.work, work, "the trace ties the layer to the Work it became");

    // ---- 7. no second layer from a re-run of the same operation -----------
    const before = (await readdir(join(ws, "audit"))).sort();
    const repeat = await saipen(ws, [
      "audit",
      "enqueue",
      "--producer",
      "zaicode_a3",
      "--operation-id",
      delivery.producerOperationId,
      "--item-id",
      delivery.producerItemId,
      "--file",
      join(auditRoot, campaign!.campaignId, `${delivery.producerOperationId}.audit-body.md`),
    ]);
    assert.equal(repeat.ok, true);
    assert.equal(repeat.idempotent, true, "the same operation returns its committed layer");
    assert.equal(repeat.layer, delivery.layer);
    assert.deepEqual((await readdir(join(ws, "audit"))).sort(), before, "a retry allocates nothing new");
  } finally {
    try { jobService.dispose(); } catch { /* already disposed */ }
    try { agentRepo.close(); } catch { /* already closed */ }
    try { jobRepo.close(); } catch { /* already closed */ }
    await new Promise((resolve) => setTimeout(resolve, 30));
    for (let attempt = 0; attempt < 5; attempt += 1) {
      try {
        await rm(dir, { recursive: true, force: true });
        break;
      } catch {
        await new Promise((resolve) => setTimeout(resolve, 40));
      }
    }
  }
});

test("§12 real inbox: the layer reader maps a live SAIPEN answer, never guessing closure", { skip }, async () => {
  // The autopilot decides whether to start another audit from this reader, so the
  // shape of SAIPEN's REAL answer -- not a hand-written fixture -- is what has to
  // be understood. A freshly enqueued layer is nobody's Work yet: it must read as
  // `pending`. Treating it as closed would re-audit unchanged bytes and let the
  // campaign "converge" on a repair no executor ever made.
  const dir = await mkdtemp(join(tmpdir(), "t431-layer-"));
  const ws = join(dir, "proj");
  await mkdir(ws, { recursive: true });
  try {
    const init = await saipen(ws, ["init"]);
    assert.equal(init.ok, true, `init failed: ${JSON.stringify(init)}`);
    const goal = await saipen(ws, ["goal", "probe the audit layer reader"]);
    assert.equal(goal.ok, true, `goal failed: ${JSON.stringify(goal)}`);

    const bodyPath = join(dir, "audit-body.md");
    await writeFile(bodyPath, "# Real layer\n\nNO VERIFIED CORE DEFECTS.\n", "utf8");
    const enqueued = await saipen(ws, [
      "audit", "enqueue",
      "--producer", "zaicode_a3",
      "--operation-id", "a3-t431-layer-probe",
      "--file", bodyPath,
    ]);
    assert.equal(enqueued.ok, true, `enqueue failed: ${JSON.stringify(enqueued)}`);
    const layerRel = `audit/${enqueued.layer}.md`;

    const observation = await readSaipenAuditLayer(ws, layerRel, "git:t431:aaaa", "2026-10-25T00:00:00.000Z");
    assert.equal(observation.phase, "pending", `a fresh layer is not closed: ${observation.detail}`);
    assert.equal(observation.sourceIdentity, "git:t431:aaaa", "the reader never invents the source revision");

    // The opposite direction: an artifact that was never published cannot be
    // closed either, however healthy the inbox is.
    const absent = await readSaipenAuditLayer(ws, "audit/9999.md", "git:t431:aaaa", "2026-10-25T00:00:00.000Z");
    assert.equal(absent.phase, "unknown", "a layer SAIPEN has never heard of is unknown, not closed");

    // And a directory with no SAIPEN governance at all is unknown, because no
    // executor exists that could ever own the audit.
    const bare = join(dir, "bare");
    await mkdir(bare, { recursive: true });
    const ungoverned = await readSaipenAuditLayer(bare, layerRel, "git:t431:aaaa", "2026-10-25T00:00:00.000Z");
    assert.equal(ungoverned.phase, "unknown");
  } finally {
    for (let attempt = 0; attempt < 5; attempt += 1) {
      try {
        await rm(dir, { recursive: true, force: true });
        break;
      } catch {
        await new Promise((resolve) => setTimeout(resolve, 40));
      }
    }
  }
});

test("§13 real grant boundary: a freshly governed project grants nothing, and the reader says so", { skip }, async () => {
  // The authority boundary, exercised against the engine that actually owns it.
  // A project SAIPEN governs but has never been granted persistent authority
  // reports `inactive`, and the reader must refuse to repair there -- no repair
  // authority is the documented reason, not an unreadable state.
  //
  // Deliberately NOT creating a grant: minting one would be inventing an
  // operator decision, and a test that grants itself authority proves nothing
  // about the boundary it is supposed to check.
  const dir = await mkdtemp(join(tmpdir(), "t431-grant-"));
  const ws = join(dir, "proj");
  await mkdir(ws, { recursive: true });
  try {
    const init = await saipen(ws, ["init"]);
    assert.equal(init.ok, true, `init failed: ${JSON.stringify(init)}`);

    const { readSaipenPersistentGrant } = await import("../src/zaicode/zaicodeSaipenGrant.js");
    const answer = await readSaipenPersistentGrant(ws);
    assert.equal(answer.granted, false, `a fresh project must cover nothing: ${answer.detail}`);
    assert.equal(answer.grant, undefined, "no grant record, not a blank one");
    assert.match(answer.detail, /inactive|No persistent grant|persistent_verified/i, answer.detail);
  } finally {
    for (let attempt = 0; attempt < 5; attempt += 1) {
      try {
        await rm(dir, { recursive: true, force: true });
        break;
      } catch {
        await new Promise((resolve) => setTimeout(resolve, 40));
      }
    }
  }
});

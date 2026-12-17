import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { ZaicodeAgentRepo } from "../src/zaicode/zaicodeAgentRepo.js";
import { ZaicodeAgentService } from "../src/zaicode/zaicodeAgentService.js";
import { ZaicodeAuditService } from "../src/zaicode/zaicodeAuditService.js";
import { ZaicodeJobRepo } from "../src/zaicode/zaicodeJobRepo.js";
import { ZaicodeJobService } from "../src/zaicode/zaicodeJobService.js";

/**
 * T30: thirteen A3 jobs stayed "queued" for weeks after their campaigns were
 * gone. canDispatchJob refuses such a job forever, so it could never start --
 * a ghost queue entry. The audit reconcile pass retires it; nothing else.
 */

const HOUR = 60 * 60_000;

async function harness() {
  const dir = await mkdtemp(join(tmpdir(), "zaicode-t30-"));
  const dbPath = join(dir, "tasks-index.sqlite");
  const auditRoot = join(dir, "audits");
  mkdirSync(auditRoot, { recursive: true });
  const agentRepo = new ZaicodeAgentRepo(dbPath, 500);
  const agentService = new ZaicodeAgentService({ repo: agentRepo });
  const jobRepo = new ZaicodeJobRepo(dbPath, 500);
  let clock = Date.now() - 3 * HOUR;
  const jobService = new ZaicodeJobService({
    repo: jobRepo,
    getAgent: (agentId) => agentService.get(agentId),
    getExecutor: () => async ({ job }) => ({ sessionId: `session-${job.id}` }),
    now: () => clock,
  });
  await jobService.ensureReady();
  await jobService.setAutoRun(false);
  const agent = await agentService.create({ name: "Auditor", role: "auditor", instructions: "Inspect.", enabled: true });
  const warnings: string[] = [];
  const audits = new ZaicodeAuditService({
    jobService,
    agentService,
    rootDir: () => auditRoot,
    logger: { warn: (message) => warnings.push(message) },
  });
  const queue = (title: string, campaignId?: string, waveId = "core") =>
    jobService.create({
      workspaceKey: "ws-t30",
      workspacePath: "C:\\zaicode\\ws-t30",
      agentId: agent.id,
      title,
      instructions: "Audit.",
      ...(campaignId ? { auditMetadata: { campaignId, batchId: null, waveId, attempt: 1 } } : {}),
    });
  return {
    auditRoot,
    jobService,
    audits,
    warnings,
    queue,
    setClock: (value: number) => {
      clock = value;
    },
    dispose: async () => {
      jobService.dispose();
      agentRepo.close();
      jobRepo.close();
      await rm(dir, { recursive: true, force: true });
    },
  };
}

test("T30: a queued audit job whose campaign is gone is retired; every other queued job is untouched", async () => {
  const h = await harness();
  try {
    const orphan = await h.queue("A3 1/3 AUDIT CORE — gone [cmp-gone#1]", "cmp-gone");
    const live = await h.queue("A3 1/3 AUDIT CORE — live [cmp-live#1]", "cmp-live");
    mkdirSync(join(h.auditRoot, "cmp-live"), { recursive: true });
    writeFileSync(join(h.auditRoot, "cmp-live", "campaign.json"), "{}");
    const manual = await h.queue("Fix the thing [not-a-campaign#1]");
    const directGone = await h.queue("DIRECT REVIEW — gone [direct-gone]", "direct-gone", "direct");
    const directLive = await h.queue("DIRECT REVIEW — live [direct-live]", "direct-live", "direct");
    mkdirSync(join(h.auditRoot, "direct-live"), { recursive: true });
    writeFileSync(join(h.auditRoot, "direct-live", "direct-review.json"), "{}");
    h.setClock(Date.now());
    const young = await h.queue("A3 1/3 AUDIT CORE — young [cmp-young#1]", "cmp-young");

    await h.audits.getState();

    const status = async (id: string) => (await h.jobService.get(id))?.status;
    assert.equal(await status(orphan.id), "cancelled", "pre-fix: queued forever");
    assert.equal(await status(directGone.id), "cancelled");
    assert.equal(await status(live.id), "queued", "a job whose campaign exists is not touched");
    assert.equal(await status(directLive.id), "queued");
    assert.equal(await status(manual.id), "queued", "an operator's own job is never retired, whatever its title holds");
    assert.equal(await status(young.id), "queued", "a young job may still be waiting for its campaign record");
    assert.ok(await h.jobService.get(orphan.id), "the row stays for the operator");
    assert.equal(h.warnings.filter((line) => line.includes("retired")).length, 2);

    await h.audits.getState();
    assert.equal(h.warnings.filter((line) => line.includes("retired")).length, 2, "a second pass changes nothing");
  } finally {
    await h.dispose();
  }
});

test("T30: an unreadable audit root retires nothing", async () => {
  const h = await harness();
  try {
    const orphan = await h.queue("A3 1/3 AUDIT CORE — gone [cmp-gone#1]", "cmp-gone");
    await rm(h.auditRoot, { recursive: true, force: true });
    await h.audits.getState();
    assert.equal((await h.jobService.get(orphan.id))?.status, "queued");
  } finally {
    await h.dispose();
  }
});

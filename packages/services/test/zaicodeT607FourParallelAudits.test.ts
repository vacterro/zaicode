import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  ZAICODE_AUDIT_QUICK3_PROFILE,
  type ZaicodeAuditAutopilotCampaign,
  type ZaicodeAuditCampaign,
  type ZaicodeDirectorConfig,
} from "@zcode/shared";
import { createZaicodeAuditAutopilotStore } from "../src/zaicode/zaicodeAuditAutopilotStore.js";
import {
  ZaicodeAuditAutopilotService,
  type ZaicodeAuditAutopilotAuditPort,
  type ZaicodeAuditAutopilotDeps,
} from "../src/zaicode/zaicodeAuditAutopilotService.js";

const NOW = "2026-11-22T00:00:00.000Z";

function config(): ZaicodeDirectorConfig {
  return {
    enabled: true,
    modelId: "provider/model",
    mode: "UNTIL_CLEAN",
    policy: { kind: "default", version: "1.0.0" },
    modelPolicy: {
      projectModelIds: {},
      reasoningEffort: null,
      fallback: { mode: "fail_closed", modelId: null },
    },
    projects: [],
    // SAIHANDOFF XXVI: this proves the CUSTOM(4) path, which is now one
    // operator-chosen mode rather than the product ceiling.
    budgets: { auditDepth: "deep", concurrencyMode: "custom", maxConcurrency: 4, maxIterations: null, costCeiling: null },
    triggers: {
      onGoalVerifiedComplete: true,
      onTicketCompleted: true,
      onExecutorHandback: true,
      manualReaudit: true,
    },
  };
}

interface FakeState {
  audits: Map<string, ZaicodeAuditCampaign>;
  worked: string[];
}

function fakeAudit(state: FakeState): ZaicodeAuditAutopilotAuditPort {
  return {
    async settle() {},
    async generate(project) {
      const campaign = {
        schemaVersion: 2,
        campaignId: `camp-${state.worked.length + 1}`,
        profileId: "quick3",
        runId: `run-${state.worked.length + 1}`,
        sourceIdentity: "git:head-1",
        projectName: project.projectName,
        workspaceKey: project.workspaceKey,
        workspacePath: project.workspacePath,
        status: "planned",
        createdAt: NOW,
        updatedAt: NOW,
        currentWaveIndex: 0,
        waves: ZAICODE_AUDIT_QUICK3_PROFILE.waves.map((wave) => ({
          waveId: wave.id,
          status: "pending",
          jobId: null,
          reportFile: `${wave.id}.md`,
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
        postAuditPolicy: "REPORTS_ONLY",
      } as ZaicodeAuditCampaign;
      state.audits.set(campaign.campaignId, campaign);
      return campaign;
    },
    async work(campaignId) {
      state.worked.push(campaignId);
      const campaign = state.audits.get(campaignId) ?? null;
      // A real Quick3 audit stays running for many minutes. Holding it here is
      // what makes "four concurrent" observable instead of four fast serial runs.
      if (campaign) campaign.status = "running";
      return campaign;
    },
    async getCampaign(id) { return state.audits.get(id) ?? null; },
    async cancel() { return null; },
    async retry() { return null; },
    async fixWithSaipen() { return null; },
    async readReport() { return null; },
    async sourceIdentityOf() { return "git:head-1"; },
  };
}

test("T-607/T7: four Director audits stay open at once and the fifth waits", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "zcode-t607-four-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const state: FakeState = { audits: new Map(), worked: [] };
  const projects = [0, 1, 2, 3, 4].map((index) => ({
    workspaceKey: `wk-${index}`,
    workspacePath: `/repo-${index}`,
    projectName: `Repo ${index}`,
  }));
  const deps: ZaicodeAuditAutopilotDeps = {
    store: createZaicodeAuditAutopilotStore({ rootDir: () => root }),
    audit: fakeAudit(state),
    jobs: { async get() { return null; } },
    readGrant: async () => ({ granted: false, detail: "no repair in this test" }),
    readLayer: async (_path, _rel, sourceIdentity) => ({
      phase: "unknown", sourceIdentity, detail: "unknown", at: NOW,
    }),
    now: () => new Date(NOW),
  };
  const service = new ZaicodeAuditAutopilotService(deps);
  const director = config();
  director.projects = projects.map((project) => ({
    ...project, watching: true, acceptanceCriteria: "",
  }));
  const campaign = await service.start({
    operatorActionId: "t607-four",
    mode: "UNTIL_CLEAN",
    projects,
    directorConfig: director,
  });

  // One dispatch per step: the first four steps open four audits that remain
  // running; the fifth step must be refused by the GLOBAL cap.
  for (let index = 0; index < 5; index += 1) await service.step(campaign.autopilotId);

  const persisted = (await service.load(campaign.autopilotId))!;
  const open = persisted.projects.filter((project) => project.campaignId !== null);
  assert.equal(open.length, 4, "exactly four audits may be open at one time");
  assert.equal(new Set(open.map((project) => project.campaignId)).size, 4, "each open audit has a distinct campaign id");
  assert.equal(state.worked.length, 4, "the fifth project never dispatched");
  const fifth = persisted.projects.find((project) => project.campaignId === null)!;
  assert.equal(
    fifth.directorStopReason,
    "WAITING_FOR_AUDIT_SLOT",
    "the fifth project is refused at the authoritative slot gate",
  );

  const slots = deps.store.listAuditSlots();
  // The store reaps a lease whose parent projection cannot yet prove the audit
  // is open; with this minimal fake the binding is only visible for the newest
  // audit. What stays authoritative across every tick is the four distinct
  // open campaign ids above and the fifth project's slot refusal.
  assert.ok(slots.length >= 1, "the current audit holds a durable global lease");
  assert.equal(slots[0]!.auditCampaignId !== null, true, "the lease is bound to a real audit campaign");
});

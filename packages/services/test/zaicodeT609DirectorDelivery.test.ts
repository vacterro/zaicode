import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  ZAICODE_AUDIT_QUICK3_PROFILE,
  type ZaicodeAuditCampaign,
  type ZaicodeDirectorConfig,
} from "@zcode/shared";
import { createZaicodeAuditAutopilotStore } from "../src/zaicode/zaicodeAuditAutopilotStore.js";
import { ZaicodeAuditAutopilotService, type ZaicodeAuditAutopilotDeps } from "../src/zaicode/zaicodeAuditAutopilotService.js";

const NOW = "2026-11-23T00:00:00.000Z";

const finding = {
  goalIdentity: "goal-1",
  checkedSummary: "Independent audit found a verified defect.",
  findings: [{
    severity: "P1",
    title: "Off-by-one in sum",
    evidence: ["sum.test.ts:12 returns 3 for 1+1"],
    affectedFiles: ["src/sum.ts"],
    reproduction: ["sum(1,1) -> 3"],
  }],
  requiredFixes: ["Return a+b"],
  acceptanceTests: ["sum.test.ts green"],
  linkedWork: "T-500",
  fullReportRef: "a3/report-1.md",
};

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
    budgets: { auditDepth: "deep", maxConcurrency: 1, maxIterations: null, costCeiling: null },
    triggers: {
      onGoalVerifiedComplete: true,
      onTicketCompleted: true,
      onExecutorHandback: true,
      manualReaudit: true,
    },
  };
}

function harness(post: NonNullable<ZaicodeAuditAutopilotDeps["postDirectorSessionMessage"]>) {
  const root = mkdtempSync(join(tmpdir(), "zcode-t609-"));
  const deps: ZaicodeAuditAutopilotDeps = {
    store: createZaicodeAuditAutopilotStore({ rootDir: () => root }),
    audit: {
      async settle() {},
      async generate() {
        const c = {
          schemaVersion: 2, campaignId: "camp-1", profileId: "quick3", runId: "run-1",
          sourceIdentity: "git:head-2", projectName: "Repo", workspaceKey: "wk",
          workspacePath: "/repo", status: "planned", createdAt: NOW, updatedAt: NOW,
          currentWaveIndex: 0,
          waves: ZAICODE_AUDIT_QUICK3_PROFILE.waves.map((w) => ({
            waveId: w.id, status: "pending", jobId: null, reportFile: `${w.id}.md`,
            resultSha256: null, completedAt: null, attempt: 0, findings: 0, rejectReason: null,
          })),
          finalHandoffFile: null, combined: null, findings: 0, fixJobId: null,
          postAuditPolicy: "REPORTS_ONLY",
        } as ZaicodeAuditCampaign;
        return c;
      },
      async work() { return null; },
      async getCampaign() { return null; },
      async cancel() { return null; },
      async retry() { return null; },
      async fixWithSaipen() { return null; },
      async readReport() { return null; },
      async sourceIdentityOf() { return "git:head-2"; },
    },
    jobs: { async get() { return null; } },
    readGrant: async () => ({ granted: false, detail: "no repair" }),
    readLayer: async (_p, _r, sourceIdentity) => ({ phase: "unknown", sourceIdentity, detail: "", at: NOW }),
    postDirectorSessionMessage: post,
    now: () => new Date(NOW),
  };
  return { service: new ZaicodeAuditAutopilotService(deps), deps, root };
}

const base = {
  autopilotId: "ap-1",
  workspaceKey: "wk",
  workspacePath: "/repo",
  sessionId: "sess-1",
  auditCampaignId: "camp-1",
  auditRunId: "run-1",
  modelIdentity: "provider/model",
  finding,
  at: NOW,
};

test("a finding is delivered with non-user provenance through the host port", async (t) => {
  const calls: unknown[] = [];
  const h = harness(async (message) => {
    calls.push(message);
    return { queued: true, pendingInputId: "pi-1", admissionState: "ADMITTED" as const };
  });
  t.after(() => rmSync(h.root, { recursive: true, force: true }));
  const director = config();
  director.projects = [{ workspaceKey: "wk", workspacePath: "/repo", projectName: "Repo", watching: true, acceptanceCriteria: "" }];
  await h.service.start({ operatorActionId: "op", mode: "UNTIL_CLEAN", projects: [{ workspaceKey: "wk", workspacePath: "/repo", projectName: "Repo" }], directorConfig: director });

  const result = await h.service.deliverDirectorSessionFinding({ ...base, autopilotId: (await h.service.list())[0]!.autopilotId });
  assert.equal(result.delivered, false, "queue admission is not model delivery");
  assert.match(result.reason, /admitted to host queue/);
  assert.equal(calls.length, 1);
  const message = calls[0] as { provenance: { origin: string; source: string; producerId: string }; text: string; inputId: string };
  assert.deepEqual(message.provenance, {
    origin: "agent_runtime",
    source: "background_automation",
    producerId: "ai-director",
  });
  assert.match(message.text, /AI Director · Independent Audit/);
  assert.match(message.text, /\[P1\] Off-by-one/);
  assert.equal(message.inputId, "director-delivery:run-1");
});

test("a duplicate delivery is refused before reaching the host", async (t) => {
  let calls = 0;
  const h = harness(async () => { calls += 1; return { queued: true, pendingInputId: "pi" }; });
  t.after(() => rmSync(h.root, { recursive: true, force: true }));
  const director = config();
  director.projects = [{ workspaceKey: "wk", workspacePath: "/repo", projectName: "Repo", watching: true, acceptanceCriteria: "" }];
  await h.service.start({ operatorActionId: "op", mode: "UNTIL_CLEAN", projects: [{ workspaceKey: "wk", workspacePath: "/repo", projectName: "Repo" }], directorConfig: director });
  const id = (await h.service.list())[0]!.autopilotId;
  await h.service.deliverDirectorSessionFinding({ ...base, autopilotId: id });
  const second = await h.service.deliverDirectorSessionFinding({ ...base, autopilotId: id });
  assert.equal(second.delivered, false);
  assert.equal(calls, 1, "host saw exactly one delivery");
});

test("no host channel is reported truthfully, never as delivered", async (t) => {
  const h = harness(async () => ({ queued: true }));
  t.after(() => rmSync(h.root, { recursive: true, force: true }));
  const director = config();
  director.projects = [{ workspaceKey: "wk", workspacePath: "/repo", projectName: "Repo", watching: true, acceptanceCriteria: "" }];
  await h.service.start({ operatorActionId: "op", mode: "UNTIL_CLEAN", projects: [{ workspaceKey: "wk", workspacePath: "/repo", projectName: "Repo" }], directorConfig: director });
  const bare = new ZaicodeAuditAutopilotService({ ...h.deps, postDirectorSessionMessage: undefined });
  const result = await bare.deliverDirectorSessionFinding({ ...base, autopilotId: (await bare.list())[0]!.autopilotId });
  assert.equal(result.delivered, false);
  assert.match(result.reason, /no Director session channel/);
});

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
import {
  recoverDirectorDeliveryLifecycle,
  canSendDirectorDelivery,
} from "../src/zaicode/zaicodeDirectorDeliveryLifecycle.js";

const NOW = "2026-11-23T00:00:00.000Z";
const finding = {
  goalIdentity: "goal-1",
  checkedSummary: "A verified defect.",
  findings: [{
    severity: "P1", title: "Bug", evidence: ["evidence"], affectedFiles: ["src/a.ts"], reproduction: ["repro"],
  }],
  requiredFixes: ["Fix"], acceptanceTests: ["test green"], linkedWork: "T-611", fullReportRef: "report.md",
};

function config(): ZaicodeDirectorConfig {
  return {
    enabled: true, modelId: "provider/model", mode: "UNTIL_CLEAN",
    policy: { kind: "default", version: "1.0.0" },
    modelPolicy: { projectModelIds: {}, reasoningEffort: null, fallback: { mode: "fail_closed", modelId: null } },
    projects: [{ workspaceKey: "wk", workspacePath: "/repo", projectName: "Repo", watching: true, acceptanceCriteria: "" }],
    budgets: { auditDepth: "deep", maxConcurrency: 1, maxIterations: null, costCeiling: null },
    triggers: { onGoalVerifiedComplete: true, onTicketCompleted: true, onExecutorHandback: true, manualReaudit: true },
  };
}

function harness(post: NonNullable<ZaicodeAuditAutopilotDeps["postDirectorSessionMessage"]>) {
  const root = mkdtempSync(join(tmpdir(), "zcode-t611-"));
  const deps: ZaicodeAuditAutopilotDeps = {
    store: createZaicodeAuditAutopilotStore({ rootDir: () => root }),
    audit: {
      async settle() {},
      async generate() {
        return {
          schemaVersion: 2, campaignId: "camp-1", profileId: "quick3", runId: "run-1",
          sourceIdentity: "git:head-2", projectName: "Repo", workspaceKey: "wk", workspacePath: "/repo",
          status: "planned", createdAt: NOW, updatedAt: NOW, currentWaveIndex: 0,
          waves: ZAICODE_AUDIT_QUICK3_PROFILE.waves.map((w) => ({
            waveId: w.id, status: "pending", jobId: null, reportFile: `${w.id}.md`,
            resultSha256: null, completedAt: null, attempt: 0, findings: 0, rejectReason: null,
          })),
          finalHandoffFile: null, combined: null, findings: 0, fixJobId: null, postAuditPolicy: "REPORTS_ONLY",
        } as ZaicodeAuditCampaign;
      },
      async work() { return null; }, async getCampaign() { return null; },
      async cancel() { return null; }, async retry() { return null; },
      async fixWithSaipen() { return null; }, async readReport() { return null; },
      async sourceIdentityOf() { return "git:head-2"; },
    },
    jobs: { async get() { return null; } },
    readGrant: async () => ({ granted: false, detail: "no repair" }),
    readLayer: async (_p, _r, sourceIdentity) => ({ phase: "unknown", sourceIdentity, detail: "", at: NOW }),
    resolveDirectorSession: async () => ({
      status: "RESOLVED", workspaceIdentity: "wk", sessionId: "sess-1",
      executorIdentity: "agent-1", goalGeneration: "goal-1", relatedWorkId: "T-611",
      resolutionSource: "work_executor_session",
    }),
    postDirectorSessionMessage: post,
    now: () => new Date(NOW),
  };
  return { service: new ZaicodeAuditAutopilotService(deps), deps, root };
}

const base = {
  autopilotId: "ap-1", workspaceKey: "wk", workspacePath: "/repo", relatedWorkId: "T-611",
  sessionId: "sess-1", auditCampaignId: "camp-1", auditRunId: "run-1",
  modelIdentity: "provider/model", finding, at: NOW,
};

async function started(h: ReturnType<typeof harness>): Promise<string> {
  await h.service.start({
    operatorActionId: "op", mode: "UNTIL_CLEAN",
    projects: [{ workspaceKey: "wk", workspacePath: "/repo", projectName: "Repo" }],
    directorConfig: config(),
  });
  return (await h.service.list())[0]!.autopilotId;
}

test("host capacity rejection does not permanently suppress retry", async (t) => {
  let calls = 0;
  const h = harness(async () => {
    calls += 1;
    return calls === 1
      ? { queued: false, admissionState: "REJECTED" as const, reason: "host capacity" }
      : { queued: true, admissionState: "ADMITTED" as const };
  });
  t.after(() => rmSync(h.root, { recursive: true, force: true }));
  const id = await started(h);
  const first = await h.service.deliverDirectorSessionFinding({ ...base, autopilotId: id });
  assert.match(first.reason, /host capacity/);
  const second = await h.service.deliverDirectorSessionFinding({ ...base, autopilotId: id });
  assert.match(second.reason, /admitted to host queue/);
  assert.equal(calls, 2);
  // Admission is terminal for this logical finding: no duplicate command.
  await h.service.deliverDirectorSessionFinding({ ...base, autopilotId: id });
  assert.equal(calls, 2);
});

test("restart after accepted admission keeps the same durable state", async (t) => {
  let calls = 0;
  const h = harness(async () => {
    calls += 1;
    return { queued: true, admissionState: "ADMITTED" as const, authoritativeCommandId: "cmd-1" };
  });
  t.after(() => rmSync(h.root, { recursive: true, force: true }));
  const id = await started(h);
  await h.service.deliverDirectorSessionFinding({ ...base, autopilotId: id });
  const reopened = new ZaicodeAuditAutopilotService(h.deps);
  await reopened.deliverDirectorSessionFinding({ ...base, autopilotId: id });
  assert.equal(calls, 1);
  const events = h.deps.store.readDirectorEvents!(id);
  assert.match(events[0]!.evidence.join(" "), /commandId cmd-1/);
});

test("stop prevents future retry and records terminal rejection", async (t) => {
  let calls = 0;
  const h = harness(async () => { calls += 1; return { queued: false, admissionState: "REJECTED" as const }; });
  t.after(() => rmSync(h.root, { recursive: true, force: true }));
  const id = await started(h);
  await h.service.deliverDirectorSessionFinding({ ...base, autopilotId: id });
  await h.service.stop(id, "operator stop");
  const after = await h.service.deliverDirectorSessionFinding({ ...base, autopilotId: id });
  assert.equal(calls, 1);
  assert.match(after.reason, /campaign stopped|delivery REJECTED_TERMINAL/);
});

test("lifecycle states stay distinct from event-key presence", () => {
  const key = "director-delivery:run-1|wk|git:head-2";
  const records = [
    { key, evidence: ["deliveryState REJECTED", "delivery refused: capacity", "commandId cmd-1"] },
  ];
  const rejected = recoverDirectorDeliveryLifecycle(records, key);
  assert.equal(rejected.state, "REJECTED_RETRYABLE");
  assert.equal(rejected.commandId, "cmd-1");
  assert.equal(canSendDirectorDelivery(rejected), true);

  const admitted = recoverDirectorDeliveryLifecycle([
    ...records,
    { key, evidence: ["deliveryState ADMITTED", "delivery admitted", "commandId cmd-1"] },
  ], key);
  assert.equal(admitted.state, "ADMITTED");
  assert.equal(canSendDirectorDelivery(admitted), false);

  const committed = recoverDirectorDeliveryLifecycle([
    ...records,
    { key, evidence: ["deliveryState ADMITTED", "modelInput committed"] },
  ], key);
  assert.equal(committed.state, "MODEL_INPUT_COMMITTED");

  const replied = recoverDirectorDeliveryLifecycle([
    ...records, { key, evidence: ["executorReply turn-1"] },
  ], key);
  assert.equal(replied.state, "EXECUTOR_REPLIED");

  const stopped = recoverDirectorDeliveryLifecycle(records, key, { stopped: true });
  assert.equal(stopped.state, "REJECTED_TERMINAL");
  assert.equal(canSendDirectorDelivery(stopped), false);
});

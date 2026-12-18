import assert from "node:assert/strict";
import test from "node:test";
import { ZaicodeAuditAutopilotService } from "../src/zaicode/zaicodeAuditAutopilotService.js";
import type { ZaicodeAuditAutopilotCampaign } from "@zcode/shared";

const KEY = "V:\project";
const AT = "2026-11-25T12:00:00Z";

function campaign(state: string, stopCode: string | undefined): ZaicodeAuditAutopilotCampaign {
  return {
    schemaVersion: 2,
    autopilotId: "auto-1",
    state: "BLOCKED" as never,
    projects: [{
      workspaceKey: KEY,
      workspacePath: KEY,
      projectName: "proj",
      state: state as never,
      iteration: 1,
      campaignId: null,
      runId: null,
      sourceIdentity: null,
      executorWait: null,
      consecutiveClean: 0,
      lastOpenFindingFingerprint: null,
      repeatedFindingStreak: 0,
      iterations: [{ iteration: 1, campaignId: "audit-1", runId: "run-1", sourceIdentity: "git:x", completedSourceIdentity: "git:x", startedAt: AT, completedAt: AT, waveArtifacts: {}, combinedSha256: null, findingIds: [], remediationJobIds: [], remediationApplied: false, outcome: "failed", outcomeCode: "AUDIT_INCOMPLETE", failure: "rejected" }],
      findings: [],
      stop: stopCode ? { by: "blocked", code: stopCode as never, reason: "rejected", at: AT } : null,
      directorStopReason: null,
    }],
    grants: {},
    directorConfig: { enabled: true, mode: "UNTIL_CLEAN", projects: [{ workspaceKey: KEY, workspacePath: KEY, projectName: "proj", watching: true, acceptanceCriteria: "" }], budgets: { auditDepth: "deep", maxConcurrency: 4 }, triggers: {}, policy: { kind: "default", version: "2" }, modelPolicy: {} } as never,
    directorBudget: { modelCallsUsed: 1, modelCallLimit: 24, auditIterationsOpened: 1, modelDispatchesReserved: 0, modelDispatchesCompleted: 1, reservations: [] },
    createdAt: AT,
    updatedAt: AT,
    directorEvents: [],
    directorEventsTotal: 0,
  } as ZaicodeAuditAutopilotCampaign;
}

function deps(
  stopCode: string | undefined,
  auditStatus: string,
  retryStatus: string,
  options: {
    readReport?: () => Promise<string | null>;
    getCampaign?: () => Promise<unknown>;
    settle?: () => Promise<void>;
    projectState?: string;
    observationTimeoutMs?: number;
    /** The rejected wave's durable attempt count (T-686 §10 budget). */
    waveAttempt?: number;
  } = {},
) {
  let live = campaign(options.projectState ?? "BLOCKED", stopCode);
  const calls = { retry: 0, settle: 0 };
  return {
    calls,
    deps: {
      store: {
        load: () => live,
        list: () => [live],
        withCampaign: async (_id: string, fn: (c: string) => Promise<unknown>) => fn("auto-1"),
        appendDirectorEvent: () => {},
        releaseAuditSlot: () => {},
        save: () => {},
        reconcileAuditSlots: () => {},
      },
      audit: {
        settle: async () => {
          calls.settle += 1;
          return options.settle ? options.settle() : undefined;
        },
        getCampaign: async () =>
          options.getCampaign
            ? options.getCampaign()
            : {
                status: auditStatus,
                waves: [
                  {
                    waveId: "core",
                    rejectReason: "rejected",
                    ...(options.waveAttempt !== undefined ? { attempt: options.waveAttempt } : {}),
                  },
                ],
              },
        ...(options.readReport ? { readReport: () => options.readReport!() } : {}),
        retry: async () => {
          calls.retry += 1;
          return { status: retryStatus };
        },
      },
      jobs: { get: async () => ({ status: "completed" }) },
      readGrant: async () => ({ granted: true, detail: "test" }),
      now: () => new Date(AT),
      commit: (c: ZaicodeAuditAutopilotCampaign) => { live = c; },
      logger: undefined,
      observationTimeoutMs: options.observationTimeoutMs ?? 30_000,
    } as never,
    current: () => live,
  };
}

test("D1 a rejected report block is re-opened through the audit retry route", async () => {
  const env = deps("AUDIT_INCOMPLETE", "blocked", "running");
  const service = new ZaicodeAuditAutopilotService(env.deps);
  const result = await service.retryRejectedAudit("auto-1", KEY);
  assert.equal(result.recovered, true);
  assert.equal(env.current().projects[0]!.state, "RUNNING");
});

test("D2 operator blocks and paused projects are never re-opened", async () => {
  for (const code of ["OPERATOR_STOP", "SOURCE_DRIFT"]) {
    const env = deps(code, "blocked", "running");
    const service = new ZaicodeAuditAutopilotService(env.deps);
    const result = await service.retryRejectedAudit("auto-1", KEY);
    assert.equal(result.recovered, false, code);
    assert.equal(env.current().projects[0]!.state, "BLOCKED", code);
  }
});

test("D3 a landed rejected report receives one bounded corrective re-dispatch", async () => {
  const env = deps("AUDIT_INCOMPLETE", "blocked", "running", {
    readReport: async () => "the rejected report bytes",
  });
  const service = new ZaicodeAuditAutopilotService(env.deps);
  const result = await service.retryRejectedAudit("auto-1", KEY);
  assert.equal(result.recovered, true);
  assert.equal(env.calls.retry, 1, "T-686 §10: the refusal is corrected, not buried");
  assert.equal(env.current().projects[0]!.state, "RUNNING");
});

test("D3b a rejected report whose attempts are exhausted stays blocked", async () => {
  const env = deps("AUDIT_INCOMPLETE", "blocked", "running", {
    readReport: async () => "the rejected report bytes",
    waveAttempt: 3,
  });
  const service = new ZaicodeAuditAutopilotService(env.deps);
  const result = await service.retryRejectedAudit("auto-1", KEY);
  assert.equal(result.recovered, false);
  assert.match(result.reason, /exhausted/);
  assert.equal(env.calls.retry, 0);
  assert.equal(env.current().projects[0]!.state, "BLOCKED");
});

test("D4 an unread report is not proof that no report landed", async () => {
  const env = deps("AUDIT_INCOMPLETE", "blocked", "running", {
    readReport: () => new Promise<string>(() => undefined),
    observationTimeoutMs: 15,
  });
  const service = new ZaicodeAuditAutopilotService(env.deps);
  const result = await service.retryRejectedAudit("auto-1", KEY);
  assert.equal(result.recovered, false);
  assert.match(result.reason, /did not answer/);
  assert.equal(env.calls.retry, 0);
});

test("D5 a hung audit campaign read releases its caller and dispatches nothing", async () => {
  const env = deps("AUDIT_INCOMPLETE", "blocked", "running", {
    getCampaign: () => new Promise(() => undefined),
    observationTimeoutMs: 15,
  });
  const service = new ZaicodeAuditAutopilotService(env.deps);
  const started = Date.now();
  const result = await service.retryRejectedAudit("auto-1", KEY);
  assert.equal(result.recovered, false);
  assert.match(result.reason, /did not answer/);
  assert.equal(env.calls.retry, 0);
  assert.ok(Date.now() - started < 1_000, "the caller is bounded, not the dependency");
});

test("D6 a hung settle defers the tick without duplicating the mutation", async () => {
  const never = new Promise<void>(() => undefined);
  const env = deps(undefined, "running", "running", {
    projectState: "RUNNING",
    settle: () => never,
    // The abandoned settle cools down for this long; the second tick must come inside it, also
    // on a loaded machine (15 ms failed under the full suite).
    observationTimeoutMs: 250,
  });
  const service = new ZaicodeAuditAutopilotService(env.deps);
  const first = await service.step("auto-1");
  assert.ok(
    first?.decisions.some((decision) => decision.code === "OBSERVATION_DEFERRED"),
    "the tick says why it made no decision",
  );
  const second = await service.step("auto-1");
  assert.ok(second?.decisions.some((decision) => decision.code === "OBSERVATION_DEFERRED"));
  assert.equal(env.calls.settle, 1, "a later tick joins the one unresolved settle");
});

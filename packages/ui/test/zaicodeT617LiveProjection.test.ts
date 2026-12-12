import assert from "node:assert/strict";
import test from "node:test";
import {
  MODEL_LIVENESS_WINDOW_MS,
  projectDirectorLive,
  type DirectorLiveProjection,
} from "../src/zaicode/director/zaicodeDirectorLiveProjection.js";

const NOW = Date.parse("2026-11-24T01:13:02.000Z");

function campaign(overrides: Record<string, unknown> = {}): any {
  return {
    autopilotId: "ap-1",
    createdAt: "2026-11-24T01:00:00.000Z",
    updatedAt: "2026-11-24T01:13:00.000Z",
    state: "RUNNING",
    stop: null,
    grants: {},
    directorConfig: { modelId: "provider/model-a" },
    projects: [
      {
        workspaceKey: "ZAICODE",
        workspacePath: "V:\\workspace\\ZAICODE",
        projectName: "ZAICODE",
        state: "RUNNING",
        campaignId: "ac-1",
        iterations: [],
        stop: null,
      },
    ],
    ...overrides,
  };
}

function audit(overrides: Record<string, unknown> = {}): any {
  return {
    campaignId: "ac-1",
    runId: "run-1",
    status: "running",
    waves: [],
    modelIdentity: "provider/model-a",
    live: null,
    ...overrides,
  };
}

test("R1: historical closed iterations are separated from open iterations and never inflate active counts", () => {
  const result = projectDirectorLive(
    [
      campaign({
        state: "STOPPED",
        projects: [
          {
            workspaceKey: "ZAICODE",
            workspacePath: "V:\\workspace\\ZAICODE",
            projectName: "ZAICODE",
            state: "STOPPED",
            campaignId: null,
            iterations: [
              { iteration: 1, campaignId: "ac-1", outcome: "findings", startedAt: "2026-11-24T00:10:00.000Z", completedAt: "2026-11-24T00:12:00.000Z" },
              { iteration: 2, campaignId: "ac-2", outcome: "clean", startedAt: "2026-11-24T00:20:00.000Z", completedAt: "2026-11-24T00:22:00.000Z" },
              { iteration: 3, campaignId: "ac-3", outcome: "failed", startedAt: "2026-11-24T00:30:00.000Z", completedAt: "2026-11-24T00:31:00.000Z" },
            ],
            stop: { by: "operator", reason: "stopped", at: "2026-11-24T00:32:00.000Z" },
          },
        ],
      }),
    ],
    [],
    NOW,
  );
  assert.equal(result.historicalIterations, 3);
  assert.equal(result.openIterations, 0);
  assert.equal(result.activeWorkerJobs, 0);
  assert.equal(result.activeModelRequests, 0);
  assert.equal(result.lanes[0]!.state, "STOPPED");
});

test("R2: terminal jobs with retained jobId are NEVER counted as activeWorkerJobs or activeModelRequests", () => {
  const result = projectDirectorLive(
    [
      campaign({
        state: "CLEAN_VERIFIED",
        projects: [
          {
            workspaceKey: "ZAICODE",
            workspacePath: "V:\\workspace\\ZAICODE",
            projectName: "ZAICODE",
            state: "CLEAN_VERIFIED",
            campaignId: "ac-1",
            iterations: [
              { iteration: 1, campaignId: "ac-1", outcome: "clean", startedAt: "2026-11-24T01:00:00.000Z", completedAt: "2026-11-24T01:05:00.000Z" },
            ],
            stop: null,
          },
        ],
      }),
    ],
    [
      audit({
        status: "complete",
        live: {
          jobId: "job-finished",
          status: "completed",
          terminal: true,
          startedAt: NOW - 60_000,
          heartbeatAt: NOW - 2_000,
          lastActivityAt: NOW - 2_000,
        },
      }),
    ],
    NOW,
  );
  assert.equal(result.activeWorkerJobs, 0);
  assert.equal(result.activeModelRequests, 0);
  assert.equal(result.openIterations, 0);
  assert.equal(result.historicalIterations, 1);
  assert.equal(result.lanes[0]!.state, "VERIFIED_CLEAN");
});

test("R3 (D3): fresh audit job heartbeat WITHOUT provider inference evidence classifies as AUDIT_JOB_RUNNING, NOT MODEL_REQUEST_RUNNING", () => {
  const result: DirectorLiveProjection = projectDirectorLive(
    [campaign()],
    [
      audit({
        live: {
          jobId: "job-1",
          status: "running",
          startedAt: NOW - 60_000,
          heartbeatAt: NOW - 5_000,
          lastActivityAt: NOW - 4_000,
        },
      }),
    ],
    NOW,
  );
  assert.equal(result.lanes[0]!.state, "AUDIT_JOB_RUNNING");
  assert.equal(result.activeWorkerJobs, 1);
  assert.equal(result.activeModelRequests, 0);
  assert.equal(result.unconfirmed, 0);
  assert.equal(result.lanes[0]!.jobId, "job-1");
  assert.equal(result.lanes[0]!.runId, "run-1");
  assert.deepEqual([...result.modelIds].sort(), ["provider/model-a"]);
});

test("R3b: provider-level inference evidence upgrades fresh audit job to MODEL_REQUEST_RUNNING", () => {
  const result = projectDirectorLive(
    [campaign()],
    [
      audit({
        live: {
          jobId: "job-inf",
          status: "running",
          startedAt: NOW - 30_000,
          heartbeatAt: NOW - 2_000,
          lastActivityAt: NOW - 2_000,
          providerRequestInFlight: true,
        },
      }),
    ],
    NOW,
  );
  assert.equal(result.lanes[0]!.state, "MODEL_REQUEST_RUNNING");
  assert.equal(result.activeWorkerJobs, 1);
  assert.equal(result.activeModelRequests, 1);
});

test("R3c: active tool call evidence classifies fresh audit job as TOOL_RUNNING", () => {
  const result = projectDirectorLive(
    [campaign()],
    [
      audit({
        live: {
          jobId: "job-tool",
          status: "running",
          startedAt: NOW - 30_000,
          heartbeatAt: NOW - 2_000,
          lastActivityAt: NOW - 2_000,
          activeToolName: "run_command",
          activeToolCallId: "tc-99",
        },
      }),
    ],
    NOW,
  );
  assert.equal(result.lanes[0]!.state, "TOOL_RUNNING");
  assert.equal(result.lanes[0]!.activeToolName, "run_command");
  assert.equal(result.activeWorkerJobs, 1);
  assert.equal(result.activeModelRequests, 0);
});

test("R4 (D4): advancing UI clock past heartbeat TTL turns active lane into EXECUTION_UNCONFIRMED with zero new Host events", () => {
  const c = [campaign()];
  const a = [
    audit({
      live: {
        jobId: "job-expire",
        status: "running",
        startedAt: NOW - 15_000,
        heartbeatAt: NOW - 5_000,
        lastActivityAt: NOW - 5_000,
        providerRequestInFlight: true,
      },
    }),
  ];
  const fresh = projectDirectorLive(c, a, NOW);
  assert.equal(fresh.lanes[0]!.state, "MODEL_REQUEST_RUNNING");
  assert.equal(fresh.activeModelRequests, 1);
  assert.equal(fresh.unconfirmed, 0);

  // Same snapshot, later local clock -> must expire without waiting for Host events.
  const expired = projectDirectorLive(c, a, NOW + MODEL_LIVENESS_WINDOW_MS + 10_000);
  assert.equal(expired.lanes[0]!.state, "EXECUTION_UNCONFIRMED");
  assert.equal(expired.lanes[0]!.liveness, "EXECUTION_UNCONFIRMED");
  assert.equal(expired.activeModelRequests, 0);
  assert.equal(expired.activeWorkerJobs, 0);
  assert.equal(expired.unconfirmed, 1);
  assert.equal(expired.lanes[0]!.reasonId, "zaicode.director.reason.heartbeatExpired");
});

test("R19: disconnected / snapshot-unavailable mode preserves last-known lanes while clearing active execution claims", () => {
  const result = projectDirectorLive(
    [
      campaign({
        projects: [
          {
            workspaceKey: "ZAICODE",
            workspacePath: "V:\\workspace\\ZAICODE",
            projectName: "ZAICODE",
            state: "RUNNING",
            campaignId: "ac-1",
            iterations: [
              { iteration: 1, campaignId: "ac-0", outcome: "clean", startedAt: "2026-11-24T00:00:00.000Z", completedAt: "2026-11-24T00:05:00.000Z" },
            ],
            stop: null,
          },
        ],
      }),
    ],
    [
      audit({
        live: {
          jobId: "job-1",
          status: "running",
          startedAt: NOW - 5_000,
          heartbeatAt: NOW - 1_000,
          lastActivityAt: NOW - 1_000,
          providerRequestInFlight: true,
        },
      }),
    ],
    NOW,
    { hostConnectionState: "HOST_DISCONNECTED" },
  );
  assert.equal(result.lanes.length, 1);
  assert.equal(result.historicalIterations, 1);
  assert.equal(result.lanes[0]!.state, "DISCONNECTED");
  assert.equal(result.lanes[0]!.liveness, "DISCONNECTED");
  assert.equal(result.activeWorkerJobs, 0);
  assert.equal(result.activeModelRequests, 0);
});

test("open campaign with no job yet stays AUDIT_QUEUED and counts as waiting audit", () => {
  const result = projectDirectorLive([campaign()], [audit()], NOW);
  assert.equal(result.lanes[0]!.state, "AUDIT_QUEUED");
  assert.equal(result.waitingAudits, 1);
  assert.equal(result.activeModelRequests, 0);
  assert.equal(result.activeWorkerJobs, 0);
});

test("WAITING_EXECUTOR stays distinct from active inference and waiting audits", () => {
  const waiting = projectDirectorLive(
    [
      campaign({
        state: "RUNNING",
        projects: [
          {
            workspaceKey: "SAIPEN",
            workspacePath: "V:\\workspace\\SAIPEN",
            projectName: "SAIPEN",
            state: "WAITING_EXECUTOR",
            campaignId: null,
            iterations: [],
            executorWait: { layerRel: "audit/report.md" },
            stop: null,
          },
        ],
      }),
    ],
    [],
    NOW,
  );
  assert.equal(waiting.lanes[0]!.state, "WAITING_EXECUTOR");
  assert.equal(waiting.waitingExecutors, 1);
  assert.equal(waiting.waitingAudits, 0);
  assert.equal(waiting.activeModelRequests, 0);
});

test("four overlapping jobs produce four distinct lanes and fifth waits as AUDIT_QUEUED", () => {
  const projects = ["A", "B", "C", "D", "E"].map((name) => ({
    workspaceKey: name,
    workspacePath: `V:\\workspace\\${name}`,
    projectName: name,
    state: "RUNNING",
    campaignId: name === "E" ? null : `ac-${name}`,
    ...(name === "E" ? { directorStopReason: "WAITING_FOR_AUDIT_SLOT" } : {}),
    iterations: [],
    stop: null,
  }));
  const audits = ["A", "B", "C", "D"].map((name) =>
    audit({
      campaignId: `ac-${name}`,
      live: {
        jobId: `job-${name}`,
        status: "running",
        startedAt: NOW - 1_000,
        heartbeatAt: NOW - 1_000,
        lastActivityAt: NOW - 1_000,
        providerRequestInFlight: true,
      },
    }),
  );
  const result = projectDirectorLive([campaign({ projects })], audits, NOW);
  const executing = result.lanes.filter((lane) => lane.state === "MODEL_REQUEST_RUNNING");
  assert.equal(executing.length, 4);
  assert.equal(new Set(executing.map((lane) => lane.jobId)).size, 4);
  assert.equal(result.lanes.find((lane) => lane.workspaceKey === "E")!.state, "AUDIT_QUEUED");
  assert.equal(result.activeWorkerJobs, 4);
  assert.equal(result.activeModelRequests, 4);
  assert.equal(result.waitingAudits, 1);
});

test("only real durable counts are exported; missing evidence stays null", () => {
  const result = projectDirectorLive(
    [campaign({ directorEventsTotal: 12, directorEvents: [] })],
    [audit()],
    NOW,
  );
  assert.equal(result.lanes[0]!.waveCount, 0);
  assert.equal(result.lanes[0]!.jobId, null);
  assert.equal(result.lanes[0]!.heartbeatAt, null);
  assert.equal(result.configured, true);
});

test("T-758 §9: the Host lifecycle stage and state age reach the live lane", () => {
  const projects = [
    {
      workspaceKey: "ZAICODE",
      workspacePath: "V:\workspace\ZAICODE",
      projectName: "ZAICODE",
      state: "RUNNING",
      campaignId: null,
      iterations: [],
      findings: [],
      stop: null,
      directorLifecycle: {
        stage: "DISCOVERING_PROJECT",
        detail: "Discovering the project baseline",
        nextAction: "Examine current source",
        updatedAt: "2026-11-24T01:12:32.000Z",
      },
    },
  ];
  const result = projectDirectorLive([campaign({ projects })], [], NOW);
  const lane = result.lanes[0]!;
  assert.equal(lane.lifecycleStage, "DISCOVERING_PROJECT");
  assert.equal(lane.lifecycleDetail, "Discovering the project baseline");
  assert.equal(lane.lifecycleNextAction, "Examine current source");
  assert.equal(lane.stateSince, "2026-11-24T01:12:32.000Z");
  assert.equal(lane.stateElapsedMs, 30_000);
});

test("T-758 §9: no recorded lifecycle leaves the lane unexamined instead of a fabricated clean stage", () => {
  const result = projectDirectorLive([campaign()], [], NOW);
  const lane = result.lanes[0]!;
  assert.equal(lane.lifecycleStage, null);
  assert.equal(lane.lifecycleDetail, null);
  assert.equal(lane.lifecycleNextAction, null);
  assert.equal(lane.stateElapsedMs, 2_000);
});

test("T-759 XXVI §9: the projection reports acknowledged concurrency and admission evidence", () => {
  const projects = [
    {
      workspaceKey: "ZAICODE",
      workspacePath: "V:\workspace\ZAICODE",
      projectName: "ZAICODE",
      state: "RUNNING",
      campaignId: null,
      iterations: [],
      findings: [],
      stop: null,
    },
  ];
  const custom = projectDirectorLive([campaign({
    projects,
    directorConfig: { modelId: "provider/model-a", budgets: { concurrencyMode: "custom", maxConcurrency: 7 } },
  })], [], NOW);
  assert.equal(custom.concurrencyMode, "custom");
  assert.equal(custom.concurrencyLimit, 7);
  assert.equal(custom.concurrencyMixed, false);
  assert.equal(custom.enabledProjectCount, 1);

  const adaptive = projectDirectorLive([campaign({
    projects,
    directorConfig: { modelId: "provider/model-a", budgets: { concurrencyMode: "adaptive", maxConcurrency: null } },
  })], [], NOW);
  assert.equal(adaptive.concurrencyMode, "adaptive");
  assert.equal(adaptive.concurrencyLimit, null, "no telemetry means the effective cap is unlimited");
  assert.equal(adaptive.adaptiveUnmeasured, true);

  const adaptiveSampled = projectDirectorLive([campaign({
    projects,
    directorAdaptiveCapacity: 3,
    directorConfig: { modelId: "provider/model-a", budgets: { concurrencyMode: "adaptive", maxConcurrency: null } },
  })], [], NOW);
  assert.equal(adaptiveSampled.concurrencyLimit, 3, "the Host's live sample is the effective limit");
  assert.equal(adaptiveSampled.adaptiveUnmeasured, false);

  const unlimited = projectDirectorLive([campaign({
    projects,
    directorConfig: { modelId: "provider/model-a", budgets: { concurrencyMode: "unlimited", maxConcurrency: null } },
  })], [], NOW);
  assert.equal(unlimited.concurrencyMode, "unlimited");
  assert.equal(unlimited.concurrencyLimit, null);
  assert.equal(unlimited.adaptiveUnmeasured, false);
});

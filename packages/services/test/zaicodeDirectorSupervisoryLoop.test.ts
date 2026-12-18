import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:net";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import {
  zaicodeAuditAutopilotDeferToExecutor,
  zaicodeAuditAutopilotNeedsWakeup,
  zaicodeAuditAutopilotNewCampaign,
  zaicodeAuditAutopilotObserveExecutor,
  zcodeTurnStartedEventPayloadSchema,
  zcodeToolUpdatedEventPayloadSchema,
  type ZaicodeAuditCampaign,
  type ZaicodeAuditAutopilotCampaign,
  type ZaicodeDirectorConfig,
} from "@zcode/shared";
import { createZaicodeAuditAutopilotStore } from "../src/zaicode/zaicodeAuditAutopilotStore.js";
import type { ZaicodeAuditAutopilotDeps } from "../src/zaicode/zaicodeAuditAutopilotPorts.js";
import { ZaicodeAuditAutopilotService } from "../src/zaicode/zaicodeAuditAutopilotService.js";
import { admitLifecycleEvent } from "../src/zaicode/zaicodeDirectorRuntime.js";
import {
  parseSupervisoryDecisionPayload,
  validateSupervisoryDecisionForHost,
} from "../src/zaicode/zaicodeDirectorSupervisor.js";
import { parseDirectorChatActions } from "../src/zaicode/zaicodeDirectorChat.js";
import { preserveRejectedAuditReport } from "../src/zaicode/zaicodeAuditRejectedReports.js";
import { InFlightOperationSlot } from "../src/zaicode/inflightOperationSlot.js";
import { createZCodeAgentService } from "../src/zcode-agent/zcodeAgentService.js";
import { setDataBaseDir } from "../src/paths.js";
import { readDirectorPersistedTurn } from "../src/zaicode/zaicodeDirectorPersistedTurn.js";
import { SourceObservationCache } from "../src/zaicode/sourceObservationCache.js";

function directorConfig(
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
      acceptanceCriteria: "All focused regression tests pass",
    })),
    budgets: {
      auditDepth: "quick",
      maxConcurrency: 2,
      maxIterations: null,
      maxModelCalls: 50,
      unlimitedModelCalls: false,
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

function makeTempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

function makeHarness(options: {
  rootDir: string;
  projects: Array<{ workspaceKey: string; workspacePath: string; projectName: string }>;
  generateDirectorText?: ZaicodeAuditAutopilotDeps["generateDirectorText"];
  granted?: boolean;
  now?: () => Date;
  readLayer?: ZaicodeAuditAutopilotDeps["readLayer"];
  onSourceRead?: () => void;
  readSourceIdentity?: (
    signal: AbortSignal | undefined,
    options?: { fresh?: boolean },
  ) => Promise<string>;
  observationTimeoutMs?: number;
  supervisoryInferenceTimeoutMs?: number;
  readDirectorExecutorActivity?: ZaicodeAuditAutopilotDeps["readDirectorExecutorActivity"];
  readExecutorHandback?: ZaicodeAuditAutopilotDeps["readExecutorHandback"];
  dispatchDirectReview?: ZaicodeAuditAutopilotDeps["audit"]["dispatchDirectReview"];
}) {
  const store = createZaicodeAuditAutopilotStore({ rootDir: () => options.rootDir });
  const generatedAudits: Array<{
    workspaceKey: string;
    strategyDirective?: string;
    directorPrompt?: string;
  }> = [];
  const postedMessages: Array<{ workspaceKey: string; sessionId: string; text: string }> = [];
  let sourceRev = "sha256:rev-1";
  let auditSeq = 0;

  const service = new ZaicodeAuditAutopilotService({
    store,
    readDirectorPreferences: async () => directorConfig(options.projects),
    now: options.now ?? (() => new Date("2026-12-01T09:00:00.000Z")),
    audit: {
      dispatchDirectReview: options.dispatchDirectReview,
      async settle() {},
      async generate(project, opts) {
        auditSeq += 1;
        generatedAudits.push({
          workspaceKey: project.workspaceKey,
          strategyDirective: opts?.strategyDirective,
          directorPrompt: opts?.directorPrompt?.text,
        });
        return {
          campaignId: `ac-${auditSeq}`,
          runId: `run-${auditSeq}`,
          status: "running",
          postAuditPolicy: "REPORTS_ONLY",
          sourceIdentity: sourceRev,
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
      async sourceIdentityOf(
        _workspacePath: string,
        signal?: AbortSignal,
        request?: { fresh?: boolean },
      ) {
        options.onSourceRead?.();
        return options.readSourceIdentity ? options.readSourceIdentity(signal, request) : sourceRev;
      },
    },
    jobs: {
      async get() {
        return null;
      },
    },
    readGrant: async () =>
      options.granted === false
        ? { granted: false, detail: "no standing grant" }
        : {
            granted: true,
            detail: "authorized",
            grant: {
              authoritySource: "E-100",
              scope: "goal_complete",
              goalIngress: "goal-0123456789abcdef",
              checkpointDue: false,
              detail: "authorized",
            },
          },
    readLayer:
      options.readLayer ??
      (async (_path, _rel, sourceIdentity, at) => ({
        phase: "working",
        sourceIdentity,
        detail: "working",
        at,
      })),
    postDirectorSessionMessage: async (msg) => {
      postedMessages.push({
        workspaceKey: msg.workspaceKey,
        sessionId: msg.sessionId,
        text: msg.text,
      });
      return {
        queued: true,
        admissionState: "ADMITTED",
        pendingInputId: msg.inputId,
        authoritativeCommandId: `cmd-${postedMessages.length}`,
      };
    },
    generateDirectorText: options.generateDirectorText,
    observationTimeoutMs: options.observationTimeoutMs,
    supervisoryInferenceTimeoutMs: options.supervisoryInferenceTimeoutMs,
    readDirectorExecutorActivity: options.readDirectorExecutorActivity,
    readExecutorHandback: options.readExecutorHandback,
  });

  return {
    store,
    service,
    generatedAudits,
    postedMessages,
    setSourceRev: (rev: string) => {
      sourceRev = rev;
    },
  };
}

async function waitForCampaign(
  service: ZaicodeAuditAutopilotService,
  autopilotId: string,
  ready: (campaign: ZaicodeAuditAutopilotCampaign) => unknown,
): Promise<ZaicodeAuditAutopilotCampaign> {
  const until = Date.now() + 2_000;
  while (Date.now() < until) {
    const snapshot = await service.load(autopilotId);
    if (snapshot && ready(snapshot)) return snapshot;
    await new Promise<void>((resolve) => setTimeout(resolve, 10));
  }
  assert.fail(`campaign ${autopilotId} did not reach the expected durable state`);
}

test("a stalled Director consultation leaves executor observation, audit dispatch and a one-shot responsive", async (t) => {
  const dir = makeTempDir("zaicode-sup-isolated-");
  const projects = ["a", "b", "c", "d"].map((name) => ({
    workspaceKey: `ws-${name}`,
    workspacePath: `/repo/${name}`,
    projectName: name,
  }));
  const [a, b, c, d] = projects as [
    (typeof projects)[number],
    (typeof projects)[number],
    (typeof projects)[number],
    (typeof projects)[number],
  ];
  const stalled = Promise.withResolvers<{ text: string }>();
  const entered = Promise.withResolvers<void>();
  const reply = {
    text: JSON.stringify({
      action: "REQUEST_FULL_A3",
      rationale: "Independently verify the active work.",
      evidenceRefs: [],
    }),
  };
  const h = makeHarness({
    rootDir: dir,
    projects,
    generateDirectorText: async ({ workspacePath }) => {
      if (workspacePath !== a.workspacePath) return reply;
      entered.resolve();
      return stalled.promise;
    },
    readLayer: async (_path, _rel, sourceIdentity, at) => ({
      phase: "closed",
      sourceIdentity,
      at,
      detail: "Executor closed the published repair layer",
    }),
  });
  const at = "2026-12-01T09:00:00.000Z";
  const campaign = zaicodeAuditAutopilotNewCampaign({
    autopilotId: "ap-isolated",
    operatorActionId: "op-isolated",
    mode: "UNTIL_CLEAN",
    directorConfig: directorConfig([a, b, c]),
    projects: [a, b, c],
    now: at,
  });
  const executor = campaign.projects[1]!;
  executor.state = "WAITING_EXECUTOR";
  executor.executorWait = {
    iteration: 1,
    layerRel: "repair.md",
    layerSha256: "repair-digest",
    workRef: "T-1",
    auditedSourceIdentity: "sha256:before-repair",
    since: at,
    lastCheckAt: at,
    checks: 0,
    unanswered: 0,
  };
  h.store.save(campaign);
  const tick = h.service.step(campaign.autopilotId);
  t.after(async () => {
    await h.service.stop(campaign.autopilotId, "test cleanup");
    stalled.resolve(reply);
    await tick;
    rmSync(dir, { recursive: true, force: true });
  });
  await entered.promise;
  const request = await h.service.enqueueDirectorOneshot({
    ...d,
    operatorActionId: "op-d",
    executorSessionId: "session-d",
  });
  const completionWake = h.service.admitDirectorOneshots({ sessionId: "session-d" });

  const limit = Date.now() + 1_000;
  while (Date.now() < limit) {
    if (h.generatedAudits.some((audit) => audit.workspaceKey === c.workspaceKey)) break;
    await new Promise<void>((resolve) => setTimeout(resolve, 10));
  }
  const observed = await h.service.load(campaign.autopilotId);
  assert.equal(
    observed?.projects[1]?.executorWait,
    null,
    "B's completed repair must be observed with A still stalled",
  );
  assert.ok(
    h.generatedAudits.some((audit) => audit.workspaceKey === c.workspaceKey),
    "C's independent audit must launch",
  );
  assert.equal((await completionWake).admitted, 1, "D's completed session must admit its one-shot");
  assert.equal(
    (await h.service.listDirectorOneshots()).find((item) => item.id === request.id)?.state,
    "ADMITTED",
  );
  assert.equal((await h.service.pause(campaign.autopilotId))?.state, "PAUSED");
  assert.equal((await h.service.stop(campaign.autopilotId, "operator stop"))?.state, "STOPPED");
});

test(
  "project OFF fences its late decision while a sibling can still land once",
  { timeout: 5000 },
  async (t) => {
    const rootDir = makeTempDir("zaicode-local-off-");
    t.after(() => rmSync(rootDir, { recursive: true, force: true }));
    const projects = ["left", "right"].map((name) => ({
      workspaceKey: name,
      workspacePath: "/repo/" + name,
      projectName: name,
    }));
    const calls = new Map<
      string,
      { signal: AbortSignal; finish: (reply: { text: string }) => void }
    >();
    const started = Promise.withResolvers<void>();
    const h = makeHarness({
      rootDir,
      projects,
      generateDirectorText: ({ workspacePath, signal }) => {
        const call = Promise.withResolvers<{ text: string }>();
        calls.set(workspacePath, { signal: signal!, finish: call.resolve });
        if (calls.size === 2) started.resolve();
        return call.promise;
      },
    });
    const campaign = zaicodeAuditAutopilotNewCampaign({
      autopilotId: "local-off",
      operatorActionId: "owner",
      mode: "UNTIL_CLEAN",
      directorConfig: directorConfig(projects),
      projects,
      now: new Date().toISOString(),
    });
    h.store.save(campaign);
    const tick = h.service.step(campaign.autopilotId);
    await started.promise;
    const [left, right] = projects;
    const off = h.service.setProjectAutopilotEnabled(
      left!.workspaceKey,
      left!.workspacePath,
      left!.projectName,
      false,
      "local-off",
      campaign.autopilotId,
    );
    await waitForCampaign(
      h.service,
      campaign.autopilotId,
      () => calls.get(left!.workspacePath)!.signal.aborted,
    );
    assert.equal(calls.get(right!.workspacePath)!.signal.aborted, false);
    const reply = {
      text: JSON.stringify({ action: "REQUEST_FULL_A3", rationale: "Verify", evidenceRefs: [] }),
    };
    calls.get(right!.workspacePath)!.finish(reply);
    await waitForCampaign(h.service, campaign.autopilotId, () => h.generatedAudits.length === 1);
    calls.get(left!.workspacePath)!.finish(reply);
    await Promise.all([tick, off]);
    assert.deepEqual(
      h.generatedAudits.map((audit) => audit.workspaceKey),
      [right!.workspaceKey],
    );
    assert.equal(
      h.store.load(campaign.autopilotId)?.projects[0]?.lastSupervisoryDecision ?? null,
      null,
    );
  },
);

test(
  "four abort-ignoring workers close their sockets before a healthy Director request is admitted",
  { timeout: 45_000 },
  async (t) => {
    const dir = makeTempDir("zaicode-sup-worker-");
    setDataBaseDir(dir);
    const entered = new Set<string>();
    const active = new Set<string>();
    let highWater = 0;
    const unexpectedSocketErrors: Error[] = [];
    const server = createServer((socket) => {
      let id = "";
      socket.once("data", (chunk) => {
        id = chunk.toString();
        active.add(id);
        entered.add(id);
        highWater = Math.max(highWater, active.size);
        if (id.startsWith("healthy:")) socket.end("done");
      });
      socket.on("error", (error: NodeJS.ErrnoException) => {
        if (error.code !== "ECONNRESET") unexpectedSocketErrors.push(error);
      });
      socket.once("close", () => active.delete(id));
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    const agent = createZCodeAgentService({
      commandResolver: () => ({
        command: process.execPath,
        args: [join(dir, "worker.cjs"), String(address.port)],
      }),
    });
    writeFileSync(
      join(dir, "worker.cjs"),
      `
const net = require("node:net");
const { createInterface } = require("node:readline");
createInterface({ input: process.stdin }).on("line", (line) => {
  const request = JSON.parse(line);
  const { id, method, params } = request;
  const reply = (result) => process.stdout.write(JSON.stringify({ id, result }) + "\\n");
  if (method === "workspace/cancelGenerateText") {
    reply({ operationId: params.operationId, cancelled: true });
    return;
  }
  if (method !== "workspace/generateText") return;
  const socket = net.createConnection({ port: Number(process.argv[2]), host: "127.0.0.1" });
  socket.once("connect", () => socket.write(params.selection.providerId + ":" + params.operationId));
  socket.once("data", () => reply({ selection: params.selection, finishReason: "stop",
    text: JSON.stringify({ action: "REQUEST_FULL_A3", rationale: "Verify the current scope.", evidenceRefs: [] }) }));
});
`,
    );
    const projects = ["a", "b", "c", "d", "healthy"].map((projectName) => {
      const workspacePath = join(dir, projectName);
      mkdirSync(workspacePath);
      return { workspaceKey: workspacePath, workspacePath, projectName };
    });
    const config = directorConfig(projects);
    config.modelPolicy.projectModelIds = Object.fromEntries(
      projects.map((project) => [project.workspaceKey, `${project.projectName}/supervisor`]),
    );
    const h = makeHarness({
      rootDir: dir,
      projects,
      supervisoryInferenceTimeoutMs: 3_000,
      generateDirectorText: async ({ operationId, workspacePath, modelId, messages, signal }) => {
        assert.ok(operationId);
        const [providerId, model] = modelId.split("/");
        const result = await agent.generateWorkspaceText({
          workspacePath,
          selection: { providerId: providerId!, modelId: model! },
          messages,
          querySource: "ai-director-chat",
          isolatedOperationId: operationId,
          signal,
        });
        return { text: result.text ?? "" };
      },
    });
    const campaign = zaicodeAuditAutopilotNewCampaign({
      autopilotId: "ap-worker-cancel",
      operatorActionId: "op-worker-cancel",
      mode: "UNTIL_CLEAN",
      directorConfig: config,
      projects,
      now: "2026-12-01T09:00:00.000Z",
    });
    h.store.save(campaign);
    t.after(async () => {
      await h.service.stop(campaign.autopilotId, "test cleanup");
      await agent.disposeAllAndWait();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      setDataBaseDir(null);
      rmSync(dir, { recursive: true, force: true });
    });
    await h.service.step(campaign.autopilotId);
    const deadline = Date.now() + 30_000;
    while (
      !h.generatedAudits.some((audit) => audit.workspaceKey === projects.at(-1)?.workspaceKey) &&
      Date.now() < deadline
    ) {
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    assert.deepEqual([...entered].map((id) => id.split(":")[0]).sort(), [
      "a",
      "b",
      "c",
      "d",
      "healthy",
    ]);
    assert.deepEqual(unexpectedSocketErrors, []);
    // SAIHANDOFF XXVI §1: the artificial per-operation worker ceiling is gone,
    // so the healthy request is admitted alongside the four hung ones. What the
    // old cap test must still prove is that no unrelated sixth worker appears.
    assert.ok(highWater <= 5, "admission follows the real workload, not a fixed four-slot cap");
    assert.ok(
      h.generatedAudits.some((audit) => audit.workspaceKey === projects.at(-1)?.workspaceKey),
    );
    assert.equal(h.generatedAudits.length, 1, "abandoned requests cannot dispatch work");
    // With no artificial worker ceiling the four hung consultations stay in
    // flight while the healthy one completes. Let them hit the 3s supervisory
    // timeout, then assert they settled without dispatching anything.
    const settleDeadline = Date.now() + 15_000;
    let observed = await h.service.load(campaign.autopilotId);
    while (
      Date.now() < settleDeadline &&
      !observed?.projects.slice(0, 4).every((project) => project.lastSupervisoryConsult)
    ) {
      await new Promise((resolve) => setTimeout(resolve, 50));
      observed = await h.service.load(campaign.autopilotId);
    }
    const outcomes = observed?.projects
      .slice(0, 4)
      .map((project) => project.lastSupervisoryConsult?.outcome ?? "PENDING");
    assert.ok(
      outcomes?.every((outcome) => outcome === "COOLDOWN" || outcome === "SKIPPED"),
      JSON.stringify(outcomes),
    );
    for (const project of observed?.projects.slice(0, 4) ?? []) {
      assert.equal(
        project.lastSupervisoryDecision ?? null,
        null,
        "an abandoned consultation cannot commit a decision",
      );
    }
    assert.equal(observed?.directorBudget?.modelDispatchesUncertain, 4);
    assert.equal(h.store.load(campaign.autopilotId)?.directorBudget?.modelDispatchesUncertain, 4);
  },
);

test("pending AUDIT 1x follows changed source across a Host restart", async (t) => {
  const rootDir = makeTempDir("zaicode-oneshot-drift-");
  const project = { workspaceKey: "ws-a", workspacePath: "/repo/a", projectName: "Alpha" };
  const config = directorConfig([project]);
  const action = {
    ...project,
    operatorActionId: "verify-alpha",
    executionMode: "IMMEDIATE" as const,
  };
  const h = makeHarness({
    rootDir,
    projects: [project],
    generateDirectorText: async () => assert.fail("busy executor must be observed"),
    readDirectorExecutorActivity: async () => ({ active: true, sessionId: "executor-alpha" }),
  });
  const campaign = zaicodeAuditAutopilotNewCampaign({
    autopilotId: "ap-drift",
    operatorActionId: "owner",
    mode: "UNTIL_CLEAN",
    directorConfig: config,
    projects: [project],
    now: "2026-12-01T09:00:00.000Z",
  });
  h.store.save(campaign);
  t.after(() => rmSync(rootDir, { recursive: true, force: true }));
  const request = await h.service.enqueueDirectorOneshot(action);
  assert.equal(
    (await h.service.admitDirectorOneshots({ immediateRecordId: request.id })).admitted,
    1,
  );
  await h.service.step(campaign.autopilotId);
  assert.equal(h.generatedAudits.length, 0);

  const restarted = makeHarness({
    rootDir,
    projects: [project],
    generateDirectorText: async () => assert.fail("attached verification owns dispatch"),
    readDirectorExecutorActivity: async () => ({ active: false, sessionId: "executor-alpha" }),
  });
  restarted.setSourceRev("sha256:rev-after-executor");
  await restarted.service.step(campaign.autopilotId);
  const attached = (await restarted.service.listDirectorOneshots()).find(
    (entry) => entry.id === request.id,
  );
  assert.equal(attached?.state, "ADMITTED");
  assert.equal(attached?.verification?.sourceIdentity, "sha256:rev-after-executor");
  assert.equal(attached?.executorSessionId, "executor-alpha");
  assert.equal(restarted.generatedAudits.length, 1);
  assert.equal((await restarted.service.cancelDirectorOneshot(request.id)).cancelled, true);
  assert.equal((await restarted.service.listDirectorOneshots())[0]?.state, "CANCELLED");
});

test("an initial completion lost from the Host event stream supplies real task and response", async (t) => {
  const rootDir = makeTempDir("zaicode-handback-recovery-");
  const project = { workspaceKey: "ws-a", workspacePath: "/repo/a", projectName: "Alpha" };
  const at = "2026-12-01T09:00:00.000Z";
  const h = makeHarness({
    rootDir,
    projects: [project],
    readDirectorExecutorActivity: async () => ({ active: false, sessionId: "executor-alpha" }),
    readExecutorHandback: async ({ sessionId }) => ({
      eventId: `session-turn:${sessionId}:turn-2`,
      at,
      kind: "EXECUTOR_HAND_BACK",
      sourceIdentity: "sha256:rev-1",
      executorSessionId: sessionId,
      outcome: "completed",
      executorReplyId: "real-reply",
      executorReplySummary: "Finished the initial implementation.",
      goalSummary: "Implement multiplication",
      evidence: ["executorToolReceipt seq=9 call=call-3"],
    }),
    generateDirectorText: async ({ messages }) => {
      assert.match(messages[1]!.content, /Implement multiplication/);
      assert.match(messages[1]!.content, /real-reply :: Finished the initial implementation/);
      return {
        text: JSON.stringify({
          action: "REQUEST_FULL_A3",
          rationale: "Verify the task.",
          evidenceRefs: [],
        }),
      };
    },
  });
  t.after(() => rmSync(rootDir, { recursive: true, force: true }));
  const campaign = zaicodeAuditAutopilotNewCampaign({
    autopilotId: "ap-handback",
    operatorActionId: "owner",
    mode: "UNTIL_CLEAN",
    directorConfig: directorConfig([project]),
    projects: [project],
    now: at,
  });
  campaign.projects[0]!.lastExecutorSessionId = "executor-alpha";
  campaign.projects[0]!.bindingReconciliationStatus = {
    status: "BOUND_ACTIVE",
    sessionId: "executor-alpha",
    previousSessionId: null,
    reason: "active",
    at,
  };
  h.store.save(campaign);
  await h.service.step(campaign.autopilotId);
  const observed = await waitForCampaign(
    h.service,
    campaign.autopilotId,
    () => h.generatedAudits.length === 1,
  );
  assert.equal(observed.projects[0]?.lastExecutorHandbackId, "session-turn:executor-alpha:turn-2");
  assert.ok(
    observed.directorEvents?.some((event) =>
      event.evidence.includes("executorToolReceipt seq=9 call=call-3"),
    ),
  );
});

test("the executor event reader accepts runtime start and tool capability evidence", () => {
  const started = {
    turnNumber: 1,
    input: "Implement multiplication",
    executionStartedAt: 1_796_197_203_000.750,
  };
  const tool = {
    kind: "started",
    toolCallId: "call-3",
    toolName: "Write",
    startedAt: Math.floor(started.executionStartedAt),
    readOnly: false,
    sideEffectScope: "workspace",
  };
  assert.deepEqual(zcodeTurnStartedEventPayloadSchema.parse(started), started);
  assert.deepEqual(zcodeToolUpdatedEventPayloadSchema.parse(tool), tool);
  assert.equal(
    zcodeToolUpdatedEventPayloadSchema.safeParse({ ...tool, sideEffectScope: "unknown" }).success,
    false,
  );
});

test("cold handback reconstructs the terminal turn from bound session records", (t) => {
  const dir = makeTempDir("zaicode-cold-handback-");
  const dbPath = join(dir, "sessions.sqlite");
  const db = new DatabaseSync(dbPath);
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  try {
    db.exec(`
      CREATE TABLE session (id TEXT, path TEXT, directory TEXT, workspace_id TEXT, parent_id TEXT, time_archived INTEGER, task_type TEXT);
      CREATE TABLE turn_usage (session_id TEXT, turn_id TEXT, user_message_id TEXT, started_at INTEGER, completed_at INTEGER, status TEXT, cancelled_by_user INTEGER);
      CREATE TABLE message (id TEXT, session_id TEXT, data TEXT, sequence INTEGER);
      CREATE TABLE part (message_id TEXT, session_id TEXT, data TEXT, sequence INTEGER);
      CREATE TABLE session_target (session_id TEXT, target_id TEXT, objective TEXT, time_created INTEGER, time_updated INTEGER);
      CREATE TABLE tool_usage (id TEXT, session_id TEXT, turn_id TEXT, tool_call_id TEXT, tool_name TEXT, status TEXT, exit_code INTEGER, completed_at INTEGER);
      INSERT INTO turn_usage VALUES ('executor', 'turn-2', 'task', 50, 100, 'completed', 0);
      INSERT INTO message VALUES ('task','executor','{"role":"user","semantics":{"origin":"real_user"}}',0);
      INSERT INTO message VALUES ('interim', 'executor', '{"role":"assistant","parentID":"task","finish":"tool-calls"}', 1);
      INSERT INTO message VALUES ('reply', 'executor', '{"role":"assistant","parentID":"task","finish":"stop"}', 2);
      INSERT INTO part VALUES ('task','executor','{"type":"text","text":"Implement multiplication"}',1);
      INSERT INTO part VALUES ('interim','executor','{"type":"text","text":"I will run tests"}',2);
      INSERT INTO part VALUES ('reply','executor','{"type":"text","text":"Implemented multiplication"}',3);
      INSERT INTO tool_usage VALUES ('receipt','executor','turn-2','call-3','Bash','completed',0,80);
    `);
    db.prepare(
      "INSERT INTO session VALUES ('executor', ?, ?, 'workspace', NULL, NULL, 'interactive')",
    ).run(dir, dir);
  } finally {
    db.close();
  }
  const target = { workspacePath: dir, workspaceIdentity: "workspace", sessionId: "executor" };
  const handback = readDirectorPersistedTurn(dbPath, target);
  assert.equal(handback?.turnId, "turn-2");
  assert.equal(handback?.outcome, "completed");
  assert.equal(handback?.replyId, "reply");
  assert.equal(handback?.response, "Implemented multiplication");
  assert.equal(handback?.goal, "Implement multiplication");
  assert.equal(handback?.operatorInput, true);
  assert.ok(
    handback?.evidence.includes(
      "executorToolReceipt call=call-3 tool=Bash status=completed exitCode=0",
    ),
  );
  assert.equal(readDirectorPersistedTurn(dbPath, { ...target, since: 101 }), null);
  assert.equal(readDirectorPersistedTurn(dbPath, { ...target, workspaceIdentity: "other" }), null);

  const updated = new DatabaseSync(dbPath);
  try {
    updated.exec(`
      INSERT INTO message VALUES ('current-task','executor','{"role":"user","semantics":{"origin":"real_user"},"metadata":{"inputIntent":{"sourceCommandId":"current-input"}}}',3);
      INSERT INTO message VALUES ('correction','executor','{"role":"user","metadata":{"inputProvenance":{"origin":"agent_runtime","originalUserIntentId":"current-input"}}}',4);
      INSERT INTO message VALUES ('future','executor','{"role":"user","semantics":{"origin":"real_user"}}',5);
      INSERT INTO part VALUES ('current-task','executor','{"type":"text","text":"Repair division"}',4);
      INSERT INTO part VALUES ('future','executor','{"type":"text","text":"Add subtraction"}',5);
      INSERT INTO session_target VALUES ('executor','late-update','Future revision',180,190);
      INSERT INTO turn_usage VALUES ('executor','turn-3','correction',150,200,'completed',0);
    `);
    const correction = readDirectorPersistedTurn(dbPath, target);
    assert.equal(correction?.goal, "Repair division");
    assert.equal(correction?.operatorInput, false);

    updated.exec(`INSERT INTO turn_usage VALUES ('executor','interrupted','future',210,NULL,'running',0)`);
    assert.equal(readDirectorPersistedTurn(dbPath, target), null, "an older handback cannot finish a newer turn");
    updated.exec(`DELETE FROM turn_usage WHERE turn_id = 'interrupted'`);

    updated.exec(
      `UPDATE message SET data = '{"role":"user","semantics":{"origin":"agent_runtime"}}' WHERE id = 'correction'`,
    );
    assert.equal(readDirectorPersistedTurn(dbPath, target)?.goal, null);
    updated.exec(
      `UPDATE message SET data = '{"role":"user","metadata":{"inputProvenance":{"producerId":"zaicode-audit-wave"}}}' WHERE id = 'correction'`,
    );
    assert.equal(readDirectorPersistedTurn(dbPath, target), null);
  } finally {
    updated.close();
  }
});

test("executor waits scan source only after a closure signal and recheck the layer", async (t) => {
  const rootDir = makeTempDir("zaicode-source-wait-");
  const project = { workspaceKey: "ws-a", workspacePath: "/repo/a", projectName: "Alpha" };
  const trace: string[] = [];
  let phases: Array<"working" | "closed"> = [];
  const h = makeHarness({
    rootDir,
    projects: [project],
    onSourceRead: () => trace.push("source"),
    readLayer: async (_path, _layer, sourceIdentity, at) => {
      const phase = phases.shift() ?? "working";
      trace.push(`layer:${phase}:${sourceIdentity}`);
      return { phase, sourceIdentity, at, detail: phase };
    },
  });
  t.after(() => rmSync(rootDir, { recursive: true, force: true }));
  const at = "2026-12-01T09:00:00.000Z";
  const campaign = zaicodeAuditAutopilotNewCampaign({
    autopilotId: "ap-wait",
    operatorActionId: "owner",
    mode: "UNTIL_CLEAN",
    projects: [project],
    now: at,
  });
  campaign.projects[0]!.state = "WAITING_EXECUTOR";
  campaign.projects[0]!.executorWait = {
    iteration: 1,
    layerRel: "repair.md",
    layerSha256: "repair-digest",
    workRef: "T-1",
    auditedSourceIdentity: "sha256:before-repair",
    since: at,
    lastCheckAt: at,
    checks: 0,
    unanswered: 0,
  };
  h.store.save(campaign);

  for (let index = 0; index < 5; index++) await h.service.step(campaign.autopilotId);
  assert.deepEqual(trace.splice(0), Array(5).fill("layer:working:unknown"));
  assert.equal((await h.service.load(campaign.autopilotId))?.projects[0]?.executorWait?.checks, 5);

  phases = ["closed", "closed"];
  h.setSourceRev("partial:sha256:incomplete");
  await h.service.step(campaign.autopilotId);
  assert.deepEqual(trace.splice(0), [
    "layer:closed:unknown",
    "source",
    "layer:closed:partial:sha256:incomplete",
  ]);
  assert.equal(
    (await h.service.load(campaign.autopilotId))?.projects[0]?.state,
    "WAITING_EXECUTOR",
  );

  phases = ["closed", "working"];
  h.setSourceRev("sha256:after-repair");
  await h.service.step(campaign.autopilotId);
  assert.deepEqual(trace.splice(0), [
    "layer:closed:unknown",
    "source",
    "layer:working:sha256:after-repair",
  ]);
  assert.equal(
    (await h.service.load(campaign.autopilotId))?.projects[0]?.state,
    "WAITING_EXECUTOR",
  );
  assert.equal(h.generatedAudits.length, 0);

  phases = ["closed", "closed"];
  await h.service.step(campaign.autopilotId);
  assert.deepEqual(trace, [
    "layer:closed:unknown",
    "source",
    "layer:closed:sha256:after-repair",
    "source",
  ]);
  assert.equal(h.generatedAudits.length, 1);
});

test("partial evidence permits diagnostics while withholding audit dispatch and convergence", async (t) => {
  const rootDir = makeTempDir("zaicode-source-partial-");
  const project = { workspaceKey: "ws-a", workspacePath: "/repo/a", projectName: "Alpha" };
  let diagnostics = 0;
  const h = makeHarness({
    rootDir,
    projects: [project],
    generateDirectorText: async ({ messages }) => {
      if (messages[1]!.content.includes("source identity is partial")) diagnostics += 1;
      return {
        text: JSON.stringify({
          action: "REQUEST_FULL_A3",
          rationale: "Check source coverage.",
          evidenceRefs: [],
        }),
      };
    },
  });
  t.after(() => rmSync(rootDir, { recursive: true, force: true }));
  const campaign = zaicodeAuditAutopilotNewCampaign({
    autopilotId: "ap-partial",
    operatorActionId: "owner",
    mode: "UNTIL_CLEAN",
    directorConfig: directorConfig([project]),
    projects: [project],
    now: "2026-12-01T09:00:00.000Z",
  });
  h.setSourceRev("partial:sha256:missing-input");
  h.store.save(campaign);
  await h.service.step(campaign.autopilotId);
  const partial = await waitForCampaign(
    h.service,
    campaign.autopilotId,
    (current) => current.projects[0]?.lastSupervisoryDecision,
  );
  await h.service.step(campaign.autopilotId);
  assert.equal(diagnostics, 1);
  assert.equal(partial.projects[0]?.state, "RUNNING");
  assert.equal(h.generatedAudits.length, 0);

  h.setSourceRev("sha256:resolved-source");
  await h.service.step(campaign.autopilotId);
  await waitForCampaign(h.service, campaign.autopilotId, () => h.generatedAudits.length === 1);
});

test("an expired supervisory source read is aborted and a later read can dispatch", async (t) => {
  const rootDir = makeTempDir("zaicode-source-deadline-");
  const project = { workspaceKey: "ws-a", workspacePath: "/repo/a", projectName: "Alpha" };
  let slow = true;
  let aborted = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const h = makeHarness({
    rootDir,
    projects: [project],
    observationTimeoutMs: 25,
    readSourceIdentity: async (signal) => {
      if (!slow) return "sha256:rev-1";
      return new Promise<string>((resolve, reject) => {
        timer = setTimeout(() => resolve("sha256:late"), 500);
        signal?.addEventListener(
          "abort",
          () => {
            aborted = true;
            clearTimeout(timer);
            reject(signal.reason);
          },
          { once: true },
        );
      });
    },
    generateDirectorText: async () => ({
      text: JSON.stringify({
        action: "REQUEST_FULL_A3",
        rationale: "Verify project source.",
        evidenceRefs: [],
      }),
    }),
  });
  t.after(() => {
    clearTimeout(timer);
    rmSync(rootDir, { recursive: true, force: true });
  });
  const campaign = zaicodeAuditAutopilotNewCampaign({
    autopilotId: "ap-source-timeout",
    operatorActionId: "owner",
    mode: "UNTIL_CLEAN",
    directorConfig: directorConfig([project]),
    projects: [project],
    now: "2026-12-01T09:00:00.000Z",
  });
  h.store.save(campaign);
  await h.service.step(campaign.autopilotId);
  assert.equal(aborted, true);
  assert.equal(h.generatedAudits.length, 0);

  slow = false;
  await h.service.step(campaign.autopilotId);
  await waitForCampaign(h.service, campaign.autopilotId, () => h.generatedAudits.length === 1);
});

test("a missing provider configuration retries after restoration with the same source and no uncertain charge", async (t) => {
  const rootDir = makeTempDir("zaicode-provider-restored-");
  const project = { workspaceKey: "ws-a", workspacePath: "/repo/a", projectName: "Alpha" };
  let now = Date.parse("2026-12-01T09:00:00.000Z");
  let restored = false;
  let requests = 0;
  const h = makeHarness({
    rootDir,
    projects: [project],
    now: () => new Date(now),
    generateDirectorText: async () => {
      if (!restored)
        throw Object.assign(
          new Error("Director provider unavailable in the current configuration"),
          { code: "PRE_DISPATCH" },
        );
      requests += 1;
      return {
        text: JSON.stringify({
          action: "REQUEST_FULL_A3",
          rationale: "Verify project source.",
          evidenceRefs: [],
        }),
      };
    },
  });
  t.after(() => rmSync(rootDir, { recursive: true, force: true }));
  const campaign = zaicodeAuditAutopilotNewCampaign({
    autopilotId: "ap-config",
    operatorActionId: "owner",
    mode: "UNTIL_CLEAN",
    directorConfig: directorConfig([project]),
    projects: [project],
    now: new Date(now).toISOString(),
  });
  h.store.save(campaign);
  await h.service.step(campaign.autopilotId);
  const cooldown = await waitForCampaign(
    h.service,
    campaign.autopilotId,
    ({ projects }) => projects[0]?.lastSupervisoryConsult?.outcome === "COOLDOWN",
  );
  assert.equal(cooldown.directorBudget?.modelCallsUsed, 0);
  assert.equal(requests, 0);
  restored = true;
  now += 60_001;
  await h.service.step(campaign.autopilotId);
  const recovered = await waitForCampaign(
    h.service,
    campaign.autopilotId,
    () => h.generatedAudits.length === 1,
  );
  assert.equal(requests, 1);
  assert.equal(recovered.directorBudget?.modelDispatchesUncertain, 0);
});

test("a replacement Host charges the outstanding consultation before a later retry", async (t) => {
  const rootDir = makeTempDir("zaicode-sup-restart-");
  const project = { workspaceKey: "ws-a", workspacePath: "/repo/a", projectName: "Alpha" };
  let now = Date.parse("2026-12-01T09:00:00.000Z");
  const departed = Promise.withResolvers<{ text: string }>();
  const entered = Promise.withResolvers<void>();
  const old = makeHarness({
    rootDir,
    projects: [project],
    now: () => new Date(now),
    generateDirectorText: async () => {
      entered.resolve();
      return departed.promise;
    },
  });
  const campaign = zaicodeAuditAutopilotNewCampaign({
    autopilotId: "ap-restart",
    operatorActionId: "owner",
    mode: "UNTIL_CLEAN",
    directorConfig: directorConfig([project]),
    projects: [project],
    now: new Date(now).toISOString(),
  });
  old.store.save(campaign);
  const proposal = {
    text: JSON.stringify({
      action: "REQUEST_FULL_A3",
      rationale: "Verify project source.",
      evidenceRefs: [],
    }),
  };
  t.after(() => rmSync(rootDir, { recursive: true, force: true }));
  await old.service.step(campaign.autopilotId);
  await entered.promise;
  assert.ok(old.store.load(campaign.autopilotId)?.projects[0]?.pendingSupervisoryDecision);

  const restarted = makeHarness({
    rootDir,
    projects: [project],
    now: () => new Date(now),
    generateDirectorText: async () => proposal,
  });
  await restarted.service.step(campaign.autopilotId);
  const reconciled = restarted.store.load(campaign.autopilotId);
  assert.equal(reconciled?.projects[0]?.pendingSupervisoryDecision, null);
  assert.equal(reconciled?.directorBudget?.modelDispatchesUncertain, 1);
  assert.equal(restarted.generatedAudits.length, 0);
  departed.resolve(proposal);
  now += 60_001;
  await restarted.service.step(campaign.autopilotId);
  const current = await waitForCampaign(
    restarted.service,
    campaign.autopilotId,
    () => restarted.generatedAudits.length === 1,
  );
  assert.equal(old.generatedAudits.length, 0);
  assert.equal(current.directorBudget?.modelDispatchesUncertain, 1);
});

for (const cancelDuringAdmission of [false, true]) {
  test(`one-shot transaction preserves ${cancelDuringAdmission ? "pre-commit cancellation" : "a concurrent enqueue"}`, async (t) => {
    const rootDir = makeTempDir("zaicode-oneshot-race-");
    const policy = {
      workspaceKey: "ws-policy",
      workspacePath: "/repo/policy",
      projectName: "Policy",
    };
    const a = { workspaceKey: "ws-a", workspacePath: "/repo/a", projectName: "Alpha" };
    const b = { workspaceKey: "ws-b", workspacePath: "/repo/b", projectName: "Beta" };
    const h = makeHarness({ rootDir, projects: [a, b] });
    h.store.save(
      zaicodeAuditAutopilotNewCampaign({
        autopilotId: "policy",
        operatorActionId: "policy",
        mode: "UNTIL_CLEAN",
        directorConfig: directorConfig([policy, a, b]),
        projects: [policy],
        now: "2026-12-01T09:00:00.000Z",
      }),
    );
    const requested = await h.service.enqueueDirectorOneshot({
      ...a,
      operatorActionId: "request-a",
      executorSessionId: "session-a",
    });
    const entered = Promise.withResolvers<void>();
    const proceed = Promise.withResolvers<void>();
    const withCampaign = h.store.withCampaign.bind(h.store);
    let suspended = false;
    h.store.withCampaign = async (id, run) => {
      if (!suspended) {
        suspended = true;
        entered.resolve();
        await proceed.promise;
      }
      return withCampaign(id, run);
    };
    const admission = h.service.admitDirectorOneshots({ sessionId: "session-a" });
    t.after(async () => {
      proceed.resolve();
      await admission;
      rmSync(rootDir, { recursive: true, force: true });
    });
    await entered.promise;
    assert.equal((await h.service.listDirectorOneshots())[0]?.state, "ADMISSION_PENDING");
    if (cancelDuringAdmission) {
      assert.equal((await h.service.cancelDirectorOneshot(requested.id)).cancelled, true);
    } else {
      await h.service.enqueueDirectorOneshot({
        ...b,
        operatorActionId: "request-b",
        executorSessionId: "session-b",
      });
    }
    proceed.resolve();
    const result = await admission;
    const queue = await h.service.listDirectorOneshots();
    if (cancelDuringAdmission) {
      assert.equal(result.admitted, 0);
      assert.equal(queue.find((item) => item.id === requested.id)?.state, "CANCELLED");
      assert.equal(h.generatedAudits.length, 0);
      assert.ok(
        h.store
          .list()
          .every((campaign) =>
            campaign.projects.every((project) => project.workspaceKey !== a.workspaceKey),
          ),
      );
    } else {
      assert.equal(result.admitted, 1);
      assert.equal(queue.find((item) => item.operatorActionId === "request-b")?.state, "QUEUED");
    }
  });
}

test("one-shot projection surfaces corrupt bytes without rewriting them as an empty queue", async (t) => {
  const rootDir = makeTempDir("zaicode-oneshot-corrupt-");
  t.after(() => rmSync(rootDir, { recursive: true, force: true }));
  const { service } = makeHarness({ rootDir, projects: [] });
  const queuePath = join(rootDir, "director-oneshots.json");
  const corrupt = '{"schemaVersion":1,"records":[';
  writeFileSync(queuePath, corrupt);
  const result = await service.listDirectorOneshots().catch((error: unknown) => error);
  assert.equal(readFileSync(queuePath, "utf8"), corrupt);
  assert.ok(result instanceof Error);
});

test("Supervisory loop: independent Director model reasons, validates, and dispatches focused verification", async () => {
  const dir = makeTempDir("zaicode-sup-loop-");
  try {
    const project = {
      workspaceKey: "ws-alpha",
      workspacePath: "/repo/alpha",
      projectName: "Alpha",
    };
    const seenPrompts: string[] = [];
    const scopes: string[] = [];
    const h = makeHarness({
      rootDir: dir,
      projects: [project],
      dispatchDirectReview: async ({ reviewId, scope }) => {
        scopes.push(scope);
        return { reviewId, jobId: "direct-review-job" };
      },
      generateDirectorText: async ({ messages }) => {
        seenPrompts.push(messages[0]!.content);
        return {
          modelIdentity: "openai/director-supervisor-v1",
          text: JSON.stringify({
            action: "REQUEST_FOCUSED_VERIFICATION",
            rationale: "Executor finished auth patch; verify token expiry edge cases first.",
            evidenceRefs: ["sha256:rev-1"],
            directive: "Run auth regression tests and inspect refresh-token race.",
            verificationScope: "packages/auth token refresh",
            strategyChange: null,
          }),
        };
      },
    });

    const started = await h.service.start({
      operatorActionId: "op-start-1",
      mode: "UNTIL_CLEAN",
      directorConfig: directorConfig([project]),
      projects: [project],
    });
    const campaign = await waitForCampaign(
      h.service,
      started.autopilotId,
      (state) => state.projects[0]?.directorDirectReview?.jobId,
    );

    // Prompt explicitly distinguishes Director from Auditor.
    assert.equal(seenPrompts.length, 1);
    assert.match(seenPrompts[0]!, /You are the independent AI Director/);
    assert.doesNotMatch(seenPrompts[0]!, /You are the ZAICODE Auditor/);

    // Mission policy initialized & persisted.
    assert.ok(campaign.missionPolicy);
    assert.equal(campaign.missionPolicy.authorityId, "op-start-1");
    assert.equal(campaign.missionPolicy.revokedAt, null);

    // Decision persisted & dispatched as focused verification directive.
    const proj = campaign.projects[0]!;
    assert.equal(proj.lastSupervisoryDecision?.action, "REQUEST_FOCUSED_VERIFICATION");
    assert.equal(proj.lastSupervisoryDecision?.hostValidated, true);
    assert.equal(h.generatedAudits.length, 0);
    assert.deepEqual(scopes, ["packages/auth token refresh"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Supervisory revalidation rejects a decision when the cached source changes during inference", async (t) => {
  const rootDir = makeTempDir("zaicode-sup-source-fence-");
  t.after(() => rmSync(rootDir, { recursive: true, force: true }));
  const project = { workspaceKey: "ws-alpha", workspacePath: "/repo/alpha", projectName: "Alpha" };
  let source = "sha256:rev-1";
  const observations = new SourceObservationCache(
    async () => ({
      identity: source,
      authoritative: true,
      limitations: [],
    }),
    { now: () => 1_000, authoritativeMaxAgeMs: 600_000 },
  );
  let signalAtRevalidation: AbortSignal | undefined;
  const h = makeHarness({
    rootDir,
    projects: [project],
    readSourceIdentity: async (signal, request) => {
      if (request?.fresh && source === "sha256:rev-2") signalAtRevalidation = signal;
      return (await observations.observe(project.workspacePath, { signal, fresh: request?.fresh }))
        .identity;
    },
    generateDirectorText: async () => {
      source = "sha256:rev-2";
      return {
        text: JSON.stringify({
          action: "REQUEST_FOCUSED_VERIFICATION",
          rationale: "Verify the current patch.",
          evidenceRefs: ["sha256:rev-1"],
          directive: "Review the patch.",
          verificationScope: "src",
          strategyChange: null,
        }),
        modelIdentity: "openai/director-supervisor-v1",
      };
    },
    dispatchDirectReview: async ({ reviewId }) => ({ reviewId, jobId: "obsolete-review" }),
  });
  const started = await h.service.start({
    operatorActionId: "op-start-drift",
    mode: "UNTIL_CLEAN",
    directorConfig: directorConfig([project]),
    projects: [project],
  });
  const campaign = await waitForCampaign(
    h.service,
    started.autopilotId,
    (state) =>
      JSON.stringify(state.projects[0]).includes("consultation input changed during inference") ||
      state.projects[0]?.lastSupervisoryDecision,
  );
  assert.ok(
    signalAtRevalidation,
    "fresh source check receives the consultation cancellation signal",
  );
  assert.equal(campaign.projects[0]?.lastSupervisoryDecision ?? null, null);
  assert.equal(campaign.projects[0]?.directorDirectReview ?? null, null);
});

test("Supervisory loop R03: invalid JSON enters bounded correction and recovers without failing campaign", async () => {
  const dir = makeTempDir("zaicode-sup-r03-");
  try {
    const project = { workspaceKey: "ws-r03", workspacePath: "/repo/r03", projectName: "R03" };
    let calls = 0;
    const h = makeHarness({
      rootDir: dir,
      projects: [project],
      generateDirectorText: async () => {
        calls += 1;
        if (calls === 1) {
          return {
            text: "I think we should check things carefully (not json!)",
            modelIdentity: "openai/director-supervisor-v1",
          };
        }
        return {
          modelIdentity: "openai/director-supervisor-v1",
          text: JSON.stringify({
            action: "REQUEST_FULL_A3",
            rationale: "Recovered valid JSON after schema correction.",
            evidenceRefs: ["sha256:rev-1"],
            directive: null,
            verificationScope: null,
            strategyChange: null,
          }),
        };
      },
    });

    const started = await h.service.start({
      operatorActionId: "op-r03",
      mode: "UNTIL_CLEAN",
      directorConfig: directorConfig([project]),
      projects: [project],
    });
    const campaign = await waitForCampaign(
      h.service,
      started.autopilotId,
      (state) => state.projects[0]?.campaignId,
    );
    assert.equal(calls, 2);
    assert.equal(campaign.state, "RUNNING");
    assert.equal(campaign.projects[0]!.lastSupervisoryDecision?.action, "REQUEST_FULL_A3");
    assert.equal(h.generatedAudits.length, 1);
    const consultations = campaign.directorBudget?.reservations?.filter((item) =>
      item.auditCampaignId.startsWith("supervise:"),
    );
    assert.equal(consultations?.length, 2);
    assert.ok(
      consultations?.every((item) => item.status === "settled" && item.completedCalls === 1),
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Supervisory loop R20: explicit Stop during pending inference does not deadlock and discards late reply", async () => {
  const dir = makeTempDir("zaicode-sup-r20-");
  try {
    const project = { workspaceKey: "ws-r20", workspacePath: "/repo/r20", projectName: "R20" };
    let releaseInference!: (value: { text: string; modelIdentity: string }) => void;
    let inferenceStarted!: () => void;
    let inferenceSignal: AbortSignal | undefined;
    const startedPromise = new Promise<void>((resolve) => {
      inferenceStarted = resolve;
    });

    const h = makeHarness({
      rootDir: dir,
      projects: [project],
      generateDirectorText: ({ signal }) => {
        inferenceSignal = signal;
        inferenceStarted();
        return new Promise((resolve) => {
          releaseInference = resolve;
        });
      },
    });

    const startPromise = h.service.start({
      operatorActionId: "op-r20",
      mode: "UNTIL_CLEAN",
      directorConfig: directorConfig([project]),
      projects: [project],
    });

    await startedPromise;
    const listed = await h.service.list();
    assert.equal(listed.length, 1);
    const autopilotId = listed[0]!.autopilotId;

    // Operator Stop MUST succeed immediately while model inference is still pending!
    const stopped = await h.service.stop(autopilotId, "operator stop during inference");
    assert.equal(stopped?.state, "STOPPED");
    assert.ok(stopped?.missionPolicy?.revokedAt);
    assert.ok(inferenceSignal?.aborted);

    // Late model reply arrives afterwards — must NOT reopen or dispatch anything.
    releaseInference({
      modelIdentity: "openai/director-supervisor-v1",
      text: JSON.stringify({
        action: "REQUEST_FULL_A3",
        rationale: "Late reply after stop",
        evidenceRefs: [],
        directive: null,
        verificationScope: null,
        strategyChange: null,
      }),
    });
    await startPromise;
    await new Promise<void>((resolve) => setImmediate(resolve));
    const final = await h.service.load(autopilotId);
    assert.equal(final?.state, "STOPPED");
    assert.equal(final?.projects[0]?.pendingSupervisoryDecision, null);
    assert.equal(final?.projects[0]?.lastSupervisoryDecision ?? null, null);
    assert.equal(final?.directorBudget?.modelDispatchesUncertain, 1);
    assert.equal(h.generatedAudits.length, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Supervisory loop R02/R18: HTTP 429 enters durable provider cooldown and recovers once cooldown expires", async () => {
  const dir = makeTempDir("zaicode-sup-r02-");
  try {
    const project = { workspaceKey: "ws-r02", workspacePath: "/repo/r02", projectName: "R02" };
    let nowMs = Date.parse("2026-12-01T09:00:00.000Z");
    let failRateLimit = true;
    const h = makeHarness({
      rootDir: dir,
      projects: [project],
      now: () => new Date(nowMs),
      generateDirectorText: async () => {
        if (failRateLimit) {
          const err = new Error("HTTP 429 Too Many Requests: quota exceeded") as Error & {
            status?: number;
          };
          err.status = 429;
          throw err;
        }
        return {
          modelIdentity: "openai/director-supervisor-v1",
          text: JSON.stringify({
            action: "REQUEST_FULL_A3",
            rationale: "Provider recovered after cooldown.",
            evidenceRefs: [],
            directive: null,
            verificationScope: null,
            strategyChange: null,
          }),
        };
      },
    });

    const started = await h.service.start({
      operatorActionId: "op-r02",
      mode: "UNTIL_CLEAN",
      directorConfig: directorConfig([project]),
      projects: [project],
    });
    const c1 = await waitForCampaign(
      h.service,
      started.autopilotId,
      (state) => state.projects[0]?.lastSupervisoryConsult?.outcome === "COOLDOWN",
    );
    assert.ok(c1.projects[0]!.lastSupervisoryConsult?.nextEligibleAt);
    assert.equal(c1.projects[0]!.directorStopReason, "WAITING_RESOURCE");
    assert.equal(h.generatedAudits.length, 0);
    // Heartbeat does NOT spin during active cooldown.
    assert.equal(
      zaicodeAuditAutopilotNeedsWakeup(c1, new Date(nowMs + 10_000).toISOString()),
      false,
    );

    // Advance past cooldown -> wakeup becomes eligible and step() recovers automatically.
    nowMs += 180_000;
    failRateLimit = false;
    assert.equal(zaicodeAuditAutopilotNeedsWakeup(c1, new Date(nowMs).toISOString()), true);
    await h.service.step(c1.autopilotId);
    const c2 = await waitForCampaign(
      h.service,
      c1.autopilotId,
      (state) => state.projects[0]?.campaignId,
    );
    assert.equal(c2.projects[0]!.lastSupervisoryConsult?.nextEligibleAt, null);
    assert.equal(h.generatedAudits.length, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Mixed-state admission (§7) + session rebinding (§8) + heartbeat recovery gaps (§10)", async () => {
  const dir = makeTempDir("zaicode-mixed-");
  try {
    const pA = { workspaceKey: "ws-a", workspacePath: "/repo/a", projectName: "ProjA" };
    const pB = { workspaceKey: "ws-b", workspacePath: "/repo/b", projectName: "ProjB" };
    const h = makeHarness({ rootDir: dir, projects: [pA, pB] });
    const camp = zaicodeAuditAutopilotNewCampaign({
      autopilotId: "ap-mixed",
      operatorActionId: "op-mixed",
      mode: "UNTIL_CLEAN",
      directorConfig: directorConfig([pA, pB]),
      projects: [pA, pB],
      now: "2026-12-01T09:00:00.000Z",
    });
    // Aggregate campaign state is WAITING_AUTHORIZATION because ProjA lacks authority,
    // while sibling ProjB is CLEAN_VERIFIED and receives a genuine completion event.
    camp.projects[0]!.state = "WAITING_AUTHORIZATION";
    camp.projects[1]!.state = "CLEAN_VERIFIED";
    camp.state = "WAITING_AUTHORIZATION";
    h.store.save(camp);

    const admittedB = admitLifecycleEvent(camp, camp.projects[1]!, {
      eventId: "ev-b-1",
      at: "2026-12-01T09:05:00.000Z",
      kind: "EXECUTOR_HAND_BACK",
      workspaceKey: "ws-b",
      sourceIdentity: "sha256:rev-b2",
      evidence: ["turn completed"],
    });
    assert.equal(admittedB.admitted, true);
    assert.equal(admittedB.scheduleReview, true);

    // Authority-blocked ProjA itself stays protected.
    const admittedA = admitLifecycleEvent(camp, camp.projects[0]!, {
      eventId: "ev-a-1",
      at: "2026-12-01T09:05:00.000Z",
      kind: "EXECUTOR_HAND_BACK",
      workspaceKey: "ws-a",
      sourceIdentity: "sha256:rev-a2",
      evidence: ["turn completed"],
    });
    assert.equal(admittedA.admitted, false);

    // Session binding & safe rebinding:
    const bind1 = await h.service.reconcileExecutorSession({
      autopilotId: "ap-mixed",
      workspaceKey: "ws-b",
      candidateSessionId: "sess-1",
      reason: "initial_bind",
    });
    assert.equal(bind1.bound, true);
    assert.equal(bind1.status, "BOUND_ACTIVE");

    // Unrelated session cannot hijack while sess-1 is active.
    const hijack = await h.service.reconcileExecutorSession({
      autopilotId: "ap-mixed",
      workspaceKey: "ws-b",
      candidateSessionId: "sess-stranger",
      reason: "session_replaced",
      priorSessionInactive: false,
    });
    assert.equal(hijack.bound, false);
    assert.equal(hijack.status, "IGNORED_UNRELATED");

    // Legitimate replacement when prior session compacted/ended succeeds.
    const rebind = await h.service.reconcileExecutorSession({
      autopilotId: "ap-mixed",
      workspaceKey: "ws-b",
      candidateSessionId: "sess-2",
      reason: "session_compacted",
      priorSessionInactive: true,
    });
    assert.equal(rebind.bound, true);
    assert.equal(rebind.status, "REBOUND_REPLACEMENT");
    assert.equal(rebind.sessionId, "sess-2");

    // Heartbeat wakeup covers solitary BLOCKED/AUDIT_INCOMPLETE and between-iteration RUNNING.
    const blockedCamp = zaicodeAuditAutopilotNewCampaign({
      autopilotId: "ap-blocked",
      operatorActionId: "op-b",
      mode: "UNTIL_CLEAN",
      projects: [pA],
      now: "2026-12-01T09:00:00.000Z",
    });
    blockedCamp.state = "BLOCKED";
    blockedCamp.projects[0]!.state = "BLOCKED";
    blockedCamp.projects[0]!.stop = {
      by: "blocked",
      code: "AUDIT_INCOMPLETE",
      reason: "rejected report",
      at: "2026-12-01T09:01:00.000Z",
    };
    assert.equal(zaicodeAuditAutopilotNeedsWakeup(blockedCamp, "2026-12-01T09:02:00.000Z"), true);

    const betweenIterCamp = zaicodeAuditAutopilotNewCampaign({
      autopilotId: "ap-between",
      operatorActionId: "op-between",
      mode: "UNTIL_CLEAN",
      projects: [pA],
      now: "2026-12-01T09:00:00.000Z",
    });
    betweenIterCamp.projects[0]!.campaignId = null;
    assert.equal(
      zaicodeAuditAutopilotNeedsWakeup(betweenIterCamp, "2026-12-01T09:02:00.000Z"),
      true,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Interactive Director Chat: dispatches Host-validated executor instructions and project reviews from natural operator commands", async () => {
  const dir = makeTempDir("zaicode-chat-cmd-");
  try {
    const pA = { workspaceKey: "ws-alpha", workspacePath: "/repo/alpha", projectName: "Alpha" };
    const pB = { workspaceKey: "ws-beta", workspacePath: "/repo/beta", projectName: "Beta" };
    let capturedPrompt = "";
    const h = makeHarness({
      rootDir: dir,
      projects: [pA, pB],
      generateDirectorText: async ({ messages }) => {
        capturedPrompt = messages[0]!.content;
        return {
          modelIdentity: "openai/director-supervisor-v1",
          text: [
            "Alpha is working normally; I dispatched your fix directive to Alpha's executor and queued a fresh audit on Beta.",
            "```director-actions",
            JSON.stringify([
              {
                kind: "DISPATCH_EXECUTOR_INSTRUCTION",
                workspaceKey: "ws-alpha",
                instruction: "Fix the retry timeout in authClient.ts and add unit tests.",
                reason: "Operator directed fix",
              },
              {
                kind: "REQUEST_PROJECT_AUDIT",
                workspaceKey: "ws-beta",
                directive: "Check storage lock handling",
              },
            ]),
            "```",
          ].join("\n"),
        };
      },
    });

    const camp = zaicodeAuditAutopilotNewCampaign({
      autopilotId: "ap-chat",
      operatorActionId: "op-chat",
      mode: "UNTIL_CLEAN",
      directorConfig: directorConfig([pA, pB]),
      projects: [pA, pB],
      now: "2026-12-01T09:00:00.000Z",
    });
    camp.projects[0]!.lastExecutorSessionId = "sess-alpha-1";
    camp.projects[1]!.state = "QUIESCENT";
    h.store.save(camp);

    const res = await h.service.askDirectorModel({
      autopilotId: "ap-chat",
      prompt: "Как дела? Дай Alpha указание починить таймаут и проверь Beta.",
      operationId: "chat-op-1",
      allowActions: true,
    });

    assert.equal(res.ok, true);
    // Director saw ALL watched projects in system context.
    assert.match(capturedPrompt, /Alpha \[workspaceKey=ws-alpha\]/);
    assert.match(capturedPrompt, /Beta \[workspaceKey=ws-beta\]/);
    // Raw fenced block stripped from visible operator reply.
    assert.doesNotMatch(res.text ?? "", /```director-actions/);
    assert.match(res.text ?? "", /Alpha is working normally/);
    // Both actions executed & receipted via Host.
    assert.equal(res.executedActions?.length, 2);
    assert.equal(res.executedActions?.[0]?.accepted, true);
    assert.equal(res.executedActions?.[0]?.targetSessionId, "sess-alpha-1");
    assert.equal(res.executedActions?.[1]?.accepted, true);
    assert.equal(h.postedMessages.length, 1);
    assert.match(h.postedMessages[0]!.text, /Fix the retry timeout/);
    const reloaded = await h.service.load("ap-chat");
    assert.equal(reloaded?.projects[1]!.state, "RUNNING");
    assert.match(reloaded?.projects[1]!.strategyDirective ?? "", /Check storage lock handling/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Rejected report preservation (§11), diagnostic no-change (§16), parser/validator guards, and slot fencing (§13)", async () => {
  // 1. Collision-safe rejected report preservation
  const dir = makeTempDir("zaicode-rej-");
  try {
    mkdirSync(join(dir, "reports"), { recursive: true });
    writeFileSync(join(dir, "reports", "core.md"), "first bad report", "utf8");
    const first = preserveRejectedAuditReport({
      campaignDir: dir,
      reportFile: "reports/core.md",
      attempt: 1,
      reason: "missing findings header",
      at: "2026-12-01T09:00:00.000Z",
    });
    assert.equal(first?.file, "rejected/1-core.md");
    writeFileSync(join(dir, "reports", "core.md"), "second bad report", "utf8");
    const second = preserveRejectedAuditReport({
      campaignDir: dir,
      reportFile: "reports/core.md",
      attempt: 1,
      reason: "missing verdict",
      at: "2026-12-01T09:01:00.000Z",
    });
    assert.equal(second?.file, "rejected/1-core-2.md");
    assert.equal(readFileSync(join(dir, "rejected", "1-core.md"), "utf8"), "first bad report");
    assert.equal(readFileSync(join(dir, "rejected", "1-core-2.md"), "utf8"), "second bad report");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }

  // 2. Legitimate diagnostic no-change closure
  const proj = { workspaceKey: "ws-diag", workspacePath: "/repo/diag", projectName: "Diag" };
  const camp = zaicodeAuditAutopilotNewCampaign({
    autopilotId: "ap-diag",
    operatorActionId: "op-diag",
    mode: "UNTIL_CLEAN",
    projects: [proj],
    now: "2026-12-01T09:00:00.000Z",
  });
  camp.projects[0]!.campaignId = "ac-1";
  camp.projects[0]!.runId = "run-1";
  camp.projects[0]!.sourceIdentity = "sha256:same";
  camp.projects[0]!.iterations.push({
    iteration: 1,
    campaignId: "ac-1",
    runId: "run-1",
    sourceIdentity: "sha256:same",
    completedSourceIdentity: null,
    startedAt: "2026-12-01T09:00:00.000Z",
    completedAt: null,
    waveArtifacts: {},
    combinedSha256: null,
    findingIds: [],
    remediationJobIds: [],
    remediationApplied: false,
    outcome: "open",
    outcomeCode: null,
    failure: null,
  });
  zaicodeAuditAutopilotDeferToExecutor(
    camp,
    {
      workspaceKey: "ws-diag",
      campaignId: "ac-1",
      runId: "run-1",
      waveArtifacts: {},
      combinedSha256: "sha256:comb",
      sourceIdentity: "sha256:same",
      findings: [{ waveId: "core", ticket: "CORE-1 Verify diagnostic log" }],
      remediation: null,
      at: "2026-12-01T09:01:00.000Z",
    },
    { rel: "audit/layer-1.md", sha256: "sha256:layer" },
    "T-1",
  );
  const obs = zaicodeAuditAutopilotObserveExecutor(camp, "ws-diag", {
    phase: "closed",
    sourceIdentity: "sha256:same",
    detail: "evidence-only diagnostic confirmed",
    diagnosticNoChange: true,
    at: "2026-12-01T09:02:00.000Z",
  });
  assert.equal(obs.code, "EXECUTOR_DIAGNOSTIC_NO_CHANGE");
  assert.equal(obs.dispatchNext, true);
  assert.equal(camp.projects[0]!.state, "RUNNING");

  // 3. Host validator refuses ENTER_WATCHING while findings are open
  const parsed = parseSupervisoryDecisionPayload(
    JSON.stringify({
      action: "ENTER_WATCHING",
      rationale: "Looks fine",
      evidenceRefs: [],
    }),
  );
  assert.equal(parsed.ok, true);
  if (parsed.ok) {
    const val = validateSupervisoryDecisionForHost({
      proposal: parsed.proposal,
      campaign: camp,
      project: camp.projects[0]!,
      authorityGranted: true,
    });
    assert.equal(val.valid, false);
    assert.match(val.reason ?? "", /open finding/);
  }

  // 4. Malformed director-actions block is ignored fail-closed
  const badChat = parseDirectorChatActions("Hello\n```director-actions\n{not json\n```");
  assert.equal(badChat.actions.length, 0);
  assert.equal(badChat.cleanText, "Hello");

  // 5. InFlightOperationSlot fencing & abort signal
  const slot = new InFlightOperationSlot(500);
  let aborted = false;
  let capturedGen = 0;
  const p = slot.acquire(({ generation, signal }) => {
    capturedGen = generation;
    signal.addEventListener("abort", () => {
      aborted = true;
    });
    return new Promise<void>(() => {});
  });
  assert.ok(p);
  assert.equal(slot.isCurrent(capturedGen), true);
  assert.equal(slot.abandon(p!), true);
  assert.equal(aborted, true);
  assert.equal(slot.isCurrent(capturedGen), false);
});

test(
  "T-774/06: a dormant Director project reopens when its source drifts",
  { timeout: 5000 },
  async (t) => {
    const dir = makeTempDir("zaicode-source-watch-");
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const project = {
      workspaceKey: "ws-watch",
      workspacePath: "/repo/watch",
      projectName: "Watch",
    };
    const h = makeHarness({ rootDir: dir, projects: [project] });
    const at = "2026-12-01T09:00:00.000Z";
    const campaign = zaicodeAuditAutopilotNewCampaign({
      autopilotId: "ap-source-watch",
      operatorActionId: "op-source-watch",
      mode: "UNTIL_CLEAN",
      directorConfig: directorConfig([project]),
      projects: [project],
      now: at,
    });
    const watched = campaign.projects[0]!;
    watched.state = "CLEAN_VERIFIED";
    watched.directorConclusionStatus = "CLEAN_VERIFIED";
    // A campaign created before the watch field existed still has to reopen:
    // the audited generation is recoverable from its own durable source field.
    watched.watchedSourceIdentity = null;
    watched.sourceIdentity = "sha256:rev-1";
    watched.lastSourceWatchAt = "2026-12-01T08:00:00.000Z";
    watched.stop = { by: "converged", code: "CONVERGED", reason: "clean", at };
    campaign.state = "CLEAN_VERIFIED";
    h.store.save(campaign);
    h.setSourceRev("sha256:rev-2");

    const result = await h.service.step(campaign.autopilotId);
    const after = await h.service.load(campaign.autopilotId);
    assert.equal(after?.projects[0]?.state, "RUNNING", "drift reopens supervision");
    assert.equal(
      after?.projects[0]?.watchedSourceIdentity,
      null,
      "the stale certification is fenced",
    );
    assert.equal(after?.projects[0]?.lastSourceWatchAt, null);
    assert.ok(
      result?.decisions.some((decision) => decision.code === "SOURCE_DRIFT"),
      "the tick reports the drift decision",
    );
    assert.ok(
      h.generatedAudits.some((audit) => audit.workspaceKey === project.workspaceKey),
      "the reopened project dispatches a fresh audit",
    );
  },
);

test("T-774/07: a missing Director model route retries instead of parking forever", async (t) => {
  const dir = makeTempDir("zaicode-model-route-retry-");
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const project = {
    workspaceKey: "ws-route",
    workspacePath: "/repo/route",
    projectName: "Route",
  };
  const config = directorConfig([project]);
  config.modelId = "";
  const h = makeHarness({
    rootDir: dir,
    projects: [project],
    generateDirectorText: async () => ({ text: "{}" }),
  });
  const at = "2026-12-01T09:00:00.000Z";
  const campaign = zaicodeAuditAutopilotNewCampaign({
    autopilotId: "ap-model-route",
    operatorActionId: "op-model-route",
    mode: "UNTIL_CLEAN",
    directorConfig: config,
    projects: [project],
    now: at,
  });
  h.store.save(campaign);

  await h.service.step(campaign.autopilotId);
  const after = await h.service.load(campaign.autopilotId);
  const consult = after?.projects[0]?.lastSupervisoryConsult;
  assert.equal(consult?.outcome, "RESOURCE_REFUSED");
  assert.ok(consult?.nextEligibleAt, "a missing route must carry an eligibility time");
  assert.equal(
    zaicodeAuditAutopilotNeedsWakeup(after!, "2026-12-01T09:00:30.000Z"),
    false,
    "the heartbeat does not spin inside the retry window",
  );
  assert.equal(
    zaicodeAuditAutopilotNeedsWakeup(after!, consult!.nextEligibleAt!),
    true,
    "the heartbeat retries once the window elapses",
  );
});

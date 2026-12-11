import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { ZaicodeDirectorConfig, ZaicodeDirectorLifecycleRecord } from "@zcode/shared";
import { ZAICODE_DIRECTOR_DEFAULT_POLICY_VERSION } from "@zcode/shared";
import {
  copySessionsDatabase,
  resolveSessionsDbPath,
  setSessionsStorageDir,
} from "../src/paths.js";
import { createSettingService } from "../src/setting/settingService.js";
import { ZaicodeAuditAutopilotService } from "../src/zaicode/zaicodeAuditAutopilotService.js";
import { createZaicodeAuditAutopilotStore } from "../src/zaicode/zaicodeAuditAutopilotStore.js";
import {
  deriveLiveExecutionSignals,
  projectSessionEventsToDirectorStream,
  redactSensitivePreview,
} from "../src/zaicode/zaicodeDirectorLiveEvents.js";
import { resolveZaicodeAgentDbPath } from "../src/zaicode/zaicodeStatsSources.js";

const require = createRequire(import.meta.url);
const { DatabaseSync } = require("node:sqlite") as typeof import("node:sqlite");

function directorConfig(workspaceKey: string, workspacePath: string, projectName: string): ZaicodeDirectorConfig {
  return {
    enabled: true,
    modelId: "provider/director-model",
    mode: "UNTIL_CLEAN",
    policy: { kind: "default", version: ZAICODE_DIRECTOR_DEFAULT_POLICY_VERSION },
    modelPolicy: {
      projectModelIds: {},
      reasoningEffort: null,
      fallback: { mode: "fail_closed", modelId: null },
    },
    projects: [{ workspaceKey, workspacePath, projectName, watching: true, acceptanceCriteria: "all green" }],
    budgets: {
      auditDepth: "deep",
      maxConcurrency: 2,
      maxIterations: null,
      maxModelCalls: 24,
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

test("R5/R6: session event stream extracts real tool calls & inference signals, redacts secrets, and excludes CoT", () => {
  const sessionEvents = [
    {
      seq: 1,
      type: "turn.started",
      timestamp: Date.parse("2026-11-24T10:00:01.000Z"),
      payload: { turnNumber: 1 },
    },
    {
      seq: 2,
      type: "part.delta",
      timestamp: Date.parse("2026-11-24T10:00:02.000Z"),
      payload: { field: "reasoning", delta: "PRIVATE CHAIN OF THOUGHT SECRET" },
    },
    {
      seq: 3,
      type: "tool.updated",
      timestamp: Date.parse("2026-11-24T10:00:03.000Z"),
      payload: {
        kind: "scheduled",
        toolCallId: "tc-1",
        toolName: "run_command",
        input: { command: "curl -H 'Authorization: Bearer super_secret_token_123456' https://example.com" },
      },
    },
    {
      seq: 4,
      type: "tool.updated",
      timestamp: Date.parse("2026-11-24T10:00:04.500Z"),
      payload: {
        kind: "result",
        toolCallId: "tc-1",
        toolName: "run_command",
        duration: 1500,
        result: { success: true, exitCode: 0, output: "api_key=sk-1234567890abcdefghij ok" },
      },
    },
  ];

  const projected = projectSessionEventsToDirectorStream(sessionEvents as never, {
    directorCampaignId: "ap-1",
    workspaceIdentity: "wk-1",
    auditCampaignId: "ac-1",
    jobId: "job-1",
    sessionId: "sess-1",
    modelIdentity: "provider/model-x",
  });

  // Hidden reasoning / CoT must NEVER be projected!
  assert.equal(
    projected.some(
      (e) =>
        e.summary.includes("PRIVATE CHAIN OF THOUGHT") ||
        (e.outputPreview ?? "").includes("PRIVATE CHAIN OF THOUGHT"),
    ),
    false,
  );
  const started = projected.find((e) => e.eventType === "TOOL_STARTED");
  const finished = projected.find((e) => e.eventType === "TOOL_COMPLETED");
  assert.ok(started);
  assert.ok(finished);
  assert.equal(started.toolName, "run_command");
  assert.equal(finished.durationMs, 1500);
  assert.doesNotMatch(started.summary, /super_secret_token_123456/);
  assert.doesNotMatch(finished.outputPreview ?? "", /sk-1234567890abcdefghij/);
  assert.match(finished.outputPreview ?? "", /\[REDACTED\]/);
  assert.doesNotMatch(redactSensitivePreview("Bearer my_secret_jwt_token_999") ?? "", /my_secret_jwt_token_999/);

  // SAIHANDOFF-25 §11A: turn.started alone is TURN_ACTIVE (never a false providerRequestInFlight);
  // explicit model.streaming / output delta proves active provider inference.
  const signalsTurnOnly = deriveLiveExecutionSignals(sessionEvents.slice(0, 1) as never);
  assert.equal(signalsTurnOnly.providerRequestInFlight, false);
  assert.equal(signalsTurnOnly.providerSignal, "TURN_ACTIVE");
  assert.equal(signalsTurnOnly.activeToolName, null);

  const signalsInFlight = deriveLiveExecutionSignals([
    ...sessionEvents.slice(0, 2),
    {
      seq: 2.5,
      type: "model.streaming",
      timestamp: Date.parse("2026-11-24T10:00:02.500Z"),
      payload: {},
    },
  ] as never);
  assert.equal(signalsInFlight.providerRequestInFlight, true);
  assert.equal(signalsInFlight.activeToolName, null);

  const signalsDuringTool = deriveLiveExecutionSignals(sessionEvents.slice(0, 3) as never);
  assert.equal(signalsDuringTool.activeToolName, "run_command");
  assert.equal(signalsDuringTool.activeToolCallId, "tc-1");

  const signalsAfterTool = deriveLiveExecutionSignals(sessionEvents as never);
  assert.equal(signalsAfterTool.activeToolName, null);
});

test("R8/R9: bounded NDJSON pagination navigates 1,050 durable events to record #1, #500, #1,050 across cold restart", async () => {
  const root = makeTempDir("zaicode-t619-history-");
  try {
    const store = createZaicodeAuditAutopilotStore({ rootDir: () => root });
    const service = new ZaicodeAuditAutopilotService({
      store,
      audit: {
        generate: async () => null,
        work: async () => null,
        retry: async () => null,
        cancel: async () => null,
        getCampaign: async () => null,
        readReport: async () => null,
        fixWithSaipen: async () => null,
        sourceIdentityOf: async () => "head-1",
        settle: async () => undefined,
      },
      jobs: { get: async () => null },
      readGrant: async () => ({
        granted: true,
        detail: "ok",
        grant: { mode: "UNTIL_CLEAN", limit: null, used: 0, expiresAt: null, checkpointDue: false },
      }),
      readLayer: async () => ({
        exists: false,
        closed: false,
        changed: false,
        sourceIdentity: "head-1",
        detail: "none",
      }),
    });

    const campaign = await service.start({
      operatorActionId: "op-hist-1",
      mode: "UNTIL_CLEAN",
      maxIterations: null,
      projects: [{ workspaceKey: "wk-alpha", workspacePath: "/alpha", projectName: "Alpha" }],
      directorConfig: directorConfig("wk-alpha", "/alpha", "Alpha"),
    });

    const TOTAL = 1050;
    const baseMs = Date.parse("2026-11-24T00:00:00.000Z");
    for (let i = 1; i <= TOTAL; i += 1) {
      const record: ZaicodeDirectorLifecycleRecord = {
        id: `ev-${String(i).padStart(4, "0")}`,
        at: new Date(baseMs + i * 1000).toISOString(),
        kind: i % 10 === 0 ? "REMEDIATION_COMPLETED" : "JOB_TERMINAL",
        key: `k-${i}`,
        project: "Alpha",
        workspaceKey: "wk-alpha",
        state: i === 500 ? "BLOCKED" : "AUDITING",
        stage: i === 500 ? "AUDIT_ACCEPTED" : null,
        sourceHead: `head-${i}`,
        modelIdentity: i % 5 === 0 ? "provider/director-model" : null,
        policyFingerprint: "fp-1",
        evidence: i === 777 ? ["tool run_command failed exit=1"] : [`seq ${i}`],
      };
      store.appendDirectorEvent!(campaign.autopilotId, record);
    }

    // Newest page -> record 1050 down to 1031
    const newestPage = await service.listDirectorHistory({
      campaignId: campaign.autopilotId,
      limit: 20,
      page: 1,
      order: "newest",
    });
    assert.equal(newestPage.total, TOTAL);
    assert.equal(newestPage.pageCount, Math.ceil(TOTAL / 20));
    assert.equal(newestPage.entries[0]!.eventId, "ev-1050");
    assert.equal(newestPage.entries.at(-1)!.eventId, "ev-1031");

    // Oldest page (record #1)
    const oldestPage = await service.listDirectorHistory({
      campaignId: campaign.autopilotId,
      limit: 20,
      page: 1,
      order: "oldest",
    });
    assert.equal(oldestPage.entries[0]!.eventId, "ev-0001");

    // Middle page containing record #500 (oldest order: page 25 -> items 481..500)
    const middlePage = await service.listDirectorHistory({
      campaignId: campaign.autopilotId,
      limit: 20,
      page: 25,
      order: "oldest",
    });
    assert.equal(middlePage.entries.at(-1)!.eventId, "ev-0500");

    // Filters across full 1,050-event NDJSON store (NOT capped at 100!)
    const blockers = await service.listDirectorHistory({
      campaignId: campaign.autopilotId,
      filters: { category: "BLOCKERS" },
    });
    assert.equal(blockers.total, 1);
    assert.equal(blockers.entries[0]!.eventId, "ev-0500");

    const toolErrors = await service.listDirectorHistory({
      campaignId: campaign.autopilotId,
      filters: { category: "TOOLS", errorsOnly: true },
    });
    assert.equal(toolErrors.total, 1);
    assert.equal(toolErrors.entries[0]!.eventId, "ev-0777");

    // Cold restart: fresh store + service reads identical 1,050 records from disk
    const restartedService = new ZaicodeAuditAutopilotService({
      store: createZaicodeAuditAutopilotStore({ rootDir: () => root }),
      audit: {
        generate: async () => null,
        work: async () => null,
        retry: async () => null,
        cancel: async () => null,
        getCampaign: async () => null,
        readReport: async () => null,
        fixWithSaipen: async () => null,
        sourceIdentityOf: async () => "head-1",
        settle: async () => undefined,
      },
      jobs: { get: async () => null },
      readGrant: async () => ({ granted: true, detail: "ok" }),
      readLayer: async () => ({
        exists: false,
        closed: false,
        changed: false,
        sourceIdentity: "head-1",
        detail: "none",
      }),
    });
    const afterRestart = await restartedService.listDirectorHistory({
      campaignId: campaign.autopilotId,
      order: "oldest",
      page: 1,
      limit: 5,
    });
    assert.equal(afterRestart.total, TOTAL);
    assert.equal(afterRestart.entries[0]!.eventId, "ev-0001");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("R10/R12 + Stop cleanup + Archive: Director model chat, correlated conversations, stop settles budget/iterations, archive hides finished", async () => {
  const root = makeTempDir("zaicode-t619-chat-conv-");
  try {
    const store = createZaicodeAuditAutopilotStore({ rootDir: () => root });
    const modelCalls: Array<{ modelId: string; prompt: string }> = [];
    const service = new ZaicodeAuditAutopilotService({
      store,
      audit: {
        generate: async () =>
          ({
            campaignId: "ac-open-1",
            runId: "run-open-1",
            status: "running",
            postAuditPolicy: "REPORTS_ONLY",
            sourceIdentity: "head-abc",
            waves: [],
            modelIdentity: "provider/director-model",
            effectiveModelIdentity: "provider/director-model",
          }) as any,
        work: async () => ({ campaignId: "ac-open-1", status: "running" } as any),
        retry: async () => null,
        cancel: async () => ({ campaignId: "ac-open-1", status: "cancelled" } as any),
        getCampaign: async () => ({ campaignId: "ac-open-1", status: "running", waves: [] } as any),
        readReport: async () => null,
        fixWithSaipen: async () => null,
        sourceIdentityOf: async () => "head-abc",
        settle: async () => undefined,
      },
      jobs: { get: async () => null },
      readGrant: async () => ({ granted: true, detail: "ok" }),
      readLayer: async () => ({
        exists: false,
        closed: false,
        changed: false,
        sourceIdentity: "head-abc",
        detail: "none",
      }),
      generateDirectorText: async ({ modelId, messages, operationId }) => {
        const prompt = messages.filter((m) => m.role === "user").map((m) => m.content).join("\n");
        modelCalls.push({ modelId, prompt });
        if (operationId) return {
          text: JSON.stringify({ action: "REQUEST_FULL_A3", rationale: "Verify project source.", evidenceRefs: [] }),
          modelIdentity: modelId,
        };
        return { text: "Verified status: iteration 1 is running.", modelIdentity: modelId };
      },
      readSessionMessages: async ({ sessionId }) => {
        if (sessionId === "sess-missing") throw new Error("session not found");
        return [
          {
            info: {
              messageId: "turn-42",
              sessionId,
              role: "user",
              time: { created: Date.parse("2026-11-24T10:04:10.000Z") },
              sourceCommandId: "cmd-77",
              inputProvenance: { origin: "agent_runtime", producerId: "ai-director" },
            },
            parts: [{ type: "text", text: "AI DIRECTOR — SAIHANDOFF #1" }],
          } as any,
          {
            info: {
              messageId: "msg-exec-1",
              sessionId,
              role: "assistant",
              time: { created: Date.parse("2026-11-24T10:05:00.000Z") },
              parentId: "turn-42",
              model: { providerId: "provider", modelId: "exec-model" },
            },
            parts: [{ type: "text", text: "Fixed the auth middleware bug and verified tests." }],
          } as any,
        ];
      },
    });

    const campaign = await service.start({
      operatorActionId: "op-chat-1",
      mode: "UNTIL_CLEAN",
      maxIterations: null,
      projects: [{ workspaceKey: "wk-a", workspacePath: "/a", projectName: "Alpha" }],
      directorConfig: directorConfig("wk-a", "/a", "Alpha"),
    });

    // Open one iteration so we have reserved calls + open iteration
    await service.step(campaign.autopilotId);
    const deadline = Date.now() + 2_000;
    while (!store.load(campaign.autopilotId)?.projects[0]?.iterations.length && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    const running = store.load(campaign.autopilotId);
    assert.equal(running!.projects[0]!.iterations[0]!.outcome, "open");
    assert.ok((running!.directorBudget?.modelDispatchesReserved ?? 0) > 0);

    // R12: Talk directly to Director model via Host route (exactly 1 model call for the chat turn)
    const callsBeforeChat = modelCalls.length;
    const chat = await service.askDirectorModel({
      autopilotId: campaign.autopilotId,
      prompt: "What is happening right now?",
      operationId: "op-chat-ask-1",
    });
    assert.equal(chat.ok, true);
    assert.equal(chat.modelIdentity, "provider/director-model");
    assert.equal(modelCalls.length - callsBeforeChat, 1);
    assert.equal(modelCalls.at(-1)!.modelId, "provider/director-model");
    assert.ok(chat.persistedEventId);

    // Record a durable delivery event pointing to a real session AND one pointing to a missing session
    store.appendDirectorEvent!(campaign.autopilotId, {
      id: "fb-1",
      at: "2026-11-24T10:04:00.000Z",
      kind: "REMEDIATION_COMPLETED",
      key: "fb-1",
      project: "Alpha",
      workspaceKey: "wk-a",
      state: "READY_FOR_REVIEW",
      stage: null,
      sourceHead: "head-abc",
      modelIdentity: "provider/director-model",
      policyFingerprint: "fp",
      evidence: ["delivery admitted", "deliveryState ADMITTED", "commandId cmd-77", "session sess-live-1", "auditRun run-open-1"],
    });
    store.appendDirectorEvent!(campaign.autopilotId, {
      id: "fb-2",
      at: "2026-11-24T10:06:00.000Z",
      kind: "REMEDIATION_COMPLETED",
      key: "fb-2",
      project: "Alpha",
      workspaceKey: "wk-a",
      state: "READY_FOR_REVIEW",
      stage: null,
      sourceHead: "head-abc",
      modelIdentity: "provider/director-model",
      policyFingerprint: "fp",
      evidence: ["delivery admitted", "deliveryState ADMITTED", "commandId cmd-78", "session sess-missing"],
    });

    // R10: Correlated conversations merge Director chat + feedback + real executor session reply + honest SESSION_UNAVAILABLE
    const conv = await service.listDirectorConversations({ campaignId: campaign.autopilotId });
    assert.ok(conv.some((item) => item.actor === "OPERATOR" && item.body.includes("What is happening right now?")));
    assert.ok(conv.some((item) => item.actor === "DIRECTOR" && item.body.includes("Verified status")));
    assert.ok(
      conv.some(
        (item) =>
          item.actor === "EXECUTOR" &&
          item.targetSessionId === "sess-live-1" &&
          item.executorTurnId === "turn-42" &&
          item.body.includes("Fixed the auth middleware bug"),
      ),
    );
    const missing = conv.find((item) => item.targetSessionId === "sess-missing" && item.kind === "SESSION_UNAVAILABLE");
    assert.ok(missing);
    assert.equal(missing.sessionAvailable, false);
    assert.equal(missing.deliveryState, "SESSION_UNAVAILABLE");

    // Stop must close open iterations AND settle open reservations (no more "12 reserved" & "open" stuck forever!)
    const stopped = await service.stop(campaign.autopilotId, "AI Director operator Stop");
    assert.equal(stopped!.state, "STOPPED");
    assert.equal(stopped!.projects[0]!.iterations[0]!.outcome, "failed");
    assert.equal(stopped!.directorBudget?.modelDispatchesReserved, 0);

    // Archive hides finished campaigns from default list(), preserves durable record for includeArchived: true
    const archiveRes = await service.archiveFinished();
    assert.equal(archiveRes.archivedIds.includes(campaign.autopilotId), true);
    const visibleDefault = await service.list();
    assert.equal(visibleDefault.length, 0);
    const visibleAll = await service.list({ includeArchived: true });
    assert.equal(visibleAll.length, 1);
    assert.ok(visibleAll[0]!.archivedAt);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("Custom sessions storage directory: copies db.sqlite cleanly, preserves existing target DB, validates paths, persists setting", async () => {
  const sandbox = makeTempDir("zaicode-sessions-dir-");
  const prevHome = process.env.ZCODE_DESKTOP_HOME_DIR;
  try {
    const fakeHome = join(sandbox, "home");
    const sourceDir = join(fakeHome, ".zcode", "cli", "db");
    mkdirSync(sourceDir, { recursive: true });
    const sourceDb = join(sourceDir, "db.sqlite");
    const db = new DatabaseSync(sourceDb);
    db.exec("CREATE TABLE sessions (id TEXT PRIMARY KEY, title TEXT); INSERT INTO sessions VALUES ('s-1', 'My Session');");
    db.close();

    // Target directory simulating K:\__SAVE_K\_ZAICODE_SESSIONS
    const customDriveDir = join(sandbox, "__SAVE_K", "_ZAICODE_SESSIONS");
    const copyRes = await copySessionsDatabase(sourceDb, customDriveDir);
    assert.equal(copyRes.copied, true);
    assert.equal(copyRes.reusedExisting, false);
    assert.equal(existsSync(copyRes.targetDbPath), true);

    // Verify copied SQLite database contains the exact session row
    const copiedDb = new DatabaseSync(copyRes.targetDbPath, { readOnly: true });
    const rows = copiedDb.prepare("SELECT id, title FROM sessions").all() as Array<{ id: string; title: string }>;
    copiedDb.close();
    assert.deepEqual(
      rows.map((r) => ({ id: r.id, title: r.title })),
      [{ id: "s-1", title: "My Session" }],
    );

    // Re-running copy when target db.sqlite ALREADY exists must NEVER overwrite it
    const reuseRes = await copySessionsDatabase(sourceDb, customDriveDir);
    assert.equal(reuseRes.copied, false);
    assert.equal(reuseRes.reusedExisting, true);

    // Path resolvers honor ZCODE_SESSIONS_STORAGE_DIR and setSessionsStorageDir
    setSessionsStorageDir(customDriveDir);
    assert.equal(resolveSessionsDbPath({}), join(customDriveDir, "db.sqlite"));
    setSessionsStorageDir(null);
    assert.equal(
      resolveSessionsDbPath({ ZCODE_SESSIONS_STORAGE_DIR: customDriveDir }),
      join(customDriveDir, "db.sqlite"),
    );
    assert.equal(
      resolveZaicodeAgentDbPath({ ZCODE_SESSIONS_STORAGE_DIR: customDriveDir }),
      join(customDriveDir, "db.sqlite"),
    );

    // settingService.updateSessionsStorageDir validates relative paths & persists setting.json
    process.env.ZCODE_DESKTOP_HOME_DIR = fakeHome;
    const settingsSvc = createSettingService();
    await assert.rejects(
      settingsSvc.updateSessionsStorageDir("relative\\dir"),
      /absolute path/,
    );
    const updated = await settingsSvc.updateSessionsStorageDir(customDriveDir, { copyExisting: false });
    assert.equal(updated.targetDbPath, join(customDriveDir, "db.sqlite"));
    const persisted = await settingsSvc.get();
    assert.equal(persisted.sessionsStorageDir, customDriveDir);

    // Clearing restores default (undefined)
    await settingsSvc.updateSessionsStorageDir("", { copyExisting: false });
    const reset = await settingsSvc.get();
    assert.equal(reset.sessionsStorageDir, undefined);
  } finally {
    setSessionsStorageDir(null);
    if (prevHome === undefined) delete process.env.ZCODE_DESKTOP_HOME_DIR;
    else process.env.ZCODE_DESKTOP_HOME_DIR = prevHome;
    rmSync(sandbox, { recursive: true, force: true });
  }
});

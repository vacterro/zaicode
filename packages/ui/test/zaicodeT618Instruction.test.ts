import assert from "node:assert/strict";
import test from "node:test";
import {
  answerDirectorStatusQuestion,
  directorSessionChoices,
  normalizeDirectorWorkspacePath,
  resolveDirectorWorkspaceSessions,
  sendDirectorInstruction,
  sendDirectorModelChat,
  type DirectorInstructionPorts,
} from "../src/zaicode/director/zaicodeDirectorInstruction.js";
import { projectDirectorLive } from "../src/zaicode/director/zaicodeDirectorLiveProjection.js";

const session = (
  sessionId: string,
  workspacePath: string,
  workspaceIdentity = "ws-project",
) => ({
  sessionId,
  workspace: { workspacePath, workspaceKey: "key", workspaceIdentity },
  sessionKind: "local",
  title: sessionId,
  mode: "yolo",
  status: "idle",
  createdAt: 1,
  updatedAt: 2,
});

function ports(
  ack: { status: string; reasonCode?: string | null; commandId?: string },
  overrides: Partial<DirectorInstructionPorts> = {},
) {
  const calls: Array<{
    workspacePath: string;
    envelope: { type: string; payload: unknown; commandId: string };
  }> = [];
  const api: DirectorInstructionPorts = {
    listSessions: async () => [
      session("sess-real", "V:\\project", "ws-project"),
      session("sess-other", "V:\\elsewhere", "ws-other"),
    ],
    sendCommand: async (params) => {
      calls.push(params as never);
      return ack;
    },
    ...overrides,
  };
  return { api, calls };
}

test("R11: read-only status question answers from verified Host snapshot with ZERO model calls", () => {
  const now = Date.parse("2026-11-24T12:00:00.000Z");
  const campaigns = [
    {
      autopilotId: "ap-status",
      createdAt: "2026-11-24T11:00:00.000Z",
      updatedAt: "2026-11-24T11:59:55.000Z",
      state: "RUNNING",
      stop: null,
      grants: {},
      directorConfig: { modelId: "provider/model-a" },
      projects: [
        {
          workspaceKey: "ZAICODE",
          workspacePath: "V:\\ZAICODE",
          projectName: "ZAICODE",
          state: "RUNNING",
          campaignId: "ac-1",
          iterations: [],
          findings: [],
          stop: null,
        },
      ],
    } as any,
  ];
  const auditCampaigns = [
    {
      campaignId: "ac-1",
      runId: "run-1",
      status: "running",
      waves: [],
      modelIdentity: "provider/model-a",
      live: {
        jobId: "job-1",
        status: "running",
        startedAt: now - 10_000,
        heartbeatAt: now - 2_000,
        lastActivityAt: now - 2_000,
        activeToolName: "git_diff",
      },
    } as any,
  ];
  const projection = projectDirectorLive(campaigns, auditCampaigns, now);
  const answer = answerDirectorStatusQuestion("What is currently running?", {
    projection,
    campaigns,
    auditCampaigns,
  });
  assert.equal(answer.source, "SYSTEM_READ_ONLY_EVIDENCE");
  assert.equal(answer.modelCalled, false);
  assert.match(answer.answer, /active worker jobs: 1/i);
  assert.ok(answer.evidenceLines.some((line) => line.includes("ZAICODE: state=TOOL_RUNNING")));
});

test("R12: direct Director model chat routes via askDirectorModel without calling executor sendText", async () => {
  const asked: unknown[] = [];
  const result = await sendDirectorModelChat(
    async (request) => {
      asked.push(request);
      return {
        ok: true,
        operationId: request.operationId,
        autopilotId: request.autopilotId,
        workspaceKey: request.workspaceKey ?? null,
        modelIdentity: "provider/director-model",
        text: "Currently auditing wave 2.",
        error: null,
        at: "2026-11-24T12:00:00.000Z",
        budgetRemaining: 20,
        persistedEventId: "chat-ev-1",
      };
    },
    { autopilotId: "ap-1", prompt: "  Summarize current blockers  " },
  );
  assert.equal(asked.length, 1);
  assert.equal((asked[0] as { prompt: string }).prompt, "Summarize current blockers");
  assert.equal(result.ok, true);
  assert.equal(result.modelIdentity, "provider/director-model");
  assert.equal(result.persistedEventId, "chat-ev-1");
  await assert.rejects(
    sendDirectorModelChat(async () => result, { autopilotId: "ap-1", prompt: "   " }),
    /empty/,
  );
});

test("R14/R15: Windows path normalization, workspaceIdentity matching, and known/MAIN session beyond pagination", async () => {
  assert.equal(normalizeDirectorWorkspacePath("V:/Project/"), normalizeDirectorWorkspacePath("v:\\project"));
  const all = [
    session("sess-slash", "v:/Project/", "ws-1"),
    session("sess-other", "V:\\elsewhere", "ws-2"),
  ];
  assert.deepEqual(
    directorSessionChoices(all as never, "V:\\project", { workspaceIdentity: "ws-1" }).map((s) => s.sessionId),
    ["sess-slash"],
  );

  // Known/MAIN session absent from initial listSessions page is fetched via explicit sessionIds!
  const resolved = await resolveDirectorWorkspaceSessions(
    {
      listSessions: async (params) => {
        if (params.sessionIds?.includes("sess-main-old")) {
          return [session("sess-main-old", "v:/project/", "ws-1")] as never;
        }
        return [session("sess-page-1", "V:\\project", "ws-1")] as never;
      },
    },
    {
      workspacePath: "V:\\project",
      workspaceIdentity: "ws-1",
      knownSessionIds: ["sess-main-old"],
    },
  );
  assert.deepEqual(
    resolved.map((s) => s.sessionId),
    ["sess-main-old", "sess-page-1"],
  );
});

test("R13 (D7): executor instruction sends canonical operator_ingress provenance without invalid/spoofed origin", async () => {
  const { api, calls } = ports({ status: "accepted", commandId: "cmd-host" });
  const receipt = await sendDirectorInstruction(
    api,
    { workspacePath: "v:/project/", workspaceIdentity: "ws-project", sessionId: "sess-real" },
    "  Please fix the failing test  ",
  );
  assert.equal(calls.length, 1);
  assert.equal(calls[0]!.workspacePath, "v:/project/");
  const envelope = calls[0]!.envelope;
  assert.equal(envelope.type, "sendText");
  const payload = envelope.payload as {
    text: string;
    inputProvenance: { source: string; producerId?: string; origin?: string };
  };
  assert.equal(payload.text, "Please fix the failing test");
  assert.equal(payload.inputProvenance.source, "operator_ingress");
  assert.equal(payload.inputProvenance.producerId, "director-live-console-operator");
  assert.equal(payload.inputProvenance.origin, undefined, "wire must not send invalid or spoofed origin");
  assert.equal(receipt.commandId, "cmd-host");
  assert.equal(receipt.status, "accepted");
  assert.equal(receipt.deliveryStatus, "HOST_ADMITTED_QUEUED");
  assert.equal(receipt.accepted, true);
});

test("R14b: stale or wrong-workspace target session is refused BEFORE sending any Host command", async () => {
  const { api, calls } = ports({ status: "accepted", commandId: "cmd-never" });
  await assert.rejects(
    sendDirectorInstruction(
      api,
      { workspacePath: "V:\\project", sessionId: "sess-other" },
      "do work",
    ),
    /stale or does not belong/,
  );
  await assert.rejects(
    sendDirectorInstruction(
      api,
      { workspacePath: "V:\\project", sessionId: "sess-deleted" },
      "do work",
    ),
    /stale or does not belong/,
  );
  assert.equal(calls.length, 0);
});

test("R15/R16: rejected Host ACK is reported honestly without synthetic success; empty input refused", async () => {
  const { api, calls } = ports({ status: "rejected", reasonCode: "NO_AUTHORITY" });
  const receipt = await sendDirectorInstruction(
    api,
    { workspacePath: "V:\\project", sessionId: "sess-real" },
    "re-audit",
  );
  assert.equal(receipt.accepted, false);
  assert.equal(receipt.deliveryStatus, "HOST_REJECTED");
  assert.equal(receipt.reasonCode, "NO_AUTHORITY");

  const emptyPorts = ports({ status: "accepted" });
  await assert.rejects(
    sendDirectorInstruction(emptyPorts.api, { workspacePath: "V:\\project", sessionId: "sess-real" }, "  "),
    /empty/,
  );
  await assert.rejects(
    sendDirectorInstruction(emptyPorts.api, { workspacePath: "V:\\project", sessionId: "" }, "hello"),
    /session/,
  );
  assert.equal(emptyPorts.calls.length, 0);
  assert.equal(calls.length, 1);
});

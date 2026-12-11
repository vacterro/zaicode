import assert from "node:assert/strict";
import test from "node:test";
import {
  createSessionTraceId,
  ZCODE_PROTOCOL_NAME,
  ZCODE_PROTOCOL_VERSION,
  zcodeSessionStateSnapshotSchema,
} from "@zcode/shared";
import { createZCodeTaskServiceAdapter } from "../src/zcode-agent/zcodeTaskServiceAdapter.js";

test("task service forwards audit campaign identity in the V4 sendText payload", async () => {
  const workspacePath = "V:/audit-fixture";
  const meta = {
    taskId: "audit-task",
    traceId: createSessionTraceId(),
    title: "Audit fixture",
    workspacePath,
    createdAt: 1,
    updatedAt: 2,
    mode: "build" as const,
    provider: "glm" as const,
  };
  const snapshot = zcodeSessionStateSnapshotSchema.parse({
    protocol: { name: ZCODE_PROTOCOL_NAME, version: ZCODE_PROTOCOL_VERSION },
    session: {
      sessionId: meta.taskId,
      workspace: { workspacePath, workspaceKey: workspacePath },
      sessionKind: "interactive",
      title: meta.title,
      mode: "build",
      status: "idle",
      createdAt: 1,
      updatedAt: 2,
    },
    settings: {
      model: { available: [] },
      thoughtLevel: { enabled: false, available: [] },
      mode: { current: "build" },
    },
    projection: {
      sessionId: meta.taskId,
      status: "idle",
      mode: "build",
      turnCount: 0,
      totalTokenCount: 0,
      contextUsed: 0,
      contextWindow: 200000,
      pendingPermissions: [],
      activeToolCalls: [],
      backgroundJobs: [],
    },
    runtime: { eventSeq: 1, stateRevision: 1, pendingRequestIds: [] },
    messages: [],
  });
  const sent: any[] = [];
  const disposable = () => ({ dispose() {} });
  type Options = Parameters<typeof createZCodeTaskServiceAdapter>[0];
  const service = createZCodeTaskServiceAdapter({
    zcodeAgentService: {
      async resumeSession() { return snapshot; },
      async sendConversationCommandV4(params: unknown) {
        sent.push(params);
        return { commandId: "audit-send", status: "accepted", revisionAtDecision: 0 };
      },
      disposeAll() {},
    } as unknown as Options["zcodeAgentService"],
    taskIndexRepo: {
      async syncTaskMeta({ meta: taskMeta }: { meta: typeof meta }) { return taskMeta; },
      async getTaskMeta() { return meta; },
      close() {},
    } as unknown as Options["taskIndexRepo"],
    taskIndexSyncer: {
      onSessionTerminalEvent: disposable,
      onSessionReadyEvent: disposable,
      ensureSessionSubscription() {},
      disposeAll() {},
    } as unknown as Options["taskIndexSyncer"],
  });

  try {
    await service.getTaskSnapshot({ ...meta, clientMode: "desktop-continuous" });
    const campaignId = "campaign-audit-597";
    await service.sendPrompt({
      taskId: meta.taskId,
      traceId: createSessionTraceId(),
      content: "Write the audit report",
      auditCampaignId: campaignId,
    });

    assert.equal(sent.length, 1);
    assert.equal(sent[0]?.envelope?.payload?.auditCampaignId, campaignId);
  } finally {
    service.disposeAll();
  }
});

import assert from "node:assert/strict";
import { test } from "node:test";
import { parseCommandEnvelope } from "@zcode/shared/zcode-protocol-v4";
import { sessionFlowHandlers } from "../src/zcode-protocol-v4/commands/handlers/session-flow.js";

test("audit campaign identity reaches Core prompt permission context", async () => {
  const campaignId = "audit-campaign-597";
  const deliveries: Array<{ input: unknown; options: Record<string, unknown> }> = [];
  const record: any = {
    app: {
      sessionId: "s-audit-campaign",
      getMode: () => "plan",
      runtime: {
        getSessionModelSelection: () => ({ providerId: "fixture", modelId: "model" }),
        getPlanEnabled: () => true,
      },
      sendInput: async (input: unknown, options: Record<string, unknown>) => {
        deliveries.push({ input, options });
        return { kind: "queued", pendingInputId: "pending-audit" };
      },
    },
    workspace: { workspacePath: "V:/fixture" },
    persistence: "immediate",
    traceContext: { traceId: "trace-audit" },
  };
  const host: any = {
    getRecord: () => record,
    getInputRoutingMode: () => "startNow",
    ensureModelReady: async () => undefined,
    afterLegacyStateMutation: async () => undefined,
    logger: { info() {}, warn() {} },
  };
  const parsed = parseCommandEnvelope({
    commandId: "cmd-audit",
    clientId: "audit-service",
    sessionId: record.app.sessionId,
    type: "sendText",
    payload: { text: "Write the audit report", auditCampaignId: campaignId },
    issuedAt: 1,
  });

  assert.equal(parsed.ok, true, "strict V4 payload schema accepts audit metadata");
  if (!parsed.ok) return;
  await sessionFlowHandlers.sendText(host, parsed.envelope);

  assert.equal(deliveries.length, 1);
  assert.equal(deliveries[0]?.options.auditCampaignId, campaignId);
});

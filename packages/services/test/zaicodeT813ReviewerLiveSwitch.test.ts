import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { Emitter } from "@zcode/rpc";
import { zcodeProtocolMethods, type ZCodeProtocolMessage } from "@zcode/shared";
import { V4_METHODS } from "@zcode/shared/zcode-protocol-v4";
import { setDataBaseDir } from "../src/paths.js";
import { ZaicodeAuditService } from "../src/zaicode/zaicodeAuditService.js";
import { ZCodeAgentProcessManager } from "../src/zcode-agent/zcodeAgentProcessManager.js";
import { createZCodeAgentService } from "../src/zcode-agent/zcodeAgentService.js";
import { ZCodeProtocolClient } from "../src/zcode-agent/zcodeProtocolClient.js";

/**
 * T-813 review: the composer sends through sendConversationCommandV4, not
 * sendPrompt, so switching REV OFF while the agent was running never reached
 * the CLI. These drive the real agent service against a recording CLI.
 */

async function fixture(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), "zaicode-t813-live-"));
  setDataBaseDir(dir);
  const requests: Array<{ method: string; params: Record<string, unknown> }> = [];
  const messages = new Emitter<ZCodeProtocolMessage>();
  const closed = new Emitter<{ reason?: string }>();
  const client = new ZCodeProtocolClient(
    {
      kind: "memory",
      onMessage: messages.event,
      onClose: closed.event,
      async send(message) {
        if (!("method" in message) || !("id" in message)) return;
        const params = message.params as Record<string, unknown>;
        requests.push({ method: message.method, params });
        if (message.method === zcodeProtocolMethods.workspaceUpdateQualityPolicy) {
          messages.fire({ id: message.id, result: { workspace: params.workspace, version: 1 } });
        } else if (message.method === V4_METHODS.command) {
          messages.fire({
            id: message.id,
            result: { commandId: params.commandId, status: "accepted", revisionAtDecision: 1 },
          });
        } else {
          messages.fire({ id: message.id, error: { code: -32601, message: "Method not found" } });
        }
      },
      dispose() {
        messages.dispose();
        closed.dispose();
      },
    },
    { requestTimeoutMs: 1_000 },
  );
  t.mock.method(ZCodeAgentProcessManager.prototype, "getClient", async () => client);
  const reviewer = { on: true };
  const service = createZCodeAgentService({
    resolveIndependentReview: async () => reviewer.on,
    modelSelectionReadinessSource: {
      getView: async () =>
        ({ revision: 1, providers: [{ providerId: "p", models: [{ modelId: "m" }] }] }) as never,
    },
  });
  t.after(async () => {
    await service.disposeAllAndWait();
    client.dispose();
    setDataBaseDir(null);
    await rm(dir, { recursive: true, force: true });
  });
  const command = async (type: string, payload: Record<string, unknown>) => {
    const ack = await service.sendConversationCommandV4({
      workspacePath: dir,
      envelope: { commandId: `c-${requests.length}`, type, sessionId: "s1", payload } as never,
    });
    assert.equal(ack.status, "accepted");
  };
  const reviewFlags = () =>
    requests
      .filter(({ method }) => method === zcodeProtocolMethods.workspaceUpdateQualityPolicy)
      .map(({ params }) => params.independentReview);
  return { service, requests, reviewer, command, reviewFlags };
}

test("T813-L1: REV OFF on a running agent is in the CLI before the composer's next command", async (t) => {
  const h = await fixture(t);
  await h.command("sendText", { text: "first" });
  assert.deepEqual(h.reviewFlags(), [true]);

  h.reviewer.on = false;
  await h.command("sendText", { text: "second" });
  assert.deepEqual(h.reviewFlags(), [true, false]);
  assert.equal(h.requests.at(-2)?.method, zcodeProtocolMethods.workspaceUpdateQualityPolicy);
  assert.equal(h.requests.at(-1)?.method, V4_METHODS.command);

  await h.command("sendText", { text: "third" });
  assert.deepEqual(h.reviewFlags(), [true, false], "an unchanged switch costs no request");
});

test("T813-L2: a switch flipped during a turn reaches the running CLI without any send", async (t) => {
  const h = await fixture(t);
  await h.service.syncIndependentReview();
  assert.deepEqual(h.requests, [], "no running agent: nothing is started for a settings change");

  await h.command("sendText", { text: "long goal" });
  h.reviewer.on = false;
  await h.service.syncIndependentReview();
  assert.deepEqual(h.reviewFlags(), [true, false]);
});

test("T813-L3: Stop never waits for the mirror", async (t) => {
  const h = await fixture(t);
  await h.command("sendText", { text: "first" });
  h.reviewer.on = false;
  await h.command("stop", {});
  assert.deepEqual(h.reviewFlags(), [true]);
});

test("T813-L4: every REV write announces itself, in both directions and scopes", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "zaicode-t813-rev-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const audits = new ZaicodeAuditService({
    jobService: {} as never,
    agentService: {} as never,
    rootDir: () => dir,
  });
  const seen: string[] = [];
  audits.setReviewerPolicyListener(() => {
    seen.push(audits.reviewerPolicy("ws").mode);
  });
  await audits.setReviewerMode("off");
  await audits.setReviewerMode("auto");
  await audits.setReviewerMode("off", "ws");
  await audits.setProjectAutoSettings("ws", { reviewerMode: "advisory" });
  await audits.setProjectAutoSettings("ws", null);
  await audits.setReviewerMode(null);
  await audits.setAutoAudits(false);
  // The listener sees the settings already written, never the previous mode.
  assert.deepEqual(seen, ["off", "auto", "off", "advisory", "auto", "auto", "off"]);
});

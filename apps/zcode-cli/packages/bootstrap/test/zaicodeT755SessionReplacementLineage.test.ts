import assert from "node:assert/strict";
import test from "node:test";
import { commandPayloadSchemas } from "@zcode/shared/zcode-protocol-v4";
import { sessionMgmtHandlers } from "../src/zcode-protocol-v4/commands/handlers/session-mgmt.js";
import type { V4CommandCoreHost } from "../src/zcode-protocol-v4/commands/types.js";
import { createSessionRecordForV4 } from "../src/zcode-protocol/server-operations.js";

test("T-755 L1: v4 createSession parses and forwards the durable replacement parent", async () => {
  const parsed = commandPayloadSchemas.createSession.parse({
    workspaceId: "V:/Projects/Alpha",
    parentSessionId: "sess_missing_original",
  });
  assert.equal(parsed.parentSessionId, "sess_missing_original");

  const captured: Array<Record<string, unknown>> = [];
  const host = {
    createSessionRecord: async (params: Record<string, unknown>) => {
      captured.push(params);
      return { sessionId: "sess_replacement_new" };
    },
    logger: { info() {}, warn() {} },
  } as unknown as V4CommandCoreHost;

  const result = await sessionMgmtHandlers.createSession(host, {
    commandId: "cmd-t755",
    sessionId: null,
    type: "createSession",
    payload: {
      workspaceId: "V:/Projects/Alpha",
      parentSessionId: "sess_missing_original",
    },
  } as never);

  assert.deepEqual(result, { type: "createSession", sessionId: "sess_replacement_new" });
  assert.equal(captured.length, 1);
  assert.equal(captured[0]?.parentSessionId, "sess_missing_original");
});

test("T-755 L2: an ordinary new conversation carries no replacement parent", async () => {
  const captured: Array<Record<string, unknown>> = [];
  const host = {
    createSessionRecord: async (params: Record<string, unknown>) => {
      captured.push(params);
      return { sessionId: "sess_ordinary_new" };
    },
    logger: { info() {}, warn() {} },
  } as unknown as V4CommandCoreHost;

  await sessionMgmtHandlers.createSession(host, {
    commandId: "cmd-t755-ordinary",
    sessionId: null,
    type: "createSession",
    payload: { workspaceId: "V:/Projects/Alpha" },
  } as never);

  assert.equal(captured.length, 1);
  assert.equal("parentSessionId" in (captured[0] ?? {}), false);
});

test("T-755 L3: a concurrent replacement create reuses the one in-memory creation receipt", async () => {
  const existing = {
    app: { sessionId: "sess_replacement_existing" },
    parentSessionId: "sess_missing_original",
    taskType: "interactive",
    workspace: { workspaceKey: "V:/Projects/Alpha" },
  };
  const context = {
    sessions: new Map([["sess_replacement_existing", existing]]),
    logger: { info() {}, warn() {} },
  };

  const result = await createSessionRecordForV4(
    context as never,
    {
      workspace: {
        workspaceKey: "V:/Projects/Alpha",
        workspacePath: "V:/Projects/Alpha",
      },
      parentSessionId: "sess_missing_original",
    },
    { dedupeParentReplacement: true },
  );
  assert.deepEqual(result, { sessionId: "sess_replacement_existing" });
});



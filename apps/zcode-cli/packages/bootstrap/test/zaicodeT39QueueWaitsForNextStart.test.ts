import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { SqliteSessionStore } from "@zcode/adapters/storage";
import { projectIdFromDirectory } from "../src/app/paths.js";
import { createConversationV4Gateway } from "../src/zcode-protocol/v4-bridge.js";
import { createDefaultAppRuntimePreferences } from "../src/zcode-protocol/server-types.js";

/**
 * T39: the exit of 2026-12-17 13:07:30Z cancelled two running turns, and twelve
 * milliseconds later each queue handed its next message to the closing process.
 * A message still queued when the runtime closes stays queued for the next start.
 */
async function drainedWhile(shuttingDown: boolean): Promise<string[]> {
  const root = mkdtempSync(join(tmpdir(), "zcode-t39-"));
  const store = new SqliteSessionStore({ dbPath: join(root, "db.sqlite") });
  const sessionId = "sess_t39" as never;
  const reached: string[] = [];
  try {
    await store.createSession({
      id: sessionId,
      projectID: projectIdFromDirectory(root),
      directory: root,
      slug: "t39",
      title: "T39",
      version: "test",
    });
    await store.saveSessionInput({
      id: "queue_next",
      sessionID: sessionId,
      kind: "sendText",
      delivery: "queue",
      payload: {
        text: "the next message",
        conversationInputIntent: {
          sourceCommandId: "cmd-next",
          queueItemId: "queue_next",
          clientId: "cli",
          kind: "sendText",
          admissionSeq: 1,
          admittedAt: 1,
          requestedDelivery: "queue",
          admittedDelivery: "queue",
          order: { admissionSeq: 1 },
          provenance: {
            sourceCommandId: "cmd-next",
            origin: "real_user",
            source: "operator_ingress",
            humanAuthored: true,
          },
        },
      },
    } as never);
    const record = {
      app: {
        sessionId,
        runtime: {
          isShuttingDown: () => shuttingDown,
          getActiveForegroundExecutionId: () => undefined,
        },
        readTarget: async () => {
          reached.push("goal read for a promotion");
          return null;
        },
        completeExternalQueueDrain: () => undefined,
        setQueueAutoDrain: async () => undefined,
      },
      workspace: { workspacePath: root, workspaceKey: root },
    };
    const context: any = {
      deps: { cwd: root, env: {}, sessionStore: store },
      sessions: new Map([[sessionId, record]]),
      v4Interactions: { hasPendingForSession: () => false },
      appRuntimePreferences: createDefaultAppRuntimePreferences(),
      notify: () => {},
    };
    const gateway = createConversationV4Gateway(context);
    context.v4Gateway = gateway;
    try {
      // An open session has its live projection.
      (gateway as any).ensurePublisher(sessionId);
      // The same gate every settled turn runs through.
      (gateway as any).host.onTargetCompleted(sessionId);
      const until = Date.now() + (shuttingDown ? 100 : 5_000);
      while (reached.length === 0 && Date.now() < until) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      if (shuttingDown) {
        const left = await store.listSessionInputs({ sessionID: sessionId, status: "admitted" });
        assert.equal(left.length, 1, "the message is still in the queue");
      }
    } finally {
      (gateway as any).dispose?.();
    }
    return reached;
  } finally {
    store.close?.();
    rmSync(root, { recursive: true, force: true });
  }
}

test("T39: a closing runtime takes nothing more from the queue", async () => {
  assert.deepEqual(await drainedWhile(true), []);
});

test("T39: an open runtime is offered the next message", async () => {
  assert.notDeepEqual(await drainedWhile(false), []);
});

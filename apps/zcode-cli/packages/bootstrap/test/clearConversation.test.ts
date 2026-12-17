import assert from "node:assert/strict";
import test from "node:test";
import { RewindStrategy } from "@zcode/contracts";
import { V4CommandExecutor } from "../src/zcode-protocol-v4/commands/executor.js";

/**
 * ZAICODE CLEAR (v4 clearConversation) against a fake host: the order of
 * effects is the contract (stop -> goal -> queue -> branch cut -> broadcast).
 */
function fakeSession(options: {
  running?: boolean;
  goal?: boolean;
  queued?: number;
  rewind?: "cut" | "empty" | "unavailable";
  activeAbortController?: AbortController;
  /** Rows the Host projection still shows after clearQueueItems: [id, dispatch state, removable]. */
  leftovers?: Array<[string, "queued" | "reserved" | "promoting", boolean]>;
}) {
  const calls: string[] = [];
  const infoLogs: Array<{ message: string; context: Record<string, unknown> }> = [];
  let foreground: string | undefined = options.running ? "exec-1" : undefined;
  let goal = options.goal ? { status: "active" as const } : null;
  const abortCtrl = options.activeAbortController;
  const record = {
    activeAbortController: abortCtrl,
    traceContext: { traceId: "t", spanId: "s" },
    app: {
      sessionId: "s1",
      readTarget: async () => goal,
      updateTargetStatus: async (status: "paused") => {
        calls.push(`goal:${status}`);
        goal = goal ? { ...goal, status: status as never } : null;
        return goal;
      },
      clearTarget: async () => {
        calls.push("goal:clear");
        const had = goal !== null;
        goal = null;
        return had;
      },
      clearQueueItems: async () => {
        calls.push("queue:clear");
        return options.queued ?? 0;
      },
      removeQueueItem: async (queueItemId: string) => {
        calls.push(`queue:remove:${queueItemId}`);
        return options.leftovers?.find(([id]) => id === queueItemId)?.[2] ?? false;
      },
      runtime: {
        stopActiveForegroundExecution: () => {
          if (!foreground) return { kind: "idle" };
          calls.push("stop");
          foreground = undefined;
          return { kind: "stopped" };
        },
        getActiveForegroundExecutionId: () => foreground,
        rewindConversationToStart: async () => {
          calls.push("rewind");
          if (options.rewind === "empty") return null;
          return { strategy: options.rewind === "unavailable" ? "unavailable" : RewindStrategy.ActiveChain };
        },
      },
    },
  };
  if (abortCtrl) {
    abortCtrl.signal.addEventListener("abort", () => {
      calls.push("abort_controller_aborted");
      record.activeAbortController = undefined;
    });
  }
  const host = {
    getRecord: (id: string) => (id === "s1" ? record : undefined),
    afterLegacyStateMutation: async (_record: unknown, reason: string) => {
      calls.push(`broadcast:${reason}`);
    },
    ...(options.leftovers
      ? {
          listQueueItems: () =>
            options.leftovers!.map(([queueItemId, state]) => ({ queueItemId, dispatch: { state } })),
        }
      : {}),
    logger: {
      info: (message: string, context: Record<string, unknown>) => {
        infoLogs.push({ message, context });
      },
      warn: () => undefined,
    },
  };
  const envelope = {
    commandId: "c1",
    clientId: "ui",
    sessionId: "s1",
    type: "clearConversation" as const,
    payload: {},
    issuedAt: 0,
  };
  const executor = new V4CommandExecutor(host as never);
  return { calls, infoLogs, record, run: () => executor.execute(envelope as never) };
}

test("CLEAR on a running goal session: stop, pause, drop goal and queue, cut, broadcast", async () => {
  const { calls, run } = fakeSession({ running: true, goal: true, queued: 2 });
  const result = await run();
  assert.equal(result, undefined);
  assert.deepEqual(calls, [
    "stop",
    "goal:paused",
    "broadcast:clear_conversation_goal_paused",
    "goal:clear",
    "queue:clear",
    "rewind",
    "broadcast:session_rewound",
  ]);
});

test("CLEAR also drops a queued row the runtime no longer holds, and leaves a dispatched one", async () => {
  // Live 2026-12-16 (sess_f8a0500b): CLEAR dropped 15 runtime items; the head the
  // Host had re-seeded from an admitted ledger row stayed and could not be deleted.
  const { calls, infoLogs, run } = fakeSession({
    queued: 2,
    leftovers: [
      ["queue_ghost", "queued", true],
      ["queue_in_flight", "promoting", true],
      ["queue_owned", "queued", false],
    ],
  });
  await run();
  assert.deepEqual(calls, [
    "goal:clear",
    "queue:clear",
    "queue:remove:queue_ghost",
    "queue:remove:queue_owned",
    "rewind",
    "broadcast:session_rewound",
  ]);
  const completed = infoLogs.find((entry) => entry.message === "v4 clearConversation completed");
  assert.equal(completed?.context.droppedQueueItems, 3, "two runtime items and the ghost");
});

test("CLEAR with activeAbortController aborts controller immediately even when runtime stopped", async () => {
  const controller = new AbortController();
  const { calls, run } = fakeSession({ running: true, goal: true, activeAbortController: controller });
  const result = await run();
  assert.equal(result, undefined);
  assert.equal(controller.signal.aborted, true);
  assert.ok(calls.includes("abort_controller_aborted"));
});

test("CLEAR on an idle, already empty session is a quiet noop", async () => {
  const { calls, run } = fakeSession({ rewind: "empty" });
  await run();
  assert.deepEqual(calls, ["goal:clear", "queue:clear", "rewind"]);
});

test("CLEAR fails loudly when the branch cut is unavailable", async () => {
  const { run } = fakeSession({ rewind: "unavailable" });
  await assert.rejects(run(), /conversation clear unavailable/);
});

test("clearConversation is a native v4 command and is refused in selection side chats", async () => {
  const executor = new V4CommandExecutor({ getRecord: () => ({ taskType: "selection_side_chat" }) } as never);
  assert.equal(executor.supports("clearConversation"), true);
  await assert.rejects(
    executor.execute({ commandId: "c", clientId: "u", sessionId: "s", type: "clearConversation", payload: {}, issuedAt: 0 } as never),
    /selection_side_chat/,
  );
});


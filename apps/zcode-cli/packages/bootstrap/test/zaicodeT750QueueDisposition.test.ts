import assert from "node:assert/strict";
import { mkdirSync, existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { NATIVE_HANDLERS } from "../src/zcode-protocol-v4/commands/handlers/index.js";
import type { QueueItemLedgerDisposition } from "../src/zcode-protocol-v4/commands/types.js";

// The handler groups form one registry; importing a group file directly hits the
// registry's own import cycle (measured: queueHandlers TDZ). Go through the index.
const queueHandlers = NATIVE_HANDLERS;

/**
 * T-750: cancel must answer from the durable ledger, never from queue absence.
 * The old Host turned every failed removal into `queue.itemMissing`, and the UI
 * read that as "the model consumed this message" — the operator saw three
 * identical false notifications for one already-cancelled message.
 */

function item(dispatchState: "queued" | "reserved" | "promoting" | null) {
  if (dispatchState === null) return null;
  return {
    queueItemId: "queue_01a24bd1",
    dispatch: { state: dispatchState },
  };
}

function harness(options: {
  removed: boolean;
  dispatch?: "queued" | "reserved" | "promoting" | null;
  disposition?: QueueItemLedgerDisposition | null;
}) {
  const project = mkdtempSync(join(tmpdir(), "zcode-t750-disposition-"));
  const carrier = join(
    project,
    ".saipen",
    "cache",
    "operator-task",
    "queue_01a24bd1",
    "operator-task.txt",
  );
  mkdirSync(join(project, ".saipen", "cache", "operator-task", "queue_01a24bd1"), {
    recursive: true,
  });
  writeFileSync(carrier, "pending message");
  const record = {
    app: {
      sessionId: "sess_t750",
      removeQueueItem: async () => options.removed,
    },
    workspace: { workspacePath: project },
  };
  const host: Record<string, unknown> = {
    getRecord: () => record,
    getQueueItem: () => item(options.dispatch === undefined ? "queued" : options.dispatch),
    logger: { info() {}, warn() {} },
  };
  if (options.disposition !== null) {
    host.getSessionInputDisposition = async () => options.disposition ?? "missing";
  }
  return {
    host,
    project,
    carrier,
    cleanup: () => rmSync(project, { recursive: true, force: true }),
  };
}

async function cancel(host: unknown): Promise<string> {
  try {
    await queueHandlers.deleteQueueItem(
      host as never,
      {
        sessionId: "sess_t750",
        commandId: "cmd-cancel",
        type: "deleteQueueItem",
        payload: { queueItemId: "queue_01a24bd1" },
      } as never,
    );
    return "accepted";
  } catch (error) {
    return (error as { reasonCode?: string }).reasonCode ?? String(error);
  }
}

test("T-750: a real removal is accepted and revokes the carrier", async () => {
  const f = harness({ removed: true });
  try {
    assert.equal(await cancel(f.host), "accepted");
    assert.equal(existsSync(f.carrier), false, "the transport carrier is revoked");
  } finally {
    f.cleanup();
  }
});

test("T-750: a consumed message is reported as consumed, never as a missing item", async () => {
  const f = harness({ removed: false, disposition: "promoted" });
  try {
    assert.equal(await cancel(f.host), "queue.alreadyConsumed");
  } finally {
    f.cleanup();
  }
});

test("T-750: repeated cancellation is an idempotent silent success", async () => {
  const f = harness({ removed: false, disposition: "cancelled" });
  try {
    assert.equal(await cancel(f.host), "queue.alreadyCancelled");
    assert.equal(existsSync(f.carrier), true, "no second destructive effect is invented");
  } finally {
    f.cleanup();
  }
});

test("T-750: dispatching, discarded and failed dispositions are distinguished", async () => {
  for (const [options, expected] of [
    [{ removed: false, dispatch: "promoting", disposition: "admitted" }, "queue.dispatchInProgress"],
    [{ removed: false, dispatch: "reserved", disposition: "admitted" }, "queue.dispatchInProgress"],
    [{ removed: false, disposition: "discarded" }, "queue.alreadyDiscarded"],
    [{ removed: false, disposition: "failed" }, "queue.deliveryFailed"],
  ] as const) {
    const f = harness(options as never);
    try {
      assert.equal(await cancel(f.host), expected);
    } finally {
      f.cleanup();
    }
  }
});

test("T-750: ledger-admitted but runtime-absent is UNKNOWN, not consumed", async () => {
  const f = harness({ removed: false, dispatch: null, disposition: "admitted" });
  try {
    assert.equal(await cancel(f.host), "queue.dispositionUnknown");
  } finally {
    f.cleanup();
  }
});

test("T-750: no ledger row or no hook is UNKNOWN, never queue.itemMissing", async () => {
  const missing = harness({ removed: false, dispatch: null, disposition: "missing" });
  try {
    assert.equal(await cancel(missing.host), "queue.dispositionUnknown");
  } finally {
    missing.cleanup();
  }
  const noHook = harness({ removed: false, dispatch: null, disposition: null });
  try {
    assert.equal(await cancel(noHook.host), "queue.dispositionUnknown");
  } finally {
    noHook.cleanup();
  }
});

test("T-750: Edit, Suuna (promoteQueueItemToGuide) and sendQueuedNow share authoritative disposition", async () => {
  const cases: ReadonlyArray<readonly [QueueItemLedgerDisposition, string]> = [
    ["promoted", "queue.alreadyConsumed"],
    ["cancelled", "queue.alreadyCancelled"],
    ["discarded", "queue.alreadyDiscarded"],
    ["failed", "queue.deliveryFailed"],
    ["admitted", "queue.dispositionUnknown"],
    ["missing", "queue.dispositionUnknown"],
  ];

  for (const [disposition, expected] of cases) {
    const f = harness({ removed: false, dispatch: null, disposition });
    try {
      let editCode = "accepted";
      try {
        await queueHandlers.editQueueItem(
          f.host as never,
          {
            sessionId: "sess_t750",
            commandId: "cmd-edit",
            type: "editQueueItem",
            payload: { queueItemId: "queue_01a24bd1", newText: "updated" },
          } as never,
        );
      } catch (error) {
        editCode = (error as { reasonCode?: string }).reasonCode ?? String(error);
      }
      assert.equal(editCode, expected, `editQueueItem ${disposition}`);

      let guideCode = "accepted";
      try {
        await queueHandlers.promoteQueueItemToGuide(
          f.host as never,
          {
            sessionId: "sess_t750",
            commandId: "cmd-guide",
            type: "promoteQueueItemToGuide",
            payload: { queueItemId: "queue_01a24bd1" },
          } as never,
        );
      } catch (error) {
        guideCode = (error as { reasonCode?: string }).reasonCode ?? String(error);
      }
      assert.equal(guideCode, expected, `promoteQueueItemToGuide ${disposition}`);

      let promoteCode = "accepted";
      try {
        await queueHandlers.sendQueuedNow(
          f.host as never,
          {
            sessionId: "sess_t750",
            commandId: "cmd-send-now",
            type: "sendQueuedNow",
            payload: { queueItemId: "queue_01a24bd1" },
          } as never,
        );
      } catch (error) {
        promoteCode = (error as { reasonCode?: string }).reasonCode ?? String(error);
      }
      assert.equal(promoteCode, expected, `sendQueuedNow ${disposition}`);
    } finally {
      f.cleanup();
    }
  }
});

test("T-750: Suuna runtime-missing race resolves from the durable ledger instead of queue.itemMissing", async () => {
  const f = harness({ removed: false, dispatch: "queued", disposition: "promoted" });
  const record = (f.host.getRecord as () => { app: Record<string, unknown> })();
  record.app.setQueueItemDelivery = async () => "missing";
  try {
    let code = "accepted";
    try {
      await queueHandlers.promoteQueueItemToGuide(
        f.host as never,
        {
          sessionId: "sess_t750",
          commandId: "cmd-guide-race",
          type: "promoteQueueItemToGuide",
          payload: { queueItemId: "queue_01a24bd1" },
        } as never,
      );
    } catch (error) {
      code = (error as { reasonCode?: string }).reasonCode ?? String(error);
    }
    assert.equal(code, "queue.alreadyConsumed");
  } finally {
    f.cleanup();
  }
});

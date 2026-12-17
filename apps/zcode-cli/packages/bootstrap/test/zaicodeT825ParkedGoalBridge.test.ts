import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createSessionEvent, SessionEventType } from "@zcode/contracts";
import { SqliteSessionStore } from "@zcode/adapters/storage";
import { projectIdFromDirectory } from "../src/app/paths.js";
import { createConversationV4Gateway } from "../src/zcode-protocol/v4-bridge.js";
import { createDefaultAppRuntimePreferences } from "../src/zcode-protocol/server-types.js";

/** The real bridge, store and resume command; only the model run is a stub. */
async function bridge(t: { after(fn: () => void | Promise<void>): void }) {
  const root = mkdtempSync(join(tmpdir(), "zcode-t825-bridge-"));
  const ws = join(root, "project");
  mkdirSync(join(ws, ".saipen"), { recursive: true });
  writeFileSync(join(ws, ".saipen", "format"), "saipen-rebirth 1\n");
  // What `saipen json` shows for the project: T1 waits for another agent, T2 is open.
  let stamp = "";
  const board = (box: string) => {
    stamp = `g1:active:|T1:${box === "x" ? "done" : "blocked"}:waiting|T2:open:`;
  };
  board(" ");
  const store = new SqliteSessionStore({ dbPath: join(root, "db.sqlite") });
  const sessionId = "sess_t825" as never;
  await store.createSession({
    id: sessionId,
    projectID: projectIdFromDirectory(ws),
    directory: ws,
    slug: "s",
    title: "Parked goal",
    version: "test",
  });
  await store.setTarget({ sessionID: sessionId, objective: "cc all" });
  const runs: string[] = [];
  const model = { ready: true };
  const context: any = {
    deps: { cwd: ws, env: {}, sessionStore: store, saipenProgressStamp: async () => stamp },
    sessions: new Map(),
    v4Interactions: { hasPendingForSession: () => false },
    appRuntimePreferences: createDefaultAppRuntimePreferences(),
    notify: () => {},
  };
  const gateway = createConversationV4Gateway(context);
  context.v4Gateway = gateway;
  t.after(async () => {
    gateway.parkedGoals?.stop();
    gateway.dispose();
    await store.close?.();
    rmSync(root, { recursive: true, force: true, maxRetries: 5 });
  });
  let seq = 0;
  const setStatus = async (status: "active" | "paused", pauseOrigin?: "operator" | "system") => {
    const target = await store.updateTargetStatus({ sessionID: sessionId, status, pauseOrigin });
    gateway.ingest(sessionId, {
      ...createSessionEvent(SessionEventType.TargetChanged, sessionId, {
        action: "status_updated",
        source: "runtime",
        target,
      }),
      seq: (seq += 1),
    } as never);
    return target;
  };
  context.sessions.set(sessionId, {
    activeAbortController: undefined,
    workspace: { workspacePath: ws },
    app: {
      sessionId,
      getMode: () => "yolo",
      getModel: () => "p/m",
      getThoughtLevel: () => "medium",
      getDefaultThoughtLevel: () => "medium",
      listThoughtLevels: () => ["medium"],
      listModels: () => [],
      getCurrentModelOption: () => ({
        contextWindow: 200_000,
        label: "p/m",
        ref: { providerId: "p", modelId: "m" },
      }),
      readTarget: () => store.readTarget({ sessionID: sessionId }),
      updateTargetStatus: setStatus,
      completeExternalQueueDrain: () => {},
      continueActiveTarget: async (input: { inputId: string }) => {
        runs.push(input.inputId);
      },
      runtime: {
        getActiveForegroundExecutionId: () => undefined,
        getActiveTurnInfo: () => null,
        getProjection: async () => {
          if (!model.ready) throw new Error("the model settings cannot be read");
          return { contextWindow: 200_000 };
        },
        getSessionModelSelection: () => ({ providerId: "p", modelId: "m" }),
        getPlanEnabled: () => false,
        getSaipenEnabled: () => true,
      },
    },
  });
  gateway.activateForHostRecovery = async () => true;
  const status = async () => (await store.readTarget({ sessionID: sessionId }))?.status;
  return { board, gateway, model, runs, setStatus, status };
}

test("T-825: the bridge takes a parked goal up again when another agent closed its ticket", async (t) => {
  const { board, gateway, runs, setStatus, status } = await bridge(t);
  await setStatus("paused", "system");
  await gateway.parkedGoals!.look();
  await gateway.parkedGoals!.look();
  assert.deepEqual([await status(), runs.length], ["paused", 0]);
  board("x");
  await gateway.parkedGoals!.look();
  await gateway.parkedGoals!.look();
  assert.deepEqual([await status(), runs.length], ["active", 1]);
  assert.match(runs[0]!, /^parked-goal-/);
});

test("T-825: the bridge leaves a goal the operator paused", async (t) => {
  const { board, gateway, runs, setStatus, status } = await bridge(t);
  await setStatus("paused", "system");
  await setStatus("paused", "operator");
  board("x");
  for (let i = 0; i < 3; i += 1) await gateway.parkedGoals!.look();
  assert.deepEqual([await status(), runs.length], ["paused", 0]);
});

test("T-825: a goal that cannot run is parked again, not left active with nobody running it", async (t) => {
  const { board, gateway, model, setStatus, status } = await bridge(t);
  await setStatus("paused", "system");
  model.ready = false;
  board("x");
  await gateway.parkedGoals!.look();
  await gateway.parkedGoals!.look();
  assert.equal(await status(), "paused");
});

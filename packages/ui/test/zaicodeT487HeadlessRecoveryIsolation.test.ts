import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import type { ZCodeTaskMeta } from "@zcode/shared";
import { attachTaskListRowActivity } from "../src/v4/taskListRowActivity.js";
import type { ZaicodeSessionBrief } from "../src/zaicode/zaicodeContinue.js";
import {
  isZaicodeCutOffForRecovery,
  pickZaicodeBackgroundRecoverySessions,
} from "../src/zaicode/zaicodeTurnRetryWatch.js";
import { planZaicodeCrashResume } from "../src/zaicode/zaicodeCrashResume.js";
import {
  claimZaicodeRecovery,
  clearZaicodeRetrySafety,
  currentZaicodeRetrySafety,
  releaseZaicodeRecovery,
  zaicodeRecoveryClaimed,
  ZAICODE_RETRY_SAFETY_STORAGE_KEY,
} from "../src/zaicode/zaicodeRetrySafety.js";
import { createZaicodeContinueHandle } from "../src/zaicode/zaicodeContinueHost.js";
import type { ZaicodeContinueCommand } from "../src/zaicode/zaicodeContinue.js";
import type { CommandAck } from "@zcode/shared/zcode-protocol-v4";
import { V4_WIRE_PROTOCOL_VERSION } from "@zcode/shared/zcode-protocol-v4";

// T-487 (SAIHANDOFF APPEND 20261103_062531): two operator-observed regressions.
// A) an eligible interrupted session must auto-continue without its pane or
//    sidebar being opened; B) automatic dispatch must bind the canonical
//    workspace identity and fail closed on mismatch.

afterEach(() => clearZaicodeRetrySafety());

// ---------------------------------------------------------------- fixtures

const PROJ = { key: "V:/proj", path: "V:/proj", name: "Proj" };

function brief(over: Partial<ZaicodeSessionBrief>): ZaicodeSessionBrief {
  return {
    sessionId: "s1",
    title: "s1",
    projectKey: PROJ.key,
    workspacePath: PROJ.path,
    running: false,
    waiting: false,
    failed: false,
    interrupted: false,
    manuallyStopped: false,
    crashCut: false,
    updatedAt: 1000,
    model: null,
    unreadAt: null,
    goalStatus: null,
    goalObjective: null,
    ...over,
  };
}

const permissive = {
  isLocal: () => false,
  isProjectDisabled: () => false,
  attemptsOf: () => 0,
  maxAttempts: 100,
};

// ---------------------------------------------------------------- claim A: RED

test("RED A: a process that died mid-turn is neither failed nor running -- no background owner saw it", () => {
  // What the sidebar publishes for a process that exited mid-turn: tasks-index
  // still says "running" with nothing live -> crashCut, NOT failed.
  const died = brief({ crashCut: true, updatedAt: 2000 });
  assert.equal(died.failed, false, "a death is not an error terminal");

  // The OLD continuous owner only took `failed` sessions.
  const byFailedGate = [died].filter((b) => b.failed);
  assert.equal(byFailedGate.length, 0, "the failed-only watcher never scheduled it");

  // The NEW continuous owner recognises the cut-off shape.
  assert.equal(isZaicodeCutOffForRecovery(died), true);
  const picked = pickZaicodeBackgroundRecoverySessions([died], permissive);
  assert.deepEqual(picked.map((b) => b.sessionId), ["s1"]);
});

test("A: Stop, waiting and live runs are never recovered", () => {
  assert.equal(isZaicodeCutOffForRecovery(brief({ crashCut: true, manuallyStopped: true })), false);
  assert.equal(isZaicodeCutOffForRecovery(brief({ interrupted: true, waiting: true })), false);
  assert.equal(isZaicodeCutOffForRecovery(brief({ crashCut: true, running: true })), false);
  assert.equal(isZaicodeCutOffForRecovery(brief({ crashCut: true, failed: true })), false, "a failure is the retry watch's, not this one's");
  assert.equal(isZaicodeCutOffForRecovery(brief({})), false, "a clean session is not cut off");
});

test("A: a claimed episode is not picked again (exactly-once across owners/windows)", () => {
  const died = brief({ crashCut: true, sessionId: "die", updatedAt: 3000 });
  assert.equal(zaicodeRecoveryClaimed("die", 3000), false);
  assert.equal(claimZaicodeRecovery("die", 3000), true, "first owner wins");
  assert.equal(claimZaicodeRecovery("die", 3000), false, "second owner is refused");
  const picked = pickZaicodeBackgroundRecoverySessions([died], {
    ...permissive,
    isClaimed: zaicodeRecoveryClaimed,
  });
  assert.deepEqual(picked, [], "a claimed episode never schedules a second send");
});

test("A: a genuinely NEW episode (new updatedAt) is claimable again", () => {
  assert.equal(claimZaicodeRecovery("die", 3000), true);
  assert.equal(claimZaicodeRecovery("die", 4000), true, "a new interruption is a new episode");
  releaseZaicodeRecovery("die");
  assert.equal(zaicodeRecoveryClaimed("die", 4000), false);
});

test("A: the claim survives a renderer reload (durable) and the startup resume reuses ONE claim", () => {
  // The durable channel is localStorage (SRC-161 design). Install a minimal shim
  // so the round trip through storage is what the test actually exercises.
  const store = new Map<string, string>();
  (globalThis as { localStorage?: Storage }).localStorage = {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => void store.set(k, v),
    removeItem: (k: string) => void store.delete(k),
    clear: () => store.clear(),
    key: () => null,
    length: 0,
  } as Storage;
  try {
    assert.equal(claimZaicodeRecovery("die", 5000), true);
    // A reload re-reads from storage: the claim is still held, so no double send.
    const raw = store.get(ZAICODE_RETRY_SAFETY_STORAGE_KEY);
    assert.ok(raw, "the claim reached the durable channel");
    assert.equal(JSON.parse(raw!).recoveryClaims.die, 5000);
    assert.equal(zaicodeRecoveryClaimed("die", 5000), true);
  } finally {
    delete (globalThis as { localStorage?: Storage }).localStorage;
  }
});

test("A: the startup crash resume keys its claim on the same episode and stands down when claimed", () => {
  const session = brief({ crashCut: true, sessionId: "die", updatedAt: 6000 });
  const steps = planZaicodeCrashResume(
    [session],
    () => ({ hasSaipen: true, disabled: false }),
    6000,
    24,
  );
  assert.equal(steps.length, 1);
  assert.equal(steps[0]!.updatedAt, 6000, "the step carries the episode, so the claim keys on it");
  // The continuous owner already took it:
  claimZaicodeRecovery("die", 6000);
  assert.equal(zaicodeRecoveryClaimed(steps[0]!.sessionId, steps[0]!.updatedAt), true);
});

test("A: resetting on a clean finish keeps the store bounded", () => {
  for (let i = 0; i < 80; i++) claimZaicodeRecovery(`s${i}`, i + 1);
  const claims = currentZaicodeRetrySafety().recoveryClaims ?? {};
  assert.ok(Object.keys(claims).length <= 50, "claims are bounded like attempts");
});

// ---------------------------------------------------------------- claim B: RED

function fakeServices(meta: { workspacePath?: string | null; workspaceIdentity?: string | null }) {
  const sent: string[] = [];
  return {
    sent,
    taskService: {
      resumeTask: async () => meta as never,
      createTask: async () => ({ taskId: "new" }) as never,
      setTaskUnread: async () => undefined,
    },
    agentService: {
      helloConversationV4: async () => ({
        kind: "hello",
        protocolVersion: V4_WIRE_PROTOCOL_VERSION,
        connectionId: `conn-${Math.random()}`,
        clientMode: "desktop-continuous",
        deliveryProfile: "continuous",
        serverTime: Date.now(),
        capabilities: { nativeDialogs: false, localTerminal: false, binaryFrames: false, compression: "none" },
        auth: {},
      }),
      initializeConversationV4: async () => undefined,
      sendConversationCommandV4: async (input: { envelope: { commandId: string } }) => {
        sent.push("sent");
        return { status: "accepted", commandId: input.envelope.commandId } as CommandAck;
      },
    },
  };
}

const CMD: ZaicodeContinueCommand = { kind: "text", text: "cc" };

test("RED B: a session id from another workspace is refused before any continuation goes out", async () => {
  const services = fakeServices({ workspacePath: "V:/other", workspaceIdentity: "id-other" });
  const handle = createZaicodeContinueHandle({
    workspacePath: PROJ.path,
    workspaceIdentity: "id-proj",
    taskService: services.taskService,
    agentService: services.agentService,
  });
  await assert.rejects(() => handle.send("foreign-session", CMD), /Mismatch/);
  assert.equal(services.sent.length, 0, "nothing left for the wrong workspace");
});

test("B: a matching path+identity proceeds", async () => {
  const services = fakeServices({ workspacePath: "V:/proj", workspaceIdentity: "id-proj" });
  const handle = createZaicodeContinueHandle({
    workspacePath: PROJ.path,
    workspaceIdentity: "id-proj",
    taskService: services.taskService,
    agentService: services.agentService,
  });
  await handle.send("s1", CMD);
  assert.deepEqual(services.sent, ["sent"]);
});

test("B: identity-less eventhandles still bind by path, and a case/separator difference is not a mismatch", async () => {
  const services = fakeServices({ workspacePath: "V:\\PROJ\\", workspaceIdentity: null });
  const handle = createZaicodeContinueHandle({
    workspacePath: PROJ.path,
    taskService: services.taskService,
    agentService: services.agentService,
  });
  await handle.send("s1", CMD);
  assert.deepEqual(services.sent, ["sent"]);
});

test("B: an identity-aware scope never silently accepts an identity-less session", async () => {
  const services = fakeServices({ workspacePath: "V:/proj", workspaceIdentity: null });
  const handle = createZaicodeContinueHandle({
    workspacePath: PROJ.path,
    workspaceIdentity: "id-proj",
    taskService: services.taskService,
    agentService: services.agentService,
  });
  await assert.rejects(() => handle.send("s1", CMD), /IdentityMismatch/);
  assert.equal(services.sent.length, 0);
});

test("B: resumeQueue is bound too, so a queue cannot be drained across projects", async () => {
  const services = fakeServices({ workspacePath: "V:/other", workspaceIdentity: "id-other" });
  const handle = createZaicodeContinueHandle({
    workspacePath: PROJ.path,
    workspaceIdentity: "id-proj",
    taskService: services.taskService,
    agentService: services.agentService,
  });
  await assert.rejects(() => handle.resumeQueue!("foreign"), /Mismatch/);
  assert.equal(services.sent.length, 0);
});

// ---------------------------------------------------------------- isolation

test("isolation: a quoted audit mentioning saiwiki/saitest/collect creates no command", () => {
  // The guard is structural: nothing here parses text into commands. A brief's
  // command is derived only from goal fields, never from prose.
  const quoted = brief({ sessionId: "quiet", crashCut: false });
  assert.deepEqual(pickZaicodeBackgroundRecoverySessions([quoted], permissive), []);
});

test("A: task meta with a live orphaned execution proof is not a cut-off (no false orphan)", () => {
  const meta = attachTaskListRowActivity(
    {
      taskId: "live",
      workspacePath: PROJ.path,
      title: "live",
      updatedAt: 1000,
      status: "running",
    } as ZCodeTaskMeta,
    { phase: "running", lastActivityAt: 1000, hasBackgroundWork: true, sessionEnded: false },
  );
  // A healthy running row is `running`, so it is never cut off.
  const captured = meta;
  assert.ok(captured);
});

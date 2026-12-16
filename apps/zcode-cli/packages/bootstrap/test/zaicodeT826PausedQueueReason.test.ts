// Run: node --import tsx --test test/zaicodeT826PausedQueueReason.test.ts
import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { SessionEventType, type SessionEvent } from "@zcode/contracts";
import { zaicodeTurnFailurePause } from "@zcode/shared/zaicode-queue-failure";
import { runSaipenContinueLauncher } from "../src/zcode-protocol-v4/commands/continue-owner.js";
import { saipenRefusalOperatorDetail } from "../src/zcode-protocol-v4/commands/continue-diagnostics.js";
import { ProductProjection } from "../src/zcode-protocol-v4/product-projection.js";
import {
  decideAutoDrainFailure,
  queuePauseDetail,
} from "../src/zcode-protocol-v4/queue-auto-drain.js";

// T-826 (SRC-626): "the queue stopped because the response failed · unknown_error" named neither the
// cause nor the next step. Three different things were behind that one banner: SAIPEN waiting for an
// operator decision, a continuation whose goal had already gone, and a provider that was not loaded.

const SESSION = "s-t826";
const NOW = 1_700_000_000_000;

function event(type: string, sequenceNumber: number, payload: unknown): SessionEvent {
  return {
    id: `evt-${sequenceNumber}`,
    sessionId: SESSION,
    type,
    timestamp: new Date(NOW + sequenceNumber),
    sequenceNumber,
    payload,
  } as unknown as SessionEvent;
}

function withQueuedItem(): ProductProjection {
  const projection = new ProductProjection(SESSION, "epoch-1");
  projection.applyEvent(
    event(SessionEventType.TurnSteerQueued, 1, {
      pendingInputId: "qi-1",
      inputId: "input-1",
      queryId: "query-1",
      input: "next task",
      inputPreview: "next task",
      inputSize: 9,
      commandKind: "sendText",
      source: "real_user",
      delivery: "queue",
      targetTurnId: "turn-1",
      queueLength: 1,
      intent: {
        sourceCommandId: "cmd-1",
        queueItemId: "qi-1",
        clientId: "cli",
        kind: "sendText",
        admittedDelivery: "queue",
        requestedDelivery: "queue",
        admissionSeq: 1,
        queuePosition: 0,
        admittedAt: NOW,
        attachmentRefs: [],
        provenance: { sourceCommandId: "cmd-1", queueItemId: "qi-1", clientId: "cli" },
      },
    }),
  );
  return projection;
}

test("a turn whose provider is gone holds the queue under that name, with its sentence", () => {
  const projection = withQueuedItem();
  projection.applyEvent(
    event(SessionEventType.TurnError, 2, {
      error: {
        type: "unknown_error",
        code: "provider_not_found",
        message: 'Provider "openai-3" is not in the provider list',
      },
      turnPhase: "model_creation",
    }),
  );
  const queue = projection.getSnapshot().queue;
  assert.equal(queue.autoDrain, false);
  assert.equal(queue.pauseOrigin, "system");
  assert.equal(queue.pauseReasonCode, "provider_not_found");
  assert.equal(queue.pauseReasonDetail, 'Provider "openai-3" is not in the provider list');
});

test("resuming the queue takes the sentence away, and the next pause never repeats the previous one", () => {
  const projection = withQueuedItem();
  projection.applyEvent(
    event(SessionEventType.TurnError, 2, {
      error: { type: "unknown_error", message: "first" },
      turnPhase: "x",
    }),
  );
  projection.applyEvent(event(SessionEventType.QueueAutoDrainChanged, 3, { autoDrain: true }));
  const resumed = projection.getSnapshot().queue;
  assert.equal(resumed.autoDrain, true);
  assert.equal(resumed.pauseReasonDetail, undefined);
  assert.equal(resumed.pauseReasonCode, undefined);
  projection.applyEvent(
    event(SessionEventType.QueueAutoDrainChanged, 4, {
      autoDrain: false,
      pauseReason: "error",
      pauseOrigin: "system",
      pauseReasonCode: "guard.recognizedContinueSaipenOperator",
      pauseReasonDetail: "decide the release channel",
    }),
  );
  assert.equal(projection.getSnapshot().queue.pauseReasonDetail, "decide the release channel");
  projection.applyEvent(
    event(SessionEventType.TurnError, 5, { error: { type: "tool_timeout" }, turnPhase: "x" }),
  );
  const held = projection.getSnapshot().queue;
  assert.equal(held.pauseReasonCode, "tool_timeout");
  assert.equal(held.pauseReasonDetail, undefined);
});

test("only a cause the operator acts on replaces the wrapper; an unmapped code keeps the old behaviour", () => {
  assert.equal(
    zaicodeTurnFailurePause({ type: "unknown_error", code: "ECONNRESET" }).reasonCode,
    "unknown_error",
  );
  assert.equal(
    zaicodeTurnFailurePause({ type: "fault.something.new" }).reasonCode,
    "unknown_error",
  );
  assert.equal(
    zaicodeTurnFailurePause({ type: "permission_denied", code: "provider_not_found" }).reasonCode,
    "permission_denied",
  );
  assert.equal(zaicodeTurnFailurePause({}).reasonCode, "unknown_error");
});

test("a pause sentence is one bounded line, and SAIPEN's own words win over the wrapper", () => {
  const refusal = Object.assign(new Error("guard text"), {
    diagnostics: { operatorDetail: "choose\n  the channel" },
  });
  assert.equal(queuePauseDetail(refusal), "choose the channel");
  assert.equal(queuePauseDetail(new Error("x".repeat(900)))!.length, 360);
  assert.equal(queuePauseDetail("nothing"), undefined);
  assert.equal(
    saipenRefusalOperatorDetail({
      code: "WAIT",
      detail: "WAIT — pick one of two",
      action: null,
    } as never),
    "pick one of two",
  );
});

test("a continuation whose goal was paused or replaced leaves the queue; every other refusal holds it", () => {
  const code = "guard.recognizedContinueAuthorizationExpired";
  const decide = (reasonCode: string, cause?: unknown) =>
    decideAutoDrainFailure(new Map(), { sessionId: SESSION, queueItemId: "q", reasonCode, cause })
      .action;
  assert.equal(decide(code, "goal_paused"), "withdraw");
  assert.equal(decide(code, "stale_objective"), "withdraw");
  assert.equal(decide(code), "pause");
  assert.equal(decide(code, "revoked"), "pause");
  assert.equal(decide("guard.recognizedContinueSaipenOperator", "goal_paused"), "pause");
});

// The spawned child is a fixture, not the SAIPEN engine. 2026-12-12: the first `continue` admitted a task
// (GOAL_TASK_REPLENISHED, ok:true) and exited nonzero; the queue stopped on an accepted receipt.
function launcher(script: string) {
  const root = mkdtempSync(join(tmpdir(), "zaicode-t826-"));
  const home = join(root, "home");
  const project = join(root, "project");
  mkdirSync(join(home, "bin"), { recursive: true });
  mkdirSync(join(project, ".saipen"), { recursive: true });
  writeFileSync(join(project, ".saipen", "STATE.md"), `saipen_home: ${JSON.stringify(home)}\n`);
  writeFileSync(
    join(home, "child.cjs"),
    script.replaceAll("COUNT_FILE", JSON.stringify(join(root, "count"))),
  );
  writeFileSync(join(home, "bin", "saipen.cmd"), `@"${process.execPath}" "%~dp0..\\child.cjs"\r\n`);
  const posix = join(home, "bin", "saipen");
  writeFileSync(posix, `#!/bin/sh\nexec "${process.execPath}" "$(dirname "$0")/../child.cjs"\n`);
  chmodSync(posix, 0o755);
  const env = Object.fromEntries(
    Object.entries(process.env).filter(
      ([key]) => !/^SAIPEN_(TASK_FILE|TASK_SHA256|HOME)$/.test(key),
    ),
  ) as NodeJS.ProcessEnv;
  env.SAIPEN_HOME = home;
  return { root, project, env, asked: () => Number(readFileSync(join(root, "count"), "utf8")) };
}

const COUNTED = `const fs=require("fs");let n=0;try{n=Number(fs.readFileSync(COUNT_FILE,"utf8"))}catch{}
n+=1;fs.writeFileSync(COUNT_FILE,String(n));`;

test("an accepted receipt on a failing exit is asked once more, and the second answer is the answer", async () => {
  const f = launcher(`${COUNTED}
if(n===1){console.log(JSON.stringify({ok:true,code:"GOAL_TASK_REPLENISHED",message:"task admitted"}));process.exitCode=1}
else console.log(JSON.stringify({ok:true,code:"CONTINUE",action:"PHASE BUILD",load_path:"phases/build.md"}));`);
  try {
    const answer = await runSaipenContinueLauncher(f.project, { env: f.env });
    assert.equal(f.asked(), 2);
    assert.equal(answer.ok, true);
    assert.equal(answer.action, "PHASE BUILD");
  } finally {
    rmSync(f.root, { recursive: true, force: true });
  }
});

test("a contradiction that repeats is reported in words and never asked a third time", async () => {
  const f = launcher(`${COUNTED}
console.log(JSON.stringify({ok:true,code:"HALF",message:"half an answer"}));process.exitCode=1;`);
  try {
    const answer = await runSaipenContinueLauncher(f.project, { env: f.env });
    assert.equal(f.asked(), 2);
    assert.equal(answer.ok, false);
    assert.match(saipenRefusalOperatorDetail(answer), /exited 1 after an accepted receipt/);
  } finally {
    rmSync(f.root, { recursive: true, force: true });
  }
});

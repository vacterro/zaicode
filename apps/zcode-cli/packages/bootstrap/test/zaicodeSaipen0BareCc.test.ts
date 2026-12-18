// Run from apps/zcode-cli/packages/bootstrap:
//   node --import tsx --test test/zaicodeSaipen0BareCc.test.ts
// SAIHANDOFF XXVIII addendum 5: in a SAIPEN 0.0.1 project the operator's bare
// `cc` reaches the model verbatim (the 0.x hooks own it) on every entry
// (sendText, queue promotion, retry/edit); it is never refused as "no goal to
// continue", the host boundaries (authorization, busy, plan mode, paused and
// budget-limited goals) still hold, and nothing changes for other projects.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  admitRecognizedContinue,
  V4RecognizedContinueRejectedError,
} from "../src/zcode-protocol-v4/commands/continue-command.js";
import { hasSaipen0Store } from "@zcode/shared/node";
import {
  inputIntentMetadataFromCanonical,
  inputIntentMetadataFromQueueItem,
} from "../src/zcode-protocol-v4/commands/input-intent.js";
import { NATIVE_HANDLERS } from "../src/zcode-protocol-v4/commands/handlers/index.js";

function project(dirs: string[]) {
  const root = mkdtempSync(join(tmpdir(), "zaicode-saipen0-cc-"));
  for (const d of dirs) {
    mkdirSync(join(root, d), { recursive: true });
    if (d === ".saipen") writeFileSync(join(root, d, "format"), "saipen-rebirth 1\n");
  }
  return { root, dispose: () => rmSync(root, { recursive: true, force: true }) };
}

const REAL_USER = { origin: "real_user", source: "operator_ingress", humanAuthored: true } as const;

function operator(text = "cc"): any {
  return {
    sourceCommandId: "cmd-op-1",
    queueItemId: "queue_cmd-op-1",
    clientId: "c-1",
    kind: "sendText",
    text,
    admissionSeq: 1,
    admittedAt: 1,
    requestedDelivery: "startNow",
    admittedDelivery: "startNow",
    provenance: { sourceCommandId: "cmd-op-1", ...REAL_USER },
  };
}

function automatic(sessionId: string): any {
  const carrier = `p::${sessionId}::ship it`;
  return {
    ...operator(),
    provenance: {
      sourceCommandId: "cmd-auto-1",
      origin: "agent_runtime",
      source: "goal_autocontinuation",
      humanAuthored: false,
      originalUserIntentId: carrier,
      goalIntentId: carrier,
      producerId: "zaicode-goal-continuation",
    },
  };
}

function subject(
  workspacePath: string,
  options: { target?: any; saipenEnabled?: boolean; plan?: boolean; busy?: boolean; turnKind?: string } = {},
) {
  const sent: string[] = [];
  const counters = { router: 0 };
  const target = options.target ?? null;
  const record: any = {
    app: {
      sessionId: "s-1",
      getMode: () => "build",
      getModel: () => "fixture:model",
      runtime: {
        getPlanEnabled: () => options.plan === true,
        getSessionModelSelection: () => ({ providerId: "p", modelId: "m" }),
        ...(options.saipenEnabled === undefined ? {} : { getSaipenEnabled: () => options.saipenEnabled }),
      },
      readTarget: async () => target,
      updateTargetStatus: async (status: string) => (target ? Object.assign(target, { status }) : null),
      continueActiveTarget: async () => {
        counters.router += 1;
        return null;
      },
      sendInput: async (input: any) => {
        sent.push(typeof input === "string" ? input : (input?.content ?? input?.text ?? JSON.stringify(input)));
        return { kind: options.turnKind ?? "started_turn", completion: Promise.resolve() };
      },
    },
    workspace: { workspacePath },
    persistence: "immediate",
    ...(options.busy ? { activeAbortController: new AbortController() } : {}),
  };
  const host: any = {
    getRecord: (id: string) => (id === "s-1" ? record : undefined),
    getInputRoutingMode: () => "startNow",
    ensureModelReady: async () => undefined,
    afterLegacyStateMutation: async () => undefined,
  };
  return { record, host, sent, counters };
}

const goal = (status: string) => ({
  sessionID: "s-1", targetID: "t-1", objective: "ship it", summaryTitle: null, status,
  tokenBudget: null, tokensUsed: 0, timeUsedSeconds: 0, time: { created: 1, updated: 1 },
});

async function refusal(p: Promise<unknown>): Promise<string> {
  const e = await p.then(() => null, (x: unknown) => x);
  assert.ok(e instanceof V4RecognizedContinueRejectedError, `expected a refusal, got ${String(e)}`);
  return (e as V4RecognizedContinueRejectedError).reasonCode;
}

async function settle(): Promise<void> {
  for (let i = 0; i < 20; i += 1) await new Promise((resolve) => setImmediate(resolve));
}

test("a bare `cc` in a .saipen project with no goal starts a model turn with the operator's text", async () => {
  const p = project([".saipen"]);
  try {
    const s = subject(p.root);
    await admitRecognizedContinue(s.host, s.record, { inputId: "cmd-op-1", intent: operator(), operatorText: "cc" });
    assert.deepEqual(s.sent, ["cc"]);
    assert.equal(s.counters.router, 0);
  } finally {
    p.dispose();
  }
});

test("the Cyrillic twin and a complete session goal go the same way", async () => {
  const p = project([".saipen"]);
  try {
    const s = subject(p.root, { target: goal("complete") });
    await admitRecognizedContinue(s.host, s.record, { inputId: "cmd-op-1", intent: operator("сс"), operatorText: "сс" });
    assert.deepEqual(s.sent, ["сс"]);
  } finally {
    p.dispose();
  }
});

test("sendText (the desktop's normal ingress) delivers the bare `cc` and acknowledges it", async () => {
  const p = project([".saipen"]);
  try {
    const s = subject(p.root);
    const result = await (NATIVE_HANDLERS as any).sendText(s.host, {
      commandId: "cmd-cc-1",
      clientId: "c-1",
      sessionId: "s-1",
      type: "sendText",
      payload: { text: "cc" },
      issuedAt: 1,
    });
    await settle();
    assert.equal(result?.type, "inputAccepted");
    assert.deepEqual(s.sent, ["cc"]);
    assert.equal(s.counters.router, 0);
  } finally {
    p.dispose();
  }
});

test("queue promotion of an operator's queued `cc` delivers it; a queued automatic one does not", async () => {
  const p = project([".saipen"]);
  try {
    const item = (provenance: any): any => ({
      sourceCommandId: "cmd-q-1",
      queueItemId: "queue_cmd-q-1",
      clientId: "c-1",
      kind: "sendText",
      text: "cc",
      attachments: [],
      delivery: { requested: "queue", admitted: "queue" },
      order: { admissionSeq: 3 },
      admittedAt: 3,
      provenance,
    });
    const s = subject(p.root);
    const intent = inputIntentMetadataFromQueueItem(item({ sourceCommandId: "cmd-q-1", ...REAL_USER }), "cc");
    assert.equal(intent.provenance?.source, "queue_promotion");
    await admitRecognizedContinue(s.host, s.record, { inputId: "cmd-q-1", intent, operatorText: "cc" });
    assert.deepEqual(s.sent, ["cc"]);

    const a = subject(p.root);
    const autoIntent = inputIntentMetadataFromQueueItem(item(automatic("s-1").provenance), "cc");
    await refusal(admitRecognizedContinue(a.host, a.record, { inputId: "cmd-q-1", intent: autoIntent, operatorText: "cc" }));
    assert.deepEqual(a.sent, []);
  } finally {
    p.dispose();
  }
});

test("retry and edit into a bare `cc` deliver it with the operator's original provenance", async () => {
  const p = project([".saipen"]);
  try {
    for (const type of ["retryTurn", "editTurn"]) {
      const s = subject(p.root);
      const intent = inputIntentMetadataFromCanonical(
        { commandId: `cmd-${type}`, clientId: "c-1", sessionId: "s-1", type, payload: {}, issuedAt: 2 } as any,
        { kind: "sendText", text: "cc", sourceCommandId: "cmd-op-1", clientId: "c-1", provenance: { sourceCommandId: "cmd-op-1", ...REAL_USER } } as any,
        "cc",
      );
      assert.equal(intent.provenance?.origin, "real_user");
      await admitRecognizedContinue(s.host, s.record, { inputId: `cmd-${type}`, intent, operatorText: "cc" });
      assert.deepEqual(s.sent, ["cc"], type);
    }
  } finally {
    p.dispose();
  }
});

test("an active session goal still owns `cc` in a .saipen project", async () => {
  const p = project([".saipen"]);
  try {
    const s = subject(p.root, { target: goal("active") });
    await admitRecognizedContinue(s.host, s.record, { inputId: "cmd-op-1", intent: operator(), operatorText: "cc" });
    await settle();
    assert.deepEqual(s.sent, []);
    assert.equal(s.counters.router, 1);
  } finally {
    p.dispose();
  }
});

test("a budget-limited session goal keeps its refusal; a paused one is resumed by the operator as before", async () => {
  const p = project([".saipen"]);
  try {
    const b = subject(p.root, { target: goal("budget_limited") });
    assert.equal(
      await refusal(admitRecognizedContinue(b.host, b.record, { inputId: "cmd-op-1", intent: operator(), operatorText: "cc" })),
      "guard.recognizedContinueBudgetExhausted",
    );
    assert.deepEqual(b.sent, []);
    const paused = goal("paused");
    const s = subject(p.root, { target: paused });
    await admitRecognizedContinue(s.host, s.record, { inputId: "cmd-op-1", intent: operator(), operatorText: "cc" });
    await settle();
    assert.equal(paused.status, "active");
    assert.deepEqual(s.sent, []);
    assert.equal(s.counters.router, 1);
  } finally {
    p.dispose();
  }
});

test("plan mode and a busy session are still refused before any delivery", async () => {
  const p = project([".saipen"]);
  try {
    const plan = subject(p.root, { plan: true });
    assert.equal(
      await refusal(admitRecognizedContinue(plan.host, plan.record, { inputId: "cmd-op-1", intent: operator(), operatorText: "cc" })),
      "guard.recognizedContinuePlanMode",
    );
    const busy = subject(p.root, { busy: true });
    assert.equal(
      await refusal(admitRecognizedContinue(busy.host, busy.record, { inputId: "cmd-op-1", intent: operator(), operatorText: "cc" })),
      "guard.recognizedContinueSessionBusy",
    );
    const raced = subject(p.root, { turnKind: "queued" });
    assert.equal(
      await refusal(admitRecognizedContinue(raced.host, raced.record, { inputId: "cmd-op-1", intent: operator(), operatorText: "cc" })),
      "guard.recognizedContinueSessionBusy",
    );
    assert.deepEqual([...plan.sent, ...busy.sent], []);
  } finally {
    p.dispose();
  }
});

test("without a .saipen store nothing changes: no goal is still refused", async () => {
  const p = project([]);
  try {
    const s = subject(p.root);
    assert.equal(await refusal(admitRecognizedContinue(s.host, s.record, { inputId: "cmd-op-1", intent: operator(), operatorText: "cc" })),
      "guard.recognizedContinueWithoutGoal");
    assert.deepEqual(s.sent, []);
  } finally {
    p.dispose();
  }
});

test("a file named .saipen and a stray .saipen0 directory are not stores", () => {
  const p = project([]);
  try {
    writeFileSync(join(p.root, ".saipen"), "");
    mkdirSync(join(p.root, ".saipen0"), { recursive: true });
    assert.equal(hasSaipen0Store(p.root), false);
    assert.equal(hasSaipen0Store(""), false);
  } finally {
    p.dispose();
  }
});

test("SAIPEN switched off for the session: refused as before", async () => {
  const p = project([".saipen"]);
  try {
    const s = subject(p.root, { saipenEnabled: false });
    assert.equal(await refusal(admitRecognizedContinue(s.host, s.record, { inputId: "cmd-op-1", intent: operator(), operatorText: "cc" })),
      "guard.recognizedContinueWithoutGoal");
  } finally {
    p.dispose();
  }
});

test("an automatic continuation never gets the operator's pass-through", async () => {
  const p = project([".saipen"]);
  try {
    const s = subject(p.root);
    await refusal(admitRecognizedContinue(s.host, s.record, { inputId: "cmd-auto-1", intent: automatic("s-1") }));
    assert.deepEqual(s.sent, []);
  } finally {
    p.dispose();
  }
});

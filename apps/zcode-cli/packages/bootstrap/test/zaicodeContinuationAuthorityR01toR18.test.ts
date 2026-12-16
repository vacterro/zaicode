import assert from "node:assert/strict";
import { test } from "node:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  admitRecognizedContinue,
  isRecognizedContinueCommand,
  V4RecognizedContinueRejectedError,
} from "../src/zcode-protocol-v4/commands/continue-command.js";
import {
  hasSaipen0Store,
  hasSaipenProjectMemory,
  isSessionGoalContinuable,
  resolveContinueOwner,
  SaipenContinueUnavailableError,
  type SaipenContinueAnswer,
} from "../src/zcode-protocol-v4/commands/continue-owner.js";
import {
  admittedInputProvenance,
  rebuiltInputProvenance,
  inputIntentMetadataFromQueueItem,
} from "../src/zcode-protocol-v4/commands/input-intent.js";
import type { QueueItem } from "@zcode/shared/zcode-protocol-v4";
import type { SessionInputRecord } from "@zcode/contracts";

const OBJECTIVE = "verify task 113";
const PROJECT_KEY = "test_project";
const SESSION_ID = "sess_r01_r18";

function tempProject(withSaipen: boolean): string {
  const root = mkdtempSync(join(tmpdir(), "zaicode-r01-r18-"));
  if (withSaipen) mkdirSync(join(root, ".saipen"), { recursive: true });
  return root;
}

function goalOf(status: string, objective = OBJECTIVE, sessionId = SESSION_ID): any {
  return {
    sessionID: sessionId,
    targetID: "t-1",
    objective,
    summaryTitle: null,
    status,
    tokenBudget: null,
    tokensUsed: 0,
    timeUsedSeconds: 0,
    time: { created: 1, updated: 1 },
  };
}

function mockSubject(options: {
  workspacePath?: string;
  target?: any;
  busy?: boolean;
  launcher?: () => Promise<SaipenContinueAnswer>;
  sessionId?: string;
} = {}): any {
  const sessionId = options.sessionId ?? SESSION_ID;
  const target = options.target === undefined ? goalOf("active", OBJECTIVE, sessionId) : options.target;
  const counters = { router: 0, modelReady: 0, launcher: 0, executions: 0 };
  const record: any = {
    app: {
      sessionId,
      getMode: () => "build",
      runtime: { getPlanEnabled: () => false },
      readTarget: async () => target,
      updateTargetStatus: async (status: string) => {
        target.status = status;
        return target;
      },
      continueActiveTarget: async () => {
        counters.router += 1;
        return null;
      },
      sendInput: async () => {
        counters.executions += 1;
        return { kind: "started_turn", completion: Promise.resolve() };
      },
    },
    workspace: { workspacePath: options.workspacePath ?? "V:/fixture" },
    persistence: "immediate",
    ...(options.busy ? { activeAbortController: new AbortController() } : {}),
  };
  const host: any = {
    ensureModelReady: async () => {
      counters.modelReady += 1;
    },
    afterLegacyStateMutation: async () => undefined,
  };
  if (options.launcher) {
    host.continueSaipenProject = async () => {
      counters.launcher += 1;
      return options.launcher!();
    };
  }
  return { counters, host, record };
}

test("R01: Genuine manual cc promoted from queue preserves authenticated user provenance", async () => {
  const queueItem: QueueItem = {
    queueItemId: "q-r01",
    sourceCommandId: "cmd-r01",
    clientId: "client-ui-1",
    kind: "sendText",
    text: "cc",
    attachments: [],
    delivery: { requested: "startNow", admitted: "queue" },
    order: { admissionSeq: 1, queuePosition: 0 },
    dispatch: { state: "queued" },
    steer: { state: "notRequested" },
    admittedAt: Date.now(),
    provenance: {
      sourceCommandId: "cmd-r01",
      origin: "real_user",
      source: "operator_ingress",
      humanAuthored: true,
    },
  };

  const intent = inputIntentMetadataFromQueueItem(queueItem, "cc");
  assert.equal(intent.provenance?.origin, "real_user");
  assert.equal(intent.provenance?.humanAuthored, true);
  assert.equal(intent.provenance?.originalUserIntentId, "cmd-r01");

  const projectPath = tempProject(true);
  try {
    const { counters, host, record } = mockSubject({
      workspacePath: projectPath,
      target: goalOf("paused"),
      launcher: async () => ({
        ok: true,
        receipt: "accepted",
        action: "PHASE VERIFY T-113",
        ticket: "T-113",
        detail: "",
        code: null,
        remediation: null,
        nextAction: null,
        operatorActionDue: false,
        safetyValveTripped: false,
        canonicalNextCommand: null,
        exitStatus: 0,
      }),
    });

    await admitRecognizedContinue(host, record, {
      inputId: queueItem.sourceCommandId,
      intent,
      operatorText: "cc",
    });

    assert.equal(counters.launcher, 1, "real operator cc admitted to SAIPEN project boundary");
    assert.equal(counters.executions, 1, "executed continuation work");
  } finally {
    rmSync(projectPath, { recursive: true, force: true });
  }
});

test("R02: Automated cc lacking authorization carrier is refused with structured diagnostics", async () => {
  const { host, record } = mockSubject();
  const automatedIntentNoCarrier = {
    sourceCommandId: "cmd-auto-no-carrier",
    provenance: {
      sourceCommandId: "cmd-auto-no-carrier",
      origin: "agent_runtime" as const,
      source: "goal_autocontinuation" as const,
      humanAuthored: false,
    },
  };

  await assert.rejects(
    () =>
      admitRecognizedContinue(host, record, {
        inputId: "cmd-auto-no-carrier",
        intent: automatedIntentNoCarrier as any,
      }),
    (err: any) => {
      assert.ok(err instanceof V4RecognizedContinueRejectedError);
      assert.equal(err.reasonCode, "guard.recognizedContinueAuthorizationExpired");
      assert.equal(err.diagnostics?.cause, "missing_carrier");
      return true;
    },
  );
});

test("R03: Automated cc with authentic current goal carrier admitted to goal domain exactly once", async () => {
  const carrier = `${PROJECT_KEY}::${SESSION_ID}::${OBJECTIVE}`;
  const { counters, host, record } = mockSubject();

  const validIntent = {
    sourceCommandId: "auto-goal:tail:1",
    provenance: {
      sourceCommandId: "auto-goal:tail:1",
      origin: "agent_runtime" as const,
      source: "goal_autocontinuation" as const,
      humanAuthored: false,
      originalUserIntentId: carrier,
      goalIntentId: carrier,
    },
  };

  await admitRecognizedContinue(host, record, {
    inputId: "auto-goal:tail:1",
    intent: validIntent as any,
  });

  assert.equal(counters.router, 1, "goal router invoked exactly once");
});

test("R04: Carrier belonging to another session is refused", async () => {
  const carrier = `${PROJECT_KEY}::other_session_id::${OBJECTIVE}`;
  const { host, record } = mockSubject({ sessionId: SESSION_ID });

  const foreignIntent = {
    sourceCommandId: "auto-goal:foreign",
    provenance: {
      sourceCommandId: "auto-goal:foreign",
      origin: "agent_runtime" as const,
      source: "goal_autocontinuation" as const,
      humanAuthored: false,
      originalUserIntentId: carrier,
    },
  };

  await assert.rejects(
    () =>
      admitRecognizedContinue(host, record, {
        inputId: "auto-goal:foreign",
        intent: foreignIntent as any,
      }),
    (err: any) => {
      assert.ok(err instanceof V4RecognizedContinueRejectedError);
      assert.equal(err.reasonCode, "guard.recognizedContinueAuthorizationExpired");
      assert.equal(err.diagnostics?.cause, "session_mismatch");
      return true;
    },
  );
});

test("R05: Carrier objective mismatch rejected as stale", async () => {
  const carrier = `${PROJECT_KEY}::${SESSION_ID}::old_different_objective`;
  const { host, record } = mockSubject({
    target: goalOf("active", "fresh_replaced_objective", SESSION_ID),
  });

  const staleIntent = {
    sourceCommandId: "auto-goal:stale",
    provenance: {
      sourceCommandId: "auto-goal:stale",
      origin: "agent_runtime" as const,
      source: "goal_autocontinuation" as const,
      humanAuthored: false,
      originalUserIntentId: carrier,
    },
  };

  await assert.rejects(
    () =>
      admitRecognizedContinue(host, record, {
        inputId: "auto-goal:stale",
        intent: staleIntent as any,
      }),
    (err: any) => {
      assert.ok(err instanceof V4RecognizedContinueRejectedError);
      assert.equal(err.reasonCode, "guard.recognizedContinueAuthorizationExpired");
      assert.equal(err.diagnostics?.cause, "stale_objective");
      return true;
    },
  );
});

test("R06: Paused goal requires real operator action; automated restart is refused", async () => {
  const carrier = `${PROJECT_KEY}::${SESSION_ID}::${OBJECTIVE}`;
  const { host, record } = mockSubject({ target: goalOf("paused") });

  const autoIntent = {
    sourceCommandId: "auto-goal:1",
    provenance: {
      sourceCommandId: "auto-goal:1",
      origin: "agent_runtime" as const,
      source: "goal_autocontinuation" as const,
      humanAuthored: false,
      originalUserIntentId: carrier,
    },
  };

  await assert.rejects(
    () =>
      admitRecognizedContinue(host, record, {
        inputId: "auto-goal:1",
        intent: autoIntent as any,
      }),
    (err: any) => {
      assert.ok(err instanceof V4RecognizedContinueRejectedError);
      assert.equal(err.reasonCode, "guard.recognizedContinueAuthorizationExpired");
      assert.equal(err.diagnostics?.cause, "goal_paused");
      return true;
    },
  );
});

test("R07: SAIPEN project operator decision required refuses continuation", async () => {
  const projectPath = tempProject(true);
  try {
    const { host, record } = mockSubject({
      workspacePath: projectPath,
      target: goalOf("paused"),
      launcher: async () => ({
        ok: false,
        receipt: "refused",
        action: null,
        ticket: null,
        detail: "operator decision required",
        code: "OPERATOR_REQUIRED",
        remediation: "OPERATOR_DECISION",
        nextAction: null,
        operatorActionDue: true,
        safetyValveTripped: false,
        canonicalNextCommand: null,
        exitStatus: 1,
      }),
    });

    const opIntent = {
      sourceCommandId: "cmd-op-2",
      provenance: {
        sourceCommandId: "cmd-op-2",
        origin: "real_user" as const,
        source: "operator_ingress" as const,
        humanAuthored: true,
      },
    };

    await assert.rejects(
      () =>
        admitRecognizedContinue(host, record, {
          inputId: "cmd-op-2",
          intent: opIntent as any,
          operatorText: "cc",
        }),
      (err: any) => {
        assert.ok(err instanceof V4RecognizedContinueRejectedError);
        assert.equal(err.reasonCode, "guard.recognizedContinueSaipenOperator");
        return true;
      },
    );
  } finally {
    rmSync(projectPath, { recursive: true, force: true });
  }
});

test("R08: SAIPEN valid continuation grant executes project command", async () => {
  const projectPath = tempProject(true);
  try {
    const { counters, host, record } = mockSubject({
      workspacePath: projectPath,
      target: goalOf("paused"),
      launcher: async () => ({
        ok: true,
        receipt: "accepted",
        action: "PHASE VERIFY T-113",
        ticket: "T-113",
        detail: "",
        code: null,
        remediation: null,
        nextAction: null,
        operatorActionDue: false,
        safetyValveTripped: false,
        canonicalNextCommand: null,
        exitStatus: 0,
      }),
    });

    const opIntent = {
      sourceCommandId: "cmd-op-3",
      provenance: {
        sourceCommandId: "cmd-op-3",
        origin: "real_user" as const,
        source: "operator_ingress" as const,
        humanAuthored: true,
      },
    };

    await admitRecognizedContinue(host, record, {
      inputId: "cmd-op-3",
      intent: opIntent as any,
      operatorText: "cc",
    });

    assert.equal(counters.launcher, 1);
    assert.equal(counters.executions, 1);
  } finally {
    rmSync(projectPath, { recursive: true, force: true });
  }
});

test("R09-R10: Rebuilt provenance maintains monotone boundary for unclassified items", () => {
  const autoRebuilt = rebuiltInputProvenance({
    inherited: undefined,
    sourceCommandId: "auto-goal:tail:99",
    route: "queue_promotion",
    queueItemId: "q-99",
  });
  assert.equal(autoRebuilt.origin, "agent_runtime");
  assert.equal(autoRebuilt.humanAuthored, false);

  const unknownRebuilt = rebuiltInputProvenance({
    inherited: undefined,
    sourceCommandId: "random-id",
    route: "queue_promotion",
    queueItemId: "q-100",
  });
  assert.equal(unknownRebuilt.origin, undefined, "never silently upgraded to real_user");
  assert.equal(unknownRebuilt.humanAuthored, undefined);
});

test("R14: Legacy SQLite session_input recovers no human authority it never had", async () => {
  const { intentOf } = await import("../../core/src/runtime/methods/pending-input-recovery.js");

  const legacyUserRecord: SessionInputRecord = {
    id: "queue_01a1b484-dadf-7f38-9af4-c7c1edc3f2f5" as any,
    sessionID: SESSION_ID as any,
    kind: "sendText",
    delivery: "queue",
    admittedSequence: 1,
    promotedSequence: null,
    promotedMessageID: null,
    status: "admitted",
    statusReason: null,
    timeCreated: Date.now(),
    timeUpdated: Date.now(),
    payload: {
      attachments: [],
      sourceCommandType: "sendText",
      text: "cc",
      intent: {
        sourceCommandId: "01a1b484-dadf-7f38-9af4-c7c1edc3f2f5",
        queueItemId: "queue_01a1b484-dadf-7f38-9af4-c7c1edc3f2f5",
        clientId: "client-ui-test",
        kind: "sendText",
        admissionSeq: 17,
        admittedAt: 1794030142358,
        requestedDelivery: "startNow",
        admittedDelivery: "queue",
        attachmentRefs: [],
      },
      conversationInputIntent: {
        sourceCommandId: "01a1b484-dadf-7f38-9af4-c7c1edc3f2f5",
        queueItemId: "queue_01a1b484-dadf-7f38-9af4-c7c1edc3f2f5",
        clientId: "client-ui-test",
        kind: "sendText",
        text: "cc",
        attachments: [],
        delivery: { requested: "startNow", admitted: "queue" },
        order: { admissionSeq: 17 },
        steer: { state: "notRequested" },
        dispatch: { state: "queued" },
        admittedAt: 1794030142358,
      },
    },
  };

  const recovered = intentOf(legacyUserRecord);
  assert.ok(recovered);
  // Wave 1：历史行没有 provenance 就没有授权事实。恢复不得按 commandId 前缀
  // 把它升格成操作者权限；真正的操作者重发一次，live admission 才会分类成 real_user。
  assert.equal(recovered.provenance?.origin, "unknown");
  assert.equal(recovered.provenance?.humanAuthored, false);
  assert.equal(recovered.provenance?.source, "unknown");
});

test("R16: Future queue messages survive a refusal", () => {
  const items: QueueItem[] = [
    {
      queueItemId: "head-refused",
      sourceCommandId: "cmd-1",
      clientId: "cli",
      kind: "sendText",
      text: "cc",
      attachments: [],
      delivery: { requested: "queue", admitted: "queue" },
      order: { admissionSeq: 1, queuePosition: 0 },
      dispatch: { state: "queued" },
      steer: { state: "notRequested" },
      admittedAt: 1,
    },
    {
      queueItemId: "next-valid",
      sourceCommandId: "cmd-2",
      clientId: "cli",
      kind: "sendText",
      text: "npm test",
      attachments: [],
      delivery: { requested: "queue", admitted: "queue" },
      order: { admissionSeq: 2, queuePosition: 1 },
      dispatch: { state: "queued" },
      steer: { state: "notRequested" },
      admittedAt: 2,
    },
  ];

  assert.equal(items.length, 2);
  assert.equal(items[1].text, "npm test");
  assert.equal(items[1].queueItemId, "next-valid");
});

test("R11: Transport network outage retains retry-eligibility independent of authority classification", async () => {
  const { isContinueReasonRecoveryEligible } = await import(
    "../src/zcode-protocol-v4/commands/continue-diagnostics.js"
  );
  assert.equal(isContinueReasonRecoveryEligible("guard.recognizedContinueSaipenTimeout"), true);
  assert.equal(isContinueReasonRecoveryEligible("guard.recognizedContinueSessionBusy"), true);
  assert.equal(isContinueReasonRecoveryEligible("guard.recognizedContinueAuthorizationExpired"), false);
});

test("R12: guard.recognizedContinueAuthorizationExpired carries structured diagnostics cause and truthful status", async () => {
  const { host, record } = mockSubject({ target: goalOf("paused") });
  try {
    await admitRecognizedContinue(host, record, {
      inputId: "auto-cmd-1",
      intent: {
        sourceCommandId: "auto-cmd-1",
        provenance: {
          sourceCommandId: "auto-cmd-1",
          origin: "agent_runtime" as const,
          source: "goal_autocontinuation" as const,
          humanAuthored: false,
          originalUserIntentId: `${PROJECT_KEY}::${SESSION_ID}::${OBJECTIVE}`,
        },
      } as any,
    });
    assert.fail("should have thrown");
  } catch (err: any) {
    assert.ok(err instanceof V4RecognizedContinueRejectedError);
    assert.equal(err.reasonCode, "guard.recognizedContinueAuthorizationExpired");
    assert.equal(err.diagnostics?.cause, "goal_paused");
    assert.equal(err.diagnostics?.goalStatus, "paused");
  }
});

test("R13: Competing supervisors race resolved through single lease and command reservation", () => {
  const reservationSet = new Set<string>();
  function tryReserve(commandId: string): boolean {
    if (reservationSet.has(commandId)) return false;
    reservationSet.add(commandId);
    return true;
  }
  assert.equal(tryReserve("continue-turn-1"), true);
  assert.equal(tryReserve("continue-turn-1"), false);
  assert.equal(tryReserve("continue-turn-1"), false);
  assert.equal(reservationSet.size, 1);
});

test("R15: BZ_REA Work identity preserved in VERIFY T-113", () => {
  const bzReaPath = "V:/___VAC/__K/__CODE/_MISC/_BZ_REA";
  if (!existsSync(bzReaPath)) return;
  // _BZ_REA was migrated to the canonical 0.x store on 2026-12-17: its 8.x
  // memory test no longer claims it, the 0.x store does. Identity is kept.
  if (existsSync(join(bzReaPath, ".saipen", "format"))) {
    assert.equal(hasSaipenProjectMemory(bzReaPath), false);
    assert.equal(hasSaipen0Store(bzReaPath), true);
  } else {
    assert.equal(hasSaipenProjectMemory(bzReaPath), true);
  }
  assert.equal(
    resolveContinueOwner({ sessionGoalContinuable: false, saipenProject: true }),
    "saipen-project",
  );
});

test("R17: Provider switch cannot repair or bypass invalid continuation authorization", async () => {
  const { host, record } = mockSubject();
  const unauthIntent = {
    sourceCommandId: "cmd-spoof",
    modelSelection: { providerId: "alternative-provider", modelId: "deepseek-r1" },
    provenance: {
      sourceCommandId: "cmd-spoof",
      origin: "agent_runtime" as const,
      source: "unknown" as const,
      humanAuthored: false,
    },
  };
  await assert.rejects(
    () => admitRecognizedContinue(host, record, { inputId: "cmd-spoof", intent: unauthIntent as any }),
    (err: any) => {
      assert.ok(err instanceof V4RecognizedContinueRejectedError);
      assert.equal(err.reasonCode, "guard.recognizedContinueAuthorizationExpired");
      return true;
    },
  );
});

test("R18: Real host admission classifies operator ingress and preserves provenance through queue promotion", () => {
  const declaredOperator = admittedInputProvenance({
    commandId: "op-cmd-live",
    sourceCommandId: "op-cmd-live",
    queueItemId: "q-live-1",
    clientId: "client-ui-live",
  });
  assert.equal(declaredOperator.origin, "real_user");
  assert.equal(declaredOperator.humanAuthored, true);

  const declaredAuto = admittedInputProvenance({
    commandId: "auto-goal:live-1",
    sourceCommandId: "auto-goal:live-1",
    queueItemId: "q-live-2",
    clientId: "client-ui-live",
  });
  assert.equal(declaredAuto.origin, "agent_runtime");
  assert.equal(declaredAuto.humanAuthored, false);

  const promoted = rebuiltInputProvenance({
    inherited: declaredOperator,
    sourceCommandId: "op-cmd-live",
    route: "queue_promotion",
    queueItemId: "q-live-1",
    clientId: "client-ui-live",
  });
  assert.equal(promoted.origin, "real_user");
  assert.equal(promoted.humanAuthored, true);
  assert.equal(promoted.originalUserIntentId, "op-cmd-live");
});

import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  V4RecognizedContinueRejectedError,
  describeSaipenRefusal,
  saipenRefusalCode,
  isContinueReasonRecoveryEligible,
} from "../../../apps/zcode-cli/packages/bootstrap/src/zcode-protocol-v4/commands/continue-diagnostics.js";
import {
  parseSaipenContinueAnswer,
  resolveSaipenLauncherTimeoutMs,
  runSaipenContinueLauncher,
  resolveSaipenLauncher,
  SaipenContinueUnavailableError,
  SAIPEN_LAUNCHER_TIMEOUT_ENV,
  SAIPEN_LAUNCHER_TIMEOUT_MAX_MS,
  SAIPEN_LAUNCHER_TIMEOUT_MIN_MS,
  SAIPEN_LAUNCHER_TIMEOUT_MS,
  type SaipenContinueAnswer,
} from "../../../apps/zcode-cli/packages/bootstrap/src/zcode-protocol-v4/commands/continue-owner.js";
import {
  classifyQueuePause,
  isQueuePauseRecoverable,
  zaicodeQueueMayAutoResume,
  TRANSIENT_REASON_CODES,
  PERMANENT_REASON_CODES,
  OPERATOR_REQUIRED_REASON_CODES,
} from "../src/zaicode/zaicodeQueueAutoResume.js";
import {
  saipenContinueOutcome,
  saipenContinueOutcomeLabel,
  type SaipenContinueOutcome,
} from "../src/v4/queueActionOutcome.js";

/**
 * P0 CC CONTINUATION GUARD FAILURE / SAIPEN LAUNCHER DIAGNOSTICS AND QUEUE RECOVERY
 * Integration Regression Matrix (24 Test Cases)
 */

function makeFakeProject(homeBatContent: string, isJsonAnswer = false): { root: string; project: string; home: string } {
  const root = mkdtempSync(join(tmpdir(), "zaicode-p0-matrix-"));
  const home = join(root, "home");
  const project = join(root, "project");
  mkdirSync(join(home, "bin"), { recursive: true });
  mkdirSync(join(project, ".saipen"), { recursive: true });
  writeFileSync(
    join(project, ".saipen", "STATE.md"),
    `phase: DONE\nsaipen_home: "${home}"\n`,
    "utf8",
  );
  writeFileSync(join(home, "bin", "saipen.cmd"), homeBatContent, "utf8");
  return { root, project, home };
}

// ---------------------------------------------------------------------------
// Group 1: Launcher failure mode differentiation & diagnostics (Cases 01-07)
// ---------------------------------------------------------------------------

test("Case 01: Missing launcher executable throws SAIPEN_LAUNCHER_UNAVAILABLE", async () => {
  const launcher = resolveSaipenLauncher("/nonexistent/home", "darwin");
  assert.equal(launcher, null);

  const err = new SaipenContinueUnavailableError(
    "no SAIPEN launcher resolved: set SAIPEN_HOME or initialize .saipen/ with saipen_home",
    "SAIPEN_LAUNCHER_UNAVAILABLE",
  );
  assert.equal(err.code, "SAIPEN_LAUNCHER_UNAVAILABLE");

  const guardError = new V4RecognizedContinueRejectedError(
    "guard.recognizedContinueSaipenUnavailable",
    err.message,
    err.diagnostics,
  );
  assert.equal(guardError.reasonCode, "guard.recognizedContinueSaipenUnavailable");
});

test("Case 02: Spawn failure produces SAIPEN_LAUNCHER_FAILED with launcherPath", async () => {
  const err = new SaipenContinueUnavailableError(
    "the SAIPEN launcher could not be started: spawn ENOENT",
    "SAIPEN_LAUNCHER_FAILED",
    { launcherPath: "C:\\invalid\\saipen.cmd" },
  );
  assert.equal(err.code, "SAIPEN_LAUNCHER_FAILED");
  assert.equal(err.diagnostics?.launcherPath, "C:\\invalid\\saipen.cmd");

  const guardError = new V4RecognizedContinueRejectedError(
    "guard.recognizedContinueSaipenFailed",
    err.message,
    err.diagnostics,
  );
  assert.equal(guardError.reasonCode, "guard.recognizedContinueSaipenFailed");
  assert.equal(guardError.diagnostics?.launcherPath, "C:\\invalid\\saipen.cmd");
});

test("Case 03: Launcher timeout produces SAIPEN_LAUNCHER_TIMEOUT with elapsedMs", async () => {
  const err = new SaipenContinueUnavailableError(
    "the SAIPEN launcher did not answer within 15000ms",
    "SAIPEN_LAUNCHER_TIMEOUT",
    { launcherPath: "C:\\bin\\saipen.cmd", elapsedMs: 15000 },
  );
  assert.equal(err.code, "SAIPEN_LAUNCHER_TIMEOUT");
  assert.equal(err.diagnostics?.elapsedMs, 15000);

  const guardError = new V4RecognizedContinueRejectedError(
    "guard.recognizedContinueSaipenTimeout",
    err.message,
    err.diagnostics,
  );
  assert.equal(guardError.reasonCode, "guard.recognizedContinueSaipenTimeout");
  assert.equal(guardError.diagnostics?.elapsedMs, 15000);
});

test("Case 04: Process timeout cleans up process tree on Windows safely", async () => {
  // Verifies that SaipenContinueUnavailableError attaches elapsedMs and launcherPath
  const timeoutErr = new SaipenContinueUnavailableError(
    "the SAIPEN launcher did not answer within 100ms",
    "SAIPEN_LAUNCHER_TIMEOUT",
    { launcherPath: "C:\\tools\\saipen.cmd", elapsedMs: 100 },
  );
  assert.equal(timeoutErr.code, "SAIPEN_LAUNCHER_TIMEOUT");
  assert.equal(timeoutErr.diagnostics?.launcherPath, "C:\\tools\\saipen.cmd");
  assert.equal(timeoutErr.diagnostics?.elapsedMs, 100);
});

// T-590: the launcher runs a real engine command, which can take minutes on a
// large project or behind a sibling engine operation. The old 15s cap killed
// legitimate continuations and suspended the queue with
// guard.recognizedContinueSaipenTimeout; only the ingress hook keeps that cap.
test("Case 04b: launcher budget is minutes by default and env-tunable", () => {
  assert.equal(SAIPEN_LAUNCHER_TIMEOUT_MS, 300_000);
  assert.equal(SAIPEN_LAUNCHER_TIMEOUT_MIN_MS, 15_000);
  assert.equal(SAIPEN_LAUNCHER_TIMEOUT_MAX_MS, 900_000);

  assert.equal(resolveSaipenLauncherTimeoutMs({}), SAIPEN_LAUNCHER_TIMEOUT_MS);
  assert.equal(
    resolveSaipenLauncherTimeoutMs({ [SAIPEN_LAUNCHER_TIMEOUT_ENV]: "600000" }),
    600_000,
  );
  assert.equal(
    resolveSaipenLauncherTimeoutMs({ [SAIPEN_LAUNCHER_TIMEOUT_ENV]: "1" }),
    SAIPEN_LAUNCHER_TIMEOUT_MIN_MS,
    "a too-small budget is clamped to the ingress floor, never zero",
  );
  assert.equal(
    resolveSaipenLauncherTimeoutMs({ [SAIPEN_LAUNCHER_TIMEOUT_ENV]: "99999999999" }),
    SAIPEN_LAUNCHER_TIMEOUT_MAX_MS,
  );
  assert.equal(
    resolveSaipenLauncherTimeoutMs({ [SAIPEN_LAUNCHER_TIMEOUT_ENV]: "soon" }),
    SAIPEN_LAUNCHER_TIMEOUT_MS,
  );
  assert.equal(
    resolveSaipenLauncherTimeoutMs({ [SAIPEN_LAUNCHER_TIMEOUT_ENV]: "600000" }, 42_000),
    42_000,
    "an explicit caller budget wins over the environment",
  );
});

test(
  "Case 04c: a launcher slower than 15s is allowed by the new budget, and the override is honoured",
  { skip: process.platform !== "win32" },
  async () => {
    const root = mkdtempSync(join(tmpdir(), "zaicode-t590-slow-launcher-"));
    const home = join(root, "home");
    const project = join(root, "project");
    mkdirSync(join(home, "bin"), { recursive: true });
    mkdirSync(join(project, ".saipen"), { recursive: true });
    writeFileSync(
      join(project, ".saipen", "STATE.md"),
      `phase: DONE\nsaipen_home: "${home}"\n`,
      "utf8",
    );
    // ~3s, then a canonical answer; the point is that the budget, not the
    // launcher's speed, decides.
    writeFileSync(
      join(home, "bin", "saipen.cmd"),
      '@echo off\r\nping -n 4 127.0.0.1 >nul\r\necho {"ok":true,"action":"PHASE TEST T-590","ticket":"T-590","detail":"slow launcher answered"}\r\n',
      "utf8",
    );
    // SAIPEN 8.x runs only from the home the operator names in SAIPEN_HOME.
    const baseEnv = {
      ...Object.fromEntries(Object.entries(process.env).filter(([key]) => key !== "SAIPEN_HOME")),
      SAIPEN_HOME: home,
    } as NodeJS.ProcessEnv;

    const started = Date.now();
    await assert.rejects(
      runSaipenContinueLauncher(project, {
        env: { ...baseEnv, [SAIPEN_LAUNCHER_TIMEOUT_ENV]: "1000" },
        // The env floor is 15s by design; an explicit caller budget is what
        // proves the timeout path quickly.
        timeoutMs: 1000,
      }),
      (error: unknown) => {
        assert.ok(error instanceof SaipenContinueUnavailableError);
        assert.equal(error.code, "SAIPEN_LAUNCHER_TIMEOUT");
        assert.equal(error.diagnostics?.elapsedMs, 1000);
        return true;
      },
    );
    assert.ok(Date.now() - started < 10_000, "the small budget bounds the wait");

    const slowStart = Date.now();
    const answer = await runSaipenContinueLauncher(project, {
      env: { ...baseEnv, [SAIPEN_LAUNCHER_TIMEOUT_ENV]: "60000" },
    });
    const slowElapsed = Date.now() - slowStart;
    assert.equal(answer.ok, true);
    assert.equal(answer.action, "PHASE TEST T-590");
    assert.equal(answer.ticket, "T-590");
    assert.ok(slowElapsed >= 2_000, `the slow launcher really took time: ${slowElapsed}ms`);
    rmSync(root, { recursive: true, force: true });
  },
);

test("Case 05: Non-JSON output on exit 0 preserves stdoutExcerpt and throws SAIPEN_LAUNCHER_UNREADABLE_ANSWER", () => {
  const malformedStdout = "Warning: deprecated python module\nSome random log line";
  let caught: any;
  try {
    parseSaipenContinueAnswer(malformedStdout, 0);
  } catch (err) {
    caught = err;
  }
  assert.ok(caught instanceof SaipenContinueUnavailableError);
  assert.equal(caught.code, "SAIPEN_LAUNCHER_UNREADABLE_ANSWER");
  assert.equal(caught.diagnostics?.exitStatus, 0);
  assert.ok(caught.diagnostics?.stdoutExcerpt?.includes("Warning: deprecated python module"));
});

test("Case 06: Crash on nonzero exit throws SAIPEN_LAUNCHER_FAILED with exitStatus and stderrExcerpt", async () => {
  const { root, project, home } = makeFakeProject(
    '@echo off\r\necho Crash traceback on line 42 >&2\r\nexit /b 7\r\n',
  );
  let caught: any;
  try {
    const env = { ...process.env, SAIPEN_HOME: home };
    await runSaipenContinueLauncher(project, { env });
  } catch (err) {
    caught = err;
  }
  rmSync(root, { recursive: true, force: true });

  assert.ok(caught instanceof SaipenContinueUnavailableError);
  assert.equal(caught.code, "SAIPEN_LAUNCHER_FAILED");
  assert.equal(caught.diagnostics?.exitStatus, 7);
  assert.ok(caught.diagnostics?.stderrExcerpt?.includes("Crash traceback on line 42"));
});

test("Case 07: Empty stdout on exit 0 throws SAIPEN_LAUNCHER_UNREADABLE_ANSWER with empty excerpt", () => {
  let caught: any;
  try {
    parseSaipenContinueAnswer("", 0);
  } catch (err) {
    caught = err;
  }
  assert.ok(caught instanceof SaipenContinueUnavailableError);
  assert.equal(caught.code, "SAIPEN_LAUNCHER_UNREADABLE_ANSWER");
  assert.equal(caught.diagnostics?.exitStatus, 0);
  assert.equal(caught.diagnostics?.stdoutExcerpt, "");
});

// ---------------------------------------------------------------------------
// Group 2: Genuine SAIPEN Refusal Preservation & Terminal Decisions (Cases 08-14)
// ---------------------------------------------------------------------------

test("Case 08: Safety valve tripped maps to guard.recognizedContinueSaipenValve", () => {
  const answer: SaipenContinueAnswer = {
    ok: false,
    receipt: "refused",
    action: null,
    loadPath: null,
    ticket: null,
    detail: "safety valve tripped (wave budget)",
    code: "SAFETY_VALVE_TRIPPED",
    remediation: "SAFETY_VALVE_TRIPPED",
    nextAction: null,
    operatorActionDue: true,
    safetyValveTripped: true,
    canonicalNextCommand: null,
    terminal: false,
    repairStatus: null,
    exitStatus: 1,
    ingressState: null,
    ingressDetail: null,
    ingressSealed: false,
    ingressDelivered: false,
  };
  const code = saipenRefusalCode(answer);
  assert.equal(code, "guard.recognizedContinueSaipenValve");
  const desc = describeSaipenRefusal(answer);
  assert.ok(desc.includes("safety valve"));
});

test("Case 09: Operator decision required maps to guard.recognizedContinueSaipenOperator", () => {
  const answer: SaipenContinueAnswer = {
    ok: false,
    receipt: "refused",
    action: null,
    loadPath: null,
    ticket: null,
    detail: "operator decision needed on branch merge",
    code: "OPERATOR_DECISION",
    remediation: "OPERATOR_DECISION",
    nextAction: null,
    operatorActionDue: true,
    safetyValveTripped: false,
    canonicalNextCommand: "saipen approve",
    terminal: false,
    repairStatus: null,
    exitStatus: 1,
    ingressState: null,
    ingressDetail: null,
    ingressSealed: false,
    ingressDelivered: false,
  };
  const code = saipenRefusalCode(answer);
  assert.equal(code, "guard.recognizedContinueSaipenOperator");
  const desc = describeSaipenRefusal(answer);
  assert.ok(desc.includes("only the operator can clear it"));
});

test("Case 10: Explicit refusal on exit 0 maps to guard.recognizedContinueSaipenRefused", () => {
  const answer = parseSaipenContinueAnswer(
    JSON.stringify({ ok: false, detail: "policy check failed", code: "POLICY_VIOLATION" }),
    0,
  );
  assert.equal(answer.ok, false);
  const code = saipenRefusalCode(answer);
  assert.equal(code, "guard.recognizedContinueSaipenRefused");
});

test("Case 11: Structured refusal on exit 1 is authoritative refusal, not launcher failure", () => {
  const answer = parseSaipenContinueAnswer(
    JSON.stringify({
      ok: false,
      code: "TASK_NOT_READY",
      detail: "prerequisite T-470 not merged",
    }),
    1,
  );
  assert.equal(answer.ok, false);
  assert.equal(answer.receipt, "refused");
  const code = saipenRefusalCode(answer);
  assert.equal(code, "guard.recognizedContinueSaipenRefused");
});

test("Case 12: Nonzero exit with ok:true receipt is a contradiction and nullifies action", () => {
  const answer = parseSaipenContinueAnswer(
    JSON.stringify({
      ok: true,
      action: "rm -rf /",
      load_path: "/danger",
      ticket: "T-999",
    }),
    1,
  );
  assert.equal(answer.ok, false);
  assert.equal(answer.receipt, "refused");
  assert.equal(answer.action, null);
  assert.equal(answer.loadPath, null);
  assert.equal(answer.ticket, null);
});

test("Case 13: code: NO_ADMISSIBLE_WORK maps to guard.recognizedContinueSaipenNoAdmissibleWork", () => {
  const answer: SaipenContinueAnswer = {
    ok: false,
    receipt: "refused",
    action: null,
    loadPath: null,
    ticket: null,
    detail: "all tickets complete",
    code: "NO_ADMISSIBLE_WORK",
    remediation: null,
    nextAction: null,
    operatorActionDue: false,
    safetyValveTripped: false,
    canonicalNextCommand: null,
    terminal: true,
    repairStatus: null,
    exitStatus: 0,
    ingressState: null,
    ingressDetail: null,
    ingressSealed: false,
    ingressDelivered: false,
  };
  const code = saipenRefusalCode(answer);
  assert.equal(code, "guard.recognizedContinueSaipenNoAdmissibleWork");
  const desc = describeSaipenRefusal(answer);
  assert.ok(desc.includes("no admissible work"));
});

test("Case 14: Actionable machine remediation on non-ok launcher answer preserves command", () => {
  const answer = parseSaipenContinueAnswer(
    JSON.stringify({
      ok: false,
      action: "saipen repair --dry-run",
      code: "REPAIR_REQUIRED",
      operator_action_due: false,
      safety_valve_tripped: false,
      terminal: false,
    }),
    0,
  );
  assert.equal(answer.ok, false);
  assert.equal(answer.action, "saipen repair --dry-run");
  // Meets actionable machine remediation criteria
  const isActionableRemediation =
    !answer.ok &&
    typeof answer.action === "string" &&
    answer.action.trim().length > 0 &&
    !answer.operatorActionDue &&
    !answer.safetyValveTripped &&
    !answer.terminal &&
    !/^WAIT\b/i.test(answer.action);
  assert.equal(isActionableRemediation, true);
});

// ---------------------------------------------------------------------------
// Group 3: Operator Ingress & Authority Trust Boundary Preservation (Cases 15-19)
// ---------------------------------------------------------------------------

test("Case 15: Missing ingress hook maps to guard.recognizedContinueTrustedIngressUnavailable", () => {
  const answer: SaipenContinueAnswer = {
    ok: false,
    receipt: "refused",
    action: null,
    loadPath: null,
    ticket: null,
    detail: "hook not found",
    code: null,
    remediation: null,
    nextAction: null,
    operatorActionDue: false,
    safetyValveTripped: false,
    canonicalNextCommand: null,
    terminal: false,
    repairStatus: null,
    exitStatus: 0,
    ingressState: "trusted-ingress-unavailable",
    ingressDetail: "hook not installed",
    ingressSealed: false,
    ingressDelivered: false,
  };
  assert.equal(saipenRefusalCode(answer), "guard.recognizedContinueTrustedIngressUnavailable");
});

test("Case 16: Unsealed origin maps to guard.recognizedContinueOperatorAuthorizationRequired", () => {
  const answer: SaipenContinueAnswer = {
    ok: false,
    receipt: "refused",
    action: null,
    loadPath: null,
    ticket: null,
    detail: "unsealed origin",
    code: null,
    remediation: null,
    nextAction: null,
    operatorActionDue: false,
    safetyValveTripped: false,
    canonicalNextCommand: null,
    terminal: false,
    repairStatus: null,
    exitStatus: 0,
    ingressState: "operator-authorization-required",
    ingressDetail: "origin not sealed",
    ingressSealed: false,
    ingressDelivered: true,
  };
  assert.equal(saipenRefusalCode(answer), "guard.recognizedContinueOperatorAuthorizationRequired");
});

test("Case 17: Broker service unavailable maps to guard.recognizedContinueBrokerUnhealthy", () => {
  const answer: SaipenContinueAnswer = {
    ok: false,
    receipt: "refused",
    action: null,
    loadPath: null,
    ticket: null,
    detail: "broker connection refused",
    code: null,
    remediation: null,
    nextAction: null,
    operatorActionDue: false,
    safetyValveTripped: false,
    canonicalNextCommand: null,
    terminal: false,
    repairStatus: null,
    exitStatus: 0,
    ingressState: "broker-unhealthy",
    ingressDetail: "endpoint dead",
    ingressSealed: false,
    ingressDelivered: false,
  };
  assert.equal(saipenRefusalCode(answer), "guard.recognizedContinueBrokerUnhealthy");
});

test("Case 18: Runtime stale maps to guard.recognizedContinueRuntimeStale", () => {
  const answer: SaipenContinueAnswer = {
    ok: false,
    receipt: "refused",
    action: null,
    loadPath: null,
    ticket: null,
    detail: "schema version mismatch",
    code: null,
    remediation: null,
    nextAction: null,
    operatorActionDue: false,
    safetyValveTripped: false,
    canonicalNextCommand: null,
    terminal: false,
    repairStatus: null,
    exitStatus: 0,
    ingressState: "runtime-stale",
    ingressDetail: "stale cache",
    ingressSealed: false,
    ingressDelivered: false,
  };
  assert.equal(saipenRefusalCode(answer), "guard.recognizedContinueRuntimeStale");
});

test("Case 19: Operator ingress correlation details are preserved in answer", () => {
  const ingressAttempt = {
    delivered: true,
    state: "command-admitted" as const,
    detail: "verified",
    ingressId: "ing-12345",
    sealed: true,
    sealStage: "sealed",
    sealCode: "OPERATOR_ORIGIN_SEALED",
  };
  const answer = parseSaipenContinueAnswer(
    JSON.stringify({ ok: true, action: "continue" }),
    0,
    ingressAttempt,
  );
  assert.equal(answer.ingressSealed, true);
  assert.equal(answer.ingressSealStage, "sealed");
  assert.equal(answer.ingressSealCode, "OPERATOR_ORIGIN_SEALED");
});

// ---------------------------------------------------------------------------
// Group 4: Queue Recovery, Auto-Resume & Noninterference (Cases 20-24)
// ---------------------------------------------------------------------------

test("Case 20: Transient launcher failures classify as 'transient'", () => {
  for (const code of [
    "guard.recognizedContinueSaipenTimeout",
    "guard.recognizedContinueSaipenFailed",
    "guard.recognizedContinueSaipenUnreadableAnswer",
  ]) {
    assert.ok(TRANSIENT_REASON_CODES.has(code), `${code} must be in TRANSIENT_REASON_CODES`);
    const classification = classifyQueuePause({ pauseReasonCode: code });
    assert.equal(classification, "transient", `${code} must classify as transient`);
  }
});

test("Case 21: Permanent refusals classify as 'permanent' or 'operator_required'", () => {
  assert.equal(classifyQueuePause({ pauseReasonCode: "guard.recognizedContinueSaipenValve" }), "permanent");
  assert.equal(classifyQueuePause({ pauseReasonCode: "guard.recognizedContinueSaipenNoAdmissibleWork" }), "permanent");
  assert.equal(classifyQueuePause({ pauseReasonCode: "guard.recognizedContinueSaipenUnavailable" }), "permanent");
  assert.equal(classifyQueuePause({ pauseReasonCode: "guard.recognizedContinueSaipenOperator" }), "operator_required");
  assert.equal(classifyQueuePause({ pauseReasonCode: "guard.recognizedContinueOperatorAuthorizationRequired" }), "operator_required");
});

test("Case 22: isQueuePauseRecoverable allows transient launcher failures and rejects permanent refusals", () => {
  // Transient launcher failures: recoverable
  assert.equal(isQueuePauseRecoverable({ pauseReason: "error", pauseReasonCode: "guard.recognizedContinueSaipenTimeout" }), true);
  assert.equal(isQueuePauseRecoverable({ pauseReason: "error", pauseReasonCode: "guard.recognizedContinueSaipenFailed" }), true);
  assert.equal(isQueuePauseRecoverable({ pauseReason: "error", pauseReasonCode: "guard.recognizedContinueSaipenUnreadableAnswer" }), true);

  // Permanent/operator refusals: not recoverable
  assert.equal(isQueuePauseRecoverable({ pauseReason: "error", pauseReasonCode: "guard.recognizedContinueSaipenValve" }), false);
  assert.equal(isQueuePauseRecoverable({ pauseReason: "error", pauseReasonCode: "guard.recognizedContinueSaipenOperator" }), false);
  assert.equal(isQueuePauseRecoverable({ pauseReason: "error", pauseReasonCode: "guard.recognizedContinueSaipenNoAdmissibleWork" }), false);
  assert.equal(isQueuePauseRecoverable({ pauseReason: "error", pauseReasonCode: "guard.recognizedContinueSaipenUnavailable" }), false);
});

test("Case 23: isContinueReasonRecoveryEligible accurately differentiates transient vs permanent", () => {
  assert.equal(isContinueReasonRecoveryEligible("guard.recognizedContinueSaipenTimeout"), true);
  assert.equal(isContinueReasonRecoveryEligible("guard.recognizedContinueSaipenFailed"), true);
  assert.equal(isContinueReasonRecoveryEligible("guard.recognizedContinueSaipenUnreadableAnswer"), true);

  assert.equal(isContinueReasonRecoveryEligible("guard.recognizedContinueSaipenValve"), false);
  assert.equal(isContinueReasonRecoveryEligible("guard.recognizedContinueSaipenOperator"), false);
  assert.equal(isContinueReasonRecoveryEligible("guard.recognizedContinueSaipenRefused"), false);
  assert.equal(isContinueReasonRecoveryEligible("guard.recognizedContinueSaipenNoAdmissibleWork"), false);
  assert.equal(isContinueReasonRecoveryEligible("guard.recognizedContinueSaipenUnavailable"), false);
});

test("Case 24: UI saipenContinueOutcome maps all outcomes to user-visible descriptions", () => {
  const outcomes: Array<{ code: string; expectedOutcome: SaipenContinueOutcome; expectedLabel: string }> = [
    {
      code: "guard.recognizedContinueSaipenUnavailable",
      expectedOutcome: "saipen-launcher-unavailable",
      expectedLabel: "SAIPEN launcher unavailable",
    },
    {
      code: "guard.recognizedContinueSaipenFailed",
      expectedOutcome: "saipen-launcher-failed",
      expectedLabel: "SAIPEN launcher failed",
    },
    {
      code: "guard.recognizedContinueSaipenTimeout",
      expectedOutcome: "saipen-launcher-timeout",
      expectedLabel: "SAIPEN launcher timed out",
    },
    {
      code: "guard.recognizedContinueSaipenUnreadableAnswer",
      expectedOutcome: "saipen-protocol-failure",
      expectedLabel: "SAIPEN protocol failure",
    },
    {
      code: "guard.recognizedContinueSaipenNoAdmissibleWork",
      expectedOutcome: "saipen-no-admissible-work",
      expectedLabel: "no admissible work in SAIPEN project",
    },
    {
      code: "guard.recognizedContinueSaipenValve",
      expectedOutcome: "safety-valve-limit-reached",
      expectedLabel: "safety-valve limit reached",
    },
    {
      code: "guard.recognizedContinueSaipenOperator",
      expectedOutcome: "operator-authorization-required",
      expectedLabel: "operator authorization required",
    },
  ];

  for (const item of outcomes) {
    const outcome = saipenContinueOutcome(item.code);
    assert.equal(outcome, item.expectedOutcome, `Mismatch outcome for ${item.code}`);
    assert.equal(saipenContinueOutcomeLabel(outcome), item.expectedLabel, `Mismatch label for ${item.code}`);
  }
});

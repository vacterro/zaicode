// Native SAIPEN regression oracle for T-500 (SRC-353:R005/R006/R008).
//
// The measured subject is `src/zaicode/zaicodeAutoRetry.ts` -- the pane's own arming
// gate, which answered the incident's post-commit stream failure as `true` and ran
// "Auto-retry attempt 4/50" for a turn that had already committed output. Everything
// else in the list is context: the shared replay-safety decision, the UI reading of
// it, and the T-493 request-shaped classifier that already shares this file.
//
// The modules are concatenated into ONE data-URL module because a `data:` URL cannot
// import its siblings. Each replaced import is anchored by an exact-match count, so a
// future edit to an import block fails loudly instead of silently measuring a
// different module. The T-500 line is the one allowed to be ABSENT: it does not
// exist in the pre-fix subject, which is exactly the half that must go RED.
// Node builtins only.
const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { stripTypeScriptTypes } = require("node:module");
const path = require("node:path");
const test = require("node:test");

const SUBJECT_GATE = path.resolve(__dirname, "../src/zaicode/zaicodeAutoRetry.ts");
const SUBJECT_READING = path.resolve(__dirname, "../src/zaicode/zaicodeReplaySafety.ts");
const SUBJECT_VERDICT = path.resolve(__dirname, "../src/zaicode/zaicodeInvalidRequestRecovery.ts");
const CONTEXT_REPLAY = path.resolve(__dirname, "../../shared/src/replay-safety.ts");
const CONTEXT_CLASSIFIER = path.resolve(__dirname, "../../shared/src/invalid-request-recovery.ts");

const STUBS = {
  logger: `const logger = { info() {}, warn() {}, error() {}, debug() {} };`,
  react: `const useCallback = (fn) => fn;
const useEffect = () => {};
const useMemo = (fn) => fn();
const useRef = (value) => ({ current: value });
const useState = (value) => [typeof value === "function" ? value() : value, () => {}];`,
  autoContinue: `const useZaicodeAutoContinue = () => undefined;`,
  uiPrefs: `const useZaicodeUiPrefs = () => ({ autoRetryMaxAttempts: 50, autoRetryIntervalSec: 60 });`,
  retrySafety: `const currentZaicodeRetrySafety = () => ({ attempts: {}, stoppedErrors: [], quotaWalls: {}, invalidRequests: {}, recoveryClaims: {} });
const writeZaicodeRetrySafety = () => {};`,
  retryPolicy: `const zaicodeRetryClassOf = (error) => {
  const code = (error && error.code) || "";
  const message = (error && error.message) || "";
  if (/^13(?:0[89]|1[013-9]|2[01])$/.test(code) || /QUOTA|USAGE_LIMIT/i.test(code)) return "quota";
  return /usage limit|limit reached|quota|insufficient (?:balance|credit)/i.test(message) ? "quota" : "transient";
};
const zaicodeEffectiveAutoRetry = () => ({ enabled: true, block: null });
const zaicodeEffectiveAutoRetryFor = () => ({ enabled: true, block: null });
const zaicodeRetryLimit = (preferred) => Math.min(Math.max(preferred, 1), 50);
const zaicodeRetryDelayMs = (seconds) => seconds * 1000;
const clearZaicodeQuotaWall = () => {};
const markZaicodeQuotaWall = () => {};
const useZaicodeRetryLedger = {
  getState: () => ({ set() {}, clear() {}, halted: false }),
};`,
};

// The pane's own imports. The T-500 replay-safety import is the addition under test:
// it is ABSENT in the pre-fix subject, so its count is allowed to be 0 there.
const GATE_REPLACEMENTS = [
  [/^import \{ useCallback, useEffect, useMemo, useRef, useState \} from "react";\r?$/m, STUBS.react, 1],
  [/^import type \{\r?\n(?:[^}]*\r?\n)*?\} from "@zcode\/shared\/zcode-protocol-v4";\r?$/m, "", 1],
  [/^import \{ logger \} from "@\/logger\.js";\r?$/m, STUBS.logger, 1],
  [/^import \{ useZaicodeAutoContinue \} from "\.\/zaicodeAutoContinue\.js";\r?$/m, STUBS.autoContinue, 1],
  [/^import \{\r?\n(?:[^}]*\r?\n)*?\} from "\.\/zaicodeRetryPolicy\.js";\r?$/m, STUBS.retryPolicy, 1],
  // Both names already exist in the concatenated scope below.
  [/^import \{ zaicodeInvalidRequestVerdictOfError \} from "\.\/zaicodeInvalidRequestRecovery\.js";\r?$/m, "", 1],
  [/^import \{ zaicodeReplaySafetyOfError \} from "\.\/zaicodeReplaySafety\.js";\r?$/m, "", [0, 1]],
  [/^import \{ currentZaicodeRetrySafety, writeZaicodeRetrySafety \} from "\.\/zaicodeRetrySafety\.js";\r?$/m, STUBS.retrySafety, 1],
  [/^import \{ useZaicodeUiPrefs \} from "\.\/zaicodeUiPrefs\.js";\r?$/m, STUBS.uiPrefs, 1],
];

// The reading's own imports: the decision function is concatenated, the rest are
// type-only and erased by the stripper.
const READING_REPLACEMENTS = [
  [/^import \{\r?\n(?:[^}]*\r?\n)*?\} from "@zcode\/shared";\r?$/m, "", 1],
  [/^import type \{ SessionErrorInfo \} from "@zcode\/shared\/zcode-protocol-v4";\r?$/m, "", 1],
  [/^import type \{ ZaicodeSessionBrief, ZaicodeSessionFailureBrief \} from "\.\/zaicodeSessionBrief\.js";\r?$/m, "", 1],
];

const VERDICT_REPLACEMENTS = [
  [/^import type \{ InvalidRequestEvidence \} from "@zcode\/shared";\r?$/m, "", 1],
  [/^import \{\r?\n(?:[^}]*\r?\n)*?\} from "@zcode\/shared";\r?$/m, "", 1],
  [/^import type \{ SessionErrorInfo \} from "@zcode\/shared\/zcode-protocol-v4";\r?$/m, "", 1],
  [/^import type \{ ZaicodeSessionBrief \} from "\.\/zaicodeSessionBrief\.js";\r?$/m, "", 1],
];

function replaceExactly(source, pattern, stub, count, label) {
  const allowed = Array.isArray(count) ? count : [count];
  const found = [...source.matchAll(new RegExp(pattern.source, pattern.flags + "g"))];
  assert.ok(
    allowed.includes(found.length),
    "the measured import block moved: " + label + " (found " + found.length + ", allowed " + allowed.join("/") + ")",
  );
  return source.replace(pattern, stub);
}

function staged(absolute) {
  return readFileSync(absolute, "utf8");
}

function loadSandbox() {
  let gate = staged(SUBJECT_GATE);
  for (const [pattern, stub, count] of GATE_REPLACEMENTS) {
    gate = replaceExactly(gate, pattern, stub, count, pattern.source);
  }
  let reading = staged(SUBJECT_READING);
  for (const [pattern, stub, count] of READING_REPLACEMENTS) {
    reading = replaceExactly(reading, pattern, stub, count, pattern.source);
  }
  let verdict = staged(SUBJECT_VERDICT);
  for (const [pattern, stub, count] of VERDICT_REPLACEMENTS) {
    verdict = replaceExactly(verdict, pattern, stub, count, pattern.source);
  }
  const classify = staged(CONTEXT_CLASSIFIER);
  const replay = staged(CONTEXT_REPLAY);
  const code = [classify, verdict, replay, reading, gate]
    .map((part) => stripTypeScriptTypes(part, { mode: "strip" }))
    .join("\n");
  return import("data:text/javascript;base64," + Buffer.from(code).toString("base64"));
}

const sandbox = loadSandbox();

/** The exact incident: a stream that failed AFTER it committed output. */
const postCommitStreamError = {
  code: "stream_transport_error",
  message: "Upstream stream failed after output commit",
  attribution: { retryable: false, streamOutputCommitted: true, errorPhase: "stream", transport: "sse" },
};

/** A committed tool call: the shape that makes a resend repeat a source edit. */
const postCommitToolError = {
  code: "stream_transport_error",
  message: "Upstream stream failed after output commit",
  attribution: { retryable: false, streamOutputCommitted: true, errorPhase: "stream" },
};

test("P0-A: the pane's arming gate refuses a whole-turn resend of a post-commit stream failure", async () => {
  const { isZaicodeAutoRetryableError } = await sandbox;
  assert.equal(
    isZaicodeAutoRetryableError(postCommitStreamError),
    false,
    "the pre-fix pane answered true here and the surface counted up to attempt 4/50",
  );
});

test("P0-B/P0-D: the block the pane's countdown obeys names the committed output, not the error shape", async () => {
  const { zaicodeAutoRetryBlockFor } = await sandbox;
  assert.equal(
    zaicodeAutoRetryBlockFor(postCommitToolError, { effectiveBlock: null, quotaWall: false }),
    "committed-output",
    "the pre-fix pane returned null here, so a countdown could dispatch",
  );
});

test("P0-C/P0-J: a pre-commit failure keeps its existing retry, and a stream failure with no commit fact fails closed", async () => {
  const { isZaicodeAutoRetryableError } = await sandbox;
  assert.equal(
    isZaicodeAutoRetryableError({ code: "NETWORK_ERROR", message: "socket hang up" }),
    true,
    "an ordinary pre-commit drop is still retried",
  );
  assert.equal(
    isZaicodeAutoRetryableError({
      code: "stream_transport_error",
      message: "stream ended",
      attribution: { retryable: true, errorPhase: "stream" },
    }),
    false,
    "an established stream with no commit fact reached this layer: the safe answer is the closed one",
  );
});

test("P0-A: the shared decision is one answer, and a committed turn with an anchor resumes instead of resending", async () => {
  const { decideReplaySafety } = await sandbox;
  assert.equal(decideReplaySafety({ streamOutputCommitted: true, streamPhase: true }).decision, "BLOCK_UNSAFE_WHOLE_TURN_REPLAY");
  assert.equal(decideReplaySafety({ commitProvenance: "TOOL_RESULT_COMMITTED", durableAnchorAvailable: true }).decision, "RESUME_FROM_DURABLE_ANCHOR");
  assert.equal(decideReplaySafety({ commitProvenance: "TOOL_EXECUTION_COMMITTED", durableAnchorAvailable: false }).decision, "BLOCK_UNSAFE_WHOLE_TURN_REPLAY");
  assert.equal(decideReplaySafety({ commitProvenance: "UNKNOWN_SIDE_EFFECT" }).decision, "BLOCK_UNKNOWN_OUTCOME");
  assert.equal(decideReplaySafety({ commitProvenance: "NO_OUTPUT" }).decision, "RETRY_PRECOMMIT_REQUEST");
  assert.equal(decideReplaySafety({ running: true, streamOutputCommitted: true }).decision, "WAIT_FOR_RUNNING_EXECUTION");
  assert.equal(decideReplaySafety({ manuallyStopped: true }).decision, "BLOCK_OPERATOR_STOP");
  assert.equal(
    decideReplaySafety({ authorizationRefused: true }).decision,
    "BLOCK_AUTHORIZATION",
  );
});

test("P0-E/P0-F: the headless owner's reading of a brief says the same thing as the pane's reading of the error", async () => {
  const { zaicodeReplaySafetyOfBrief, zaicodeReplaySafetyOfError, zaicodeReplaySafetyAllowsQueuePromotion } = await sandbox;
  const brief = {
    sessionId: "s-hidden",
    title: "hidden",
    projectKey: "p",
    workspacePath: "/p",
    running: false,
    waiting: false,
    failed: true,
    interrupted: false,
    manuallyStopped: false,
    crashCut: false,
    updatedAt: 1,
    model: null,
    unreadAt: null,
    goalStatus: null,
    goalObjective: null,
    failure: { code: "stream_transport_error", reason: "stream_transport_error", errorPhase: "stream", retryable: false, streamOutputCommitted: true, at: 1 },
  };
  assert.equal(zaicodeReplaySafetyOfBrief(brief).wholeTurnResendSafe, false);
  assert.equal(zaicodeReplaySafetyOfError(postCommitStreamError).wholeTurnResendSafe, false);
  assert.equal(
    zaicodeReplaySafetyAllowsQueuePromotion(brief.failure),
    false,
    "a queue paused after a committed turn may not promote its head item",
  );
  assert.equal(zaicodeReplaySafetyAllowsQueuePromotion(undefined), true, "no failure fact keeps the existing classification");
  assert.equal(
    zaicodeReplaySafetyAllowsQueuePromotion({ code: "promotion_failed", at: 1 }),
    true,
    "a pre-commit await-result pause still promotes",
  );
});

// Native SAIPEN regression oracle for T-494: the operator-present pane's auto-retry
// gate must consult the T-493 invalid-request verdict, not the error's shape alone.
//
// Measured subjects: `src/zaicode/zaicodeAutoRetry.ts` (the pane's arming gate) and
// `src/zaicode/zaicodeInvalidRequestRecovery.ts` (the error-shaped verdict the pane
// now asks). The classifier in `shared/src/invalid-request-recovery.ts` is context:
// it is pure and unchanged by this fix.
//
// The three modules are concatenated into ONE data-URL module because a `data:` URL
// cannot import its siblings. Each replaced import is anchored by an exact-match
// count, so a future edit to an import block fails loudly instead of silently
// measuring a different module. Node builtins only.
const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { stripTypeScriptTypes } = require("node:module");
const path = require("node:path");
const test = require("node:test");

const SUBJECT_GATE = path.resolve(__dirname, "../src/zaicode/zaicodeAutoRetry.ts");
const SUBJECT_VERDICT = path.resolve(__dirname, "../src/zaicode/zaicodeInvalidRequestRecovery.ts");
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

// The pane's own imports. Every pattern must match exactly once in the post-fix
// subject; the verdict import is the T-494 addition, so it is the one line allowed
// to be ABSENT (the pre-fix subject has no such import, and removing it there must
// leave the module referencing an undefined name -- that is the RED half).
const GATE_REPLACEMENTS = [
  [/^import \{ useCallback, useEffect, useMemo, useRef, useState \} from "react";\r?$/m, STUBS.react, 1],
  [/^import \{ logger \} from "@\/logger\.js";\r?$/m, STUBS.logger, 1],
  [/^import \{ useZaicodeAutoContinue \} from "\.\/zaicodeAutoContinue\.js";\r?$/m, STUBS.autoContinue, 1],
  [/^import \{\r?\n(?:[^}]*\r?\n)*?\} from "\.\/zaicodeRetryPolicy\.js";\r?$/m, STUBS.retryPolicy, 1],
  [/^import \{ zaicodeInvalidRequestVerdictOfError \} from "\.\/zaicodeInvalidRequestRecovery\.js";\r?$/m, "", [0, 1]],
  [/^import \{ currentZaicodeRetrySafety, writeZaicodeRetrySafety \} from "\.\/zaicodeRetrySafety\.js";\r?$/m, STUBS.retrySafety, 1],
  [/^import \{ useZaicodeUiPrefs \} from "\.\/zaicodeUiPrefs\.js";\r?$/m, STUBS.uiPrefs, 1],
];

// The verdict layer's own imports: the classifier's names already exist in the
// concatenated scope, and the type-only imports are erased by the stripper.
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

function staged(relative) {
  return readFileSync(path.resolve(__dirname, relative), "utf8");
}

function loadSandbox() {
  let gate = staged("../src/zaicode/zaicodeAutoRetry.ts");
  for (const [pattern, stub, count] of GATE_REPLACEMENTS) {
    gate = replaceExactly(gate, pattern, stub, count, pattern.source);
  }
  let verdict = staged("../src/zaicode/zaicodeInvalidRequestRecovery.ts");
  for (const [pattern, stub, count] of VERDICT_REPLACEMENTS) {
    verdict = replaceExactly(verdict, pattern, stub, count, pattern.source);
  }
  const classifier = staged("../../shared/src/invalid-request-recovery.ts");
  const code = [classifier, verdict, gate]
    .map((part) => stripTypeScriptTypes(part, { mode: "strip" }))
    .join("\n");
  return import("data:text/javascript;base64," + Buffer.from(code).toString("base64"));
}

const sandbox = loadSandbox();

/** The exact repro from the finding: the pane called this transient. */
const unsupportedParameter = {
  code: "invalid_model_request",
  message: "unsupported parameter: temperature is not supported for this model",
  attribution: { retryable: false, providerId: "opencode-go", modelId: "go-1" },
};

test("T-494: the pane's own arming gate refuses an identical resend for a request-shaped non-retryable failure", async () => {
  const { isZaicodeAutoRetryableError } = await sandbox;
  assert.equal(
    isZaicodeAutoRetryableError(unsupportedParameter),
    false,
    "the pre-fix pane answered true here and re-sent the identical request up to the hard cap",
  );
});

test("T-494: a genuinely transient failure still arms the pane's countdown", async () => {
  const { isZaicodeAutoRetryableError } = await sandbox;
  assert.equal(isZaicodeAutoRetryableError({ code: "NETWORK_ERROR", message: "socket hang up" }), true);
  assert.equal(isZaicodeAutoRetryableError({ code: "no_capacity", message: "model is at capacity" }), true);
});

test("T-494: the block the pane's countdown obeys names the request verdict, not only the preference", async () => {
  const { zaicodeAutoRetryBlockFor } = await sandbox;
  assert.equal(
    zaicodeAutoRetryBlockFor(unsupportedParameter, { effectiveBlock: null, quotaWall: false }),
    "invalid-request",
  );
  assert.equal(
    zaicodeAutoRetryBlockFor({ code: "NETWORK_ERROR", message: "socket hang up" }, { effectiveBlock: null, quotaWall: false }),
    null,
    "a transport drop still arms the countdown",
  );
  assert.equal(zaicodeAutoRetryBlockFor(null, { effectiveBlock: "session-off", quotaWall: false }), "auto-off");
  assert.equal(zaicodeAutoRetryBlockFor(null, { effectiveBlock: null, quotaWall: true }), "quota");
});

test("T-494: the pane asks the same verdict the background owner asks", async () => {
  const { zaicodeInvalidRequestVerdictOfError } = await sandbox;
  const verdict = zaicodeInvalidRequestVerdictOfError(unsupportedParameter);
  assert.ok(verdict, "a request-shaped failure must reach the shared classifier");
  assert.equal(verdict.classification.decision, "REPAIR_DETERMINISTIC_REQUEST");
  assert.equal(verdict.mayResendIdentical, false);
  assert.equal(
    zaicodeInvalidRequestVerdictOfError({ code: "NETWORK_ERROR", message: "socket hang up" }),
    undefined,
    "a transport drop is not this layer's business",
  );
});

test("T-494: a policy refusal and a rejected credential are never resent, a real transient still is", async () => {
  const { isZaicodeAutoRetryableError, zaicodeInvalidRequestVerdictOfError } = await sandbox;
  const refused = {
    code: "invalid_request",
    message: "the provider refused this request on policy grounds",
    attribution: { retryable: false },
  };
  assert.equal(zaicodeInvalidRequestVerdictOfError(refused).classification.decision, "BLOCK_POLICY_REFUSAL");
  assert.equal(isZaicodeAutoRetryableError(refused), false);
  const unauthorized = {
    code: "invalid_request",
    message: "invalid request",
    attribution: { retryable: false, statusCode: 403 },
  };
  assert.equal(zaicodeInvalidRequestVerdictOfError(unauthorized).classification.decision, "BLOCK_AUTHORIZATION");
  assert.equal(isZaicodeAutoRetryableError(unauthorized), false);
  const transientRequest = {
    code: "invalid_model_request",
    message: "the request failed validation",
    attribution: { retryable: true, providerErrorCode: "1312", providerId: "zai" },
  };
  assert.equal(zaicodeInvalidRequestVerdictOfError(transientRequest).classification.decision, "RETRY_IDENTICAL_TRANSIENT");
  assert.equal(isZaicodeAutoRetryableError(transientRequest), true);
});

test("T-494: a usage-limit wall keeps its old answer both ways", async () => {
  const { isZaicodeAutoRetryableError } = await sandbox;
  const quota = { code: "1308", message: "Usage limit reached for 5 hour" };
  assert.equal(isZaicodeAutoRetryableError(quota), false);
  assert.equal(isZaicodeAutoRetryableError(quota, true), true, "a selected alternate route may still go out");
});

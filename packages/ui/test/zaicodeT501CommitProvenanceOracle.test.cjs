// Native SAIPEN regression oracle for T-501 (SRC-353:R008 remainder).
//
// The measured subject is `src/zaicode/zaicodeReplaySafety.ts` -- the reading both
// retry owners ask. Before the fix it read ONLY `streamOutputCommitted`, so a turn
// that had committed a tool result arrived as UNKNOWN_SIDE_EFFECT and could reach
// neither recovery branch the shared decision already implements. Everything else in
// the context list is the shared decision itself, unchanged on both sides.
//
// The two modules are concatenated into ONE data: URL module because a `data:` URL
// cannot import its siblings. Each replaced import is anchored by an exact-match
// count, so an import-block edit fails loudly instead of measuring a different file.
// Node builtins only.
const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { stripTypeScriptTypes } = require("node:module");
const path = require("node:path");
const test = require("node:test");

const SUBJECT_READING = path.resolve(__dirname, "../src/zaicode/zaicodeReplaySafety.ts");
const CONTEXT_REPLAY = path.resolve(__dirname, "../../shared/src/replay-safety.ts");

// The reader's own imports. The shared decision is concatenated ahead of it, so the
// value import is removed (its names are already top-level in that module) and the two
// type-only imports are erased by the stripper anyway -- dropping them keeps the
// staged module free of unresolvable specifiers.
const READING_REPLACEMENTS = [
  [/^import \{\r?\n(?:[^}]*\r?\n)*?\} from "@zcode\/shared";\r?$/m, "", 1],
  [/^import type \{ SessionErrorInfo \} from "@zcode\/shared\/zcode-protocol-v4";\r?$/m, "", 1],
  [
    /^import type \{ ZaicodeSessionBrief, ZaicodeSessionFailureBrief \} from "\.\/zaicodeSessionBrief\.js";\r?$/m,
    "",
    1,
  ],
];

function replaceExactly(source, pattern, stub, count, label) {
  const allowed = Array.isArray(count) ? count : [count];
  const found = [...source.matchAll(new RegExp(pattern.source, pattern.flags + "g"))];
  assert.ok(
    allowed.includes(found.length),
    "the measured import block moved: " + label + " (found " + found.length + ")",
  );
  return source.replace(pattern, stub);
}

function loadSandbox() {
  let reading = readFileSync(SUBJECT_READING, "utf8");
  for (const [pattern, stub, count] of READING_REPLACEMENTS) {
    reading = replaceExactly(reading, pattern, stub, count, pattern.source);
  }
  const code = [readFileSync(CONTEXT_REPLAY, "utf8"), reading]
    .map((part) => stripTypeScriptTypes(part, { mode: "strip" }))
    .join("\n");
  return import("data:text/javascript;base64," + Buffer.from(code).toString("base64"));
}

const sandbox = loadSandbox();

/**
 * The live shape the adapter/core now emit: a committed tool result whose consumer
 * never arrived, plus the durable anchor the core recorded for it. Before the fix the
 * reader discarded both facts and answered UNKNOWN_SIDE_EFFECT.
 */
const committedToolError = {
  code: "stream_transport_error",
  message: "Upstream stream failed after a tool result was committed",
  attribution: {
    retryable: false,
    streamOutputCommitted: true,
    errorPhase: "stream",
    commitProvenance: "TOOL_RESULT_COMMITTED",
    durableRecoveryAnchorId: "anchor-tool-result-1",
  },
};

const unreconciledToolError = {
  ...committedToolError,
  attribution: { ...committedToolError.attribution, awaitingToolResultReconciliation: true },
};

/** The pre-fix carrier: the boolean and nothing finer. */
const booleanOnlyError = {
  code: "stream_transport_error",
  message: "Upstream stream failed after output commit",
  attribution: { retryable: false, streamOutputCommitted: true, errorPhase: "stream" },
};

function briefOf(failure) {
  return {
    sessionId: "s-t501",
    title: "t501",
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
    failure,
  };
}

test("T-501 P0-G: a live committed tool result with an anchor resumes instead of resending", async () => {
  const { zaicodeReplaySafetyOfError } = await sandbox;
  const verdict = zaicodeReplaySafetyOfError(committedToolError);
  assert.equal(verdict.decision, "RESUME_FROM_DURABLE_ANCHOR");
  assert.equal(verdict.wholeTurnResendSafe, false);
  assert.equal(verdict.commitDriven, true);
});

test("T-501 P0-G: an unacknowledged committed tool result reconciles by operation id", async () => {
  const { zaicodeReplaySafetyOfError } = await sandbox;
  const verdict = zaicodeReplaySafetyOfError(unreconciledToolError);
  assert.equal(verdict.decision, "RECONCILE_COMMITTED_TOOL_RESULT");
  assert.equal(verdict.wholeTurnResendSafe, false);
});

test("T-501 P0-G: the pane-free reading of a brief reaches the same two branches", async () => {
  const { zaicodeReplaySafetyOfBrief } = await sandbox;
  assert.equal(
    zaicodeReplaySafetyOfBrief(
      briefOf({
        code: "stream_transport_error",
        reason: "stream_transport_error",
        errorPhase: "stream",
        retryable: false,
        streamOutputCommitted: true,
        commitProvenance: "TOOL_RESULT_COMMITTED",
        durableRecoveryAnchorId: "anchor-tool-result-1",
        at: 1,
      }),
    ).decision,
    "RESUME_FROM_DURABLE_ANCHOR",
  );
  assert.equal(
    zaicodeReplaySafetyOfBrief(
      briefOf({
        code: "stream_transport_error",
        reason: "stream_transport_error",
        errorPhase: "stream",
        retryable: false,
        streamOutputCommitted: true,
        commitProvenance: "TOOL_RESULT_COMMITTED",
        awaitingToolResultReconciliation: true,
        at: 1,
      }),
    ).decision,
    "RECONCILE_COMMITTED_TOOL_RESULT",
  );
});

test("T-501 RED CONTROL: the boolean-only carrier still reaches neither branch", async () => {
  const { zaicodeReplaySafetyOfError, zaicodeReplaySafetyOfBrief } = await sandbox;
  const verdict = zaicodeReplaySafetyOfError(booleanOnlyError);
  assert.equal(verdict.decision, "BLOCK_UNKNOWN_OUTCOME");
  assert.equal(verdict.wholeTurnResendSafe, false);
  assert.equal(
    zaicodeReplaySafetyOfBrief(
      briefOf({
        code: "stream_transport_error",
        reason: "stream_transport_error",
        errorPhase: "stream",
        retryable: false,
        streamOutputCommitted: true,
        at: 1,
      }),
    ).decision,
    "BLOCK_UNKNOWN_OUTCOME",
  );
});

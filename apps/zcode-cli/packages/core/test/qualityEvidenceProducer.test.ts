import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  captureBatchSourceGenerationBeforeExecution,
  recordQualityEvidenceFromToolResult,
} from "../src/runtime/methods/quality-evidence-producer.js";
import {
  analyzeVerificationCommand,
  splitShellSegments,
} from "../src/runtime/methods/quality-verification-oracle.js";
import type { AgentRuntimeInternal } from "../src/runtime/internal.js";
import type { ToolExecutionResult } from "../src/runtime/deps.js";

/**
 * T-659 / SAIHANDOFF MODE 2 §6 + T-661 §4.
 *
 * The trusted runtime owner creates the normalized quality evidence record from
 * the tool it actually executed. MODE 2 §4 additionally requires the producer to
 * separate tool execution, command settlement, exit status, verification intent,
 * oracle identity and quality satisfaction: a successful command is not a
 * successful behavioural verification, and a missing exit status is UNKNOWN.
 */

const SOURCE_FINGERPRINT = "content:" + "a".repeat(64);
const GOAL_ID = "goal_producer";

function activeGoal() {
  return {
    sessionID: "sess_producer",
    targetID: GOAL_ID,
    objective: "implement and verify the change",
    summaryTitle: null,
    status: "active" as const,
    tokenBudget: null,
    tokensUsed: 0,
    timeUsedSeconds: 0,
    time: { created: 1, updated: 2 },
  };
}

function toolResult(
  input: Partial<ToolExecutionResult> & Pick<ToolExecutionResult, "toolName">,
): ToolExecutionResult {
  const completedAt = new Date("2026-11-27T01:00:00.000Z");
  return {
    toolCallId: input.toolCallId ?? "tool-call-1",
    toolName: input.toolName,
    success: input.success ?? true,
    output: input.output ?? "ok",
    durationMs: 10,
    startedAt: new Date(completedAt.getTime() - 10),
    completedAt,
    ...input,
  } as ToolExecutionResult;
}

interface RuntimeOptions {
  qualityPolicy?: Record<string, unknown> | undefined;
  fingerprint?: () => string | undefined;
}

function runtimeFor(
  root: string,
  saved: Array<{ type: string; data: unknown }>,
  options: RuntimeOptions = {},
): AgentRuntimeInternal {
  const qualityPolicy = options.qualityPolicy;
  return {
    sessionId: "sess_producer",
    workspaceRoot: root,
    workingDirectory: root,
    config: {
      ...(qualityPolicy ? { qualityPolicy } : {}),
      resolveSourceFingerprint: () => (options.fingerprint ?? (() => SOURCE_FINGERPRINT))(),
    },
    sessionStore: {
      saveSessionEntry: async (entry: { type: string; data: unknown }) => {
        saved.push(entry);
      },
    },
    readSessionTargetForContext: async () => activeGoal(),
    logger: { debug: () => {}, warn: () => {}, info: () => {} },
  } as unknown as AgentRuntimeInternal;
}

const QUALITY_MAX = {
  level: "QUALITY_MAX" as const,
  budgetHours: 72,
  source: "default" as const,
  policyVersion: 1,
};

/** Capture the pre-execution generation exactly as the runtime batch hook does. */
async function captureSource(
  runtime: AgentRuntimeInternal,
  entries: ReadonlyArray<readonly [string, string]>,
): Promise<void> {
  const map = new Map(
    entries.map(([toolCallId, command]) => [toolCallId, { input: { command } }] as const),
  );
  await captureBatchSourceGenerationBeforeExecution(
    runtime,
    entries.map(([toolCallId]) => toolCallId),
    map,
    {} as never,
  );
}

/** A workspace in which `node --test test/app.test.ts` is a real oracle. */
function workspaceWithTest(): string {
  const root = mkdtempSync(join(tmpdir(), "zcode-quality-producer-"));
  mkdirSync(join(root, "test"), { recursive: true });
  writeFileSync(join(root, "test", "app.test.ts"), "export const ok = 1;\n", "utf8");
  return root;
}

function commandPerformance(exitCode: number | undefined): never {
  return {
    detail: {
      kind: "command",
      command: exitCode === undefined ? {} : { exitCode },
    },
  } as never;
}

test("shell segments are split on unquoted control operators", () => {
  assert.deepEqual(
    splitShellSegments("npm test && echo 'a;b' || true").map((segment) => [
      segment.operator,
      segment.text,
    ]),
    [
      ["", "npm test"],
      ["&&", "echo 'a;b'"],
      ["||", "true"],
    ],
  );
});

test("a real verification command becomes a current-generation test receipt", async () => {
  const root = workspaceWithTest();
  try {
    const saved: Array<{ type: string; data: unknown }> = [];
    const runtime = runtimeFor(root, saved, { qualityPolicy: QUALITY_MAX });
    await captureSource(runtime, [["call-test", "node --test test/app.test.ts"]]);
    await recordQualityEvidenceFromToolResult(
      runtime,
      toolResult({
        toolName: "Bash",
        toolCallId: "call-test",
        performance: commandPerformance(0),
      }),
      {} as never,
      { command: "node --test test/app.test.ts" },
    );
    assert.equal(saved.length, 1);
    assert.equal(saved[0]?.type, "v4/quality_evidence");
    const receipt = saved[0]?.data as Record<string, unknown>;
    assert.equal(receipt.obligationId, "behavioral_verification");
    assert.equal(receipt.evidenceKind, "test_receipt");
    assert.equal(receipt.result, "PASS");
    assert.equal(receipt.goalId, GOAL_ID);
    assert.equal(receipt.executionId, "call-test");
    assert.equal(receipt.policyVersion, 1);
    assert.equal(receipt.sourceFingerprint, SOURCE_FINGERPRINT);
    assert.equal(receipt.producerId, "host:runtime-tool");
    assert.equal(receipt.exitCode, 0);
    assert.match(String(receipt.summary), /oracle: test/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("E01/E02: a version probe and a trivial node -e certify nothing", async () => {
  const root = workspaceWithTest();
  try {
    assert.equal(
      analyzeVerificationCommand("npm --version", root).isVerification,
      false,
      "a package manager version probe is not a verification runner",
    );
    const trivial = analyzeVerificationCommand('node -e "process.exit(0)"', root);
    assert.equal(trivial.isVerification, true);
    assert.equal(trivial.notProven, "trivial-eval");

    const saved: Array<{ type: string; data: unknown }> = [];
    const runtime = runtimeFor(root, saved, { qualityPolicy: QUALITY_MAX });
    await captureSource(runtime, [
      ["call-probe", "npm --version"],
      ["call-eval", 'node -e "process.exit(0)"'],
    ]);
    for (const [toolCallId, command] of [
      ["call-probe", "npm --version"],
      ["call-eval", 'node -e "process.exit(0)"'],
    ] as const) {
      await recordQualityEvidenceFromToolResult(
        runtime,
        toolResult({
          toolName: "Bash",
          toolCallId,
          performance: commandPerformance(0),
        }),
        {} as never,
        { command },
      );
    }
    assert.equal(saved.length, 0, "an irrelevant successful command is not behavioural evidence");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("E03: a masked failure establishes no passing oracle", async () => {
  const root = workspaceWithTest();
  try {
    const masked = analyzeVerificationCommand("node --test test/app.test.ts || true", root);
    assert.equal(masked.maskedBy, "failure-suppressed: || with a no-op swallows the oracle failure");

    const saved: Array<{ type: string; data: unknown }> = [];
    const runtime = runtimeFor(root, saved, { qualityPolicy: QUALITY_MAX });
    await captureSource(runtime, [["call-masked", "node --test test/app.test.ts || true"]]);
    await recordQualityEvidenceFromToolResult(
      runtime,
      toolResult({
        toolName: "Bash",
        toolCallId: "call-masked",
        performance: commandPerformance(0),
      }),
      {} as never,
      { command: "node --test test/app.test.ts || true" },
    );
    assert.equal(saved.length, 0, "a suppressed failure is UNKNOWN, never PASS");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("E04: a missing exit status stays unknown", async () => {
  const root = workspaceWithTest();
  try {
    const saved: Array<{ type: string; data: unknown }> = [];
    const runtime = runtimeFor(root, saved, { qualityPolicy: QUALITY_MAX });
    await captureSource(runtime, [["call-unknown", "node --test test/app.test.ts"]]);
    await recordQualityEvidenceFromToolResult(
      runtime,
      toolResult({
        toolName: "Bash",
        toolCallId: "call-unknown",
        success: true,
        performance: commandPerformance(undefined),
      }),
      {} as never,
      { command: "node --test test/app.test.ts" },
    );
    assert.equal(saved.length, 0, "tool success is not a test result");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("E06: a real failing test is retained as negative evidence", async () => {
  const root = workspaceWithTest();
  try {
    const saved: Array<{ type: string; data: unknown }> = [];
    const runtime = runtimeFor(root, saved, { qualityPolicy: QUALITY_MAX });
    await captureSource(runtime, [["call-fail", "node --test test/app.test.ts"]]);
    await recordQualityEvidenceFromToolResult(
      runtime,
      toolResult({
        toolName: "Bash",
        toolCallId: "call-fail",
        performance: commandPerformance(1),
      }),
      {} as never,
      { command: "node --test test/app.test.ts" },
    );
    assert.equal(saved.length, 1);
    const receipt = saved[0]?.data as Record<string, unknown>;
    assert.equal(receipt.result, "FAIL");
    assert.equal(receipt.exitCode, 1);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("E07: source mutation during execution invalidates the generation binding", async () => {
  const root = workspaceWithTest();
  try {
    let fingerprint = SOURCE_FINGERPRINT;
    const saved: Array<{ type: string; data: unknown }> = [];
    const runtime = runtimeFor(root, saved, {
      qualityPolicy: QUALITY_MAX,
      fingerprint: () => fingerprint,
    });
    await captureSource(runtime, [["call-mutated", "node --test test/app.test.ts"]]);
    fingerprint = "content:" + "b".repeat(64);
    await recordQualityEvidenceFromToolResult(
      runtime,
      toolResult({
        toolName: "Bash",
        toolCallId: "call-mutated",
        performance: commandPerformance(0),
      }),
      {} as never,
      { command: "node --test test/app.test.ts" },
    );
    assert.equal(saved.length, 0, "the tested generation was not stable");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("an oracle that names no workspace artifact certifies nothing", async () => {
  const root = mkdtempSync(join(tmpdir(), "zcode-quality-unbound-"));
  try {
    const analysis = analyzeVerificationCommand("node --test test/missing.test.ts", root);
    assert.equal(analysis.notProven, "oracle-target-missing:test/missing.test.ts");
    const unbound = analyzeVerificationCommand("pnpm test", root);
    assert.equal(unbound.notProven, "no-package-test-script");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a real source write becomes an implementation receipt with the file digest", async () => {
  const root = mkdtempSync(join(tmpdir(), "zcode-quality-editor-"));
  try {
    mkdirSync(join(root, "src"), { recursive: true });
    const file = join(root, "src", "app.ts");
    writeFileSync(file, "export const value = 2;\n", "utf8");
    const saved: Array<{ type: string; data: unknown }> = [];
    await recordQualityEvidenceFromToolResult(
      runtimeFor(root, saved, { qualityPolicy: QUALITY_MAX }),
      toolResult({ toolName: "Write" }),
      {} as never,
      { file_path: "src/app.ts" },
    );
    assert.equal(saved.length, 1);
    const receipt = saved[0]?.data as Record<string, unknown>;
    assert.equal(receipt.obligationId, "implementation");
    assert.equal(receipt.evidenceKind, "source_change");
    assert.equal(receipt.artifactPath, file);
    assert.equal(
      receipt.artifactDigest,
      createHash("sha256").update(readFileSync(file)).digest("hex"),
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("non-verification commands and sessions without a policy write nothing", async () => {
  const root = mkdtempSync(join(tmpdir(), "zcode-quality-noop-"));
  try {
    const quiet: Array<{ type: string; data: unknown }> = [];
    await recordQualityEvidenceFromToolResult(
      runtimeFor(root, quiet, { qualityPolicy: QUALITY_MAX }),
      toolResult({ toolName: "Bash" }),
      {} as never,
      { command: "git status --porcelain" },
    );
    assert.equal(quiet.length, 0);

    const noPolicy: Array<{ type: string; data: unknown }> = [];
    await recordQualityEvidenceFromToolResult(
      runtimeFor(root, noPolicy, {}),
      toolResult({
        toolName: "Bash",
        performance: commandPerformance(0),
      }),
      {} as never,
      { command: "pnpm test" },
    );
    assert.equal(noPolicy.length, 0);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("T823: ordinary commands never wait for the source walk, verification shares one per batch", async () => {
  let walks = 0;
  const runtime = runtimeFor("", [], {
    qualityPolicy: QUALITY_MAX,
    fingerprint: () => {
      walks++;
      return SOURCE_FINGERPRINT;
    },
  });
  for (let i = 0; i < 100; i++) await captureSource(runtime, [[String(i), "echo ok"]]);
  await captureSource(runtime, [["probe", "npm --version"], ["list", "git status"]]);
  assert.equal(walks, 0);
  await captureBatchSourceGenerationBeforeExecution(
    runtime,
    ["a", "b", "c"],
    new Map<string, { input: unknown }>([
      ["a", { input: { cmd: "cd app && node --test test/app.test.ts" } }],
      ["b", { input: { script: "pytest" } }],
      ["c", { input: { command: "echo ok" } }],
    ]),
    {} as never,
    async (ids) => {
      assert.deepEqual(ids, ["a", "b"]);
      assert.equal(walks, 0, "the wait is announced before the walk");
    },
  );
  assert.equal(walks, 1);
});

test("T823: a verification command walks nothing when no goal or policy can use the receipt", async () => {
  let walks = 0;
  const fingerprint = () => {
    walks++;
    return SOURCE_FINGERPRINT;
  };
  const command = "node --test test/app.test.ts";
  const noPolicy = runtimeFor("", [], { fingerprint });
  const noGoal = runtimeFor("", [], { qualityPolicy: QUALITY_MAX, fingerprint });
  for (const target of [null, { ...activeGoal(), status: "paused" }]) {
    noGoal.readSessionTargetForContext = async () => target as never;
    await captureSource(noGoal, [["call", command]]);
  }
  await captureSource(noPolicy, [["call", command]]);
  assert.equal(walks, 0);

  // The goal appears while the command runs: nothing was captured, nothing is certified.
  const root = workspaceWithTest();
  try {
    const saved: Array<{ type: string; data: unknown }> = [];
    const late = runtimeFor(root, saved, { qualityPolicy: QUALITY_MAX });
    late.readSessionTargetForContext = async () => null;
    await captureSource(late, [["late", command]]);
    late.readSessionTargetForContext = async () => activeGoal() as never;
    await recordQualityEvidenceFromToolResult(
      late,
      toolResult({ toolName: "Bash", toolCallId: "late", performance: commandPerformance(0) }),
      {} as never,
      { command },
    );
    assert.equal(saved.length, 0);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("T823: an ordinary command cannot borrow a sibling's generation", async () => {
  const root = workspaceWithTest();
  try {
    const saved: Array<{ type: string; data: unknown }> = [];
    const runtime = runtimeFor(root, saved, { qualityPolicy: QUALITY_MAX });
    const command = "node --test test/app.test.ts";
    await captureSource(runtime, [["ordinary", "echo ok"], ["test", command]]);
    for (const toolCallId of ["ordinary", "test"]) {
      await recordQualityEvidenceFromToolResult(
        runtime,
        toolResult({ toolName: "Bash", toolCallId, performance: commandPerformance(0) }),
        {} as never,
        { command },
      );
    }
    assert.deepEqual(saved.map(({ data }) => (data as { executionId: string }).executionId), ["test"]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

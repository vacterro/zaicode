import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  createSubagentIndependentChallenger,
  type ChallengerCommandOutcome,
} from "../src/runtime/methods/subagent-independent-challenger.js";
import { MAX_HOST_VERIFIED_CHECKS } from "../src/runtime/methods/challenger-host-verification.js";
import type { AgentRuntimeInternal } from "../src/runtime/internal.js";

/**
 * T-659 / SAIHANDOFF MODE 2 §5 + T-661 §9.
 *
 * The production reviewer is a real child runtime with read/search/Bash tools,
 * and its result is the existing AUDIT_LOOP_REVIEW contract. The adapter must
 * approve only a clean review whose deterministic checks the HOST actually
 * executed with the reported status.
 */

const TERMINAL = "STATUS: AUDIT_LOOP_REVIEW: COMPLETE";
const SOURCE_FP = "content:" + "a".repeat(64);
const stableSource = async () => SOURCE_FP;

function reviewArtifact(payload: Record<string, unknown>): string {
  return [
    "AUDIT_LOOP_REVIEW_BEGIN",
    JSON.stringify(payload),
    "AUDIT_LOOP_REVIEW_END",
    TERMINAL,
  ].join("\n");
}

function runtimeWith(
  outputText: string,
  onRun: () => void = () => {},
): AgentRuntimeInternal {
  return {
    sessionId: "sess_challenger",
    rootTraceContext: { traceId: "trace-challenger" },
    subagentPort: {
      run: async (request: { agentType: string; prompt: string }) => {
        onRun();
        return {
          status: "completed" as const,
          agentId: "child-reviewer-1",
          agentType: request.agentType,
          description: "Independent quality challenge",
          prompt: request.prompt,
          content: [{ type: "text" as const, text: outputText }],
          totalToolUseCount: 3,
          totalDurationMs: 1200,
        };
      },
    },
    config: {},
  } as unknown as AgentRuntimeInternal;
}

function request(workspaceRoot: string) {
  return {
    sessionId: "sess_challenger",
    executorId: "executor-1",
    targetId: "goal_adapter",
    objective: "implement add(a,b)",
    workspaceRoot,
    sourceFingerprint: SOURCE_FP,
    mode: "final_acceptance" as const,
  };
}

function cleanReview(checks: Array<{ command: string; exitCode: number }>): string {
  return reviewArtifact({
    verdict: "clean",
    findings: [],
    deterministicChecks: checks,
    unknowns: [],
    requiredValidation: [],
    remainingRisks: [],
    stopRecommendation: null,
  });
}

const RUNNER_TIMEOUT = 120_000;

function runnerThat(
  outcomes: Record<string, ChallengerCommandOutcome>,
): { run: (command: string) => Promise<ChallengerCommandOutcome>; calls: string[] } {
  const calls: string[] = [];
  return {
    calls,
    run: async (command: string) => {
      calls.push(command);
      return outcomes[command] ?? { exitCode: null, detail: "not scripted" };
    },
  };
}

test("A06: a clean review with a Host-executed check is approved", async () => {
  const root = mkdtempSync(join(tmpdir(), "zcode-subagent-challenger-"));
  try {
    const command = "node --test test/add.test.js";
    const runner = runnerThat({ [command]: { exitCode: 0 } });
    const port = createSubagentIndependentChallenger(runtimeWith(cleanReview([{ command, exitCode: 0 }])), {
      runCommand: runner.run,
      readSourceFingerprint: stableSource,
    });
    assert.ok(port);
    const receipt = await port.runIndependentChallenge(request(root));
    assert.equal(receipt.passed, true);
    assert.equal(receipt.disposition, "approved");
    assert.equal(receipt.reviewerRole, "independent_challenger");
    assert.equal(receipt.reviewerId, "subagent:Explore:child-reviewer-1");
    assert.equal(receipt.goalId, "goal_adapter");
    assert.deepEqual(runner.calls, [command], "the Host ran the claimed check itself");
    assert.deepEqual(receipt.verificationCommands, [{ command, exitCode: 0 }]);
    assert.ok(receipt.artifactPath);
    assert.ok(receipt.artifactDigest);
    assert.equal(existsSync(receipt.artifactPath), true);
    assert.equal(
      receipt.artifactDigest,
      createHash("sha256").update(readFileSync(receipt.artifactPath)).digest("hex"),
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("A04/A05: a claim the Host executes differently refuses approval", async () => {
  const root = mkdtempSync(join(tmpdir(), "zcode-subagent-mismatch-"));
  try {
    const command = "node --test test/add.test.js";
    const runner = runnerThat({ [command]: { exitCode: 1 } });
    const port = createSubagentIndependentChallenger(runtimeWith(cleanReview([{ command, exitCode: 0 }])), {
      runCommand: runner.run,
      readSourceFingerprint: stableSource,
    });
    assert.ok(port);
    const receipt = await port.runIndependentChallenge(request(root));
    assert.equal(receipt.passed, false);
    assert.equal(receipt.disposition, "changes_required");
    assert.match(receipt.summary, /claimed exit 0, the Host observed 1/);
    assert.equal(receipt.verificationCommands.length, 0);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("an unexecutable claim is a recorded limitation, never approval", async () => {
  const root = mkdtempSync(join(tmpdir(), "zcode-subagent-timeout-"));
  try {
    const command = "node --test test/add.test.js";
    const runner = runnerThat({ [command]: { exitCode: null, detail: "timed out" } });
    const port = createSubagentIndependentChallenger(runtimeWith(cleanReview([{ command, exitCode: 0 }])), {
      runCommand: runner.run,
      readSourceFingerprint: stableSource,
    });
    assert.ok(port);
    const receipt = await port.runIndependentChallenge(request(root));
    assert.equal(receipt.passed, false);
    assert.equal(receipt.disposition, "blocked");
    assert.match(receipt.summary, /check-not-executable/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("A07: the reviewer cannot mutate the implementation through a claimed check", async () => {
  const root = mkdtempSync(join(tmpdir(), "zcode-subagent-mutate-"));
  try {
    const runner = runnerThat({});
    const port = createSubagentIndependentChallenger(
      runtimeWith(cleanReview([{ command: "rm -rf src && node --test test/add.test.js", exitCode: 0 }])),
      { runCommand: runner.run, readSourceFingerprint: stableSource },
    );
    assert.ok(port);
    const receipt = await port.runIndependentChallenge(request(root));
    assert.equal(receipt.passed, false);
    assert.equal(receipt.disposition, "blocked");
    assert.match(receipt.summary, /refused-mutating-check/);
    assert.deepEqual(runner.calls, [], "a mutating check is never executed");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("findings are changes_required, not approval", async () => {
  const root = mkdtempSync(join(tmpdir(), "zcode-subagent-findings-"));
  try {
    const port = createSubagentIndependentChallenger(
      runtimeWith(
        reviewArtifact({
          verdict: "findings",
          findings: [
            {
              severity: "high",
              location: "src/add.ts:1",
              evidence: "node -e oracle returned -1",
              expected: "5",
              observed: "-1",
              reproduction: "node -e 'console.log(add(2,3))'",
              acceptance: "add(2,3) === 5",
            },
          ],
          deterministicChecks: [{ command: "node -e oracle", exitCode: 1 }],
          unknowns: [],
          requiredValidation: [],
          remainingRisks: [],
          stopRecommendation: null,
        }),
      ),
      { runCommand: runnerThat({}).run, readSourceFingerprint: stableSource },
    );
    assert.ok(port);
    const receipt = await port.runIndependentChallenge(request(root));
    assert.equal(receipt.passed, false);
    assert.equal(receipt.disposition, "changes_required");
    assert.equal(receipt.findings[0]?.file, "src/add.ts:1");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a clean verdict without deterministic evidence is blocked", async () => {
  const root = mkdtempSync(join(tmpdir(), "zcode-subagent-blocked-"));
  try {
    const port = createSubagentIndependentChallenger(runtimeWith(cleanReview([])), {
      runCommand: runnerThat({}).run,
      readSourceFingerprint: stableSource,
    });
    assert.ok(port);
    const receipt = await port.runIndependentChallenge(request(root));
    assert.equal(receipt.passed, false);
    assert.equal(receipt.disposition, "blocked");
    assert.match(receipt.summary, /clean-without-deterministic-checks/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("A10: adapter resolution and concurrent requests keep one ownership", async () => {
  const root = mkdtempSync(join(tmpdir(), "zcode-subagent-inflight-"));
  try {
    let invocations = 0;
    const runtime = runtimeWith(cleanReview([{ command: "node -e 1", exitCode: 0 }]), () => {
      invocations += 1;
    });
    const first = createSubagentIndependentChallenger(runtime, {
      runCommand: runnerThat({ "node -e 1": { exitCode: 0 } }).run,
      readSourceFingerprint: stableSource,
    });
    assert.ok(first);
    const [a, b] = await Promise.all([
      first.runIndependentChallenge(request(root)),
      first.runIndependentChallenge(request(root)),
    ]);
    assert.equal(a.operationId, b.operationId);
    assert.equal(invocations, 1, "the same logical attempt is reviewed once");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("A08: a positive review cannot certify a generation that changed while it ran", async () => {
  const root = mkdtempSync(join(tmpdir(), "zcode-subagent-source-changed-"));
  try {
    const command = "node --test test/add.test.js";
    const runner = runnerThat({ [command]: { exitCode: 0 } });
    const port = createSubagentIndependentChallenger(
      runtimeWith(cleanReview([{ command, exitCode: 0 }])),
      {
        runCommand: runner.run,
        readSourceFingerprint: async () => "content:" + "b".repeat(64),
      },
    );
    assert.ok(port);
    const receipt = await port.runIndependentChallenge(request(root));
    assert.equal(receipt.passed, false);
    assert.equal(receipt.disposition, "changes_required");
    assert.match(receipt.summary, /source changed while the independent review ran/);
    assert.ok(receipt.findings.some((finding) => finding.id === "source-changed-during-review"));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("A08: an unknown post-review identity fails closed", async () => {
  const root = mkdtempSync(join(tmpdir(), "zcode-subagent-source-unknown-"));
  try {
    const command = "node --test test/add.test.js";
    const runner = runnerThat({ [command]: { exitCode: 0 } });
    const port = createSubagentIndependentChallenger(
      runtimeWith(cleanReview([{ command, exitCode: 0 }])),
      { runCommand: runner.run, readSourceFingerprint: async () => undefined },
    );
    assert.ok(port);
    const receipt = await port.runIndependentChallenge(request(root));
    assert.equal(receipt.passed, false);
    assert.equal(receipt.disposition, "blocked");
    assert.match(receipt.summary, /reviewed source identity could not be re-established/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("A09: explicit stop during the child review wins over a late clean result", async () => {
  const root = mkdtempSync(join(tmpdir(), "zcode-subagent-stop-child-"));
  try {
    const controller = new AbortController();
    const command = "node --test test/add.test.js";
    const port = createSubagentIndependentChallenger(
      runtimeWith(cleanReview([{ command, exitCode: 0 }]), () => controller.abort()),
      {
        runCommand: runnerThat({ [command]: { exitCode: 0 } }).run,
        readSourceFingerprint: stableSource,
      },
    );
    assert.ok(port);
    const receipt = await port.runIndependentChallenge({
      ...request(root),
      abortSignal: controller.signal,
    });
    assert.equal(receipt.passed, false);
    assert.equal(receipt.disposition, "blocked");
    assert.match(receipt.summary, /explicit stop .* certifies nothing/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("A09: explicit stop during Host verification wins over the late approval", async () => {
  const root = mkdtempSync(join(tmpdir(), "zcode-subagent-stop-host-"));
  try {
    const controller = new AbortController();
    const command = "node --test test/add.test.js";
    const calls: string[] = [];
    const runner = async (claimed: string): Promise<ChallengerCommandOutcome> => {
      calls.push(claimed);
      controller.abort();
      return { exitCode: 0 };
    };
    const port = createSubagentIndependentChallenger(
      runtimeWith(cleanReview([{ command, exitCode: 0 }])),
      { runCommand: runner, readSourceFingerprint: stableSource },
    );
    assert.ok(port);
    const receipt = await port.runIndependentChallenge({
      ...request(root),
      abortSignal: controller.signal,
    });
    assert.deepEqual(calls, [command]);
    assert.equal(receipt.passed, false);
    assert.equal(receipt.disposition, "blocked");
    assert.match(receipt.summary, /explicit stop arrived before the review settled/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("no subagent port means no production adapter", () => {
  const runtime = {
    sessionId: "s",
    rootTraceContext: { traceId: "t" },
    config: {},
  } as unknown as AgentRuntimeInternal;
  assert.equal(createSubagentIndependentChallenger(runtime), undefined);
});

test("the challenger prompt states the Host's deterministicChecks cap", async () => {
  const root = mkdtempSync(join(tmpdir(), "zcode-subagent-cap-"));
  try {
    const runtime = runtimeWith(cleanReview([{ command: "node -e 1", exitCode: 0 }]));
    const port = runtime.subagentPort as unknown as {
      run: (input: { agentType: string; prompt: string }) => Promise<unknown>;
    };
    const original = port.run.bind(port);
    let prompt = "";
    port.run = async (input) => {
      prompt = input.prompt;
      return original(input);
    };
    const adapter = createSubagentIndependentChallenger(runtime, {
      runCommand: runnerThat({ "node -e 1": { exitCode: 0 } }).run,
      readSourceFingerprint: stableSource,
    });
    assert.ok(adapter);
    await adapter.runIndependentChallenge(request(root));
    assert.ok(
      prompt.includes(`List at most ${MAX_HOST_VERIFIED_CHECKS} deterministicChecks`),
      "a reviewer that is not told the cap lists more checks and the Host refuses the review",
    );
    assert.ok(prompt.includes(`at most ${MAX_HOST_VERIFIED_CHECKS} and refuses more`));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

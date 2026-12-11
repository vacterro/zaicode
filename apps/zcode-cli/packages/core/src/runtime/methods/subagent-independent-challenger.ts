import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  ZAICODE_AUDIT_LOOP_REVIEW_BEGIN,
  ZAICODE_AUDIT_LOOP_REVIEW_END,
  ZAICODE_AUDIT_LOOP_REVIEW_TERMINAL_LINE,
  normalizeZaicodeAuditReview,
} from "@zcode/shared";
import { collectWorkspaceSourceIdentity } from "@zcode/shared/node";
import {
  runCommandWithShell,
  verifyClaimedChecks,
  type ChallengerCommandRunner,
} from "./challenger-host-verification.js";
import type {
  IndependentChallengerPort,
  IndependentChallengerReceipt,
  IndependentChallengerRequest,
} from "./independent-challenger.js";

export type { ChallengerCommandOutcome, ChallengerCommandRunner } from "./challenger-host-verification.js";

/**
 * A real read-only reviewer executed by the runtime's own subagent engine.
 *
 * The child is a separate session with a separate model invocation and only the
 * read/search/Bash tool surface (the built-in Explore profile has no Edit or
 * Write tool), so it cannot certify its own implementation. Its structured
 * result follows the existing AUDIT_LOOP_REVIEW contract and is parsed by the
 * existing normalizer -- no second review schema.
 *
 * MODE 2 §9: a reviewer that merely DESCRIBES a deterministic check is not
 * evidence that the check ran. `deterministicChecks` in the child's report is a
 * claim, so the Host re-executes every claimed command in the workspace it
 * controls and compares the observed exit status with the claimed one. Only the
 * Host-observed subset becomes `verificationCommands`, a mismatched claim
 * refuses approval, and a command that cannot safely run is a recorded
 * limitation -- never an approval.
 *
 * This is a bounded reviewer, not a multi-hour Director campaign: the durable
 * A3/AuditLoop machinery remains the owner of long-running audits.
 */

const CHALLENGER_REVIEW_TIMEOUT_MS = 10 * 60_000;

export interface SubagentChallengerOptions {
  /** Host-side re-execution of a claimed check; tests inject a deterministic one. */
  runCommand?: ChallengerCommandRunner;
  /**
   * Re-reads the authoritative workspace identity after the review. The
   * default is the production shared identity; tests inject a deterministic one.
   */
  readSourceFingerprint?: (workspaceRoot: string) => Promise<string | undefined>;
}

/** Authoritative content identity of the reviewed generation, or undefined. */
async function readWorkspaceSourceFingerprint(
  workspaceRoot: string,
): Promise<string | undefined> {
  try {
    const identity = await collectWorkspaceSourceIdentity(workspaceRoot);
    return identity.authoritative && identity.identity ? identity.identity : undefined;
  } catch {
    return undefined;
  }
}

function buildChallengerReviewPrompt(request: IndependentChallengerRequest): string {
  return [
    "You are the INDEPENDENT QUALITY CHALLENGER for an autonomous engineering goal.",
    "You did not write this implementation and must not trust the executor's claims.",
    "",
    `Goal: ${request.targetId}`,
    `Objective: ${request.objective}`,
    `Mode: ${request.mode}`,
    `Workspace: ${request.workspaceRoot}`,
    `Source identity: ${request.sourceFingerprint ?? "unavailable"}`,
    request.changedFiles?.length
      ? `Changed files: ${request.changedFiles.join(", ")}`
      : "Changed files: not supplied; inspect the workspace.",
    "",
    "Do this with the read/search/Bash tools you have:",
    "1. Read the current source that implements the objective.",
    "2. Run at least one deterministic, non-mutating check that exercises the",
    "   delivered behaviour (for example a focused test or a small node -e oracle).",
    "   Never edit files. If a command is refused, record it as an unknown.",
    "3. Look for defects the executor could have introduced: wrong results,",
    "   unhandled failure paths, missing required behaviour, tests that cannot",
    "   detect the original bug.",
    "",
    "The Host re-executes every command you list in deterministicChecks and",
    "compares your reported exitCode with the real one. A check you did not",
    "actually run, or whose status you misreported, refuses this review.",
    "",
    "Answer ONLY with the structured review artifact below and the terminal line last:",
    ZAICODE_AUDIT_LOOP_REVIEW_BEGIN,
    JSON.stringify({
      verdict: "clean | findings | unverified",
      findings: [
        {
          severity: "critical | high | medium | low",
          location: "file:line or component",
          evidence: "what you actually observed",
          expected: "required behaviour",
          observed: "actual behaviour",
          reproduction: "exact command/input",
          acceptance: "what closes this finding",
        },
      ],
      deterministicChecks: [{ command: "exact command", exitCode: 0 }],
      unknowns: [],
      requiredValidation: [],
      remainingRisks: [],
      stopRecommendation: null,
    }),
    ZAICODE_AUDIT_LOOP_REVIEW_END,
    ZAICODE_AUDIT_LOOP_REVIEW_TERMINAL_LINE,
    "",
    "A clean verdict needs at least one deterministic check with exitCode 0 and no",
    "unknowns. If you could not complete the review, use verdict \"unverified\".",
  ].join("\n");
}

function writeChallengerArtifact(
  workspaceRoot: string,
  operationId: string,
  text: string,
): { path: string; digest: string } | undefined {
  try {
    const directory = join(workspaceRoot, ".zaicode", "quality-challenges");
    mkdirSync(directory, { recursive: true });
    const safe = operationId.replace(/[^a-zA-Z0-9._-]+/g, "-").slice(0, 120);
    const path = join(directory, `${safe}.md`);
    writeFileSync(path, text, "utf8");
    return { path, digest: createHash("sha256").update(text).digest("hex") };
  } catch {
    return undefined;
  }
}

/**
 * Stable per-runtime reviewer ownership (MODE 2 §10).
 *
 * `resolveIndependentChallenger()` runs on every completion attempt; building a
 * fresh adapter each time would give every attempt its own in-flight map and no
 * real single-flight. One adapter per runtime keeps operation ownership stable.
 */
const challengerByRuntime = new WeakMap<object, IndependentChallengerPort>();

export function createSubagentIndependentChallenger(
  runtime: import("../internal.js").AgentRuntimeInternal,
  options: SubagentChallengerOptions = {},
): IndependentChallengerPort | undefined {
  const port = runtime.subagentPort;
  if (!port) return undefined;
  if (!options.runCommand) {
    const existing = challengerByRuntime.get(runtime);
    if (existing) return existing;
  }
  const runner = options.runCommand ?? runCommandWithShell;
  const readSource = options.readSourceFingerprint ?? readWorkspaceSourceFingerprint;
  const inFlight = new Map<string, Promise<IndependentChallengerReceipt>>();
  const challenger: IndependentChallengerPort = {
    runIndependentChallenge(request) {
      const operationId = `challenge:${request.targetId}:${request.mode}:${request.sourceFingerprint ?? "unknown"}`;
      const existing = inFlight.get(operationId);
      if (existing) return existing;
      const run = (async (): Promise<IndependentChallengerReceipt> => {
        const trace = runtime.rootTraceContext;
        const timeoutSignal = AbortSignal.timeout(CHALLENGER_REVIEW_TIMEOUT_MS);
        const signal = request.abortSignal
          ? AbortSignal.any([request.abortSignal, timeoutSignal])
          : timeoutSignal;
        let output;
        try {
          output = await port.run(
            {
              sessionId: runtime.sessionId,
              parentToolCallId: operationId,
              agentType: "Explore",
              description: "Independent quality challenge",
              prompt: buildChallengerReviewPrompt(request),
              workingDirectory: request.workspaceRoot,
              workspaceRoot: request.workspaceRoot,
              trace,
            },
            { signal },
          );
        } catch (error) {
          return {
            operationId,
            reviewerId: "subagent:Explore:unavailable",
            reviewerRole: "independent_challenger",
            goalId: request.targetId,
            ...(request.sourceFingerprint
              ? { sourceFingerprint: request.sourceFingerprint }
              : {}),
            mode: request.mode,
            inspectedFiles: request.changedFiles ?? [],
            verificationCommands: [],
            findings: [],
            passed: false,
            disposition: "blocked",
            summary: `independent reviewer could not run: ${
              error instanceof Error ? error.message : String(error)
            }`,
            recordedAt: new Date().toISOString(),
          };
        }
        if (output.status !== "completed") {
          return {
            operationId,
            reviewerId: `subagent:${output.agentType}:${output.agentId}`,
            reviewerRole: "independent_challenger",
            goalId: request.targetId,
            ...(request.sourceFingerprint
              ? { sourceFingerprint: request.sourceFingerprint }
              : {}),
            mode: request.mode,
            inspectedFiles: request.changedFiles ?? [],
            verificationCommands: [],
            findings: [],
            passed: false,
            disposition: "blocked",
            summary: "independent reviewer did not complete its review",
            recordedAt: new Date().toISOString(),
          };
        }
        if (request.abortSignal?.aborted) {
          return {
            operationId,
            reviewerId: `subagent:${output.agentType}:${output.agentId}`,
            reviewerRole: "independent_challenger",
            goalId: request.targetId,
            ...(request.sourceFingerprint
              ? { sourceFingerprint: request.sourceFingerprint }
              : {}),
            mode: request.mode,
            inspectedFiles: request.changedFiles ?? [],
            verificationCommands: [],
            findings: [],
            passed: false,
            disposition: "blocked",
            summary:
              "explicit stop arrived while the independent review was running; the late review certifies nothing",
            recordedAt: new Date().toISOString(),
          };
        }
        const text = output.content.map((block) => block.text).join("\n").trim();
        const artifact = writeChallengerArtifact(request.workspaceRoot, operationId, text);
        const review = normalizeZaicodeAuditReview(text);
        const reviewerId = `subagent:${output.agentType}:${output.agentId}`;
        const base = {
          operationId,
          reviewerId,
          reviewerRole: "independent_challenger" as const,
          goalId: request.targetId,
          ...(request.sourceFingerprint
            ? { sourceFingerprint: request.sourceFingerprint }
            : {}),
          mode: request.mode,
          inspectedFiles: request.changedFiles ?? [],
        };
        if (!review.ok) {
          return {
            ...base,
            verificationCommands: [],
            findings: [],
            passed: false,
            disposition: "blocked",
            summary: `independent reviewer output rejected (${review.reason}): ${review.detail}`,
            ...(artifact ? { artifactPath: artifact.path, artifactDigest: artifact.digest } : {}),
            recordedAt: new Date().toISOString(),
          };
        }
        const findings = review.findings.map((finding) => ({
          id: finding.id,
          severity: finding.severity,
          file: finding.location,
          detail: finding.observed,
        }));

        if (review.verdict !== "clean") {
          return {
            ...base,
            verificationCommands: [],
            findings,
            passed: false,
            disposition: "changes_required",
            summary: `independent review found ${findings.length} unresolved finding(s)`,
            ...(artifact ? { artifactPath: artifact.path, artifactDigest: artifact.digest } : {}),
            recordedAt: new Date().toISOString(),
          };
        }

        const host = await verifyClaimedChecks({
          claims: review.payload.deterministicChecks,
          workspaceRoot: request.workspaceRoot,
          runner,
        });
        if (host.mismatch) {
          return {
            ...base,
            verificationCommands: host.verified,
            findings: [
              ...findings,
              {
                id: "verification-claim-mismatch",
                severity: "high" as const,
                detail: host.mismatch,
              },
            ],
            passed: false,
            disposition: "changes_required",
            summary: `the Host contradicted the reviewer's own verification claim: ${host.mismatch}`,
            ...(artifact ? { artifactPath: artifact.path, artifactDigest: artifact.digest } : {}),
            recordedAt: new Date().toISOString(),
          };
        }
        if (host.unverifiable) {
          return {
            ...base,
            verificationCommands: host.verified,
            findings,
            passed: false,
            disposition: "blocked",
            summary: `the reviewer's verification could not be confirmed: ${host.unverifiable}`,
            ...(artifact ? { artifactPath: artifact.path, artifactDigest: artifact.digest } : {}),
            recordedAt: new Date().toISOString(),
          };
        }
        if (request.abortSignal?.aborted) {
          return {
            ...base,
            verificationCommands: host.verified,
            findings,
            passed: false,
            disposition: "blocked",
            summary:
              "explicit stop arrived before the review settled; the late result certifies nothing",
            ...(artifact ? { artifactPath: artifact.path, artifactDigest: artifact.digest } : {}),
            recordedAt: new Date().toISOString(),
          };
        }
        if (request.sourceFingerprint) {
          const currentFingerprint = await readSource(request.workspaceRoot);
          if (!currentFingerprint) {
            return {
              ...base,
              verificationCommands: host.verified,
              findings,
              passed: false,
              disposition: "blocked",
              summary:
                "the reviewed source identity could not be re-established after verification; refusing to certify an unknown generation",
              ...(artifact ? { artifactPath: artifact.path, artifactDigest: artifact.digest } : {}),
              recordedAt: new Date().toISOString(),
            };
          }
          if (currentFingerprint !== request.sourceFingerprint) {
            return {
              ...base,
              verificationCommands: host.verified,
              findings: [
                ...findings,
                {
                  id: "source-changed-during-review",
                  severity: "high" as const,
                  detail: `reviewed ${request.sourceFingerprint}, the workspace is now ${currentFingerprint}`,
                },
              ],
              passed: false,
              disposition: "changes_required",
              summary:
                "source changed while the independent review ran; the positive result certifies an older generation",
              ...(artifact ? { artifactPath: artifact.path, artifactDigest: artifact.digest } : {}),
              recordedAt: new Date().toISOString(),
            };
          }
        }
        const passing = host.verified.filter((check) => check.exitCode === 0);
        if (passing.length === 0) {
          return {
            ...base,
            verificationCommands: host.verified,
            findings,
            passed: false,
            disposition: "blocked",
            summary: "no Host-executed deterministic check passed, so nothing was verified",
            ...(artifact ? { artifactPath: artifact.path, artifactDigest: artifact.digest } : {}),
            recordedAt: new Date().toISOString(),
          };
        }
        return {
          ...base,
          verificationCommands: host.verified,
          findings,
          passed: true,
          disposition: "approved",
          summary: `clean independent review (${host.verified.length} Host-verified check(s))`,
          ...(artifact ? { artifactPath: artifact.path, artifactDigest: artifact.digest } : {}),
          recordedAt: new Date().toISOString(),
        };
      })().finally(() => {
        inFlight.delete(operationId);
      });
      inFlight.set(operationId, run);
      return run;
    },
  };
  if (!options.runCommand) {
    challengerByRuntime.set(runtime, challenger);
  }
  return challenger;
}

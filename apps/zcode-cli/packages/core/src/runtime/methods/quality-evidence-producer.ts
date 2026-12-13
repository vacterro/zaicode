import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { isAbsolute, resolve } from "node:path";
import type { ZaicodeQualityEvidenceReceipt } from "@zcode/shared";
import type { ToolExecutionResult, TraceContext } from "../deps.js";
import type { AgentRuntimeInternal } from "../internal.js";
import { resolveWorkspaceSourceFingerprint } from "./independent-challenger.js";
import {
  analyzeVerificationCommand,
  mayProduceVerificationReceipt,
} from "./quality-verification-oracle.js";

/**
 * Host-owned quality evidence producer (T-659 / SAIHANDOFF MODE 2 §6, T-661 §4).
 *
 * The resolver in `quality-evidence-bridge.ts` always had a consumer for
 * `v4/quality_evidence` and no producer, so a real engineering task could finish
 * and still be refused for every obligation. This is the producer: the runtime
 * that actually executed the tool writes the record, from the actual tool
 * result. A model can propose what to run; it cannot write this record itself.
 *
 * MODE 2 §4 separates facts a regular expression used to collapse:
 *
 *   tool execution      | `result.success` -- the tool ran
 *   command settlement  | the shell reported an exit status at all
 *   command exit code   | the numeric status the shell reported
 *   verification intent | what the model asked for
 *   oracle identity     | the runner and the workspace artifacts it judges
 *   oracle result       | the exit status attributable to that oracle
 *
 * A successful command is not a successful behavioural verification. A package
 * manager invocation is not automatically a test. A missing exit status is
 * UNKNOWN and produces no positive receipt. A suppressed failure produces no
 * receipt at all, because the oracle's own outcome was never observed.
 */

export const SOURCE_EDIT_TOOL_NAMES: ReadonlySet<string> = new Set([
  "Edit",
  "Write",
  "MultiEdit",
  "NotebookEdit",
  "ApplyPatch",
]);

const SOURCE_EXTENSIONS: ReadonlySet<string> = new Set([
  ".c",
  ".cc",
  ".cpp",
  ".cs",
  ".css",
  ".go",
  ".h",
  ".hpp",
  ".html",
  ".java",
  ".js",
  ".jsx",
  ".json",
  ".kt",
  ".mjs",
  ".cjs",
  ".py",
  ".rs",
  ".scss",
  ".sh",
  ".sql",
  ".toml",
  ".ts",
  ".tsx",
  ".vue",
  ".yaml",
  ".yml",
]);

const QUALITY_EVIDENCE_ENTRY_TYPE = "v4/quality_evidence";
const SUMMARY_LIMIT = 600;

function readStringField(input: unknown, keys: readonly string[]): string | undefined {
  if (!input || typeof input !== "object" || Array.isArray(input)) return undefined;
  const record = input as Record<string, unknown>;
  for (const key of keys) {
    const value = record[key];
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  return undefined;
}

function hasSourceExtension(path: string): boolean {
  const lower = path.toLowerCase();
  const dot = lower.lastIndexOf(".");
  return dot >= 0 && SOURCE_EXTENSIONS.has(lower.slice(dot));
}

function boundedText(result: ToolExecutionResult): string {
  if (typeof result.output === "string") return result.output.slice(0, SUMMARY_LIMIT);
  if (result.output === undefined) return "";
  try {
    return JSON.stringify(result.output).slice(0, SUMMARY_LIMIT);
  } catch {
    return "";
  }
}

function commandExitCode(result: ToolExecutionResult): number | undefined {
  const detail = result.performance?.detail;
  if (detail?.kind === "command") {
    const exitCode = detail.command.exitCode;
    return typeof exitCode === "number" && Number.isInteger(exitCode) ? exitCode : undefined;
  }
  return undefined;
}

/**
 * Source generation captured immediately BEFORE the batch that will run the
 * tool. A verification result may only certify a generation that was stable
 * across the execution; the post-run identity alone cannot prove that.
 */
const preExecutionSourceIdentities = new WeakMap<object, Map<string, string | undefined>>();

async function resolveCurrentSourceIdentity(
  runtime: AgentRuntimeInternal,
): Promise<string | undefined> {
  const workspaceRoot = runtime.workspaceRoot || runtime.workingDirectory || "";
  try {
    return (
      (await runtime.config?.resolveSourceFingerprint?.()) ??
      (workspaceRoot ? await resolveWorkspaceSourceFingerprint(workspaceRoot) : undefined)
    );
  } catch {
    return undefined;
  }
}

/** The goal and policy a receipt would be written for, or nothing to certify. */
async function activeQualityPolicy(runtime: AgentRuntimeInternal, traceContext: TraceContext) {
  if (!runtime.sessionStore?.saveSessionEntry) return undefined;
  const target = await runtime.readSessionTargetForContext(traceContext);
  if (!target || target.status !== "active") return undefined;
  const policy =
    runtime.config?.resolveQualityPolicyForObjective?.(target.objective) ??
    runtime.config?.qualityPolicy;
  return policy ? { target, policy } : undefined;
}

/**
 * Capture the pre-execution generation for one tool batch.
 *
 * Only verification candidates can consume a source identity. Ordinary shell
 * commands must not block admission on a full workspace walk, and neither must
 * a verification command no goal and quality policy will ever certify: the
 * receipt is written only for an active goal, so a goal that appears while the
 * command runs finds no generation and withholds the receipt.
 *
 * `onWait` runs before the walk with the calls that wait for it.
 */
export async function captureBatchSourceGenerationBeforeExecution(
  runtime: AgentRuntimeInternal,
  toolCallIds: readonly string[],
  toolCalls: ReadonlyMap<string, { input?: unknown }> | undefined,
  traceContext: TraceContext,
  onWait?: (toolCallIds: readonly string[]) => Promise<void>,
): Promise<void> {
  if (toolCallIds.length === 0) return;
  const candidates = toolCallIds.filter((toolCallId) => {
    const input = toolCalls?.get(toolCallId)?.input;
    const command = readStringField(input, ["command", "cmd", "script"]);
    return command !== undefined && mayProduceVerificationReceipt(command);
  });
  if (candidates.length === 0) return;
  if (!(await activeQualityPolicy(runtime, traceContext))) return;
  await onWait?.(candidates);
  const fingerprint = await resolveCurrentSourceIdentity(runtime);
  const map = preExecutionSourceIdentities.get(runtime) ?? new Map<string, string | undefined>();
  for (const toolCallId of candidates) map.set(toolCallId, fingerprint);
  preExecutionSourceIdentities.set(runtime, map);
}

function takePreExecutionSourceIdentity(
  runtime: AgentRuntimeInternal,
  toolCallId: string,
): { known: boolean; fingerprint?: string | undefined } {
  const map = preExecutionSourceIdentities.get(runtime);
  if (!map || !map.has(toolCallId)) return { known: false };
  const fingerprint = map.get(toolCallId);
  map.delete(toolCallId);
  return { known: true, fingerprint };
}

async function saveQualityEvidence(
  runtime: AgentRuntimeInternal,
  receipt: ZaicodeQualityEvidenceReceipt,
  at: Date,
): Promise<void> {
  const store = runtime.sessionStore;
  if (!store?.saveSessionEntry) return;
  await store.saveSessionEntry({
    id: `quality-evidence:${receipt.evidenceId}`,
    sessionID: runtime.sessionId,
    type: QUALITY_EVIDENCE_ENTRY_TYPE,
    time: { created: at.getTime(), updated: at.getTime() },
    data: receipt,
  });
}

export async function recordQualityEvidenceFromToolResult(
  runtime: AgentRuntimeInternal,
  result: ToolExecutionResult,
  traceContext: TraceContext,
  toolInput: unknown,
): Promise<void> {
  try {
    const before = takePreExecutionSourceIdentity(runtime, result.toolCallId);
    const quality = await activeQualityPolicy(runtime, traceContext);
    if (!quality) return;
    const { target, policy } = quality;

    const workspaceRoot = runtime.workspaceRoot || runtime.workingDirectory || "";
    const completedAt = result.completedAt instanceof Date ? result.completedAt : new Date();
    const receipts: ZaicodeQualityEvidenceReceipt[] = [];
    const skip = (reason: string, extra?: Record<string, unknown>): void => {
      runtime.logger?.debug?.("Quality evidence receipt withheld", {
        event: "goal_completion.quality_evidence_withheld",
        module: "core.runtime",
        toolCallId: result.toolCallId,
        reason,
        ...extra,
      });
    };

    const command = readStringField(toolInput, ["command", "cmd", "script"]);
    if (command) {
      const analysis = analyzeVerificationCommand(command, workspaceRoot);
      if (analysis.isVerification) {
        if (analysis.notProven) {
          skip(analysis.notProven, { detail: analysis.detail });
        } else if (analysis.maskedBy) {
          skip(analysis.maskedBy, { detail: analysis.detail });
        } else if (result.success === false) {
          // The tool itself did not complete; the command's outcome is unknown.
          skip("tool-execution-failed");
        } else {
          const exitCode = commandExitCode(result);
          if (exitCode === undefined) {
            // MODE 2 §4: missing exit status is UNKNOWN, never a synthetic PASS.
            skip("exit-status-unknown", { detail: analysis.detail });
          } else {
            const after = await resolveCurrentSourceIdentity(runtime);
            if (!before.known || !before.fingerprint || !after) {
              skip("source-generation-unproven");
            } else if (before.fingerprint !== after) {
              skip("source-changed-during-execution", { before: before.fingerprint, after });
            } else {
              receipts.push({
                goalId: target.targetID,
                policyVersion: policy.policyVersion,
                obligationId: "behavioral_verification",
                evidenceKind: "test_receipt",
                evidenceId: `tool:${result.toolCallId}`,
                executionId: result.toolCallId,
                producerId: "host:runtime-tool",
                sourceFingerprint: after,
                exitCode,
                result: exitCode === 0 ? "PASS" : "FAIL",
                recordedAt: completedAt.toISOString(),
                summary: [
                  `$ ${command}`,
                  `oracle: ${analysis.oracleKind} (${analysis.detail})`,
                  `exit: ${exitCode}`,
                  boundedText(result),
                ]
                  .filter((line) => line.length > 0)
                  .join("\n")
                  .slice(0, SUMMARY_LIMIT),
              });
            }
          }
        }
      }
    }

    if (SOURCE_EDIT_TOOL_NAMES.has(result.toolName) && result.success) {
      const rawPath = readStringField(toolInput, ["file_path", "filePath", "path", "filename"]);
      if (rawPath && hasSourceExtension(rawPath)) {
        const absolute = isAbsolute(rawPath)
          ? rawPath
          : resolve(workspaceRoot || process.cwd(), rawPath);
        try {
          const bytes = await readFile(absolute);
          if (bytes.byteLength > 0) {
            receipts.push({
              goalId: target.targetID,
              policyVersion: policy.policyVersion,
              obligationId: "implementation",
              evidenceKind: "source_change",
              evidenceId: `tool:${result.toolCallId}`,
              executionId: result.toolCallId,
              producerId: "host:runtime-tool",
              artifactPath: absolute,
              artifactDigest: createHash("sha256").update(bytes).digest("hex"),
              result: "PASS",
              recordedAt: completedAt.toISOString(),
              summary: `${result.toolName} wrote ${rawPath} (${bytes.byteLength} bytes)`,
            });
          }
        } catch {
          // A file the tool removed or could not read is not evidence.
        }
      }
    }

    for (const receipt of receipts) {
      await saveQualityEvidence(runtime, receipt, completedAt);
    }
  } catch (error) {
    runtime.logger?.debug?.("Quality evidence producer skipped a tool result", {
      event: "goal_completion.quality_evidence_producer_failed",
      module: "core.runtime",
      toolCallId: result.toolCallId,
      errorMessage: error instanceof Error ? error.message : String(error),
    });
  }
}

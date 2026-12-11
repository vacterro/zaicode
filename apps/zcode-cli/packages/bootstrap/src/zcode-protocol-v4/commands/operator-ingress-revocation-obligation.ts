// T-756 / MODE2-42 §3: a revocation the Host could not fence is a durable
// obligation, not a log line. Local queue cancellation and authoritative
// ingress revocation are different facts; this module keeps the second honest.
import {
  writeAtomicJsonFile,
  type AtomicFileDeps,
} from "./operator-ingress-atomic-file.js";
import { mkdir, open, readFile, rename, rm, writeFile } from "node:fs/promises";
import type {
  OperatorIngressRevocationFailure,
  OperatorIngressRevocationOptions,
  OperatorIngressRevocationReason,
  OperatorIngressRevocationResult,
} from "./operator-ingress-revocation.js";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { join } from "node:path";

/**
 * A revocation whose fence could not be written stays here until a later
 * trusted boundary proves it. The obligation is the durable fact that local
 * cancellation is NOT authoritative revocation yet.
 */
export function operatorIngressUnresolvedDir(projectPath: string): string {
  return join(projectPath, ".saipen", "cache", "ingress-revocations", "unresolved");
}

export function operatorIngressUnresolvedObligationPath(
  projectPath: string,
  messageId: string,
): string {
  const digest = createHash("sha256").update(messageId, "utf8").digest("hex");
  return join(operatorIngressUnresolvedDir(projectPath), `${digest}.json`);
}

/**
 * T-756: neither an authority fence nor a durable obligation could be written.
 * The operator-facing command must not acknowledge a cancellation whose stale
 * sealed receipt can still authorize a registration.
 */
export class OperatorIngressRevocationUnrecordedError extends Error {
  readonly reasonCode = "fault.command.queueRevocationPending";
  constructor(messageId: string) {
    super(
      `message was settled locally but its ingress authority could not be revoked or recorded: ${messageId}`,
    );
    this.name = "OperatorIngressRevocationUnrecordedError";
  }
}

export interface OperatorIngressUnresolvedObligation {
  schema: 1;
  message_id: string;
  reason: OperatorIngressRevocationReason;
  keep_digest: string | null;
  keep_revision_id: string | null;
  superseded_by_revision: string | null;
  source: string | null;
  attempts: number;
  /**
   * The operator's cancellation was recorded BEFORE the local queue mutation.
   * A crash between the two leaves this intent; the next trusted boundary
   * settles it instead of leaving stale usable authority behind.
   */
  pending_settlement?: boolean;
  first_failed_at: string;
  last_attempt_at: string;
  failures: OperatorIngressRevocationFailure[];
}

type ObligationDeps = AtomicFileDeps & {
  exists: (path: string) => boolean;
  readFile: typeof readFile;
};

const DEFAULT_OBLIGATION_DEPS: ObligationDeps = {
  exists: existsSync,
  mkdir,
  open,
  readFile,
  rename,
  rm,
  writeFile,
};

export async function readUnresolvedOperatorIngressRevocation(
  projectPath: string,
  messageId: string,
  deps: Pick<ObligationDeps, "exists" | "readFile"> = { exists: existsSync, readFile },
): Promise<OperatorIngressUnresolvedObligation | null> {
  const path = operatorIngressUnresolvedObligationPath(projectPath, messageId);
  if (!deps.exists(path)) return null;
  try {
    const parsed = JSON.parse(
      await deps.readFile(path, "utf8"),
    ) as Partial<OperatorIngressUnresolvedObligation>;
    if (!parsed || parsed.schema !== 1 || parsed.message_id !== messageId) return null;
    return parsed as OperatorIngressUnresolvedObligation;
  } catch {
    return null;
  }
}

export async function recordUnresolvedObligation(
  projectPath: string,
  messageId: string,
  options: OperatorIngressRevocationOptions,
  failures: OperatorIngressRevocationFailure[],
  deps: ObligationDeps = DEFAULT_OBLIGATION_DEPS,
  extra?: { pendingSettlement?: boolean },
): Promise<string | null> {
  const path = operatorIngressUnresolvedObligationPath(projectPath, messageId);
  const existing = await readUnresolvedOperatorIngressRevocation(projectPath, messageId, deps);
  const now = new Date().toISOString();
  const obligation: OperatorIngressUnresolvedObligation = {
    schema: 1,
    message_id: messageId,
    reason: options.reason,
    keep_digest: options.keepDigest ?? null,
    keep_revision_id: options.supersededByRevisionId ?? null,
    superseded_by_revision: options.supersededByRevisionId ?? null,
    source: options.source ?? null,
    attempts: extra?.pendingSettlement ? (existing?.attempts ?? 0) : (existing?.attempts ?? 0) + 1,
    ...(extra?.pendingSettlement ?? existing?.pending_settlement
      ? { pending_settlement: true }
      : {}),
    first_failed_at: existing?.first_failed_at ?? now,
    last_attempt_at: now,
    failures,
  };
  try {
    await writeAtomicJsonFile(path, obligation, deps);
    return path;
  } catch {
    // Even the obligation is unwritable. The caller sees acceptance=false and a
    // fence failure; nothing here invents a completed revocation.
    return null;
  }
}

export async function clearUnresolvedObligation(
  projectPath: string,
  messageId: string,
  deps: Pick<ObligationDeps, "rm"> = { rm },
): Promise<void> {
  await deps
    .rm(operatorIngressUnresolvedObligationPath(projectPath, messageId), { force: true })
    .catch(() => undefined);
}

/**
 * Record the operator's cancellation BEFORE the local queue mutation. If the
 * process dies between removal and fence publication, this intent is the only
 * durable fact and the next trusted boundary settles it.
 */
export async function recordCancellationIntent(
  projectPath: string,
  messageId: string,
  deps: ObligationDeps = DEFAULT_OBLIGATION_DEPS,
): Promise<string | null> {
  return recordUnresolvedObligation(
    projectPath,
    messageId,
    { reason: "cancelled", source: "queue.delete" },
    [],
    deps,
    { pendingSettlement: true },
  );
}

/**
 * The single place a revocation result becomes the operator-visible truth:
 * authoritative outcomes clear a stale obligation, incomplete ones persist it.
 */
export async function settleRevocation(
  projectPath: string,
  messageId: string,
  options: OperatorIngressRevocationOptions,
  result: OperatorIngressRevocationResult,
  deps: ObligationDeps,
): Promise<OperatorIngressRevocationResult> {
  if (result.admissionAuthoritative) {
    await clearUnresolvedObligation(projectPath, messageId, deps);
    return result;
  }
  const obligationPath = await recordUnresolvedObligation(
    projectPath,
    messageId,
    options,
    result.failures,
    deps,
  );
  return { ...result, obligationPath };
}

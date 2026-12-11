// T-752 / MODE2-40 §6; T-755 / MODE2-41 §3; T-756 / MODE2-42 §3-§4.
//
// A receipt rewrite is not an authority transaction: readdir, read and write
// failures used to collapse into an empty string[] so a cancelled or superseded
// message looked successfully revoked while its sealed receipt stayed usable.
// The Host writes an atomic per-message fence BEFORE touching receipts, and
// SAIPEN's admission boundary reads that fence.
//
// T-756 adds the two properties a single atomic write cannot give:
//   - ordering: one exclusive per-message slot, terminal cancellation wins, and
//     an older revision can never overwrite a newer fence;
//   - durability: a fence that cannot be written leaves a durable unresolved
//     obligation instead of a log line, and a trusted boundary retries it.
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import {
  mkdir,
  open,
  readdir,
  readFile,
  rename,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import { writeAtomicJsonFile } from "./operator-ingress-atomic-file.js";
import { acquireFenceLock, revisionOrdinal } from "./operator-ingress-fence-lock.js";
import { settleRevocation } from "./operator-ingress-revocation-obligation.js";
import {
  operatorIngressCacheDir,
  operatorIngressQuarantineDir,
  quarantineRevokedIngressReceipts,
} from "./operator-ingress-receipt-cleanup.js";

export { operatorIngressCacheDir, operatorIngressQuarantineDir, writeAtomicJsonFile };
export {
  operatorIngressUnresolvedDir,
  operatorIngressUnresolvedObligationPath,
  readUnresolvedOperatorIngressRevocation,
  type OperatorIngressUnresolvedObligation,
} from "./operator-ingress-revocation-obligation.js";

/**
 * The revocation fence directory. The filename is the sha256 of the message id
 * so the path is safe on every filesystem; the body repeats the id so a reader
 * can distinguish a real fence from a collision or corruption.
 */
export function operatorIngressRevocationDir(projectPath: string): string {
  return join(projectPath, ".saipen", "cache", "ingress-revocations");
}

export function operatorIngressRevocationFencePath(projectPath: string, messageId: string): string {
  const digest = createHash("sha256").update(messageId, "utf8").digest("hex");
  return join(operatorIngressRevocationDir(projectPath), `${digest}.json`);
}

/**
 * Serialization slot for one message's fence transactions. Acquired with an
 * exclusive create (`wx`), so two Host processes cannot interleave a cancel and
 * an edit into a last-writer-wins fence.
 */
export function operatorIngressRevocationLockPath(projectPath: string, messageId: string): string {
  const digest = createHash("sha256").update(messageId, "utf8").digest("hex");
  return join(operatorIngressRevocationDir(projectPath), `${digest}.lock`);
}

export type OperatorIngressRevocationStatus = "complete" | "no_match" | "partial" | "failed";

export type OperatorIngressRevocationReason = "cancelled" | "superseded";

export type OperatorIngressRevocationFailureStage =
  | "input"
  | "fence"
  | "enumerate"
  | "read"
  | "write";

export interface OperatorIngressRevocationFailure {
  stage: OperatorIngressRevocationFailureStage;
  path: string | null;
  code: string | null;
  detail: string;
}

export interface OperatorIngressRevocationFence {
  schema: 1;
  message_id: string;
  reason: OperatorIngressRevocationReason;
  keep_digest: string | null;
  keep_revision_id: string | null;
  superseded_by_revision: string | null;
  state: "pending" | OperatorIngressRevocationStatus;
  revoked_ingress_ids: string[];
  failures: OperatorIngressRevocationFailure[];
  created_at: string;
  updated_at: string;
}

export interface OperatorIngressRevocationResult {
  status: OperatorIngressRevocationStatus;
  reason: OperatorIngressRevocationReason;
  messageId: string;
  cacheDir: string;
  fencePath: string;
  /**
   * The fence named this message at the trusted admission boundary. A pending
   * or partial fence still refuses a stale revision; it is created before any
   * receipt is touched and survives a failed receipt write.
   */
  admissionAuthoritative: boolean;
  /** Receipt cleanup finished without any failure. */
  cleanupComplete: boolean;
  scanned: number;
  matched: number;
  revokedIngressIds: string[];
  consumedIngressIds: string[];
  failures: OperatorIngressRevocationFailure[];
  fenceState: "pending" | OperatorIngressRevocationStatus;
  updatedAt: string;
  /**
   * Durable obligation recorded when the fence could not be written. Non-null
   * means the operator was NOT granted authoritative revocation and a trusted
   * boundary must retry it.
   */
  obligationPath: string | null;
  /**
   * A newer or terminal fence already decided this message. This call must not
   * rewrite the fence body; the fence in force already refuses its receipts.
   */
  supersededByNewerFence: boolean;
}

export interface OperatorIngressRevocationOptions {
  reason: OperatorIngressRevocationReason;
  keepDigest?: string;
  supersededByRevisionId?: string;
  /** Trusted caller label persisted with a durable obligation, e.g. "queue.delete". */
  source?: string;
}

export interface OperatorIngressRevocationDeps {
  exists: (path: string) => boolean;
  mkdir: typeof mkdir;
  open: typeof open;
  readdir: typeof readdir;
  readFile: typeof readFile;
  rename: typeof rename;
  rm: typeof rm;
  writeFile: typeof writeFile;
  sleep: (ms: number) => Promise<void>;
  stat?: typeof stat;
}

const DEFAULT_DEPS: OperatorIngressRevocationDeps = {
  exists: existsSync,
  mkdir,
  open,
  readdir,
  readFile,
  rename,
  rm,
  writeFile,
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  stat,
};

/** Read the current fence without trusting a malformed file. */
export async function readOperatorIngressRevocationFence(
  projectPath: string,
  messageId: string,
  deps: Pick<OperatorIngressRevocationDeps, "exists" | "readFile"> = DEFAULT_DEPS,
): Promise<OperatorIngressRevocationFence | null> {
  const path = operatorIngressRevocationFencePath(projectPath, messageId);
  if (!deps.exists(path)) return null;
  try {
    const parsed = JSON.parse(await deps.readFile(path, "utf8")) as Partial<OperatorIngressRevocationFence>;
    if (
      !parsed ||
      parsed.schema !== 1 ||
      parsed.message_id !== messageId ||
      (parsed.reason !== "cancelled" && parsed.reason !== "superseded")
    ) {
      return null;
    }
    return parsed as OperatorIngressRevocationFence;
  } catch {
    return null;
  }
}

/**
 * Revoke sealed or pending ingress receipts belonging to a message when the
 * operator cancels it or edits it to a newer revision.
 *
 * Ordering is the authority contract:
 *   1. take the per-message fence slot (serialized across processes);
 *   2. refuse to rewrite a terminal cancellation or a newer revision;
 *   3. write the fence (cancelled, or superseded with keep identity);
 *   4. quarantine matching receipts (cleanup, not authority);
 *   5. update the fence with the actual outcome.
 *
 * A failure in steps 1-3 returns `admissionAuthoritative=false` and leaves a
 * durable obligation; the caller must not report a completed revocation.
 */
export async function revokeOperatorIngressReceipts(
  projectPath: string,
  messageId: string,
  options: OperatorIngressRevocationOptions,
  deps: OperatorIngressRevocationDeps = DEFAULT_DEPS,
): Promise<OperatorIngressRevocationResult> {
  const root = projectPath?.trim();
  const id = messageId?.trim();
  const base: OperatorIngressRevocationResult = {
    status: "failed",
    reason: options.reason,
    messageId: id ?? "",
    cacheDir: root ? operatorIngressCacheDir(root) : "",
    fencePath: root && id ? operatorIngressRevocationFencePath(root, id) : "",
    admissionAuthoritative: false,
    cleanupComplete: false,
    scanned: 0,
    matched: 0,
    revokedIngressIds: [],
    consumedIngressIds: [],
    failures: [],
    fenceState: "pending",
    updatedAt: new Date().toISOString(),
    obligationPath: null,
    supersededByNewerFence: false,
  };
  if (!root || !id) {
    base.failures.push({
      stage: "input",
      path: null,
      code: "INVALID_INPUT",
      detail: "missing project path or message id",
    });
    return base;
  }

  const lock = await acquireFenceLock(operatorIngressRevocationLockPath(root, id), deps);
  if (lock === null) {
    base.failures.push({
      stage: "fence",
      path: base.fencePath,
      code: "REVOCATION_FENCE_LOCK_UNAVAILABLE",
      detail: "revocation fence slot is held by another writer or cannot be created",
    });
    return settleRevocation(root, id, options, base, deps);
  }
  try {
    return await revokeUnderFenceLock(root, id, options, deps, base);
  } finally {
    await lock.release();
  }
}

async function revokeUnderFenceLock(
  root: string,
  id: string,
  options: OperatorIngressRevocationOptions,
  deps: OperatorIngressRevocationDeps,
  base: OperatorIngressRevocationResult,
): Promise<OperatorIngressRevocationResult> {
  const failures = base.failures;
  const now = new Date().toISOString();
  const fencePath = base.fencePath;
  const fencePathPresent = deps.exists(fencePath);
  const existing = await readOperatorIngressRevocationFence(root, id, deps);
  if (fencePathPresent && existing === null && options.reason === "superseded") {
    // A damaged authority record cannot order a supersession. Cancellation is
    // still allowed below: it is the safe terminal state.
    failures.push({
      stage: "fence",
      path: fencePath,
      code: "REVOCATION_FENCE_UNREADABLE",
      detail: "existing revocation fence is unreadable",
    });
    return settleRevocation(
      root,
      id,
      options,
      { ...base, status: "failed", failures, updatedAt: now },
      deps,
    );
  }

  const incomingRevisionId = options.supersededByRevisionId ?? null;
  const existingRevisionId = existing?.superseded_by_revision ?? existing?.keep_revision_id ?? null;
  const existingOrdinal = revisionOrdinal(existingRevisionId);
  const incomingOrdinal = revisionOrdinal(incomingRevisionId);
  const existingIsNewer =
    existing !== null &&
    options.reason === "superseded" &&
    (existing.reason === "cancelled" ||
      (existing.reason === "superseded" &&
        (existingOrdinal > incomingOrdinal ||
          (existingOrdinal === incomingOrdinal &&
            (existingRevisionId ?? "") !== (incomingRevisionId ?? "")))));
  if (existingIsNewer) {
    // A terminal cancellation or a newer revision owns this message. This call
    // must not rewrite the fence; the fence in force already refuses every
    // receipt this call could have revoked, so skipping cleanup loses no
    // authority and cannot resurrect an older revision.
    return settleRevocation(
      root,
      id,
      options,
      {
        ...base,
        status: "no_match",
        admissionAuthoritative: true,
        cleanupComplete: true,
        fenceState: existing.state ?? "pending",
        supersededByNewerFence: true,
        updatedAt: now,
      },
      deps,
    );
  }

  const fence: OperatorIngressRevocationFence = {
    schema: 1,
    message_id: id,
    reason: options.reason,
    keep_digest: options.reason === "superseded" ? (options.keepDigest ?? null) : null,
    keep_revision_id: options.reason === "superseded" ? incomingRevisionId : null,
    superseded_by_revision: options.reason === "superseded" ? incomingRevisionId : null,
    state: "pending",
    revoked_ingress_ids: existing?.revoked_ingress_ids ?? [],
    failures: [],
    created_at: existing?.created_at ?? now,
    updated_at: now,
  };
  try {
    await writeAtomicJsonFile(fencePath, fence, deps);
  } catch (error) {
    failures.push({
      stage: "fence",
      path: fencePath,
      code: "REVOCATION_FENCE_WRITE_FAILED",
      detail: error instanceof Error ? error.message : String(error),
    });
    return settleRevocation(
      root,
      id,
      options,
      { ...base, status: "failed", failures, updatedAt: now },
      deps,
    );
  }

  // The fence is the authority boundary. Receipt cleanup may still fail without
  // reopening admission for the cancelled/superseded revision.
  base.admissionAuthoritative = true;
  const cleanup = await quarantineRevokedIngressReceipts(root, id, options, deps);
  base.scanned = cleanup.scanned;
  base.matched = cleanup.matched;
  base.revokedIngressIds = cleanup.revokedIngressIds;
  base.consumedIngressIds = cleanup.consumedIngressIds;
  failures.push(...cleanup.failures);

  const revokedIds = new Set(cleanup.revokedIngressIds);
  const consumedIds = new Set(cleanup.consumedIngressIds);
  const handled = revokedIds.size + consumedIds.size;
  if (failures.length === 0) {
    base.status = handled > 0 ? "complete" : "no_match";
    base.cleanupComplete = true;
  } else {
    base.status = handled > 0 ? "partial" : "failed";
    base.cleanupComplete = false;
  }
  await updateFence(fence, base.status, revokedIds, consumedIds, failures, deps, root, id, base);
  return settleRevocation(root, id, options, base, deps);
}

async function updateFence(
  fence: OperatorIngressRevocationFence,
  state: OperatorIngressRevocationStatus,
  revokedIds: Set<string>,
  consumedIds: Set<string>,
  failures: OperatorIngressRevocationFailure[],
  deps: OperatorIngressRevocationDeps,
  projectPath: string,
  messageId: string,
  result: OperatorIngressRevocationResult,
): Promise<void> {
  fence.state = state;
  fence.revoked_ingress_ids = [...new Set([...fence.revoked_ingress_ids, ...revokedIds])];
  fence.failures = failures;
  fence.updated_at = new Date().toISOString();
  void consumedIds;
  try {
    await writeAtomicJsonFile(
      operatorIngressRevocationFencePath(projectPath, messageId),
      fence,
      deps,
    );
    result.fenceState = state;
  } catch (error) {
    failures.push({
      stage: "fence",
      path: result.fencePath,
      code: "REVOCATION_FENCE_UPDATE_FAILED",
      detail: error instanceof Error ? error.message : String(error),
    });
    result.fenceState = "pending";
    // The pending fence already refuses stale authority; cleanup status stays
    // truthful but admission remains fenced.
  }
}
